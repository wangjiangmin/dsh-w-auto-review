/**
 * src/webpanel/page/model/csv.ts —— CSV 导出（列序与转义与旧一致）
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { CSV_COLUMNS } from './constants.js'
import { text } from './util.js'
import { isValidDate } from './filters.js'
import { redactSecrets } from './format.js'

/**
 * CSV 单元格转义（RFC4180：含 `,` / `"` / 换行时加引号，`"` 双写）。
 * @param {unknown} value
 * @returns {string}
 */
export function csvEscape(value?: any) {
  const raw = (value === null || value === undefined) ? '' : String(value)
  if (/[",\r\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`
  return raw
}

/**
 * CSV 表头（§5.3.5 冻结列序）。
 * @returns {string}
 */
export function csvHeader() {
  return CSV_COLUMNS.join(',')
}

/**
 * 取某一列的值（args / reason 走浏览器侧打码）。
 * @param {object} [entry]
 * @param {string} column
 * @returns {string|number}
 */
export function csvCell(entry: any = {}, column: any = '') {
  const item = (entry !== null && typeof entry === 'object') ? entry : {}
  switch (column) {
    case 'date': return text(item.date)
    case 'sid': return text(item.sid)
    case 'i': return Number.isInteger(item.i) ? item.i : (Number.isFinite(Number(item.i)) ? Math.trunc(Number(item.i)) : '')
    case 'ts': return text(item.ts)
    case 'tool': return text(item.tool)
    case 'scope': return text(item.scope)
    case 'decision': return text(item.decision)
    case 'source': return text(item.source)
    case 'ms': return Number.isFinite(Number(item.ms)) ? Math.trunc(Number(item.ms)) : ''
    case 'argsSha': return text(item.argsSha)
    case 'rule': return text(item.rule) || text(item.ruleId)
    case 'reason': return redactSecrets(item.reason)
    case 'args': return redactSecrets(item.args)
    default: return ''
  }
}

/**
 * 审计行数组 → CSV 文本（表头 + CRLF 行尾）。
 * @param {object[]} [entries]
 * @returns {string}
 */
export function toCsv(entries: any = []) {
  const list = Array.isArray(entries) ? entries : []
  const lines: any = [csvHeader()]
  for (const entry of list) {
    lines.push(CSV_COLUMNS.map((column?: any) => csvEscape(csvCell(entry, column))).join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

/**
 * 导出文件名。
 * @param {unknown} date
 * @param {string} [format]
 * @returns {string}
 */
export function exportFileName(date?: any, format: any = 'json') {
  const value = text(date)
  const day = isValidDate(value) ? value : 'export'
  return `wjm-review-${day}.${format === 'csv' ? 'csv' : 'json'}`
}

// ------------------------------------------------------------ 3) DOM 引导层
// 只有存在 document 时才接线；node 侧 import 本文件只用于纯函数断言，不会碰 DOM。
