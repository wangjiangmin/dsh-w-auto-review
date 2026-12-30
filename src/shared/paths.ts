/**
 * src/shared/paths.ts —— 路径工具（迁移自旧 lib/ledger.js:67-74 的 `expandHome`，
 * 并按 t1 决策 module-map §1.3 成为全项目**单一实现**：audit/log、config、rules、
 * review、script-cache、webpanel 一律从这里导入，不再各自复制）。
 *
 * 语义与旧 lib/log.js:46 / lib/doctor.js:29 一致（旧 lib/ledger.js:68 的非字符串
 * 原样返回属异常口径，按 t19 统一修正）：
 * - 非字符串与空串一律返回 `''`（不抛错，由调用方兜底）；
 * - 先 `trim()`：`'~'` → `os.homedir()`；`'~/x'` / `'~\\x'` → `path.join(homedir, slice(2))`；
 * - 其余返回 trim 后的文本（会去掉首尾空白——与旧实现相同）。
 */

import os from 'node:os'
import path from 'node:path'

/** 展开 `~` 与 `~/`、`~\\` 前缀；非字符串/空串返回空串。 */
export function expandHome(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text === '') return ''
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

/**
 * 是否为绝对路径（POSIX `/…`、Windows 盘符 `C:\…`/`C:/…`、UNC `\\…`）。
 * 迁移自旧 lib/audit-context.js:12 `isAbsoluteish`——audit 层用它挑出「值得保留的路径线索」，
 * 只要求前缀形状，不做路径解析，故与 `path.isAbsolute` 保持同样的宽松判定。
 */
export function isAbsoluteish(value: string): boolean {
  return /^([a-zA-Z]:[\\/]|[\\/]|~\/)/u.test(value)
}
