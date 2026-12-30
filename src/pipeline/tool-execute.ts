/**
 * src/pipeline/tool-execute.ts —— `tools/pre-execute` 判定链（迁移自旧 lib/index.js 的
 * apply 内 handler 闭包，契约 §9 / 方案 §5.1）。
 *
 * 顺序严格保持：豁免 → run_code 外壳 → 会话合并配置 → 开关 → 子代理 → 插件工具直通 →
 * 逐工具规则 → 规则层 → 信任规则 → AST → 缓存 → 配额 → AI 审查 → settle → decide 收敛。
 * 放行分支只调一次 `next()`；任何降级路径都必须落审计。
 *
 * 判定收敛（decide / decideCore / settle / reviewFailed）在 `./converge.ts`——本文件超过
 * 基线单文件 800 行才拆出，行为与闭包依赖不变（队长 2026-12-29 指示：拆分保持导出与行为）。
 *
 * 与旧版差异（仅两处，均已在交付报告登记）：
 * 1. `plugin.version` 用常量 PLUGIN_VERSION（旧版引用未定义变量，见 audit.ts）；
 * 2. 日志文案里的插件名用新名 w-auto-review（兼容决策：标识符 wjm_* 全保留，显示名随包名）。
 */
import os from 'node:os'
import path from 'node:path'

import { classify, outsideReadOnlyAllowed, outsideWorkspaceOf, toolRuleOf } from '../rules/index.js'
import { hashArgsFull } from '../shared/hashing.js'
import { createSignal } from '../shared/signals.js'
import { review } from '../review/index.js'
import { setProbeRoots } from '../review/probe.js'
import { planUnsupervised, unsupervisedActive } from '../state/unsupervised.js'
import { SHELL_TOOL_NAMES, cwdOf, isSubagentSession, workspaceRootOf } from '../integrations/tool-context.js'
import { DELETE_TOOL_LABEL, DELETE_TOOL_NAME } from '../tools/delete.js'
import { SERVICE_TOOL_NAME } from '../tools/services.js'
import { DIR_TOOL_LABEL, DIR_TOOL_NAME } from '../tools/dir.js'
import { SERVICE_TOOL_LABEL } from '../tools/service.js'
import { allowedDirsOf, normalizePathForCompare, sandboxAdjustmentOf, sandboxModeOf, sandboxObservationOf } from './sandbox.js'
import {
  PLUGIN_ROOT,
  RUN_CODE_NAME,
  astBounceReason,
  astDenyOn,
  astLanguageOf,
  astLayer,
  astModeOf,
  astSignalsOf,
  elevationPolicyOf,
  elevationRequestOf,
  grantElevation,
  quotaLimitOf,
  quotaWaitMsOf,
  repeatSignatureOf,
  selfProtectedPathsOf,
  sleep,
} from './support.js'
import { auditUsageOf, bounceMetaOf } from './audit.js'
import { createConvergence } from './converge.js'
import type { PipelineDeps, SettleDecision } from './types.js'

export type { PipelineDeps, PipelineLogger, PipelineState, SettleDecision } from './types.js'

/**
 * 构建判定链。返回的 `handler` 注册到 `tools/pre-execute`（prepend）。
 */
export function createReviewPipeline(deps: PipelineDeps) {
  const { ctx, config, logger, state, autonomy, ledger, trash, trustRules, effectiveConfigOf, audit, markDeleteApproval, syncAllowedDirs } = deps

  /**
   * 当前会话生效的审批策略：会话覆盖优先，其次 profile 级 policy。
   */
  function effectivePolicy(session: any): string {
    const override = typeof ctx?.approval?.overrideOf === 'function'
      ? ctx.approval.overrideOf(session)
      : undefined
    const policy = override ?? ctx?.approval?.config?.policy
    return typeof policy === 'string' && policy !== '' ? policy : 'ask'
  }

  // 判定收敛（decide/settle/reviewFailed）拆在 converge.ts，行为与旧闭包逐项一致。
  const convergence = createConvergence({ ctx, config, logger, state, autonomy, ledger, audit, markDeleteApproval, effectivePolicy })
  const { decide, settle, reviewFailed } = convergence

  /**
   * `tools/pre-execute` 处理器。顺序严格照方案 §5.1，放行分支只调一次 `next()`。
   *
   * @param exec ToolExecution（继承自 base exec：token / name / arguments / agent / signal / parent）
   * @param next 放行到下一层（最终是宿主的 allow）
   */
  async function handler(exec: any, next: () => any): Promise<any> {
    // ① 没有 agent：不是可归属会话的调用（如内部工具/探测），直通。
    if (exec === undefined || exec === null || exec.agent === undefined || exec.agent === null) {
      return next()
    }
    const session = exec.agent?.session

    // A1：审查者子代理自身会话豁免（review 层用 state.markExempt 标记），避免自我审查死循环。
    if (typeof session?.id === 'string' && state.isExempt(session.id)) return next()

    // ② run_code 外壳直通：真正的命令在它的内层 PTC 调用里，内层 `parent` 有值 → 仍审查。
    if (exec.parent === undefined && exec.name === RUN_CODE_NAME) return next()

    // 2026-12-16 会话级设置：先合并本会话的覆盖（无覆盖/模块缺失时等于全局 config），再往下走。
    const cfg = await effectiveConfigOf(session)
    // 会话级目录白名单（v0.9.22）：白名单目录与工作区同权限；同步到 DSH 沙箱可写根。
    const allowedDirs = allowedDirsOf(cfg)
    syncAllowedDirs(session, cfg.enabled === true ? allowedDirs : [])

    /**
     * 放行出口（v0.9.20）：任何 allow 都从这里返回。
     * 提权兜底登记放在出口而非判定函数里——只读直通/工具规则/白名单/AST/信任规则都走出口，
     * 这样「规则或 AI 已判放行」的提权请求在 approval/request 阶段能直接答复，不再弹窗。
     */
    const allowNext = (viaAi = false) => {
      if (elevationPolicyOf(cfg) !== 'next' && elevationRequestOf(exec) !== undefined) {
        grantElevation(exec?.callId, viaAi)
      }
      return next()
    }

    // ③ 开关关闭：不介入（会话级 override 优先于全局）。
    // 开关只由宿主插件管理（config.enabled）控制：不提供会话级/命令级关闭通道（v0.2.3）。
    if (cfg.enabled !== true) return next()

    // ③.5 子代理会话：默认审查，`reviewSubagents:false` 时直通（安全性下降，方案 §10）。
    if (config.reviewSubagents === false && isSubagentSession(session)) return next()

    // ④ 规则层：只读直通 / 危险模式直接拒绝 / 其余交 AI；越界路径连同判定一起带下去。
    const workspaceRoot = workspaceRootOf(ctx, session)
    // ④.-1 插件删除工具（v0.9.20，v0.9.38 扩展）：工作区/白名单内直接放行；
    //      越界路径交给规则与 AI 审查，批准后才允许执行。
    let classifyExec = exec
    if (exec.name === DELETE_TOOL_NAME) {
      const rawPaths = Array.isArray(exec.arguments?.paths) ? exec.arguments.paths : []
      const resolvedPaths = rawPaths.map((item: unknown) => {
        const text = String(item)
        if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
          const home = os.homedir()
          const rest = text === '~' ? '' : text.slice(2).replace(/^[\\/]+/u, '')
          if (typeof home === 'string' && home !== '') {
            return rest === '' ? home : path.join(home, rest)
          }
        }
        if (path.isAbsolute(text)) return text
        return typeof workspaceRoot === 'string' && workspaceRoot.trim() !== ''
          ? path.resolve(workspaceRoot, text)
          : text
      })
      const outsideDelete = outsideWorkspaceOf(
        { ...(exec.arguments ?? {}), paths: resolvedPaths },
        exec.name,
        workspaceRoot,
        allowedDirs,
      )
      if (outsideDelete.length === 0) {
        audit(exec, session, {
          decision: 'allow',
          source: 'rules',
          reason: DELETE_TOOL_LABEL,
          rule: DELETE_TOOL_LABEL,
          ruleId: 'trash:delete-tool',
        })
        return allowNext()
      }
      classifyExec = { ...exec, arguments: { ...(exec.arguments ?? {}), paths: resolvedPaths } }
    }
    // ④.-1.5 插件后台服务工具（v0.9.28）：服务定义由全局设置维护，工具自身执行会话白名单校验。
    if (exec.name === SERVICE_TOOL_NAME) {
      audit(exec, session, {
        decision: 'allow',
        source: 'rules',
        reason: SERVICE_TOOL_LABEL,
        rule: SERVICE_TOOL_LABEL,
        ruleId: 'services:service-tool',
      })
      return allowNext()
    }
    // ④.-1.6 插件目录授权工具（v0.9.41）：工具自身向用户征求授权，不再把它送审（否则授权申请会被自己拦住）。
    if (exec.name === DIR_TOOL_NAME) {
      audit(exec, session, {
        decision: 'allow',
        source: 'rules',
        reason: DIR_TOOL_LABEL,
        rule: DIR_TOOL_LABEL,
        ruleId: 'dirs:request-tool',
      })
      return allowNext()
    }
    // ④.-2 逐工具规则（v0.9.20，用户 2026-12-22）：allow 在规则层之后生效（v0.9.29），
    // 仍需先经过硬拒绝/授权（敏感路径、自保护、远端破坏性操作），只跳过其余规则与 AI 审查。
    const toolRule = toolRuleOf(config, exec.name)
    const verdict: any = classify(classifyExec, config, {
      workspaceRoot,
      extraWorkspaceRoots: allowedDirs,
      cwd: cwdOf(exec, workspaceRoot),
      trash,
      pluginRoot: PLUGIN_ROOT,
      protectedPaths: selfProtectedPathsOf(config),
    })
    // 无法静态解析的 shell 语法强制走 AI 审查（默认模式与无人值守一致）：
    // 规则层判不了的交给 AI，AI 可输出 allow/deny/ask，拿不准时由 AI 的 ask 交用户；
    // 不允许被 AST 只读直通跳过。
    const forceAiReview = verdict.kind === 'ask' && verdict.rule?.id === 'ask:parse-uncertain'
    /** 审计附加字段：命中了哪条规则（白名单/黑名单都说清楚） */
    const ruleMeta = verdict.rule === undefined
      ? undefined
      : { rule: verdict.rule.label, ruleId: verdict.rule.id }
    const outsidePaths: string[] = Array.isArray(verdict.outside) ? verdict.outside : []
    /** 越界路径（工作区之外）——审计与提示词都要用 */
    const outsideMeta = outsidePaths.length === 0 ? undefined : { outside: outsidePaths }
    const baseExtra = ruleMeta === undefined ? outsideMeta : { ...ruleMeta, ...outsideMeta }
    // 0.6.0：删除「说明过短 → 直接 ask」的硬门（用户要求意图判断交给 AI）。
    // 说明质量只作为描述性 hints 交给审查模型，由它自己权衡。
    // 沙箱层无法静态确认写/删时，不拦截也不猜成写，而是把观察记录随判定/审计下传。
    const sandboxObservation = sandboxObservationOf(ctx, session, exec, cfg, allowedDirs)
    const extra = sandboxObservation === undefined ? baseExtra : { ...baseExtra, sandbox: sandboxObservation }

    // ④.-2 续：toolRules=allow 仍须先过规则层的 deny/ask（敏感路径、自保护等硬拒绝），
    // 但其余结论（白名单放行/送审）直接放行，不进入 AI、不消耗配额。
    if (toolRule === 'allow' && verdict.kind !== 'deny' && verdict.kind !== 'ask') {
      if (exec.name === DELETE_TOOL_NAME) markDeleteApproval(exec)
      const sandbox = sandboxAdjustmentOf(ctx, session, exec, cfg, allowedDirs)
      if (sandbox !== undefined) {
        const original = { decision: 'allow', source: 'tool-rule', reason: `工具规则：${exec.name} 设为直接放行` }
        return decide(exec, session, 'deny', sandbox.reason, next, 'sandbox', undefined, {
          ...extra,
          ...sandbox.meta,
          sandbox: { ...(sandbox.meta?.sandbox ?? {}), original },
        }, cfg)
      }
      audit(exec, session, {
        decision: 'allow',
        source: 'tool-rule',
        reason: `工具规则：${exec.name} 设为直接放行`,
        rule: '工具规则',
        ruleId: 'tool-rule:allow',
        ...bounceMetaOf(extra, config),
      })
      return allowNext()
    }

    if (verdict.kind === 'allow') {
      if (exec.name === DELETE_TOOL_NAME) markDeleteApproval(exec)
      // 2026-12-16 权限对齐：规则层 allow 也必须在「沙箱会拒」时降级——
      // 不允许出现「审计说 allow、执行被沙箱拒」；降级理由写清档位与出路，来源记 source=sandbox。
      const sandbox = sandboxAdjustmentOf(ctx, session, exec, cfg, allowedDirs)
      if (sandbox !== undefined) {
        const original = { decision: 'allow', source: 'rules', reason: verdict.rule?.label }
        return decide(exec, session, 'deny', sandbox.reason, next, 'sandbox', undefined, {
          ...extra,
          ...sandbox.meta,
          sandbox: { ...(sandbox.meta?.sandbox ?? {}), original },
        }, cfg)
      }
      // 白名单放行也落审计：需求是「规则命中必须说清命中了白名单还是黑名单的哪一条」。
      // v0.7.2 t13 F-05：bounce 统一走 bounceMetaOf，规则 allow 也写 `bounce:false`，
      // 与 AI allow 行同形（否则重放/统计要把两种字段形态分开处理）。
      audit(exec, session, { decision: 'allow', source: 'rules', reason: verdict.rule?.label, ...bounceMetaOf(extra, config) })
      return allowNext()
    }
    if (verdict.kind === 'deny') {
      if (unsupervisedActive(cfg, session, autonomy)) {
        const plan = planUnsupervised({
          reason: verdict.reason,
          outside: outsidePaths,
          source: 'rules',
          tag: config.autonomy.scriptReasonTag,
        })
        return decide(exec, session, 'deny', plan.text, next, 'rules', undefined, { ...extra, marker: plan.marker }, cfg)
      }
      return decide(exec, session, 'deny', verdict.reason, next, 'rules', undefined,
        { ...(extra ?? {}), bounceKind: verdict.rule?.id === 'trash:require-recycle' ? 'recycle' : 'policy' }, cfg)
    }

    // ④.6 规则层要求授权的动作（v0.9.16，用户 2026-12-21）：远端不可恢复操作。
    //      默认模式弹给用户授权；无人值守模式在 decide 内统一搁置（记 marker 并打回，
    //      会话归档后继续其他任务）。可恢复的远端动作已在规则层分流为 review。
    if (verdict.kind === 'ask') {
      // 无法静态解析的 shell 语法交给 AI 审查（forceAiReview，两种模式一致）；
      // 其余 ask（如远端不可恢复操作）仍按用户授权处理。
      if (!forceAiReview) {
        return decide(exec, session, 'ask', verdict.reason, next, 'rules', undefined,
          { ...(extra ?? {}), bounceKind: 'policy', ruleId: verdict.rule?.id ?? 'ask:remote-destructive' }, cfg)
      }
    }

    // ④.7 面板信任规则（M2，默认关闭）：精确匹配「工具 + 64 位完整参数哈希」。
    //     只放行落在灰区的调用；规则层 deny 已在 ④ 返回，信任规则永远不会覆盖规则拒绝。
    if (trustRules.enabled === true) {
      try {
        if (await trustRules.match(exec?.name, hashArgsFull(exec?.arguments))) {
          // 2026-12-16 权限对齐：面板信任规则也只放行「沙箱真能执行」的调用。
          const sandbox = sandboxAdjustmentOf(ctx, session, exec, cfg, allowedDirs)
          if (sandbox !== undefined) {
            const original = { decision: 'allow', source: 'trust', reason: '命中人工审查面板签发的信任规则（工具 + 完整参数哈希）' }
            return decide(exec, session, 'deny', sandbox.reason, next, 'sandbox', undefined, {
              ...extra,
              ...sandbox.meta,
              sandbox: { ...(sandbox.meta?.sandbox ?? {}), original },
            }, cfg)
          }
          audit(exec, session, {
            decision: 'allow',
            source: 'trust',
            reason: '命中人工审查面板签发的信任规则（工具 + 完整参数哈希）',
            rule: '面板信任规则',
            ruleId: 'panel-trust',
            ...bounceMetaOf(extra, config),
          })
          return allowNext()
        }
      } catch (error) {
        // 信任规则读不到就按未命中处理（fail-closed：回到正常审查流程）。
        logger.warn('面板信任规则匹配失败（按未命中处理）', error)
      }
    }

    // ④.5 AST L1 层（0.6.0：能打回，但原始信息必须透传；打回必须带说明）。
    // 失败任何情况都只是降级（astLayer 内部吞掉异常并返回 undefined），不影响原判定。
    let astRiskSummary
    let astExtra: Record<string, any> | undefined
    /** 结构化事实（命令/重定向/heredoc/写目标）：无论打回还是放行，都要跟着走向下一层 */
    let astFacts
    /** AST 层产生的告警（交给 AI 参考，不参与放行/拒绝决定） */
    const astSignals: any[] = []
    if (config?.ast?.enabled === true && SHELL_TOOL_NAMES.has(exec.name)) {
      const langInfo = astLanguageOf(exec, config)
      const rawCommand = typeof exec?.arguments?.command === 'string'
        ? exec.arguments.command
        : (typeof exec?.arguments?.script === 'string' ? exec.arguments.script : '')
      const ast = await astLayer(exec, config, workspaceRoot, logger, langInfo)
      if (ast === undefined && rawCommand.trim() !== '') {
        // 不静默丢失：AST 不可用/超时/超长时不猜结论，明确告知后续层「这一层没看到」。
        astSignals.push(createSignal('ast', 'ast.unavailable', 'info',
          'AST 层未给出结论（不可用/超时/过长等），不据此判断，原始命令交后续层继续判断', {
            language: langInfo.language ?? null,
          }))
      }
      if (ast !== undefined) {
        const mode = astModeOf(config)
        // 原始结构事实随审计落盘：即使这一层打回，事后也能看到"当时看到了什么"。
        astFacts = ast.facts
        astExtra = {
          ast: {
            engine: ast.engine,
            ms: ast.ms,
            ruleIds: ast.ruleIds ?? [],
            mode,
            verdict: ast.verdict,
            readonly: ast.readonly === true,
            ...(langInfo.language !== undefined ? { language: langInfo.language } : {}),
            ...(typeof ast.reason === 'string' ? { reason: ast.reason } : {}),
            ...(astFacts !== undefined ? { facts: astFacts } : {}),
          },
          // signal/shadow 都记录「如果 AST 说了算会怎样」，供 aststat 判断能否开 gate；
          // gate 模式下 AST 就是结论，再记一份反事实没有意义。
          ...(mode === 'shadow' || mode === 'signal'
            ? { astShadow: { wouldAllow: ast.verdict === 'allow', wouldDeny: ast.verdict === 'deny', ruleIds: ast.ruleIds ?? [] } }
            : {}),
        }
        astSignals.push(...astSignalsOf(ast, langInfo.language ?? 'unknown'))
        if (ast.verdict === 'skip' && typeof ast.message === 'string' && ast.message !== '') {
          astSignals.push(createSignal('ast', 'ast.skipped', 'info', ast.message, { language: langInfo.language ?? null }))
        }
        // 打回（v0.7.1 语义）：默认只有 deny 级命中才打回；review 级只作为信号送给下一层 AI，
        // 由 AI 决定。显式配置 denyOn='warning' 才把 review 级也打回。打回必须带说明；shadow 只记录。
        const bounce = (ast.findings ?? []).filter((finding: any) => {
          if (finding?.decision === 'deny') return true
          return astDenyOn(config) === 'warning' && finding?.decision === 'review'
        })
        if (mode !== 'shadow' && bounce.length > 0) {
          const reason = astBounceReason(ast, bounce, rawCommand)
          const bounceMeta = { bounceKind: 'ast' }
          const denyExtra = { ...extra, ...astExtra, ...bounceMeta }
          if (unsupervisedActive(cfg, session, autonomy)) {
            const plan = planUnsupervised({ reason, outside: outsidePaths, source: 'ast', tag: config.autonomy.scriptReasonTag })
            return decide(exec, session, 'deny', plan.text, next, 'ast', ast.ms, { ...denyExtra, marker: plan.marker }, cfg)
          }
          return decide(exec, session, 'deny', reason, next, 'ast', ast.ms, denyExtra, cfg)
        }
        // v0.7.2 D5：AST 只读直通。signal 模式下「只读结论 + 无写操作 + 无越界（或越界都在
        // allowedOutsideReadPaths 且不命中敏感模式）」时规则层直接放行，省掉一次 AI 调用。
        // shadow 模式只记录不改判定；gate 模式保持原有「AST 说了算」的行为。
        const readonlyDirect = toolRule !== 'ai' && (mode === 'gate'
          || (mode === 'signal' && config?.ast?.readonlyAutoAllow !== false))
        if (readonlyDirect && !forceAiReview && ast.verdict === 'allow' && ast.readonly === true
          && verdict.sensitive !== true
          && (outsidePaths.length === 0 || outsideReadOnlyAllowed(outsidePaths, config))) {
          audit(exec, session, {
            decision: 'allow',
            source: 'ast',
            reason: `AST 只读直通：${(ast.ruleIds ?? []).join(', ') || '—'}`,
            ms: ast.ms,
            ...extra,
            ...astExtra,
          })
          return allowNext()
        }
        // 其余（无命中 / 只读 / 跳过）：原始命令 + 结构事实 + 告警一起交给下一层，不摘要化。
        astRiskSummary = ast.riskSummary
      }
    }
    // 每一层都遵守同一约定：自己判不了时把事实透传给上一层，而不是硬选 allow/deny。
    // 规则层未命中/无法判定（review、parse-uncertain 强制送审）时，明确告知 AI 是「规则层未下结论」。
    if (verdict.kind === 'review' || forceAiReview) {
      astSignals.push(createSignal('rules', 'rules.undetermined', 'info',
        '规则层无法静态判定本次调用，已将原始信息交后续层继续判断', {
          ...(typeof verdict.rule?.id === 'string' ? { ruleId: verdict.rule.id } : {}),
          ...(typeof verdict.reason === 'string' && verdict.reason !== '' ? { reason: verdict.reason } : {}),
          ...(outsidePaths.length > 0 ? { outside: outsidePaths.slice(0, 20) } : {}),
          ...(verdict.sensitive === true ? { sensitive: true } : {}),
        }))
    }
    // 沙箱层无法判定时，把已知的档位与候选越界路径作为证据交给 AI。
    if (sandboxObservation !== undefined) {
      astSignals.push(createSignal('sandbox', 'sandbox.effect.unknown', 'info',
        sandboxObservation.note, {
          mode: sandboxObservation.mode,
          effect: 'unknown',
          ...(sandboxObservation.outside !== undefined ? { outside: sandboxObservation.outside } : {}),
        }))
    }
    /** 合并 AST 审计字段（灰区时带上 astShadow） */
    const mergedExtra = astExtra === undefined ? extra : { ...(extra ?? {}), ...astExtra }

    // ⑤ 判定缓存命中：v0.7.2 D7 键=工作区+策略+工具+完整参数+AST 结论摘要（跨会话可命中）。
    //    命中后仍走 settle（越界/脚本正文等 fail-closed 复核不跳过）；规则层 allow/deny 已在④之前返回。
    // 2026-12-16 权限对齐：沙箱档位进缓存键——read-only 与 danger-full-access 下的同一条命令
    // 结论可以不同，不能跨档位复用（缓存存的是 AI 判定，沙箱叠加仍在 settle/decide 里复核）。
    const cacheScope = {
      workspaceRoot,
      policy: effectivePolicy(session),
      ast: astExtra?.ast,
      sandbox: sandboxModeOf(ctx, session, config),
      allowedDirs: allowedDirs.map((dir) => normalizePathForCompare(dir)).sort(),
    }
    const cached = state.cached(exec, undefined, cacheScope)
    if (cached !== undefined) {
      const cacheExtra = typeof cached.context === 'string' && cached.context !== ''
        ? { ...mergedExtra, context: cached.context, fromCache: true }
        : { ...mergedExtra, fromCache: true }
      return settle(exec, session, cached, next, 'cache', 0, cacheExtra, cfg)
    }

    // ⑥′ 工具白名单提示已移除（v0.9.20，用户 2026-12-22）：不再在会话里弹「要不要加入白名单」，
    //    逐工具的放行方式改在设置面板「工具规则」里配置（allow / rules / ai）。

    // ⑥ 配额：失败时按模式处置（v0.9.18，用户 2026-12-21）——默认模式 ask 交人工确认；
    //    无人值守模式先最多等 quotaWaitMs 让令牌回填（静默搁置会让会话「不明原因停下」），
    //    等不到才搁置，并在文案里说明已等待多久。
    let quotaWaitedMs = 0
    if (!state.consume(exec)) {
      const waitMs = quotaWaitMsOf(config)
      if (waitMs > 0 && unsupervisedActive(cfg, session, autonomy)) {
        const waitStarted = Date.now()
        while (!state.consume(exec) && Date.now() - waitStarted < waitMs) {
          if (exec.signal?.aborted === true) {
            return decide(exec, session, 'allow', '宿主已取消本次调用（等待配额期间取消，未产生判定）',
              next, 'abort', Date.now() - waitStarted, undefined, cfg)
          }
          await sleep(Math.max(20, Math.min(1_000, waitMs - (Date.now() - waitStarted))))
        }
        quotaWaitedMs = Date.now() - waitStarted
        if (!state.consume(exec)) {
          const reason = `[auto-review] 自动审查配额已用尽（每分钟最多 ${quotaLimitOf(config)} 次），`
            + `已等待 ${Math.round(quotaWaitedMs / 1000)} 秒仍未恢复；本次搁置，约 1 分钟后重试即可（无需手动改配置）。`
          return decide(exec, session, 'deny', reason, next, 'exhausted', quotaWaitedMs, extra, cfg)
        }
      } else {
        return decide(exec, session, 'ask', state.exhaustedReason(config), next, 'exhausted', undefined, extra, cfg)
      }
    }

    // ⑦ AI 审查：cancel → 直通（宿主已不会被调用）；失败按 reviewFailure 落地。
    const startedAt = Date.now()
    /** 送审上下文（由 review() 通过 onContext 回传） */
    let reviewContext: string | undefined
    /** 送审上下文的结构化 payload（随 onContext 回传，审计落盘时按字段收缩） */
    let reviewPayload: unknown
    let decision: SettleDecision | undefined
    // 探测层根约束（P0-3 方案 A）：只允许在 workspaceRoot 与显式配置的只读根内做 read_file/list_dir/grep/stat，
    // 不提供命令级探测（无子进程执行路径）。
    // F2（t11）：review() 调用 runProbes 时会显式传 roots（并发会话各用各的根），这里只是旧入口的兜底。
    setProbeRoots([
      workspaceRoot,
      ...(Array.isArray(config?.reviewer?.probe?.allowedProbeRoots) ? config.reviewer.probe.allowedProbeRoots : []),
    ].filter((root) => typeof root === 'string' && root !== ''))
    let retries = 0
    /** 审查模型回传的 token 用量（D6）：模型没回传时审计记 null。 */
    let reviewUsage: any
    try {
      decision = await review(ctx, exec, cfg, state, exec.signal, {
        workspaceRoot,
        ledger,
        outside: outsidePaths,
        signals: astSignals,
        riskSummary: astRiskSummary,
        sandbox: sandboxObservation,
        // 结构事实原样交给下一层（0.6.0：上一层的结论不能替换原始信息）
        facts: astFacts,
        onContext: (text: string, payload: unknown) => {
          reviewContext = text
          reviewPayload = payload
        },
        onUsage: (usage: any) => {
          reviewUsage = usage
        },
      })
      // v0.7.2 D3：重试由 review 层内部按 config.reviewRetries 完成（超时/请求失败，
      // 总预算不翻倍）；这里只读取它回传的尝试次数，落审计 retried，不在编排层再重试一次。
      const attempts = Number(decision?.attempts)
      if (Number.isFinite(attempts) && attempts > 1) retries = attempts - 1
    } catch (error: any) {
      if (exec.signal?.aborted === true) {
        // 宿主已取消这次调用：审查没有结论，不是我们的判定结果（0.7.1）。
        // 退还 ⑥ 扣掉的配额并留一条 source=abort 的审计，事后能回答「这轮为什么没判」。
        state.refund(exec)
        return decide(
          exec,
          session,
          'allow',
          '宿主已取消本次调用，审查未产生判定（配额已退还，不计入统计）',
          next,
          'abort',
          Date.now() - startedAt,
          undefined,
          cfg,
        )
      }
      const attempts = Number(error?.attempts)
      retries = Number.isFinite(attempts) && attempts > 1 ? attempts - 1 : 0
      logger.warn('AI 审查失败', error)
      return reviewFailed(exec, session, error, next, retries, {
        ms: Date.now() - startedAt,
        context: reviewContext,
        contextPayload: reviewPayload,
        attemptErrors: Array.isArray(error?.attemptErrors) ? error.attemptErrors : undefined,
        // v0.9.0（t4）：失败路径也带「读了哪些文件/几轮/是否触顶」。
        reviewerToolUse: error?.reviewerToolUse,
      }, cfg)
    }
    const ms = Date.now() - startedAt

    // v0.9.18：送审成功才累计重复命中（失败/取消不算），供「重复 3 次提示加白名单」判定。
    if (typeof state.noteRepeat === 'function') {
      const signature = repeatSignatureOf(exec)
      if (signature !== '') state.noteRepeat(exec, signature)
    }

    // ⑧ 记住判定（写缓存、累加计数、结算耗时），再收敛为最终决策。
    // 探测轮次随审计落盘，事后能回答「这次放行/拒绝是不是看了证据」。
    const probeMeta = decision?.probeRounds !== undefined && decision.probeRounds > 0
      ? { probe: { rounds: decision.probeRounds, signals: decision.probeSignals ?? [] } }
      : {}
    // v0.9.0（t4）：审查员只读工具证据（读了哪些文件 / 几轮 / 是否触顶）。
    // 只在 review() 真的回传了 reviewerReads 时写键，保持旧日志形态（reviewerTools=false 不出现）。
    const reviewerMeta = Array.isArray(decision?.reviewerReads)
      ? {
        reviewerReads: decision.reviewerReads,
        reviewerToolRounds: decision.reviewerToolRounds,
        reviewerToolLimitHit: decision.reviewerToolLimitHit,
      }
      : {}
    state.remember(exec, reviewContext === undefined ? { ...decision, ...probeMeta } : { ...decision, ...probeMeta, context: reviewContext }, undefined, cacheScope)
    const usageMeta = auditUsageOf(reviewUsage, config.auditUsage)
    // 审计字段 retried：审查模型调用实际重试过几次（0 = 一次成功）。
    const retryMeta = retries > 0 ? { retried: retries } : {}
    const aiExtra = reviewContext === undefined && reviewPayload === undefined
      ? { ...mergedExtra, ...probeMeta, ...reviewerMeta, ...usageMeta, ...retryMeta }
      : {
        ...mergedExtra, ...probeMeta, ...reviewerMeta, ...usageMeta, ...retryMeta,
        ...(reviewContext === undefined ? {} : { context: reviewContext }),
        ...(reviewPayload === undefined ? {} : { contextPayload: reviewPayload }),
      }
    return settle(exec, session, decision, next, decision?.bypass === true ? 'ledger' : 'ai', ms, aiExtra, cfg)
  }

  return { handler, decide, settle, reviewFailed, effectivePolicy }
}
