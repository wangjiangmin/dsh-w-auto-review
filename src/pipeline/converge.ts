/**
 * src/pipeline/converge.ts —— 判定收敛与失败落地（迁移自旧 lib/index.js apply 内的
 * decide / decideCore / settle / reviewFailed 闭包，契约 §9 / 方案 §5.1）。
 *
 * 从 tool-execute.ts 拆出（849 行超基线 ≤800；行为逐字不变，只是闭包依赖改成显式注入）：
 * - decideCore：沙箱对齐 → 无人监管搁置 → 审批策略 never 降级 → 最终决策 + 审计 + 计数；
 * - settle：AI/缓存/账本判定 → unresolvedScripts fail-closed → 脚本落档 → allow/deny/ask 落地；
 * - reviewFailed：审查失败按 reviewFailure 落地，并保留前序尝试 / 送审上下文 / 审查员工具证据。
 *
 * 计数口径：AI 来源的 allow/deny/ask 由 state.remember 先计一次，
 * noteFinal 在最终落地不同（如 AI deny → aiDenyAction=ask，或无人值守下 ask → deny）时收回原计数再记最终决策；
 * 规则层 / 配额 / 审查失败 / 缓存 的决策则由 noteFinal 直接计数。
 */
import { planUnsupervised, unsupervisedActive } from '../state/unsupervised.js'
import { brand, scriptAuditOf, scriptVerificationOf } from '../audit/record.js'
import { isReadOnlyShell } from '../rules/index.js'
import { DELETE_TOOL_NAME } from '../tools/delete.js'
import { allowedDirsOf, sandboxAdjustmentOf } from './sandbox.js'
import {
  ASK_NEVER_SUFFIX,
  NO_REASON,
  elevationPolicyOf,
  elevationRequestOf,
  grantElevation,
} from './support.js'
import { auditUsageOf, bounceMetaOf, shortText } from './audit.js'
import type { PipelineLogger, PipelineState, SettleDecision } from './types.js'

/** createConvergence 的显式依赖（原为 tool-execute 闭包内的变量）。 */
export interface ConvergeDeps {
  ctx: any
  /** 已合并默认值的全局配置（decide 缺省 cfg 与 reviewFailed 的 usage 开关读它——与旧版一致）。 */
  config: any
  logger: PipelineLogger
  state: PipelineState
  /** 自主续跑护栏（state/autonomy createAutonomy 返回面）。 */
  autonomy: any
  /** 脚本档案（ledger/index createScriptLedger 返回面；enabled=false 时只读不写）。 */
  ledger: any
  /** 审计记录器（audit/record createAuditRecorder 的 audit）。 */
  audit: (exec: any, session: any, row: Record<string, any>) => void
  /** 工作区外删除票据登记（pipeline/audit）。 */
  markDeleteApproval: (event: any) => void
  /** 当前会话生效的审批策略解析（tool-execute 的 effectivePolicy）。 */
  effectivePolicy: (session: any) => string
}

/**
 * 构建 decideCore / settle / reviewFailed。decide 外壳（autonomy 护栏观测）在 tool-execute.ts
 * 组装：它调用这里的 decideCore，再把最终决策交给 autonomy 观测（判定结果本身不变）。
 */
export function createConvergence(deps: ConvergeDeps) {
  const { ctx, config, logger, state, autonomy, ledger, audit, markDeleteApproval, effectivePolicy } = deps

  /**
   * 判定的核心收敛：沙箱对齐、无人监管、审批策略一律读 `cfg`（会话合并配置），
   * 不能再读闭包里的全局 config——否则会话级 mode/aiDenyAction 在 deny→ask 路径会被忽略（F1）。
   */
  function decideCore(exec: any, session: any, action: 'allow' | 'deny' | 'ask', reason: string | undefined, next: () => any, source: string, ms: number | undefined, extra: any, cfg: any = config, remembered?: 'allow' | 'deny' | 'ask'): any {
    let finalAction: 'allow' | 'deny' | 'ask' = action
    // 沙箱对齐会把来源改记为 sandbox（审计要能一眼看出「为什么 AI 放行了还被拒」）。
    let finalSource = source
    let raw = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : NO_REASON
    /** 沙箱覆写前的原始理由（v0.9.43：原结论留档，不再随覆写丢失）。 */
    const originalRaw = raw
    /**
     * 2026-12-16 权限对齐：沙箱一定会拒绝的写/删除不允许落到 allow（改 deny 并写明「执行必被拒」）；
     * ask 保留（既有语义不变），但补一句沙箱提示，避免人工批了仍然被拒。
     * abort 例外：宿主已取消这次调用，执行不会发生，不因沙箱再改写判定。
     */
    const sandbox = source === 'abort'
      ? undefined
      : sandboxAdjustmentOf(ctx, session, exec, cfg, allowedDirsOf(cfg))
    let sandboxMeta: Record<string, any> = {}
    if (sandbox !== undefined) {
      if (action === 'allow') {
        finalAction = 'deny'
        finalSource = 'sandbox'
        raw = sandbox.reason
        // v0.9.43：沙箱把放行改写为拒绝时，原判定（AI/缓存/账本）与理由留一份，
        // 面板「脚本核验」与复盘都能看到「AI 原本怎么说」。
        sandboxMeta = {
          ...sandbox.meta,
          sandbox: {
            ...(sandbox.meta?.sandbox ?? {}),
            original: { decision: action, source, reason: originalRaw },
          },
        }
      } else if (action === 'ask') {
        const wouldReject = sandbox?.meta?.sandbox?.wouldReject
        raw = `${raw}${wouldReject === 'read-only' ? '（沙箱只读，执行必被拒）' : '（目标在工作区外，沙箱将拒绝）'}`
        sandboxMeta = sandbox.meta
      } else {
        // 规则层/信任规则预判的放行被沙箱降级时，调用方通过 extra.sandbox.original 带来原结论；
        // 这里保留它，面板才能区分「审查员原本怎么判」与「沙箱覆写后的最终结论」。
        const carried = extra?.sandbox?.original
        sandboxMeta = carried === undefined
          ? sandbox.meta
          : {
            ...sandbox.meta,
            sandbox: {
              ...(sandbox.meta?.sandbox ?? {}),
              original: carried,
            },
          }
      }
    }
    /** 审计附加字段：命中的规则、越界的绝对路径（bounce 统一归一为 bounce/bounceKind） */
    const meta = { ...bounceMetaOf(extra, cfg), ...sandboxMeta }
    if (finalAction === 'allow') {
      if (exec.name === DELETE_TOOL_NAME) markDeleteApproval(exec)
      if (elevationPolicyOf(cfg) !== 'next' && elevationRequestOf(exec) !== undefined) {
        // 这里是审查链路（AI / 缓存 / 脚本账本 / 失败回退）的放行，不是规则层直放。
        grantElevation(exec?.callId, true)
      }
      audit(exec, session, { decision: 'allow', source: finalSource, ms, reason: raw, ...meta })
      return next()
    }
    /**
     * 统计口径：AI 来源的判定已由 state.remember 计数（remembered），最终落地不同则收回原计数改记最终决策，
     * 避免同一次判定被记两遍；规则层 / 配额 / 审查失败 / 缓存 的决策则由这里直接计数。
     */
    const noteFinal = (final: 'allow' | 'deny' | 'ask') => {
      if (remembered !== undefined) {
        if (remembered === final) return
        state.uncount(session, remembered)
        state.note(session, final)
        return
      }
      state.note(session, final)
    }

    if (finalAction === 'ask') {
      if (unsupervisedActive(cfg, session, autonomy)) {
        const plan = planUnsupervised({
          reason: raw,
          outside: Array.isArray(meta?.outside) ? meta.outside : [],
          scripts: Array.isArray(meta?.scripts) ? meta.scripts : [],
          source: finalSource,
          tag: cfg.autonomy.scriptReasonTag,
        })
        noteFinal('deny')
        audit(exec, session, { decision: 'deny', source: finalSource, ms, reason: plan.text, marker: plan.marker, ...meta })
        return { kind: 'deny', reason: brand(plan.text) }
      }
      const policy = effectivePolicy(session)
      if (policy === 'never') {
        const text = raw + ASK_NEVER_SUFFIX
        noteFinal('deny')
        audit(exec, session, { decision: 'deny', source: finalSource, ms, reason: text, ...meta })
        return { kind: 'deny', reason: brand(text) }
      }
      noteFinal('ask')
      audit(exec, session, { decision: 'ask', source: finalSource, ms, reason: raw, ...meta })
      return { kind: 'ask', reason: raw, displayReason: raw }
    }
    noteFinal('deny')
    audit(exec, session, { decision: 'deny', source: finalSource, ms, reason: raw, ...meta })
    return { kind: 'deny', reason: brand(raw) }
  }

  /**
   * 审过的脚本落档案（只记 allow）。内容哈希由 review 层算出，这里只做持久化。
   */
  function recordScripts(decision: any, reason: string) {
    if (ledger?.enabled !== true) return
    const rows = Array.isArray(decision?.scriptsReviewed) ? decision.scriptsReviewed : []
    for (const item of rows) {
      if (typeof item?.sha256 !== 'string' || item.sha256 === '') continue
      ledger
        .record({
          path: item.path,
          sha256: item.sha256,
          size: item.size,
          decision: 'allow',
          source: 'ai',
          reason,
          summary: reason,
        })
        .catch((error: unknown) => logger.warn('脚本档案写入失败', error))
    }
  }

  /**
   * AI 判定 → 最终决策。AI 可输出 allow/deny/ask：ask 表示 AI 自己也拿不准，默认交用户确认；
   * deny 的落地方式由 `aiDenyAction` 决定（默认 deny，显式配成 ask 时才转人工）。
   */
  function settle(exec: any, session: any, decision: SettleDecision | undefined, next: () => any, source: string, ms: number | undefined, extra: any, cfg: any = config): any {
    // v0.9.43：脚本核验结果（正文随送审 / 档案复用 / 正文读不到）在所有 AI 路径统一落审计，
    // 面板「脚本核验」分区才能显示「审查到底看了哪些脚本」。
    const scriptMeta = { ...scriptAuditOf(decision), ...scriptVerificationOf(decision) }
    // 脚本正文读不到时，模型看到的只有文件名——不允许它凭命令名静默放行（fail-closed）。
    const unresolved = Array.isArray(decision?.unresolvedScripts) ? decision.unresolvedScripts : []
    // v0.7.2 A：只读命令没有执行脚本的路径，不因「脚本引用读不到正文」转人工
    // （典型误判：`cat Cesium.d.ts` 里的 .d.ts 被当成脚本）。正文读取归 review 层，这里只做兜底。
    const quietlyReadOnly = (() => {
      const command = typeof exec?.arguments?.command === 'string' ? exec.arguments.command : ''
      return command !== '' && isReadOnlyShell(command)
    })()
    if (decision?.decision === 'allow' && unresolved.length > 0 && cfg.unresolvedScript !== 'allow' && !quietlyReadOnly) {
      const list = unresolved.map((item: any) => String(item?.path ?? '?')).join('、')
      const action = cfg.unresolvedScript === 'deny' ? 'deny' : 'ask'
      const bounce = { bounceKind: 'alternative' }
      return decide(
        exec,
        session,
        action,
        `审查无法读取脚本正文（${list}）：只能看到命令、看不到脚本实际做什么，按 unresolvedScript=${cfg.unresolvedScript} 交人工确认。`
        + '如确需执行，请先把脚本写入工作区内再调用，或让审查路由重试。',
        next,
        source,
        ms,
        { ...(extra ?? {}), ...bounce, ...scriptMeta },
        cfg,
      )
    }
    if (decision?.decision === 'allow' && source !== 'ledger') {
      if (decision?.scriptContextMismatch !== true) recordScripts(decision, decision?.reason as string)
    }
    const aiMeta = {
      ...(extra ?? {}),
      ...scriptMeta,
    }
    const remembered = source === 'ai' ? decision?.decision : undefined
    if (decision?.decision === 'allow') {
      return decide(exec, session, 'allow', decision?.reason, next, source, ms, aiMeta, cfg, remembered)
    }
    if (decision?.decision === 'ask') {
      return decide(exec, session, 'ask', decision?.reason, next, source, ms, aiMeta, cfg, remembered)
    }
    const action = cfg.aiDenyAction === 'deny' ? 'deny' : 'ask'
    return decide(exec, session, action, decision?.reason, next, source, ms, aiMeta, cfg, remembered)
  }

  /**
   * 审查失败（超时 / 路由不可用 / 输出不合法）按 `reviewFailure` 落地。
   */
  function reviewFailed(exec: any, session: any, error: unknown, next: () => any, retried: number, failureInfo: any, cfg: any = config): any {
    const detail = error instanceof Error ? error.message : String(error)
    const action = cfg.reviewFailure === 'ask' ? 'ask' : 'deny'
    // review 层的 ReviewError 已带中文前缀；这里只补失败归因。
    const retryNote = retried > 0 ? `，已重试 ${retried} 次` : ''
    // v0.8.5：把「前序尝试各自错在哪」附在提示里——同一批失败里常见「首轮上游断流、重试拿到空响应」，
    // 只留最后一条会让人误以为只有一种故障。
    const attemptErrors = Array.isArray(failureInfo?.attemptErrors) ? failureInfo.attemptErrors : []
    const earlier = attemptErrors.filter((item: any) => typeof item?.detail === 'string' && item.detail !== '')
    const earlierNote = earlier.length > 1
      ? `；前序尝试：${earlier.slice(0, -1).map((item: any) => `[${item.code}] ${shortText(item.detail, 120)}`).join(' / ')}`
      : ''
    const base = detail.includes('[auto-review]')
      ? `${detail}${earlierNote}（reviewFailure=${cfg.reviewFailure}${retryNote}）`
      : `[auto-review] 审查失败：${detail}${earlierNote}（reviewFailure=${cfg.reviewFailure}${retryNote}）`
    // 失败也要留证据：送审上下文、耗时、逐次错误。缺了这些，事后只能看到「以 error 结束」。
    const evidence: Record<string, any> = {}
    if (typeof failureInfo?.context === 'string' && failureInfo.context !== '') evidence.context = failureInfo.context
    if (failureInfo?.contextPayload !== undefined && failureInfo.contextPayload !== null) {
      evidence.contextPayload = failureInfo.contextPayload
    }
    if (Number.isFinite(failureInfo?.ms) && failureInfo.ms >= 0) evidence.ms = failureInfo.ms
    if (attemptErrors.length > 0) evidence.attemptErrors = attemptErrors
    // v0.9.0（t4）：失败路径也落「审查员读了哪些文件/几轮/是否触顶」（错误上带着 reviewerToolUse）。
    const toolUse = failureInfo?.reviewerToolUse
    if (toolUse !== null && typeof toolUse === 'object') {
      if (Array.isArray(toolUse.reviewerReads)) evidence.reviewerReads = toolUse.reviewerReads
      if (Number.isFinite(toolUse.reviewerToolRounds)) evidence.reviewerToolRounds = toolUse.reviewerToolRounds
      if (typeof toolUse.reviewerToolLimitHit === 'boolean') evidence.reviewerToolLimitHit = toolUse.reviewerToolLimitHit
    }
    // DEC-2x-01③：审批策略 never 时没有人工通道，ask 无法落地 → 降级 deny 并写明原因。
    if (action === 'ask' && effectivePolicy(session) === 'never') {
      const usageMeta = auditUsageOf(undefined, config.auditUsage)
      const bounce = { bounceKind: 'alternative' }
      const extra: Record<string, any> = { ...usageMeta, ...bounce, ...evidence }
      if (retried > 0) extra.retried = retried
      return decide(
        exec,
        session,
        'deny',
        `${base}（无人工通道，按 deny 处理）`,
        next,
        'review-failure',
        failureInfo?.ms,
        extra,
        cfg,
      )
    }
    const usageMeta = auditUsageOf(undefined, config.auditUsage)
    const bounce = { bounceKind: 'alternative' }
    // 审计字段 retried：证明「先重试、再按 reviewFailure 落地」（AC-D3c）。
    // 失败路径也写 usage（null），便于事后确认「这次没有拿到任何用量」（D6/B6）。
    const extra: Record<string, any> = { ...usageMeta, ...bounce, ...evidence }
    if (retried > 0) extra.retried = retried
    return decide(exec, session, action, base, next, 'review-failure', failureInfo?.ms, extra, cfg)
  }

  /**
   * decide 外壳：autonomy 只观测最终决策，判定结果本身不变；
   * 越界即暂停 goal 并落一条 scope=autonomy 的审计。
   */
  function decide(exec: any, session: any, action: 'allow' | 'deny' | 'ask', reason: string | undefined, next: () => any, source: string, ms: number | undefined, extra: any, cfg: any = config, remembered?: 'allow' | 'deny' | 'ask'): any {
    const result = decideCore(exec, session, action, reason, next, source, ms, extra, cfg, remembered)
    try {
      const breach = autonomy.note(session, { decision: result?.kind ?? 'allow' })
      if (breach !== undefined) {
        autonomy.trip({ ctx, agent: exec?.agent, session, ...breach })
        audit(exec, session, {
          decision: 'breach',
          source: 'autonomy',
          reason: `${breach.code}：${breach.detail}`,
        })
      }
    } catch (error) {
      logger.warn('自主模式护栏观测失败（已忽略）', error)
    }
    return result
  }

  return { decide, decideCore, settle, reviewFailed }
}
