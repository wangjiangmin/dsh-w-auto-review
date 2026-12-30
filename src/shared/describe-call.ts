/**
 * src/shared/describe-call.ts —— 审计摘要与凭证脱敏（迁移自旧 lib/rules.js:3710-3795）。
 *
 * 归属说明（与 docs/reference/module-map.md 的 rules/ 行有意不同，已上报 captain）：
 * 这两个函数在旧项目里住在 rules.js，但它们的消费方是**审计层**（audit-record.js）与
 * Web 面板 DTO——都不是规则语义：`describeCall` 只做「这次调了什么」的可读摘要，
 * `redactSecrets` 只做凭证打码。放在 rules 下会让 audit 反向 import rules（违反基线依赖方向
 * `shared ← config ← state/audit/ledger ← rules/ast ← review ← host`），
 * 因此实现在此，`rules/match.ts`（t4）与 `webpanel/dto.ts`（t9）从这里 re-export，
 * 保持旧导出名，且全插件只有一份打码口径（旧注释本身就要求「防止两处打码口径漂移」）。
 */

import { collapseWhitespace } from './text.js'

/** shell 类工具：参数里的 command 才是要执行的命令（与旧 rules.js:3761 一致）。 */
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'powershell', 'shell', 'ops_bash', 'wsl_terminal'])

/**
 * 脱敏：`token=xxx`、`Authorization: Bearer xxx`、`--password xxx` 之类。
 *
 * 0.8.0 起导出给 Web 面板 DTO / 导出复用（同一函数，防止两处打码口径漂移）。
 * 三条规则的顺序是刻意的：Bearer 必须先处理，否则「关键字=值」规则只会遮住 `Bearer`
 * 这个词、把令牌本身漏出来。
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gi, '$1***')
    .replace(/((?:token|password|passwd|secret|api[_-]?key|authorization)\s*[:=]\s*)(?!Bearer\b|\*\*\*)(\S+)/gi, '$1***')
    .replace(/(--(?:password|token|api-key)\s+)(\S+)/gi, '$1***')
}

/** 参数里是否带正文字段（写文件类工具）。 */
function hasBody(a: Record<string, any>): boolean {
  return typeof a.content === 'string' || typeof a.new_string === 'string' || typeof a.old_string === 'string'
}

/** 正文字段总字符数（写文件类工具的摘要只报长度，不落正文）。 */
function bodyLength(a: Record<string, any>): number {
  let n = 0
  for (const key of ['content', 'new_string', 'old_string']) {
    if (typeof a[key] === 'string') n += a[key].length
  }
  return n
}

/**
 * 审计日志用的「这次到底调了什么」摘要（方案 §15.4 的可读性补充）。
 *
 * 只做**摘要**，不落完整参数：shell 类取命令行、写类取路径与写入长度、
 * 搜索类取模式+路径、其余按 JSON 截断。明显的凭证字段做脱敏。
 *
 * @param name 工具名
 * @param args 工具参数
 * @param maxChars 上限，<=0 时返回空串（只留 argsSha）
 */
export function describeCall(name: unknown, args: unknown, maxChars: number = 240): string {
  const limit = Number.isFinite(Number(maxChars)) ? Number(maxChars) : 240
  if (limit <= 0) return ''

  const tool = typeof name === 'string' ? name : ''
  const a: Record<string, any> = args !== null && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, any>)
    : {}

  let text = ''
  if (SHELL_TOOLS.has(tool)) {
    if (typeof a.command === 'string' && a.command.trim() !== '') text = a.command
    else if (typeof a.script_path === 'string') text = `script: ${a.script_path}`
  } else if (typeof a.url === 'string' && a.url !== '') {
    text = `${tool === '' ? '' : ''}${a.url}`
  } else if (typeof a.path === 'string' && a.path !== '' && hasBody(a)) {
    text = `${a.path} (+${bodyLength(a)} chars)`
  } else if (typeof a.pattern === 'string') {
    text = `/${a.pattern}/${typeof a.path === 'string' && a.path !== '' ? ` @ ${a.path}` : ''}`
  } else if (typeof a.query === 'string') {
    text = a.query
  } else if (typeof a.path === 'string') {
    text = a.path
  } else if (typeof a.command === 'string') {
    text = a.command
  }

  if (text === '') {
    try {
      text = JSON.stringify(a) ?? ''
    } catch {
      text = '[unserializable]'
    }
  }
  text = collapseWhitespace(redactSecrets(text))
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}
