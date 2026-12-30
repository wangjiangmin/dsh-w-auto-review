/**
 * src/webpanel/page/model/stats.ts —— 摘要卡片、下拉选项与视图日期解析
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { EMPTY_STATS_TEXT } from './constants.js'
import { text, num } from './util.js'
import { sourceLabel } from './format.js'

/**
 * 占比文案（分母为 0 时返回空串）。
 * @param {number} part
 * @param {number} whole
 * @returns {string}
 */
export function ratioText(part?: any, whole?: any) {
  if (!Number.isFinite(whole) || whole <= 0) return ''
  const ratio = (Number(part) / whole) * 100
  if (!Number.isFinite(ratio)) return ''
  return `占 ${ratio.toFixed(1)}%`
}

/**
 * 顶部统计卡（§6.1：总量 / 拒绝 / 询问 / 误判标记）。
 * @param {object} [summary]
 * @returns {{id: string, label: string, value: string, hint: string, ariaLabel: string}[]}
 */
export function statsCards(summary: any = {}) {
  const source = summary ?? {}
  const total = num(source.total)
  const byDecision = (source.byDecision !== null && typeof source.byDecision === 'object') ? source.byDecision : {}
  const deny = num(byDecision.deny)
  const ask = num(byDecision.ask)
  const marks = (source.marks !== null && typeof source.marks === 'object') ? source.marks : {}
  const misjudge = num(marks.misjudge)
  return [
    { id: 'total', label: '总量', value: String(total), hint: total === 0 ? EMPTY_STATS_TEXT : '当日审计条数', ariaLabel: `总量 ${total} 条` },
    { id: 'deny', label: '拒绝', value: String(deny), hint: ratioText(deny, total), ariaLabel: `拒绝 ${deny} 条` },
    { id: 'ask', label: '询问', value: String(ask), hint: ratioText(ask, total), ariaLabel: `询问 ${ask} 条` },
    { id: 'misjudge', label: '误判标记', value: String(misjudge), hint: '仅本面板统计', ariaLabel: `误判标记 ${misjudge} 条` },
  ]
}

/**
 * 统计明细（按来源 / 按工具 / 按会话）。
 * @param {object} [summary]
 * @returns {{id: string, title: string, items: {label: string, value: number, deny?: number}[]}[]}
 */
export function breakdowns(summary: any = {}) {
  const source = summary ?? {}
  const bySource = (source.bySource !== null && typeof source.bySource === 'object') ? source.bySource : {}
  const byTool = Array.isArray(source.byTool) ? source.byTool : []
  const sessions = Array.isArray(source.sessions) ? source.sessions : []
  return [
    {
      id: 'source',
      title: '按来源',
      items: Object.keys(bySource).map((key?: any) => ({ label: sourceLabel(key), value: num(bySource[key]) })),
    },
    {
      id: 'tool',
      title: '按工具',
      items: byTool.map((item?: any) => ({ label: text(item.tool) || '—', value: num(item.count), deny: num(item.deny) })),
    },
    {
      id: 'session',
      title: '按会话',
      items: sessions.map((item?: any) => ({ label: sessionDisplay(item), value: num(item.total), deny: num(item.deny) })),
    },
  ]
}

/**
 * 日期下拉选项（最近有数据的日期）。
 * @param {object} [summary]
 * @returns {{value: string, label: string, total: number, deny: number, ask: number}[]}
 */
export function dateOptions(summary: any = {}) {
  const dates = Array.isArray(summary?.dates) ? summary.dates : []
  return dates
    .map((item?: any) => ({
      value: text(item.date),
      label: `${text(item.date)} · ${num(item.total)} 条`,
      total: num(item.total),
      deny: num(item.deny),
      ask: num(item.ask),
    }))
    .filter((item?: any) => item.value !== '')
}

/**
 * 会话显示名：有 DSH 标题时用「标题 · 短 id」，否则短 id（v0.8.1）。
 * @param {{sid?: unknown, sessionTitle?: unknown}} [item]
 * @returns {string}
 */
export function sessionDisplay(item: any = {}) {
  const sid = text(item?.sid)
  const title = text(item?.sessionTitle)
  const short = sid === ''
    ? '未知会话'
    : (sid.length > 14 ? `${sid.slice(0, 8)}…${sid.slice(-4)}` : sid)
  return title === '' ? short : `${title} · ${short}`
}

/**
 * 会话下拉选项。
 * @param {object} [summary]
 * @returns {{value: string, label: string}[]}
 */
export function sessionOptions(summary: any = {}) {
  const sessions = Array.isArray(summary?.sessions) ? summary.sessions : []
  return sessions
    .map((item?: any) => ({ value: text(item.sid), label: `${sessionDisplay(item)} · ${num(item.total)} 条` }))
    .filter((item?: any) => item.value !== '')
}

/**
 * 工具下拉选项。
 * @param {object} [summary]
 * @returns {{value: string, label: string}[]}
 */
export function toolOptions(summary: any = {}) {
  const byTool = Array.isArray(summary?.byTool) ? summary.byTool : []
  return byTool
    .map((item?: any) => ({ value: text(item.tool), label: `${text(item.tool) || '未知工具'} · ${num(item.count)} 条` }))
    .filter((item?: any) => item.value !== '')
}

/**
 * 当前应展示的日期：保留已选日期 → 服务端默认日期 → 最近有数据的一天（v0.8.2）。
 * @param {object} [summary]
 * @param {string} [selected]
 * @returns {string}
 */
export function resolveViewDate(summary: any = {}, selected: any = '') {
  const values = dateOptions(summary).map((option?: any) => option.value)
  const current = text(selected)
  if (values.includes(current)) return current
  const serverDate = text(summary?.date)
  if (values.includes(serverDate)) return serverDate
  return values.length > 0 ? values[values.length - 1] : serverDate
}
