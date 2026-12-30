/**
 * src/ast/analyze.ts —— AST L1 判定入口 analyze
 *
 * 输出契约：{ verdict: allow|deny|review|skip, ruleIds, message?, riskSummary?, readonly?, ms, engine:'ast' }。
 * 本层是**告警器**不是过滤器：无论结论如何都带出 facts。规则抛异常与超时都降级 review，绝不 fail-open（0.7.1 修）。
 * 嵌套命令（bash -c / ps -c）只在 depth<2 时递归，内层 deny/review 才并入并加「内层 <lang>：」前缀。
 */

import { DEFAULT_LANGUAGE, languageSupported, parse } from './engine.js'
import { commandNames, extract } from './structure.js'
import { RULES } from './rules/index.js'
import { isReadonlyBash, isReadonlyPowerShell } from './readonly.js'
import { baseName, effectiveCommands, nestedTargets } from './rules/predicates.js'

import type { AstRule, AstRuleDecision } from './rules/types.js'

/** analyze 的入参（与旧 JSDoc 同形状；maxScriptBytes 由 doctor 传入、本层刻意忽略）。 */
export interface AnalyzeOptions {
  language?: string
  workspaceRoot?: string
  timeoutMs?: number
  depth?: number
  maxScriptBytes?: number
}

/** 结论档位：skip = 语法不可用/空输入，交回上层按未判定处理。 */
export type AstVerdict = 'allow' | 'deny' | 'review' | 'skip'

/** 单条命中。 */
export interface AstFinding {
  id: string
  decision: AstRuleDecision
  message: string
}

/** analyze 的输出契约（见文件头）；skip 分支带 reason，其余带 ruleIds。 */
export interface AnalyzeVerdict {
  verdict: AstVerdict
  ruleIds?: string[]
  message?: string
  riskSummary?: string
  findings?: AstFinding[]
  facts?: Record<string, any>
  readonly?: boolean
  ms: number
  engine: 'ast'
  reason?: string
}

/**
 * @param {string} command
 * @param {{ language?: string, workspaceRoot?: string, timeoutMs?: number, depth?: number }} [options]
 */
export async function analyze(command: string, options: AnalyzeOptions = {}): Promise<AnalyzeVerdict> {
  const started = Date.now()
  const language = options.language ?? DEFAULT_LANGUAGE
  const workspaceRoot = options.workspaceRoot
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0
  const depth = Number.isFinite(options.depth) ? options.depth : 0
  if (command.trim() === '') {
    return { verdict: 'skip', reason: 'empty', findings: [], ms: Date.now() - started, engine: 'ast' }
  }
  if (!languageSupported(language)) {
    return { verdict: 'skip', reason: 'language-unavailable', findings: [], ms: Date.now() - started, engine: 'ast' }
  }
  const parsed = await parse(command, language)
  if (!parsed.ok) {
    return { verdict: 'skip', reason: parsed.reason, findings: [], ms: Date.now() - started, engine: 'ast' }
  }
  const info = extract(parsed.tree, language)
  const commands = effectiveCommands(info)
  const ctx = { ...info, commands, text: command, language, workspaceRoot }
  /** @type {Array<{ id: string, decision: string, message: string }>} */
  const hits = []
  const ruleErrors = []
  for (const rule of RULES) {
    if (rule.language !== language) continue
    try {
      if (rule.test(ctx) === true) hits.push({ id: rule.id, decision: rule.decision, message: rule.message })
    } catch (error) {
      // 规则异常不能静默当作「没命中」：降级为 review，把异常本身也当证据。
      ruleErrors.push(`${rule.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // 内层解释器：bash -c / sh -c / python -c / node -e / pwsh -Command 里的真实命令也要过规则。
  /** @type {Array<Record<string, unknown>>} */
  const nestedFacts = []
  if (depth < 2) {
    for (const target of nestedTargets(commands)) {
      // eslint-disable-next-line no-await-in-loop -- 至多 3 层，串行有界
      const sub = await analyze(target.code, { language: target.language, workspaceRoot, timeoutMs, depth: depth + 1 })
      nestedFacts.push({ language: target.language, verdict: sub.verdict, ruleIds: sub.ruleIds ?? [] })
      for (const finding of sub.findings ?? []) {
        if (finding.decision === 'deny' || finding.decision === 'review') {
          hits.push({ id: finding.id, decision: finding.decision, message: `内层 ${target.language}：${finding.message}` })
        }
      }
    }
  }
  // cmd /c 没有可用语法：明确交 AI，而不是当只读放行。
  const cmdNested = commands.some((c) => baseName(c.rawName ?? c.name) === 'cmd'
    && (c.rawArgs ?? []).some((arg) => /^\/[ck]$/iu.test(String(arg))))
  if (cmdNested) {
    hits.push({ id: 'ast.bash.nested-cmd', decision: 'review', message: 'cmd /c 内层命令无法用 AST 解析（cmd/batch 无语法），交 AI 审查' })
  }
  if (ruleErrors.length > 0) {
    hits.push({ id: 'ast.rule-error', decision: 'review', message: `AST 规则执行异常，降级送审：${ruleErrors.slice(0, 3).join('; ')}` })
  }
  const timedOut = timeoutMs > 0 && Date.now() - started > timeoutMs
  const facts = {
    language,
    parseError: info.hasError === true,
    commands: commands.map((c) => c.name).slice(0, 12),
    calls: info.calls.slice(0, 12).map((c) => c.name),
    modules: info.modules.slice(0, 8),
    sawWriteFile: info.sawWriteFile === true,
    heredocs: info.heredocs.length,
    dynamic: info.dynamic.slice(0, 6),
    redirects: info.redirects.slice(0, 6).map((r) => ({ op: r.op, to: r.destination, write: r.write })),
    ...(nestedFacts.length > 0 ? { nested: nestedFacts } : {}),
    ...(ruleErrors.length > 0 ? { ruleErrors: ruleErrors.slice(0, 3) } : {}),
  }
  const deny = hits.filter((h) => h.decision === 'deny')
  if (deny.length > 0) {
    return { verdict: 'deny', ruleIds: deny.map((h) => h.id), message: deny[0].message, findings: hits, facts, readonly: false, ms: Date.now() - started, engine: 'ast' }
  }
  if (timedOut) {
    hits.push({ id: 'ast.timeout', decision: 'review', message: `AST 分析超出时间预算（${timeoutMs}ms），本次结构化结论不可信，降级送审` })
    return {
      verdict: 'review',
      ruleIds: hits.filter((h) => h.decision === 'review').map((h) => h.id),
      riskSummary: `AST 分析超时（${timeoutMs}ms），降级交 AI`,
      findings: hits,
      facts,
      readonly: false,
      ms: Date.now() - started,
      engine: 'ast',
    }
  }
  const review = hits.filter((h) => h.decision === 'review')
  const clean = info.sawWriteFile !== true && info.dynamic.length === 0 && info.heredocs.length === 0 && info.hasError !== true
  const shell = language === 'bash' || language === 'powershell'
  // 只读放行不能盖过任何命中（review 也是「这层看到了东西」，必须交下一层看）
  const readonly = review.length === 0 && clean && shell
    && (language === 'powershell' ? isReadonlyPowerShell(info) : isReadonlyBash(info, workspaceRoot))
  if (readonly) {
    return { verdict: 'allow', ruleIds: [`ast.${language}.readonly`], findings: hits, facts, readonly: true, ms: Date.now() - started, engine: 'ast' }
  }
  const riskSummary = review.length > 0
    ? review.map((h) => `${h.id}: ${h.message}`).join('; ')
    : `包含写操作或非只读命令：${commandNames(info).slice(0, 6).join(', ') || '未知'}`
  return { verdict: 'review', ruleIds: review.map((h) => h.id), riskSummary, findings: hits, facts, readonly: false, ms: Date.now() - started, engine: 'ast' }
}
