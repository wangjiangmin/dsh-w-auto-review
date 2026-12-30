/**
 * src/rules/shell-segmented.ts —— v0.9.42 逐段判定 classifySegmentedShell
 *
 * 只拆 `;` / 换行 / `&&` / `||` 连接的简单命令段；管道、重定向、命令替换、heredoc 与上下文切换仍由整条判定处理。递归经 `_segmentEvaluation` 防重入。短路语义是行为契约：任一段拒绝→整条拒绝，任一段需授权→整条整体授权，任一段需审查→整条交审并合并越界与敏感标记。每段的复核经 classify-registry.js 回 CALL rules/index.js 的 classify——静态直接 import 会形成 index↔segmented 的模块环（ESM 下取到未初始化绑定），注册表让这条边在运行时才闭合且保持同步语义。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import path from "node:path"
import { classifySegment } from "./classify-registry.js"
import { splitRemoteShell } from "../review/remote-shell.js"
import { SHELL_TOOLS } from "./basics.js"
import { compileUserPatterns, toolMatchesWhitelist, toolRuleOf } from "./match.js"
import { executableScanText } from "./payload.js"
import { ASSIGNMENT_TOKEN, headOf, scanShell } from "./shell-lex.js"
import { SEGMENT_CONTROL_HEADS, SEGMENT_SIMPLE_SEPARATORS, SEGMENT_WRAPPERS } from "./shell-readonly.js"

/**
 * 把顶层简单分段命令拆成段（逐段审批 v0.9.42）。
 *
 * 只接受 `;` / 换行 / `&&` / `||` 连接的多段简单命令；管道、重定向、命令替换、
 * heredoc、括号、变量赋值、控制流与 `cd` 等一律返回 undefined，继续走整条判定。
 * @param {string} text
 * @returns {string[]|undefined}
 */
export function segmentedShellOf(text) {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  if (/[<>$`(){}#]/u.test(text)) return undefined
  const scan = scanShell(text)
  if (scan.hasRedirect || scan.hasSubstitution || scan.heredocBodies.length > 0) return undefined
  if (scan.segments.length < 2) return undefined
  if (!scan.separators.every((separator) => SEGMENT_SIMPLE_SEPARATORS.has(separator))) return undefined
  for (const segment of scan.segments) {
    const trimmed = segment.trim()
    if (trimmed === '' || ASSIGNMENT_TOKEN.test(trimmed)) return undefined
    if (/^\.(?:\s|$)/u.test(trimmed)) return undefined
    const head = headOf(segment, SEGMENT_WRAPPERS)
    if (head === '' || SEGMENT_CONTROL_HEADS.has(head)) return undefined
  }
  return scan.segments
}

/**
 * 逐段递归判定时替换 shell 文本参数，避免原整条命令里的敏感路径干扰单段结论。
 * @param {any} args
 * @param {string} segment
 * @returns {Record<string, any>}
 */
export function argsWithShellText(args, segment) {
  const next = args !== null && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {}
  let replaced = false
  for (const key of ['command', 'script', 'input', 'cmd']) {
    if (typeof next[key] !== 'string' || next[key].trim() === '') continue
    if (!replaced) {
      next[key] = segment
      replaced = true
    } else {
      delete next[key]
    }
  }
  if (!replaced) next.command = segment
  return next
}

/**
 * 摘要一段命令用于拒绝/授权理由。
 * @param {string} text
 * @returns {string}
 */
export function clipSegment(text) {
  const value = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return value.length > 80 ? `${value.slice(0, 77)}...` : value
}

/**
 * 给逐段失败的段生成可执行替代建议。
 * @param {any} decision
 * @returns {string}
 */
export function segmentFixSuggestion(decision) {
  const id = String(decision?.rule?.id ?? '')
  if (id === 'trash:require-recycle') return '删除请改用 wjm_delete 工具（进入回收站）'
  if (id === 'blacklist:sensitive-path') return '删除该段，或改为不涉及敏感路径的写法'
  if (id.startsWith('self-protect:')) return '删除该段，或在面板打开开发模式后重试'
  return '修改或删除该段后重试'
}

/**
 * 逐段判定（v0.9.42）：顶层用 `;` / 换行 / `&&` / `||` 连接的简单命令逐段套用同一套规则。
 *
 * 任一段拒绝则整条命令不执行；任一段需要授权则整条命令整体授权；任一段需 AI 审查则整条交审
 * 并合并越界路径与敏感标记；全部放行才整体放行。管道、重定向、命令替换、heredoc 与上下文切换
 * 仍由原整条判定处理，递归调用通过 `_segmentEvaluation` 避免再次拆分。
 * @param {any} ctx
 * @returns {any}
 */
export function classifySegmentedShell(ctx) {
  if (ctx.options?._segmentEvaluation === true) return undefined
  const { name, args, config, options } = ctx
  if (typeof name !== 'string' || !SHELL_TOOLS.has(name)) return undefined
  if (config?.scanMode === 'all-text') return undefined
  if (toolRuleOf(config, name) === 'ai') return undefined
  if (toolMatchesWhitelist(name, config?.trustedTools)) return undefined
  const shellText = ctx.shellText
  if (typeof shellText !== 'string' || shellText.trim() === '') return undefined
  const segments = segmentedShellOf(shellText)
  if (segments === undefined) return undefined
  // 用户自定义危险模式先按整条命令匹配，防止跨段组合绕过。
  const scanned = executableScanText(name, args, config)
  const wholeText = config?.remoteShellAware !== false ? splitRemoteShell(scanned).localText : scanned
  for (const { source, re } of compileUserPatterns(config)) {
    if (re.test(wholeText)) {
      return {
        kind: 'deny',
        reason: `命中用户自定义危险模式「${source}」（config.dangerousPatterns），规则层直接拒绝`,
        rule: { id: 'blacklist:user', label: `用户自定义危险模式「${source}」`, match: source },
      }
    }
  }
  const decisions = segments.map((segment, index) => ({
    index,
    segment,
    decision: classifySegment(
      { name, arguments: argsWithShellText(args, segment) },
      config,
      { ...(options ?? {}), _segmentEvaluation: true },
    ),
  }))
  const denied = decisions.filter((entry) => entry.decision?.kind === 'deny')
  if (denied.length > 0) {
    const detail = denied.map((entry) => {
      const label = entry.decision.rule?.label ? `（${entry.decision.rule.label}）` : ''
      return `第 ${entry.index + 1} 段「${clipSegment(entry.segment)}」${label}：${entry.decision.reason ?? '规则拒绝'}\n  建议：${segmentFixSuggestion(entry.decision)}`
    }).join('\n')
    const singleRule = denied.length === 1 ? denied[0].decision.rule : undefined
    return {
      kind: 'deny',
      reason: `逐段校验未通过，整条命令不会执行：\n${detail}`,
      rule: singleRule ?? { id: 'segmented-shell:denied', label: '逐段校验未通过', match: clipSegment(shellText) },
    }
  }
  const asked = decisions.filter((entry) => entry.decision?.kind === 'ask')
  if (asked.length > 0) {
    const detail = asked.map((entry) => `第 ${entry.index + 1} 段「${clipSegment(entry.segment)}」：${entry.decision.reason ?? '需要授权'}`).join('\n')
    return {
      kind: 'ask',
      reason: `逐段校验中以下段需要授权，整条命令将整体执行：\n${detail}`,
      rule: asked[0].decision.rule ?? { id: 'segmented-shell:ask', label: '逐段校验需要授权', match: clipSegment(shellText) },
    }
  }
  const reviews = decisions.filter((entry) => entry.decision?.kind === 'review')
  if (reviews.length > 0) {
    const outside = [...new Set(decisions.flatMap((entry) => (Array.isArray(entry.decision?.outside) ? entry.decision.outside : [])))]
    const sensitive = reviews.some((entry) => entry.decision?.sensitive === true)
    const labels = reviews.map((entry) => `第 ${entry.index + 1} 段`).join('、')
    return {
      kind: 'review',
      ...(outside.length > 0 ? { outside } : {}),
      ...(sensitive ? { sensitive: true } : {}),
      reason: `逐段校验后以下段仍需 AI 审查（${labels}）`,
    }
  }
  return {
    kind: 'allow',
    rule: {
      id: 'whitelist:segmented-shell',
      label: `逐段校验通过（${decisions.length} 段）`,
      match: clipSegment(shellText),
    },
  }
}
