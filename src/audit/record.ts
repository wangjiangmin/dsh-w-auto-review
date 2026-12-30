/**
 * src/audit/record.ts —— 审计落盘（迁移自旧 lib/audit-record.js，v0.9.10 从 index.apply 抽出）。
 *
 * 职责：把一次工具调用的判定写成一行审计；任何异常都不影响判定（审计失败只 warn）。
 * 字段口径见 docs/design/webpanel-plan.md 与方案 §15.4；`mode`/`modeSource`/`sandboxMode` 由调用方注入。
 */

import { describeCall } from '../shared/describe-call.js'
import { hashArgs, hashArgsFull } from '../shared/hashing.js'
import { findScriptRefs } from '../review/script-refs.js'
import { SHELL_TOOL_NAMES, isSubagentSession, workspaceRootOf } from '../integrations/tool-context.js'
import { parseAuditContext, serializeAuditContext } from './context.js'

/** 品牌前缀（判定理由统一以它开头，便于用户与日志检索）。 */
export const BRAND = '[auto-review] '

/**
 * 原始参数（v0.9.20，需求③）：auditArgsMaxChars=0（默认）时完整落盘；
 * 正数时超限才截断并标记，便于复查命令的原始写法。
 */
function rawArgsOf(args: unknown, maxChars: unknown): unknown {
  const limit = Number(maxChars)
  const budget = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 0
  try {
    const text = JSON.stringify(args) ?? ''
    if (text === '') return undefined
    if (budget <= 0 || text.length <= budget) return args
    return { truncated: true, chars: text.length, text: text.slice(0, budget) }
  } catch {
    return undefined
  }
}

/**
 * 补品牌前缀（已有则不重复加）。
 */
export function brand(text: string): string {
  return text.startsWith('[auto-review]') ? text : `${BRAND}${text}`
}

/**
 * v0.9.8（需求②）：把审查识别到的脚本/路径引用压成审计字段；只留定位与 kind，同路径只留第一条。
 */
export function scriptAuditOf(decision: any): Record<string, unknown> {
  const refs: any[] = Array.isArray(decision?.scriptRefs) ? decision.scriptRefs : []
  if (refs.length === 0) return {}
  const seen = new Set<string>()
  const rows: Array<{ raw: string; absolute: string | null; kind: string | null }> = []
  for (const ref of refs) {
    if (ref === null || typeof ref !== 'object') continue
    const absolute = typeof ref.absolute === 'string' ? ref.absolute : ''
    const raw = typeof ref.raw === 'string' ? ref.raw : (typeof ref.path === 'string' ? ref.path : '')
    const key = absolute !== '' ? absolute : raw
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    rows.push({
      raw,
      absolute: absolute === '' ? null : absolute,
      kind: typeof ref.kind === 'string' ? ref.kind : null,
    })
    if (rows.length >= 20) break
  }
  return rows.length === 0 ? {} : { scriptRefs: rows }
}

/**
 * v0.9.43：审查对脚本的核验结果（所有 AI/缓存/账本路径统一落审计）。
 * 面板「脚本核验」分区据此显示审查看到了哪些脚本正文、哪些走了档案、哪些读不到。
 */
export function scriptVerificationOf(decision: any): Record<string, unknown> {
  const cap = (rows: any[], maxRows = 20, maxChars = 300): Record<string, unknown>[] => rows.slice(0, maxRows).map((row) => {
    const out: Record<string, unknown> = {}
    if (row === null || typeof row !== 'object') return out
    for (const [key, value] of Object.entries(row)) {
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        out[key] = typeof value === 'string' && value.length > maxChars ? `${value.slice(0, maxChars)}…` : value
      }
    }
    return out
  })
  const meta: Record<string, unknown> = {}
  if (Array.isArray(decision?.scriptsReviewed) && decision.scriptsReviewed.length > 0) {
    meta.scripts = cap(decision.scriptsReviewed)
  }
  if (Array.isArray(decision?.trustedScripts) && decision.trustedScripts.length > 0) {
    meta.trustedScripts = cap(decision.trustedScripts)
  }
  if (Array.isArray(decision?.unresolvedScripts) && decision.unresolvedScripts.length > 0) {
    meta.unresolvedScripts = cap(decision.unresolvedScripts)
  }
  // v0.9.44：长脚本只读分析报告（purpose/mechanism/risks）、失败原因与放宽预算随审计落盘。
  if (Array.isArray(decision?.scriptAnalyses) && decision.scriptAnalyses.length > 0) {
    meta.scriptAnalyses = decision.scriptAnalyses.slice(0, 10).map((row: any) => {
      if (row === null || typeof row !== 'object') return {}
      const detail = row.analysis !== null && typeof row.analysis === 'object' ? row.analysis : {}
      const text = (value: unknown, max: number): string => (typeof value === 'string' ? (value.length > max ? `${value.slice(0, max)}…` : value) : '')
      const risks = Array.isArray(detail.risks)
        ? detail.risks.filter((item: unknown) => typeof item === 'string' && item !== '').slice(0, 8).map((item: string) => text(item, 300))
        : []
      return {
        path: text(row.path, 400),
        sha256: text(row.sha256, 80),
        size: Number.isFinite(row.size) ? row.size : 0,
        reused: row.reused === true,
        analyzedAt: text(row.analyzedAt, 40),
        expiresAt: text(row.expiresAt, 40),
        analysis: {
          purpose: text(detail.purpose, 600),
          mechanism: text(detail.mechanism, 2500),
          summary: text(detail.summary, 500),
          risks,
          ...(typeof detail.model === 'string' && detail.model !== '' ? { model: text(detail.model, 120) } : {}),
        },
      }
    })
  }
  if (Array.isArray(decision?.scriptAnalysisFailures) && decision.scriptAnalysisFailures.length > 0) {
    meta.scriptAnalysisFailures = decision.scriptAnalysisFailures.slice(0, 10).map((row: any) => {
      if (row === null || typeof row !== 'object') return {}
      const text = (value: unknown, max: number): string => (typeof value === 'string' ? (value.length > max ? `${value.slice(0, max)}…` : value) : '')
      return {
        path: text(row.path, 400),
        sha256: text(row.sha256, 80),
        error: text(row.error, 300),
      }
    })
  }
  if (Number.isFinite(decision?.scriptAnalysisBudgetMs) && decision.scriptAnalysisBudgetMs > 0) {
    meta.scriptAnalysisBudgetMs = Math.trunc(decision.scriptAnalysisBudgetMs)
  }
  return meta
}

/** createAuditRecorder 的依赖（与旧形状一致）。 */
export interface AuditRecorderDeps {
  ctx: any
  config: any
  logger: { warn?: (...args: any[]) => void; debug?: (...args: any[]) => void }
  log: { record: (entry: Record<string, any>) => Promise<void> | any }
  promptHash: string
  modeOf: (session: any) => string | null
  modeSourceOf: (session: any) => 'session' | 'sandbox' | 'global' | null
  resolveSandboxMode: (session: any) => string | null
}

/**
 * 创建审计记录器；同一 apply 实例内共享闭包状态（promptHash、模式记录、沙箱档位解析）。
 */
export function createAuditRecorder({
  ctx, config, logger, log, promptHash, modeOf, modeSourceOf, resolveSandboxMode,
}: AuditRecorderDeps): { audit: (exec: any, session: any, entry: Record<string, any>) => void } {
  /**
   * 审计落盘：字段见方案 §15.4。任何异常都不影响判定（审计失败只 warn）。
   */
  function audit(exec: any, session: any, entry: Record<string, any>): void {
    try {
      const record: Record<string, unknown> = {
        sid: session?.id,
        scope: isSubagentSession(session) ? 'subagent' : 'main',
        tool: typeof exec?.name === 'string' ? exec.name : undefined,
        // v0.9.8（需求①）：插件本次判定用的生效模式（会话级推导后的最终值），与 sandboxMode 并列看。
        mode: modeOf(session),
        argsSha: hashArgs(exec?.arguments, config.hashBudgetBytes),
        // v0.8.0（面板 M2）：64 位完整参数哈希——信任规则的唯一可依赖键（argsSha 会被预算截断）。
        argsShaFull: hashArgsFull(exec?.arguments),
        // v0.8.0（面板 approve 优先级）：脚本路径的结构化提取结果，不受 argsMaxChars 截断影响。
        scriptPaths: (() => {
          if (typeof exec?.name !== 'string' || !SHELL_TOOL_NAMES.has(exec.name)) return undefined
          try {
            // 第 4 参传 undefined = 旧 lib/audit-record.js 的三参调用形态（scriptRefs.executeOnly 走默认 true）。
            const refs = findScriptRefs(exec.arguments, workspaceRootOf(ctx, session), 5, undefined)
            const paths = [...new Set(
              (Array.isArray(refs) ? refs : [])
                .map((ref: any) => ref?.absolute)
                .filter((candidate: unknown) => typeof candidate === 'string' && candidate !== ''),
            )]
            return paths.length === 0 ? undefined : paths
          } catch {
            return undefined
          }
        })(),
        // 「这次到底调了什么」的可读摘要（命令行 / 路径 / 关键词）；0 表示只留哈希
        args: describeCall(exec?.name, exec?.arguments, config.logArgsMaxChars),
        // v0.9.20（需求③，用户 2026-12-22）：原始参数完整落盘（默认不截断），复查时能看到未省略的写法。
        argsRaw: rawArgsOf(exec?.arguments, config.auditArgsMaxChars),
        promptHash,
        // 2026-12-16 权限对齐：每一行审计都带 sandboxMode（缺省 null = 宿主无 sandboxPolicy 服务/功能已关闭）。
        // 放在 entry 展开之前：任何调用点都能用 entry.sandboxMode 显式覆盖（目前没有这种用法）。
        sandboxMode: resolveSandboxMode(session),
        // 2026-12-17 模式对齐：本行 mode 的来源（session=会话覆盖 / sandbox=跟随沙箱档位 /
        // global=全局配置；会话尚未推导过时为 null）。字段恒定存在，便于下游统计。
        modeSource: modeSourceOf(session),
        ...entry,
      }
      // 送审上下文（v0.2.5，v0.2 方案 §9.1）：默认落盘，便于事后确认「审查到底看到了什么」；
      // 关闭或设 0 时不写。超长时按字段结构化收缩（而不是字符串尾巴切掉），
      // 始终保持合法 JSON 与 <tool-call-data> 包裹；不再写 contextChars，只保留
      // contextOriginalChars 与 contextTruncated，极小上限放不下合法 JSON 时连 context 也省略。
      const rawContext = record.context
      const rawPayload = record.contextPayload
      delete record.contextPayload
      const contextLimit = Number(config.auditContextMaxChars)
      const contextEnabled = config.auditContext === true
        && Number.isFinite(contextLimit) && contextLimit > 0
      let contextWritten = false
      if (contextEnabled) {
        let source: any = null
        if (rawPayload !== undefined && rawPayload !== null && typeof rawPayload === 'object') {
          source = rawPayload
        } else if (typeof rawContext === 'string' && rawContext !== '') {
          const parsed = parseAuditContext(rawContext)
          source = parsed
        }
        if (source !== null) {
          if (typeof rawContext === 'string' && rawContext !== '') record.contextOriginalChars = rawContext.length
          const serialized = serializeAuditContext(source, contextLimit)
          if (serialized.truncated) record.contextTruncated = true
          if (serialized.text !== undefined) {
            record.context = serialized.text
            contextWritten = true
          } else {
            delete record.context
          }
        } else if (typeof rawContext === 'string' && rawContext !== '') {
          // 非 <tool-call-data> 包裹的历史形态：只能退回字符串截断。
          if (rawContext.length > contextLimit) {
            record.contextTruncated = true
            record.context = rawContext.slice(0, contextLimit)
          } else {
            record.context = rawContext
          }
          contextWritten = true
        }
      }
      if (!contextWritten) delete record.context
      // log.record 自身已兜底写失败，这里再挂一层 catch，避免 logger 内部抛错变成未处理拒绝。
      const written = log.record(record)
      if (written && typeof written.catch === 'function') {
        written.catch((error: unknown) => logger.warn?.('写审计日志失败', error))
      }
    } catch (error) {
      logger.warn?.('写审计日志失败', error)
    }
  }

  return { audit }
}
