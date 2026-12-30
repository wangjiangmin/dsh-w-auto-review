/**
 * src/rules/payload.ts —— 文本载荷类工具与「可执行面」扫描文本
 *
 * v0.7.2 D1 的核心口径：危险模式只扫可执行面——heredoc 正文、非 shell 工具的内联字符串、正文类工具（compress/decompress 与 scanExtraTextTools）都是**数据**，不参与危险匹配，否则写一份提到 `rm -rf /` 的文档会被永久拒绝。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import { safeJson } from "../shared/hashing.js"
import { DEFAULT_MNEMON_READ_TOOLS } from "../config/defaults.js"
import { LITERAL_ONLY_HEADS, SHELL_TOOLS } from "./basics.js"
import { GREP_HEADS, TEXT_PAYLOAD_TOOLS, stripGrepPatterns } from "./sensitive.js"
import { headWordOf, shellCommandOf, stripHeredocBodies, stripQuotedLiterals } from "./shell-lex.js"

/**
 * 纯文本载荷工具：正文是数据不是命令（v0.7.2 D1）。
 * 默认 compress/decompress，`scanExtraTextTools` 可追加。
 * @param {unknown} name
 * @param {any} config
 * @returns {boolean}
 */
export function isTextPayloadTool(name, config) {
  if (typeof name !== 'string' || name === '') return false
  if (TEXT_PAYLOAD_TOOLS.has(name)) return true
  return Array.isArray(config?.scanExtraTextTools) && config.scanExtraTextTools.includes(name)
}

/** 非 shell 解释器的内联代码：`node -e '…'` / `python -c "…"` 里是数据（代码字符串不按 shell 解释）。 */

export const NON_SHELL_INLINE_CODE =
  /\b(?:node|nodejs|deno|bun|python|python3|pypy|ruby|perl|php)\b[^\n]*?\s(?:-e|-c|--eval|--execute|--command)\s+(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/giu

/**
 * D1（v0.7.2）：危险模式只扫「可执行面」。
 *
 * - shell 类工具：扫 command/script 文本，但 heredoc 正文、`node -e`/`python -c` 的内联
 *   代码字符串、`echo "…"` 的字面量都按数据处理（`sh -c`/`pwsh -Command` 仍按命令扫）；
 * - 非 shell 工具（write.content、edit.new_string、agent_teams_update_task、todo_write、
 *   compress 正文……）：参数是数据，规则层不做硬拒，交给 AI 判断（返回空串）；
 * - `scanMode: 'all-text'` 恢复 v0.7.1 旧行为（扫全部参数 JSON）。
 *
 * @param {unknown} name
 * @param {unknown} args
 * @param {any} config
 * @returns {string} 用于危险模式匹配的文本（空串 = 不扫描）
 */
export function executableScanText(name, args, config) {
  if (config?.scanMode === 'all-text') return safeJson(args)
  if (typeof name !== 'string' || !SHELL_TOOLS.has(name)) return ''
  const raw = shellCommandOf(args)
  if (raw === '') return ''
  let text = stripHeredocBodies(raw)
  text = text.replace(NON_SHELL_INLINE_CODE, (_match, single, double) => {
    const head = /([A-Za-z0-9_]+)/u.exec(String(_match))?.[1] ?? ''
    return `${head} -e ${single !== undefined ? "''" : '""'}`
  })
  if (LITERAL_ONLY_HEADS.has(headWordOf(args))) text = stripQuotedLiterals(text)
  // t15 R2-03：grep/rg 的模式参数是数据不是路径；只对路径/选项做危险模式扫描。
  if (GREP_HEADS.has(headWordOf(args))) text = stripGrepPatterns(text)
  return text.trimEnd()
}

/** 完整参数哈希（D7 缓存键）：sha256(JSON.stringify(args)) 全量，不受 hashBudgetBytes 截断。 */

/**
 * mnemon 写入/变更类工具：即使被写进 `mnemonReadTools` 也不放行（v0.7.2 E 的护栏）。
 * 只读查询没有副作用；写入/合并/遗忘会改持久记忆，必须继续走审查。
 */
export const MNEMON_WRITE_TOOLS = new Set([
  'mnemon_document_create',
  'mnemon_document_manage',
  'mnemon_remember',
  'mnemon_forget',
  'mnemon_link',
  'mnemon_memory_body_create',
  'mnemon_memory_body_merge',
  'mnemon_memory_body_update',
  'mnemon_subagent_result',
])

/**
 * 是否为可直通的 mnemon 只读工具（v0.7.2 E）。
 * 默认 5 个只读查询工具；`mnemonReadTools` 只能**追加**只读工具，写入类始终拒绝放行。
 * @param {unknown} name
 * @param {any} config
 * @returns {boolean}
 */
export function isMnemonReadTool(name, config) {
  if (typeof name !== 'string' || name === '') return false
  if (MNEMON_WRITE_TOOLS.has(name)) return false
  if (DEFAULT_MNEMON_READ_TOOLS.includes(name)) return true
  return Array.isArray(config?.mnemonReadTools) && config.mnemonReadTools.includes(name)
}

/**
 * 参数里是否出现「路径类」文本（v0.7.2 E：mnemonResultAutoAllow 开启后，带路径的结果仍要审查）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function hasPathLikeText(value) {
  const text = typeof value === 'string' ? value : safeJson(value)
  return /(?:[A-Za-z]:[\\/]|(?:^|[\s"'(=])\/(?:[\w.-]+\/)+|\.\.?[\\/][\w.-]+)/u.test(text)
}

/** 常规文件操作命令头：在「工作区内 + 信任路径」范围内使用时直接放行。 */
