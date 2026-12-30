/**
 * src/webpanel/page/model/util.ts —— 纯函数段内部小工具（text/num/numOrDash）
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
/**
 * 任意值 → 字符串（null/undefined → 空串）。
 * @param {unknown} value
 * @returns {string}
 */
export function text(value?: any) {
  if (value === null || value === undefined) return ''
  return typeof value === 'string' ? value : String(value)
}

/**
 * 任意值 → 整数（不可解析时 0）。
 * @param {unknown} value
 * @returns {number}
 */
export function num(value?: any) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0
}

/**
 * 整数或 `—`。
 * @param {unknown} value
 * @returns {string}
 */
export function numOrDash(value?: any) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? String(Math.trunc(parsed)) : '—'
}
