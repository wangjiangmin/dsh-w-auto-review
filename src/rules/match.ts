/**
 * src/rules/match.ts —— 工具名匹配、逐工具审查方式与用户正则编译
 *
 * trustedTools 支持 `*` 结尾前缀匹配；toolRules 的精确键优先于通配键、通配取最长前缀（v0.9.20）。describeCall / redactSecrets 的实现按基线依赖方向住在 shared/describe-call.ts（消费方是审计层与 Web 面板），这里 re-export 保持旧导出名，全插件只有一份打码口径。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */

/**
 * 取脚本路径：`arguments.script_path ?? arguments.scriptPath`，只有 string 才算。
 * 供审查层补盲（方案 §7.1 的 scriptPreviewHead）；本函数只做取值，不读文件。
 * @param {ToolExec | null | undefined} exec
 * @returns {string | undefined}
 */
export function scriptPathOf(exec) {
  const args = exec?.arguments
  if (args === null || typeof args !== 'object') return undefined
  const value = /** @type {{script_path?: unknown, scriptPath?: unknown}} */ (args).script_path
    ?? /** @type {{script_path?: unknown, scriptPath?: unknown}} */ (args).scriptPath
  return typeof value === 'string' ? value : undefined
}

/**
 * 把 config.dangerousPatterns 规整成可用的正则列表：只接受 string 与 RegExp，
 * 非法条目（含写坏的正则源）整条跳过，绝不让它影响其他条目或抛到调用方。
 * @param {RulesConfig | null | undefined} config
 * @returns {Array<{source: string, re: RegExp}>}
 */
export function compileUserPatterns(config) {
  const raw = config?.dangerousPatterns
  if (!Array.isArray(raw)) return []
  /** @type {Array<{source: string, re: RegExp}>} */
  const compiled = []
  for (const entry of raw) {
    if (entry instanceof RegExp) {
      compiled.push({ source: entry.source, re: entry })
      continue
    }
    if (typeof entry !== 'string') continue
    const source = entry.trim()
    if (source === '') continue
    try {
      // 危险判定一律大小写不敏感：宁可多拦，不可漏拦。
      compiled.push({ source, re: new RegExp(source, 'i') })
    } catch {
      // 用户正则写坏 → 忽略该条并继续（方案 §6 / CONTRACT §4 的显式要求）。
      continue
    }
  }
  return compiled
}

/** 白名单放行的说明后缀（审计与 /auto-review log 里展示用）。 */

/**
 * 工具名是否命中白名单：精确匹配，或 `*` 结尾的前缀匹配（`mcp__ashareapi__*`）。
 *
 * @param {string} name 工具名
 * @param {readonly unknown[]} patterns 配置里的工具名（用户输入，按未知处理）
 * @returns {boolean}
 */
export function toolMatchesWhitelist(name, patterns) {
  if (!Array.isArray(patterns)) return false
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue
    const text = pattern.trim()
    if (text === '') continue
    if (text.endsWith('*')) {
      if (name.startsWith(text.slice(0, -1))) return true
    } else if (name === text) return true
  }
  return false
}

/**
 * 逐工具的审查方式（v0.9.20，用户 2026-12-22）：`allow` 直接放行、`rules` 走规则链（默认）、
 * `ai` 跳过规则层放行、直接送审查模型。精确键优先于通配键，通配取最长前缀。
 *
 * @param {any} config 生效配置
 * @param {string | undefined} name 工具名
 * @returns {'allow' | 'rules' | 'ai' | undefined}
 */
export function toolRuleOf(config, name) {
  if (typeof name !== 'string' || name === '') return undefined
  const rules = config?.toolRules
  if (rules === null || typeof rules !== 'object' || Array.isArray(rules)) return undefined
  const exact = rules[name]
  if (exact === 'allow' || exact === 'rules' || exact === 'ai') return exact
  /** @type {{ pattern: string, value: 'allow' | 'rules' | 'ai' } | undefined} */
  let best
  for (const [pattern, value] of Object.entries(rules)) {
    if (pattern === name) continue
    if (value !== 'allow' && value !== 'rules' && value !== 'ai') continue
    if (!pattern.endsWith('*')) continue
    if (!name.startsWith(pattern.slice(0, -1))) continue
    if (best === undefined || pattern.length > best.pattern.length) best = { pattern, value }
  }
  return best?.value
}
