/**
 * src/webpanel/page/model/format.ts —— 标签/脱敏/时间戳/摘要格式化
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { CONTEXT_PREVIEW_LIMIT, EMPTY_SUMMARY_TEXT, DECISION_LABELS, MODE_LABELS, SOURCE_LABELS, PINNED_DECISIONS, PINNED_SOURCES } from './constants.js'
import { text } from './util.js'

/**
 * 决策 → 中文徽标。
 * @param {string} [decision]
 * @returns {string}
 */
export function decisionLabel(decision?: any) {
  return DECISION_LABELS[text(decision)] ?? (text(decision) || '—')
}

/**
 * 来源 → 中文文案。
 * @param {string} [source]
 * @returns {string}
 */
export function sourceLabel(source?: any) {
  return SOURCE_LABELS[text(source)] ?? (text(source) || '—')
}

/**
 * 插件模式 → 中文文案；null 表示该会话尚未推导过模式。
 * @param {string|null} [mode]
 * @returns {string}
 */
export function modeLabel(mode?: any) {
  const value = text(mode)
  if (value === '') return '未推导（按全局）'
  return MODE_LABELS[value] ?? value
}

/**
 * 是否进置顶组（§5.5 与游标同源的口径）。
 * @param {object} [entry]
 * @returns {boolean}
 */
export function isPinned(entry?: any) {
  const item = entry ?? {}
  return PINNED_DECISIONS.includes(text(item.decision)) || PINNED_SOURCES.includes(text(item.source))
}

/**
 * 打码：密钥/令牌类内容一律替换成 `***`（服务端已打码，这里是浏览器侧双保险）。
 * 规则集合刻意保守：宁多打码，不做「猜意图」的放行。
 * @param {unknown} value
 * @returns {string}
 */
export function redactSecrets(value?: any) {
  let out = text(value)
  if (out === '') return ''
  // Authorization 头值（连同 Bearer/Basic/Digest/Token 方案名一起打码；
  // 方案名必须一起吃掉，否则会把凭证残留在 *** 之后）
  out = out.replace(
    /(\b(?:authorization|proxy-authorization)\s*:\s*)(?:(?:bearer|basic|digest|token)\s+)?("[^"]*"|'[^']*'|[^\s"',;]+)/gi,
    '$1***',
  )
  // Bearer/Basic/Digest <凭证>
  out = out.replace(/\b(Bearer|Basic|Digest)\s+([A-Za-z0-9._~+/-]{6,}={0,2})/g, '$1 ***')
  // --password xxx / --token=xxx 这类命令行参数
  out = out.replace(/(--?(?:password|passwd|pwd|token|secret|api[-_]?key|apikey|access[-_]?key|private[-_]?key|client[-_]?secret)(?:\s*=\s*|\s+))("[^"]*"|'[^']*'|[^\s"',;]+)/gi, '$1***')
  // KEY=value / "password": "value" / "api_key":"value" 这类键值对（含环境变量名与 JSON 键）
  const sensitiveKey = '[A-Za-z0-9_.-]*(?:password|passwd|pwd|token|secret|api[-_]?key|apikey|access[-_]?key|private[-_]?key|client[-_]?secret)[A-Za-z0-9_.-]*'
  // 先处理带引号的值（保留引号，只替换引号内的内容）
  out = out.replace(
    new RegExp(`(["']?${sensitiveKey}["']?\\s*[:=]\\s*)(["'])([^"'\\r\\n]*)\\2`, 'gi'),
    '$1$2***$2',
  )
  // 再处理不带引号的值
  out = out.replace(
    new RegExp(`(["']?${sensitiveKey}["']?\\s*[:=]\\s*)([^\\s"',;&]+)`, 'gi'),
    '$1***',
  )
  return out
}

/**
 * 截断长文本（先打码再截断，避免把密钥截成「不匹配的碎片」而漏码）。
 * @param {unknown} value
 * @param {number} [limit]
 * @param {{redact?: boolean}} [options]
 * @returns {{text: string, truncated: boolean, chars: number}}
 */
export function clipText(value?: any, limit: any = CONTEXT_PREVIEW_LIMIT, options: any = {}) {
  const redact = options.redact !== false
  const source = redact ? redactSecrets(value) : text(value)
  const max = Number(limit)
  if (!Number.isFinite(max) || max <= 0) return { text: source, truncated: false, chars: source.length }
  const cap = Math.trunc(max)
  if (source.length <= cap) return { text: source, truncated: false, chars: source.length }
  return { text: source.slice(0, cap), truncated: true, chars: source.length }
}

/** @param {number} n @returns {string} */
export function pad2(n?: any) {
  return String(n).padStart(2, '0')
}

/**
 * 时间戳 → 指定偏移下的时间对象（offsetMinutes 为 null 时用本机时区）。
 * @param {unknown} ts
 * @param {number|null} offsetMinutes
 * @returns {Date|null}
 */
export function shiftTimestamp(ts?: any, offsetMinutes?: any) {
  const date = new Date(text(ts))
  if (Number.isNaN(date.getTime())) return null
  const offset = (offsetMinutes === null || offsetMinutes === undefined) ? -date.getTimezoneOffset() : Number(offsetMinutes)
  if (!Number.isFinite(offset)) return null
  return new Date(date.getTime() + offset * 60000)
}

/**
 * 时间戳 → `HH:MM:SS`。
 * @param {unknown} ts
 * @param {number|null} [offsetMinutes]
 * @returns {string}
 */
export function formatClock(ts?: any, offsetMinutes: any = null) {
  const date = shiftTimestamp(ts, offsetMinutes)
  if (date === null) return '—'
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`
}

/**
 * 时间戳 → `YYYY-MM-DD HH:MM:SS`。
 * @param {unknown} ts
 * @param {number|null} [offsetMinutes]
 * @returns {string}
 */
export function formatStamp(ts?: any, offsetMinutes: any = null) {
  const date = shiftTimestamp(ts, offsetMinutes)
  if (date === null) return '—'
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`
}

/**
 * 行摘要：优先 args，其次 reason；单行化 + 打码 + 截断。
 * @param {object} [entry]
 * @param {number} [maxChars]
 * @returns {string}
 */
export function shortSummary(entry?: any, maxChars: any = 160) {
  const item = entry ?? {}
  if (text(item.kind) === 'tool-call') {
    const args = redactSecrets(text(item.args)).replace(/\s+/g, ' ').trim()
    const result = redactSecrets(text(item.result)).replace(/\s+/g, ' ').trim()
    const combined = args === '' ? result : (result === '' ? args : `${args} → ${result}`)
    const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 1 ? Math.trunc(Number(maxChars)) : 160
    if (combined !== '') return combined.length > cap ? `${combined.slice(0, cap - 1)}…` : combined
    const carried = text(item.summary)
    if (carried !== '' && carried !== EMPTY_SUMMARY_TEXT) return carried
    return EMPTY_SUMMARY_TEXT
  }
  const raw = text(item.args) !== '' ? text(item.args) : text(item.reason)
  const flat = redactSecrets(raw).replace(/\s+/g, ' ').trim()
  if (flat === '') {
    // 已转换过的行（toRowVM 的结果）没有 args/reason，只有 summary；
    // 二次转换时保留原摘要，否则轮询合并后整页会变成「（无摘要）」（2026-12-21 报障）。
    const carried = text(item.summary)
    if (carried !== '' && carried !== EMPTY_SUMMARY_TEXT) return carried
    return EMPTY_SUMMARY_TEXT
  }
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 1 ? Math.trunc(Number(maxChars)) : 160
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat
}
