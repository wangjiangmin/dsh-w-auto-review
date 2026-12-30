/**
 * src/rules/shell-lex.ts —— shell 词法事实层：命令头、引号字面量、分段扫描与不确定度上报
 *
 * scanShell 是「只读白名单 / 危险模式 / 删除改写」三条链共用的事实层：只报事实（段、分隔符、重定向、命令替换、heredoc、括号是否闭合），本身不做任何放行判定。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import { heredocIsExecutable, heredocOperatorOf } from "./shell-readonly.js"

export function headWordOf(args) {
  const raw = typeof args?.command === 'string' ? args.command
    : typeof args?.code === 'string' ? args.code
      : typeof args?.script === 'string' ? args.script
        : ''
  const first = raw.trim().split(/[\s;|&]+/u)[0] ?? ''
  return first.replace(/^.*[\\/]/u, '').replace(/\.exe$/iu, '').toLowerCase()
}

/** 把文本里的引号字面量（含转义）替换为空串。 */

export function stripQuotedLiterals(text) {
  return text
    .replace(/"(?:\\.|[^"\\])*"/gu, '""')
    .replace(/'(?:\\.|[^'\\])*'/gu, "''")
}

/** 对参数的每个字符串值分别剔掉引号字面量（只在 JSON 序列化前做，避免误伤键名与转义）。 */

export function stripLiteralsOf(args) {
  const out = {}
  for (const [key, value] of Object.entries(args ?? {})) {
    out[key] = typeof value === 'string' ? stripQuotedLiterals(value) : value
  }
  return out
}

export function shellCommandOf(args) {
  if (typeof args?.command === 'string') return args.command
  if (typeof args?.script === 'string') return args.script
  return ''
}

/** 只读命令头（按段校验；仅列不会改文件、不会执行任意程序的只读工具）。 */

export const SEGMENT_BREAKS = new Set(['|', '&', ';', '\n'])

/** heredoc 正文会被当作代码执行的解释器头（`bash <<EOF` / `sh -s <<EOF` / `cat <<EOF | bash`）。 */

export const HEREDOC_INTERPRETER_HEADS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'busybox',
  // v0.9.9：`python - <<'EOF' … EOF` 是把 heredoc 当脚本入口的常见写法，正文同样是代码。
  'python', 'python3', 'py', 'node', 'nodejs', 'bun', 'deno', 'ruby', 'perl', 'php', 'lua',
  'pwsh', 'powershell',
])

/**
 * 引号 / 命令替换 / heredoc 感知的 shell 扫描（v0.7.2 FIX-B1/B2）：
 * - 只按引号外的 `|| && ; | &` 与换行切段——引号内的 `\|`、`&&` 都是字面量；
 * - 记录引号外的重定向与命令替换（`$()`、反引号）：readonly 判定要据此否决；
 * - heredoc 正文单独跳过、不参与段切分；正文是否执行由解释器头判定。
 * @param {string} command
 * @returns {{segments: string[], hasRedirect: boolean, hasSubstitution: boolean, heredocBodies: string[]}}
 */
export function scanShell(command) {
  const text = String(command ?? '')
  const segments = []
  /** @type {string[]} v0.9.42：段间分隔符（`&&` / `||` 合并记录），供逐段判定判断管道与逻辑组合。 */
  const separators = []
  /** @type {string[]} v0.9.9：可执行 heredoc 的正文（`python - <<EOF … EOF`），供只读判定读代码体。 */
  const heredocBodies = []
  let current = ''
  let quote = null
  let hasRedirect = false
  let hasSubstitution = false
  let hasProcessSubstitution = false
  let hasGrouping = false
  const flush = () => {
    const value = current.trim()
    if (value !== '') segments.push(value)
    current = ''
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      current += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      current += ch
      if (ch === '\\') {
        if (i + 1 < text.length) { current += text[i + 1]; i += 1 }
        continue
      }
      if (ch === '"') { quote = null; continue }
      if (ch === '`') hasSubstitution = true
      if (ch === '$' && text[i + 1] === '(') hasSubstitution = true
      continue
    }
    if (ch === '\\') {
      if (i + 1 < text.length) { current += ch + text[i + 1]; i += 1 }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    if (ch === '`') {
      hasSubstitution = true
      let j = i + 1
      while (j < text.length && text[j] !== '`') { if (text[j] === '\\') j += 1; j += 1 }
      current += '`…`'
      i = j
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      hasSubstitution = true
      let depth = 0
      let j = i + 1
      for (; j < text.length; j += 1) {
        if (text[j] === '(') depth += 1
        else if (text[j] === ')') { depth -= 1; if (depth === 0) break }
      }
      current += '$(…)'
      i = j
      continue
    }
    if (ch === '$' && text[i + 1] === '{') {
      let depth = 1
      let j = i + 2
      for (; j < text.length; j += 1) {
        if (text[j] === '{') depth += 1
        else if (text[j] === '}') { depth -= 1; if (depth === 0) break }
      }
      current += '${…}'
      i = j
      continue
    }
    if ((ch === '<' || ch === '>') && text[i + 1] === '(') {
      hasProcessSubstitution = true
      hasSubstitution = true
      let depth = 0
      let j = i + 1
      for (; j < text.length; j += 1) {
        if (text[j] === '(') depth += 1
        else if (text[j] === ')') { depth -= 1; if (depth === 0) break }
      }
      current += `${ch}(…)`
      i = j
      continue
    }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const operator = heredocOperatorOf(text.slice(i))
      if (operator !== undefined) {
        const lineEnd = text.indexOf('\n', i)
        const lineText = lineEnd === -1 ? current + text.slice(i) : current + text.slice(i, lineEnd)
        const executable = heredocIsExecutable(lineText)
        current += operator.raw + (executable ? ' <heredoc-exec>' : ' <heredoc-data>')
        if (lineEnd === -1) break
        // 跳过正文（含定界符行），正文不参与段切分。
        /** @type {string[]} 可执行 heredoc 的正文，交给只读判定读代码体（v0.9.9）。 */
        const bodyLines = []
        let cursor = lineEnd + 1
        while (cursor <= text.length) {
          const next = text.indexOf('\n', cursor)
          const line = next === -1 ? text.slice(cursor) : text.slice(cursor, next)
          const probe = operator.stripTabs ? line.replace(/^[ \t]*/u, '') : line
          if (probe === operator.delimiter) { cursor = next === -1 ? text.length : next + 1; break }
          bodyLines.push(line)
          if (next === -1) { cursor = text.length; break }
          cursor = next + 1
        }
        if (executable) heredocBodies.push(bodyLines.join('\n'))
        i = cursor - 1
        continue
      }
    }
    if (ch === '>') { hasRedirect = true; current += ch; continue }
    if (ch === '(' || ch === ')') {
      hasGrouping = true
      current += ch
      continue
    }
    if (ch === '{' || ch === '}') {
      // 花括号只有在作为独立词（前后是空白或 shell 分隔符）时才是分组语法；
      // `find -exec rm {} \;` 里的 `{}` 是 find 的占位符参数，不是分组。
      const prev = i > 0 ? text[i - 1] : ''
      const next = i + 1 < text.length ? text[i + 1] : ''
      const boundary = (value) => value === '' || /[\s;|&()]/u.test(value)
      if (boundary(prev) && boundary(next)) hasGrouping = true
      current += ch
      continue
    }
    if (SEGMENT_BREAKS.has(ch)) {
      let separator = ch
      if ((ch === '&' || ch === '|') && text[i + 1] === ch) {
        separator = ch + ch
        i += 1
      }
      separators.push(separator)
      flush()
      continue
    }
    current += ch
  }
  flush()
  return {
    segments,
    separators,
    hasRedirect,
    hasSubstitution,
    hasProcessSubstitution,
    hasGrouping,
    unbalanced: quote !== null,
    heredocBodies,
  }
}

/**
 * shell 语法是否超出静态解析能力（v0.9.44）。
 *
 * 规则层只看得起「直接命令 + 管段 + 简单逻辑连接」。下面这些写法无法可靠判断内部行为：
 * 进程替换、分组/控制结构括号、shell -c/-Command 内联代码、eval/source/exec、命令替换、
 * 未闭合引号。默认模式应 ask，交给用户确认；无人值守模式由编排层交给 AI 审查。
 *
 * @param {string} command
 * @returns {string | undefined} 无法解析的原因；可解析时返回 undefined
 */
export function shellParseUncertainty(command) {
  const text = String(command ?? '').trim()
  if (text === '') return undefined
  const scan = scanShell(text)
  /** @type {string[]} */
  const reasons = []
  if (scan.unbalanced) reasons.push('引号未闭合')
  if (scan.hasProcessSubstitution) reasons.push('进程替换 <(...)/>(...)')
  else if (scan.hasSubstitution) reasons.push('命令替换 $(...)/反引号')
  if (scan.hasGrouping) reasons.push('分组或控制结构括号 ()/{}')
  if (/\b(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell)(?:\.exe)?\s+(?:-[A-Za-z]*c[A-Za-z]*\b|--command\b|-Command\b)/iu.test(text)) {
    reasons.push('shell -c/-Command 内联代码')
  }
  for (const segment of scan.segments) {
    if (/^(?:if|then|elif|else|fi|for|foreach|while|until|do|done|case|esac|select|function|switch|try|catch|finally)(?:\s|$)/iu.test(segment.trim())) {
      reasons.push('控制流语句（if/for/while/case 等）')
      break
    }
    if (/^(?:eval|source|exec|\.)(?:\s|$)/u.test(segment.trim())) {
      reasons.push('eval/source/exec/. 动态执行')
      break
    }
  }
  return reasons.length === 0 ? undefined : reasons.join('、')
}

/** 把命令按段拆开（|| && ; | & 以及换行），用来逐段校验命令头。 */

export function shellSegments(command) {
  return scanShell(command).segments
}

/**
 * 纯赋值 token（`VAR=value`、`$VAR=value`、`$env:VAR=value`）：不是命令名，判定时跳过。
 * PowerShell 常把环境变量前置写成 `$env:PYTHONIOENCODING='utf-8'; …`。
 */
export const ASSIGNMENT_TOKEN = /^(?:[A-Za-z_][A-Za-z0-9_]*|\$[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)?)\s*=/u

/**
 * 取一段命令的头 token（跳过赋值前缀、调用运算符与常见包装命令）。
 * `wrappers` 可选：旧 lib/rules.js:2897 就有一处 `headOf(segment)` 的单参调用（自保护阶段），
 * 内部一律用 `wrappers?.has(...)`，缺省时不解包。
 */
export function headOf(segment: string, wrappers?: Set<string>): string {
  const tokens = segment.split(/\s+/u).filter((token) => token !== '')
  let index = 0
  while (index < tokens.length && ASSIGNMENT_TOKEN.test(tokens[index])) index += 1
  // PowerShell 的 `&` 调用运算符与 `.` 点号调用都只是调用前缀，不是命令名本身。
  while (index < tokens.length && (tokens[index] === '&' || tokens[index] === '.')) index += 1
  const head = (tokens[index] ?? '').replace(/^["']+/u, '').replace(/["']+$/u, '')
  const bare = head.replace(/^.*[\\/]/u, '').replace(/\.(exe|cmd|bat)$/iu, '').toLowerCase()
  if (wrappers?.has(bare) === true) return headOf(tokens.slice(index + 1).join(' '), wrappers)
  return bare
}

/** 逐段模式可识别的简单分隔符。 */

/**
 * 按引号与反斜杠规则切出单段 shell 的 token（去掉外层引号）。
 * @param {string} segment
 * @returns {string[]}
 */
export function shellWords(segment) {
  const tokens = []
  const text = String(segment ?? '')
  let current = ''
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") { quote = null; continue }
      current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\') {
        if (i + 1 < text.length) { current += text[i + 1]; i += 1 }
        continue
      }
      if (ch === '"') { quote = null; continue }
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '\\') {
      if (i + 1 < text.length) { current += text[i + 1]; i += 1 }
      continue
    }
    if (/\s/u.test(ch)) {
      if (current !== '') { tokens.push(current); current = '' }
      continue
    }
    current += ch
  }
  if (current !== '') tokens.push(current)
  return tokens
}

/**
 * 取命令 token 的文件名基名并去掉 Windows 可执行后缀。
 * @param {string|undefined} token
 * @returns {string}
 */
export function commandBase(token) {
  return String(token ?? '').replace(/^.*[\\/]/u, '').replace(/\.(?:exe|cmd|bat)$/iu, '').toLowerCase()
}

/**
 * 去掉 heredoc 正文：`cat > f <<'EOF' … EOF` 中间的内容是数据，不会被执行。
 * 只替换正文，保留定界符以维持可读性（危险模式本就不匹配定界符）。
 * @param {string} command
 * @returns {string}
 */
export function stripHeredocBodies(command) {
  const lines = String(command ?? '').split('\n')
  let out = ''
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    out += `${line}\n`
    const match = /<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*/u.exec(line)
    if (match === null) continue
    const operator = heredocOperatorOf(line.slice(match.index))
    if (operator === undefined) continue
    const executable = heredocIsExecutable(line)
    let end = index + 1
    let body = ''
    for (; end < lines.length; end += 1) {
      const bodyLine = lines[end]
      const probe = operator.stripTabs ? bodyLine.replace(/^[ \t]*/u, '') : bodyLine
      if (probe === operator.delimiter) break
      // 数据 heredoc：正文当数据丢弃；解释器 heredoc：正文保留（会被执行）。
      if (executable) body += `${bodyLine}\n`
    }
    if (end < lines.length) {
      if (executable) out += body
      out += `${lines[end]}\n`
      index = end
    } else {
      index = lines.length
    }
  }
  return out
}

export function lightShellTokens(command) {
  const tokens = []
  const re = /"([^"]*)"|'([^']*)'|([^\s;&|]+)/g
  let match
  while ((match = re.exec(String(command ?? ''))) !== null) {
    const token = match[1] ?? match[2] ?? match[3]
    if (token !== undefined && token !== '') tokens.push(token)
  }
  return tokens
}

/**
 * 命令串里是否含「拼接/重定向/命令替换」——可信脚本白名单只允许**单条**命令（安全评审 2026-12-08 修正）。
 * 单引号内是字面量，不参与判定；双引号内的 \`$(\` 仍会执行，所以仍算危险。
 */
export function hasShellChaining(text) {
  // PowerShell 的 `& "exe" "script"` 是调用运算符，不是命令分隔符：只剥掉行首那个。
  const s = String(text).replace(/^\s*&\s+/u, '')
  let single = false
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === "'") {
      single = !single
      continue
    }
    if (single) continue
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '`' || ch === '<' || ch === '>') return true
    if (ch === '$' && s[i + 1] === '(') return true
  }
  return false
}

/** 「可信解释器 + 可信脚本 + 无内联代码 + 单条命令」→ 返回解析后的脚本路径；否则 undefined。 */

export function shellTextOf(args) {
  for (const key of ['command', 'script', 'input', 'cmd']) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}
