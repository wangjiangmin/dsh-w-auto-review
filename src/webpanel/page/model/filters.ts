/**
 * src/webpanel/page/model/filters.ts —— 筛选条件归一化与 API 路径构造
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { PAGE_SIZE, MAX_PAGE_LIMIT, MAX_LEDGER_LIMIT, DECISION_VALUES, SOURCE_VALUES, DATE_SHAPE, SESSION_RE, TOOL_RE } from './constants.js'
import { text } from './util.js'

/**
 * 按逗号拆成数组（同时接受数组输入，递归展开）。
 * @param {unknown} value
 * @returns {string[]}
 */
export function splitList(value?: any) {
  if (Array.isArray(value)) return value.flatMap((item?: any) => splitList(item))
  if (typeof value !== 'string') return []
  return value.split(',').map((item?: any) => item.trim()).filter((item?: any) => item !== '')
}

/**
 * 是否是合法的日历日期（`YYYY-MM-DD`，且 2 月 30 日这类假日期也不算）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidDate(value?: any) {
  const matched = DATE_SHAPE.exec(text(value))
  if (matched === null) return false
  const year = Number(matched[1])
  const month = Number(matched[2])
  const day = Number(matched[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const probe = new Date(Date.UTC(year, month - 1, day))
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
}

/**
 * 只保留白名单内的值，去重且保序。
 * @param {unknown} value
 * @param {readonly string[]} allowed
 * @returns {string[]}
 */
export function pickAllowed(value?: any, allowed?: any) {
  const seen = new Set()
  const out: any = []
  for (const item of splitList(value)) {
    if (!allowed.includes(item) || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/**
 * 归一化筛选参数：非法值直接丢弃（服务端对非法值返回 400，前端不制造非法请求）。
 * 键顺序固定为 date → session → decision → tool → source → q → includeToolCalls，保证查询串稳定。
 * @param {object} [input]
 * @returns {{date?: string, session?: string, decision?: string[], tool?: string[], source?: string[], q?: string, includeToolCalls?: string}}
 */
export function normalizeFilters(input: any = {}) {
  const source = (input !== null && typeof input === 'object') ? input : {}
  /** @type {Record<string, unknown>} */
  const filters: any = {}
  const date = text(source.date).trim()
  if (isValidDate(date)) filters.date = date
  const session = text(source.session).trim()
  if (session !== '' && SESSION_RE.test(session) && !session.includes('..')) filters.session = session
  const decision = pickAllowed(source.decision, DECISION_VALUES)
  if (decision.length > 0) filters.decision = decision
  const tool = splitList(source.tool).filter((item?: any) => TOOL_RE.test(item))
  if (tool.length > 0) filters.tool = tool
  const sourceList = pickAllowed(source.source, SOURCE_VALUES)
  if (sourceList.length > 0) filters.source = sourceList
  const q = text(source.q).trim().slice(0, 120)
  if (q !== '') filters.q = q
  const includeToolCalls = source.includeToolCalls === true || text(source.includeToolCalls) === '1' || text(source.includeToolCalls) === 'true'
  if (includeToolCalls) filters.includeToolCalls = '1'
  return filters
}

/**
 * 对象 → 查询串（跳过空值，数组用逗号连接，值统一 encodeURIComponent）。
 * @param {Record<string, unknown>} [params]
 * @returns {string}
 */
export function buildQueryString(params: any = {}) {
  const pairs: any = []
  const source = (params !== null && typeof params === 'object') ? params : {}
  for (const key of Object.keys(source)) {
    const value = source[key]
    let joined = ''
    if (Array.isArray(value)) joined = value.map((item?: any) => text(item)).filter((item?: any) => item !== '').join(',')
    else joined = text(value)
    if (joined === '') continue
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(joined)}`)
  }
  return pairs.join('&')
}

/**
 * 归一化列表 limit（1..200，默认 50）。
 * @param {unknown} [limit]
 * @returns {number}
 */
export function normalizeLimit(limit: any = PAGE_SIZE) {
  const value = Number(limit)
  if (!Number.isFinite(value)) return PAGE_SIZE
  const int = Math.trunc(value)
  if (int < 1) return 1
  if (int > MAX_PAGE_LIMIT) return MAX_PAGE_LIMIT
  return int
}

/**
 * 归一化账本 limit（1..500，默认 50）。
 * @param {unknown} [limit]
 * @returns {number}
 */
export function normalizeLedgerLimit(limit: any = PAGE_SIZE) {
  const value = Number(limit)
  if (!Number.isFinite(value)) return PAGE_SIZE
  const int = Math.trunc(value)
  if (int < 1) return 1
  if (int > MAX_LEDGER_LIMIT) return MAX_LEDGER_LIMIT
  return int
}

/**
 * 列表端点路径（相对路径，交由页面按 document.baseURI 解析，routePrefix 可配置）。
 * @param {object} [filters]
 * @param {{cursor?: string, limit?: number}} [options]
 * @returns {string}
 */
export function buildEntriesPath(filters: any = {}, options: any = {}) {
  const query = normalizeFilters(filters)
  query.limit = normalizeLimit(options.limit)
  const cursor = text(options.cursor)
  if (cursor !== '') query.cursor = cursor
  return `api/entries?${buildQueryString(query)}`
}

/**
 * 统计端点路径。
 * @param {object} [filters]
 * @returns {string}
 */
export function buildSummaryPath(filters: any = {}) {
  const query = normalizeFilters(filters)
  const search = buildQueryString(query)
  return search === '' ? 'api/summary' : `api/summary?${search}`
}

/**
 * 单条详情端点路径。
 * @param {{date?: string, sid?: string, i?: number, context?: string}} [target]
 * @returns {string}
 */
export function buildEntryPath(target: any = {}) {
  const source = (target !== null && typeof target === 'object') ? target : {}
  /** @type {Record<string, unknown>} */
  const query: any = {}
  const date = text(source.date)
  if (isValidDate(date)) query.date = date
  const sid = text(source.sid)
  if (sid !== '') query.sid = sid
  if (Number.isInteger(source.i)) query.i = source.i
  else if (Number.isFinite(Number(source.i))) query.i = Math.trunc(Number(source.i))
  if (source.context === 'full') query.context = 'full'
  return `api/entry?${buildQueryString(query)}`
}

/**
 * 账本端点路径。
 * @param {unknown} [limit]
 * @returns {string}
 */
export function buildLedgerPath(limit: any = PAGE_SIZE) {
  return `api/ledger?limit=${normalizeLedgerLimit(limit)}`
}

/**
 * 导出端点路径（忽略 cursor，format 缺省 json）。
 * @param {object} [filters]
 * @param {string} [format]
 * @returns {string}
 */
export function buildExportPath(filters: any = {}, format: any = 'json') {
  const query = normalizeFilters(filters)
  query.format = format === 'csv' ? 'csv' : 'json'
  return `api/export?${buildQueryString(query)}`
}

/**
 * 相对路径 + 基准地址 → 绝对地址。基准为空时退化为「站点根相对」。
 * @param {string} [base]
 * @param {string} [path]
 * @returns {string}
 */
export function withBase(base: any = '', path: any = '') {
  const target = text(path)
  const root = text(base)
  if (root === '') return target.startsWith('/') ? target : `/${target.replace(/^\.?\//, '')}`
  try {
    return new URL(target, root).href
  } catch {
    return target
  }
}

/**
 * 组一次请求：只拼地址，不带任何鉴权头（v0.8.2 起取消 token 鉴权）。
 * @param {string} path
 * @param {{base?: string}} [options]
 * @returns {{url: string, headers: Record<string, string>, credentials: string, cache: string}}
 */
export function buildRequest(path?: any, options: any = {}) {
  return {
    url: withBase(options.base, path),
    headers: {},
    credentials: 'omit',
    cache: 'no-store',
  }
}
