/**
 * src/webpanel/page/model/table.ts —— 虚拟列表行模型与分页状态机
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { ROW_HEIGHT, OVERSCAN_ROWS, MAX_ROWS, MAX_PAGES, POLL_INTERVAL_MS, FOLLOW_DISTANCE_PX } from './constants.js'
import { text, num } from './util.js'
import { decisionLabel, sourceLabel, isPinned, formatClock, shortSummary } from './format.js'

/**
 * 审计行 → 列表视图模型。
 * @param {object} [entry]
 * @param {{offsetMinutes?: number|null, summaryChars?: number}} [options]
 * @returns {object}
 */
export function toRowVM(entry?: any, options: any = {}) {
  const item = (entry !== null && typeof entry === 'object') ? entry : {}
  const sid = text(item.sid)
  const index = Number.isInteger(item.i) ? item.i : (Number.isFinite(Number(item.i)) ? Math.trunc(Number(item.i)) : -1)
  const offset = options.offsetMinutes === undefined ? null : options.offsetMinutes
  const kind = text(item.kind) === 'tool-call' ? 'tool-call' : 'audit'
  const seq = Number.isInteger(item.seq) ? item.seq : (Number.isFinite(Number(item.seq)) ? Math.trunc(Number(item.seq)) : -1)
  const isError = item.isError === true
  const decision = text(item.decision)
  const source = text(item.source)
  const tool = text(item.tool) || '—'
  const clock = formatClock(item.ts, offset)
  const decisionText = kind === 'tool-call' ? '调用' : decisionLabel(decision)
  const sourceText = kind === 'tool-call' ? '工具调用' : sourceLabel(source)
  const marks = (item.marks !== null && typeof item.marks === 'object') ? item.marks : {}
  const trust = (item.trust !== null && typeof item.trust === 'object') ? item.trust : {}
  const ledger = (item.ledger !== null && typeof item.ledger === 'object') ? item.ledger : {}
  const date = text(item.date)
  const session = sid || 'unknown'
  const sessionTitle = text(item.sessionTitle)
  const toolCall = kind === 'tool-call'
    ? {
        callId: text(item.callId),
        seq,
        tool,
        ts: text(item.ts),
        date,
        sid,
        sessionTitle,
        isError,
        args: text(item.args),
        params: text(item.params),
        paramsTruncated: item.paramsTruncated === true,
        result: text(item.result),
        resultTruncated: item.resultTruncated === true,
      }
    : null
  const idText = kind === 'tool-call' ? (seq >= 0 ? `S${seq}` : '调用') : (index >= 0 ? `#${index}` : '—')
  const locator = kind === 'tool-call' ? '' : (index >= 0 ? `${date || '—'}/${session}#${index}` : '')
  return {
    id: `${sid}:${index}`,
    date,
    sid,
    i: index,
    // 列表标识符（用户可据此直接定位日志：<date>/<sid>#<i>）
    idText,
    locator,
    kind,
    seq,
    isError,
    sessionTitle,
    toolCall,
    ts: text(item.ts),
    clock,
    tool,
    scope: text(item.scope) || '—',
    decision,
    source,
    decisionLabel: decisionText,
    sourceLabel: sourceText,
    summary: shortSummary(item, options.summaryChars ?? 160),
    pinned: isPinned(item),
    misjudge: marks.misjudge === true,
    trustCovered: trust.covered === true,
    ledgerExists: ledger.exists === true,
    ariaLabel: kind === 'tool-call'
      ? `${clock} ${decisionText} ${tool} ${sid || '未知会话'} 会话日志第 ${seq} 条`
      : `${clock} ${decisionText} ${sourceText} ${tool} ${sid || '未知会话'} 第 ${index} 条`,
  }
}

/**
 * 批量 → 列表视图模型。
 * @param {object[]} [entries]
 * @param {object} [options]
 * @returns {object[]}
 */
export function toRowsVM(entries?: any, options: any = {}) {
  const list = Array.isArray(entries) ? entries : []
  return list.map((entry?: any) => toRowVM(entry, options))
}

/**
 * 虚拟滚动窗口计算：只渲染「可视区 + overscan」。
 * @param {{scrollTop?: number, viewportHeight?: number, total?: number, rowHeight?: number, overscan?: number}} [input]
 * @returns {{start: number, end: number, count: number, offsetPx: number, totalPx: number, rowHeight: number}}
 */
export function computeVisibleRange(input: any = {}) {
  const total = Math.max(0, Math.trunc(Number(input.total) || 0))
  const rowHeight = Number(input.rowHeight) > 0 ? Number(input.rowHeight) : ROW_HEIGHT
  const overscan = (Number.isFinite(Number(input.overscan)) && Number(input.overscan) >= 0)
    ? Math.trunc(Number(input.overscan))
    : OVERSCAN_ROWS
  const scrollTop = Math.max(0, Number(input.scrollTop) || 0)
  const viewportHeight = Math.max(0, Number(input.viewportHeight) || 0)
  if (total === 0) return { start: 0, end: 0, count: 0, offsetPx: 0, totalPx: 0, rowHeight }
  const first = Math.floor(scrollTop / rowHeight)
  const visible = Math.max(1, Math.ceil(viewportHeight / rowHeight))
  const start = Math.max(0, Math.min(total, first - overscan))
  const end = Math.min(total, Math.max(start, first + visible + overscan))
  return {
    start,
    end,
    count: Math.max(0, end - start),
    offsetPx: start * rowHeight,
    totalPx: total * rowHeight,
    rowHeight,
  }
}

/**
 * 把「窗口」应用到数据上，得到本次真正要渲染的行。
 * @param {object[]} rows
 * @param {{start?: number, end?: number, offsetPx?: number, totalPx?: number}} [range]
 * @returns {{rows: object[], start: number, end: number, count: number, offsetPx: number, totalPx: number}}
 */
export function planRender(rows?: any, range: any = {}) {
  const list = Array.isArray(rows) ? rows : []
  const start = Math.max(0, Math.min(list.length, num(range.start)))
  const rawEnd = Number.isFinite(Number(range.end)) ? num(range.end) : list.length
  const end = Math.max(start, Math.min(list.length, rawEnd))
  return {
    rows: list.slice(start, end),
    start,
    end,
    count: end - start,
    offsetPx: Number.isFinite(Number(range.offsetPx)) ? Math.trunc(Number(range.offsetPx)) : start * ROW_HEIGHT,
    totalPx: Number.isFinite(Number(range.totalPx)) ? Math.trunc(Number(range.totalPx)) : list.length * ROW_HEIGHT,
  }
}

/**
 * 新建列表分页状态。
 * @returns {{rows: object[], cursor: string|null, hasMore: boolean, pages: number, total: number, reachedMax: boolean}}
 */
export function createListState() {
  return { rows: [], cursor: null, hasMore: true, pages: 0, total: 0, reachedMax: false }
}

/**
 * 追加一页（游标分页，§5.5）。
 * @param {object} state
 * @param {{entries?: object[], page?: object}} [payload]
 * @param {{maxRows?: number}} [options]
 * @returns {object}
 */
export function appendPage(state?: any, payload: any = {}, options: any = {}) {
  const current = state ?? createListState()
  const entries = Array.isArray(payload.entries) ? payload.entries : []
  const page = (payload.page !== null && typeof payload.page === 'object') ? payload.page : {}
  const maxRows = Number.isFinite(Number(options.maxRows)) ? Math.trunc(Number(options.maxRows)) : MAX_ROWS
  const rows = current.rows.concat(entries).slice(0, maxRows)
  const pages = current.pages + 1
  const nextCursor = typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : null
  const reachedMax = rows.length >= maxRows || pages >= MAX_PAGES
  const hasMore = page.hasMore === true && nextCursor !== null && !reachedMax
  return {
    rows,
    cursor: nextCursor,
    hasMore,
    pages,
    total: Number.isFinite(Number(page.total)) ? Number(page.total) : current.total,
    reachedMax,
  }
}

/**
 * 轮询合并：用「最新首页」替换列表头部，保留其余已加载行（按 id 去重）。
 * @param {object[]} rows 已加载行
 * @param {object[]} firstRows 最新首页
 * @param {{maxRows?: number}} [options]
 * @returns {object[]}
 */
export function mergeFirstPage(rows?: any, firstRows?: any, options: any = {}) {
  const existing = Array.isArray(rows) ? rows : []
  const head = Array.isArray(firstRows) ? firstRows : []
  const maxRows = Number.isFinite(Number(options.maxRows)) ? Math.trunc(Number(options.maxRows)) : MAX_ROWS
  const headIds = new Set(head.map((row?: any) => row?.id))
  return head.concat(existing.filter((row?: any) => !headIds.has(row?.id))).slice(0, maxRows)
}

/**
 * 是否该发起一次轮询（§6.3：开关开 + 页面可见 + 在顶部 + 到间隔）。
 * @param {{enabled?: boolean, hidden?: boolean, distanceFromTop?: number, now?: number, lastPollAt?: number, intervalMs?: number}} [input]
 * @returns {boolean}
 */
export function shouldPoll(input: any = {}) {
  if (input.enabled !== true) return false
  if (input.hidden === true) return false
  const distance = Number(input.distanceFromTop)
  if (Number.isFinite(distance) && distance >= FOLLOW_DISTANCE_PX) return false
  const interval = Number(input.intervalMs) > 0 ? Number(input.intervalMs) : POLL_INTERVAL_MS
  const now = Number(input.now)
  const last = Number(input.lastPollAt)
  if (Number.isFinite(now) && Number.isFinite(last) && (now - last) < interval) return false
  return true
}
