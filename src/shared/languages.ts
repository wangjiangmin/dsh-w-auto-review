/**
 * src/shared/languages.ts —— 工具名 → 解析语言 的**唯一**映射点（迁移自旧 lib/languages.js，0.6.0）。
 *
 * 背景（用户 2026-12-08 提问「ast 没有对 pwsh | cmd 的支持? 当前插件兼容的几种语言?」）：
 * 旧实现有两处口径不一致：
 *   · `lib/rules.js` 的 SHELL_TOOL_NAMES 正则里**有** `cmd`；
 *   · `lib/index.js` 的 POWERSHELL_TOOL_NAMES 里**没有** cmd，于是 `astLanguageOf()` 把
 *     cmd 命令当成 bash 去解析 —— tree-sitter-bash 解析 cmd 语法基本必然出错或误读，
 *     不但没有证据价值，还会因为"解析成功但结构不对"给出假的只读结论。
 *
 * 现在统一原则：**能解析就如实解析，不能解析就如实说"不支持"，绝不猜**。
 *
 * 无顶层副作用。`languageReport()` 来自 AST 引擎（`src/ast/engine.ts`）——那是本模块唯一的
 * 外部依赖，也只用于「这台机器上到底有没有对应 wasm」的事实核对。
 */

import { languageReport } from '../ast/engine.js'

/**
 * 工具名 → shell 语法。值 `null` 表示「认得是 shell，但没有可用语法」。
 */
export const TOOL_LANGUAGE: ReadonlyMap<string, string | null> = new Map([
  ['bash', 'bash'],
  ['sh', 'bash'],
  ['zsh', 'bash'],
  ['shell', 'bash'],
  ['exec', 'bash'],
  ['ops_bash', 'bash'],
  ['wsl_terminal', 'bash'],
  ['pwsh', 'powershell'],
  ['powershell', 'powershell'],
  ['cmd', null],
  ['cmd.exe', null],
])

/** 属于 shell、需要做 AST 判定的工具名（与 rules 的 SHELL_TOOLS 保持同一口径）。 */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(TOOL_LANGUAGE.keys())

/** 本插件当前**真正接入了规则**的语言（= 有 grammar + 有 RULES）。 */
export const RULE_LANGUAGES: string[] = ['bash', 'powershell', 'python', 'javascript', 'typescript']

/** 一次语言解析的结论。 */
export interface LanguageResolution {
  /** 解析语言；undefined 表示本次无法解析 */
  language: string | undefined
  /** 无法解析的原因（给人看，中文） */
  unsupported: string | undefined
  /** 结论来自哪里 */
  source: 'config' | 'tool' | 'default' | 'none'
}

/**
 * 解析一次工具调用该用哪种语法。
 * @param toolName 工具名（exec.name）
 * @param configured 配置项 `ast.language`：auto | bash | powershell
 */
export function resolveLanguage(toolName: string, configured?: string): LanguageResolution {
  if (configured === 'bash' || configured === 'powershell') {
    // 显式配置优先：用户明确指定就照做（但仍如实标记来源，便于审计看出是"人工强制"）。
    return { language: configured, unsupported: undefined, source: 'config' }
  }
  const name = typeof toolName === 'string' ? toolName.toLowerCase() : ''
  if (!TOOL_LANGUAGE.has(name)) {
    return { language: undefined, unsupported: `工具 ${toolName ?? '?'} 不属于 shell 类，无需 AST 解析`, source: 'none' }
  }
  const language = TOOL_LANGUAGE.get(name) ?? undefined
  if (language === undefined || language === null) {
    return {
      language: undefined,
      unsupported: `${toolName} 使用 cmd/batch 语法，tree-sitter 生态没有可用 grammar，本层跳过（不影响 AI 审查）`,
      source: 'tool',
    }
  }
  return { language, unsupported: undefined, source: 'tool' }
}

/**
 * 命令里显式切换了解释器（`cmd /c ...`、`powershell -Command ...`、`bash -c ...`）时，
 * 外层工具名给出的语法就不是实际执行内容的语法 —— 这是真实的"误读"来源。
 * 这里只**识别并上报**，不改变外层判定。
 * @returns 内层语法与说明
 */
export function nestedInterpreterOf(command: string, language: string): { language: string; hint: string } | undefined {
  if (typeof command !== 'string' || command === '') return undefined
  const head = command.trimStart().slice(0, 200).toLowerCase()
  const patterns: Array<[RegExp, string]> = [
    [/^cmd(?:\.exe)?\s+\/[ck]\b/u, 'cmd'],
    [/^(?:pwsh|powershell)(?:\.exe)?\s+/u, 'powershell'],
    [/^(?:bash|sh|zsh)\s+(?:-c|\S+\.sh)\b/u, 'bash'],
    [/^wsl(?:\.exe)?\s+(?:-d\s+\S+\s+)?--?\s+/u, 'linux'],
  ]
  for (const [pattern, inner] of patterns) {
    if (!pattern.test(head)) continue
    if (inner === 'cmd' && language !== 'cmd') {
      return { language: 'cmd', hint: '命令内部用 cmd /c 切换到了 batch 语法，外层语法无法覆盖内层内容' }
    }
    if (inner === 'powershell' && language !== 'powershell') {
      return { language: 'powershell', hint: '命令内部切换到 PowerShell，外层语法无法覆盖内层内容' }
    }
    if (inner === 'bash' && language !== 'bash') {
      return { language: 'bash', hint: '命令内部切换到 POSIX shell，外层语法无法覆盖内层内容' }
    }
    if (inner === 'linux') {
      return { language: 'linux', hint: '命令通过 wsl 在 Linux 发行版内执行，宿主侧语法看不到内层内容' }
    }
  }
  return undefined
}

/** 语言能力表的一行。 */
export interface LanguageCapability {
  language: string
  grammar: boolean
  rules: boolean
  note: string
}

/**
 * 语言能力表：区分「能解析」与「有规则」——这两件事此前被混为一谈。
 *
 * - bash / powershell：有 grammar 也有规则（本层能给结论）
 * - python / javascript / typescript：有 grammar、无规则（只出结构事实，判定交给 AI）
 * - cmd/batch、json、yaml：**没有 grammar**，如实标注，绝不假装解析
 */
export function languageCapabilities(): LanguageCapability[] {
  const report = languageReport()
  const available = new Set(report.available)
  return [
    { language: 'bash', grammar: available.has('bash'), rules: RULE_LANGUAGES.includes('bash'), note: 'shell 工具（bash/sh/zsh/ops_bash/wsl_terminal）按此判定' },
    { language: 'powershell', grammar: available.has('powershell'), rules: RULE_LANGUAGES.includes('powershell'), note: 'pwsh / powershell 工具按此判定' },
    { language: 'python', grammar: available.has('python'), rules: RULE_LANGUAGES.includes('python'), note: '有规则：删除根目录 / shell 执行 / 动态执行 / 写凭据路径' },
    { language: 'javascript', grammar: available.has('javascript'), rules: RULE_LANGUAGES.includes('javascript'), note: '有规则：删除根目录 / 子进程 / eval / 写凭据路径' },
    { language: 'typescript', grammar: available.has('typescript'), rules: RULE_LANGUAGES.includes('typescript'), note: '与 javascript 同一套规则' },
    { language: 'cmd/batch', grammar: false, rules: false, note: '无 tree-sitter grammar，本层跳过（不当 bash 解析）' },
    { language: 'json', grammar: false, rules: false, note: '无 grammar，本层跳过' },
    { language: 'yaml', grammar: false, rules: false, note: '无 grammar，本层跳过' },
  ]
}

/** 语言表的一行（面向人读）。 */
export interface LanguageRow {
  tool: string
  language: string
  supported: string
}

/**
 * 人类可读的语言能力表（`/auto-review ast`、doctor、文档都复用这一份，避免口径漂移）。
 */
export function languageTable(): LanguageRow[] {
  const report = languageReport()
  const available = new Set(report.available)
  const rows: LanguageRow[] = []
  for (const [tool, language] of TOOL_LANGUAGE) {
    if (language === null) {
      rows.push({ tool, language: 'cmd/batch', supported: '否（无 grammar）' })
      continue
    }
    rows.push({
      tool,
      language,
      supported: available.has(language) ? '是' : `否（缺少 tree-sitter-${language}.wasm）`,
    })
  }
  return rows
}
