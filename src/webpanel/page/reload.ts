/**
 * src/webpanel/page/reload.ts —— reload DOM 子模块
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { PAGE_SIZE, FILTER_DEBOUNCE_MS, EMPTY_LIST_TEXT } from './model/constants.js'
import { text } from './model/util.js'
import { buildEntriesPath, buildSummaryPath, buildExportPath } from './model/filters.js'
import { toRowsVM, createListState, appendPage, mergeFirstPage, shouldPoll } from './model/table.js'
import { sessionOptions, toolOptions, resolveViewDate } from './model/stats.js'
import { toCsv, exportFileName } from './model/csv.js'
import { clearBanner, toast, setListStatus, downloadText } from './dom.js'
import { request, currentFilters, handleRequestError } from './net.js'
import { fillSelect, renderDates, applySummary, renderList } from './render-list.js'
import { closeDrawer } from './render-drawer.js'
import { state, ui, app } from './app-state.js'

/**
 * 拉首页（reset=true）或下一页。
 * @param {boolean} reset
 */
export async function loadPage(reset?: any) {
  const target = ui()
  if (target === null) return
  if (state.loading) return
  if (reset) {
    state.list = createListState()
    state.rows = []
    renderList()
  } else if (!state.list.hasMore) {
    return
  }
  state.loading = true
  setListStatus('加载中…')
  try {
    const envelope = await request(buildEntriesPath(currentFilters(), {
      cursor: reset ? '' : (state.list.cursor ?? ''),
      limit: PAGE_SIZE,
    }))
    const entries = Array.isArray(envelope.data.entries) ? envelope.data.entries : []
    state.list = appendPage(state.list, { entries, page: envelope.page ?? {} })
    state.rows = toRowsVM(state.list.rows)
    const total = Number.isFinite(Number(state.list.total)) ? state.list.total : state.rows.length
    setListStatus(state.rows.length === 0 ? EMPTY_LIST_TEXT : `共 ${total} 条，已加载 ${state.rows.length} 条`)
  } catch (error) {
    handleRequestError(error)
    setListStatus(text(error?.message) || '加载失败')
  } finally {
    state.loading = false
    renderList()
  }
}

/**
 * 取一次 summary。
 * @param {{date?: string, session?: string}} filters
 * @returns {Promise<object>}
 */
export async function fetchSummary(filters?: any) {
  const envelope = await request(buildSummaryPath(filters))
  return (envelope.data !== null && typeof envelope.data === 'object') ? envelope.data : {}
}

/**
 * 刷新统计与下拉选项（页面加载 / 切日期 / 切会话都走这里）。
 *
 * 两步取数（v0.8.2 回归修复）：
 * 1) 先取「只带日期、不带会话」的 summary —— 会话/工具下拉必须是全量，
 *    否则选中一个会话后其它会话就从下拉里消失（会话筛选「查不到」的根因）；
 * 2) 若有会话筛选，再取一次带 session 的 summary 用于统计卡/明细，
 *    保证统计与列表同源（统计缺失/不刷新的根因）。
 */
export async function refreshSummary() {
  const target = ui()
  if (target === null) return
  const selected = target.dateSelect.value
  let all = await fetchSummary({ date: selected })
  const date = resolveViewDate(all, selected)
  if (date !== '' && date !== text(all.date)) all = await fetchSummary({ date })
  renderDates(all)
  fillSelect(target.filterSession, sessionOptions(all), '全部会话')
  fillSelect(target.filterTool, toolOptions(all), '全部工具')
  const session = target.filterSession.value
  const stats = session === '' ? all : await fetchSummary({ date, session })
  applySummary(all, stats)
  clearBanner()
}

/**
 * 首屏加载：统计 → 列表。
 */
export async function bootstrap() {
  try {
    const before = text(ui()?.dateSelect?.value)
    // v0.9.8：统计与首屏列表并发取；统计可能把视图日期切到最近有数据的一天，列表按旧日期取过就补取一次。
    await Promise.all([refreshSummary(), loadPage(true)])
    if (text(ui()?.dateSelect?.value) !== before) await loadPage(true)
  } catch (error) {
    handleRequestError(error)
    setListStatus(text(error?.message) || '加载失败')
  }
}

/**
 * 导出（JSON / CSV 都与当前筛选一致）。
 * @param {'json'|'csv'} format
 */
export async function exportAs(format?: any) {
  const target = ui()
  if (target === null) return
  const jsonButton = target.exportJson
  const csvButton = target.exportCsv
  jsonButton.disabled = true
  csvButton.disabled = true
  try {
    const envelope = await request(buildExportPath(currentFilters(), format))
    const entries = Array.isArray(envelope.data.entries) ? envelope.data.entries : []
    const date = envelope.data.date ?? target.dateSelect.value
    if (format === 'csv') {
      // BOM 便于 Excel 正确显示中文（§5.3.5）
      downloadText(`\uFEFF${toCsv(entries)}`, exportFileName(date, 'csv'), 'text/csv;charset=utf-8')
    } else {
      downloadText(`${JSON.stringify(envelope.data, null, 2)}\n`, exportFileName(date, 'json'), 'application/json;charset=utf-8')
    }
    toast(`已导出 ${entries.length} 条`)
  } catch (error) {
    handleRequestError(error)
  } finally {
    jsonButton.disabled = false
    csvButton.disabled = false
  }
}

/**
 * 筛选变更（去抖后重置游标并重新拉首页）。
 */
export function onFiltersChanged() {
  if (app.debounceTimer !== null) clearTimeout(app.debounceTimer)
  app.debounceTimer = setTimeout(() => {
    app.debounceTimer = null
    void reload({ withSummary: false })
  }, FILTER_DEBOUNCE_MS)
}

/**
 * 重新加载（筛选/日期变化）。
 * @param {{withSummary?: boolean}} [options]
 */
export async function reload(options: any = {}) {
  const target = ui()
  if (target === null) return
  closeDrawer()
  try {
    if (options.withSummary !== false) await refreshSummary()
    await loadPage(true)
  } catch (error) {
    handleRequestError(error)
  }
}

/**
 * 轮询一次（跟随最新）。
 */
export async function pollOnce() {
  const target = ui()
  if (target === null) return
  const due = shouldPoll({
    enabled: state.followLatest,
    hidden: document.hidden === true,
    distanceFromTop: target.listViewport.scrollTop,
    now: Date.now(),
    lastPollAt: state.lastPollAt,
  })
  if (!due) return
  state.lastPollAt = Date.now()
  try {
    const envelope = await request(buildEntriesPath(currentFilters(), { limit: PAGE_SIZE }))
    const entries = Array.isArray(envelope.data.entries) ? envelope.data.entries : []
    if (entries.length === 0) return
    // 与原始 entry 合并：state.list.rows 始终保存服务端 DTO，摘要由 toRowVM 现算。
    // 此前先 toRowsVM 再合并、随后又 toRowsVM 一次，二次转换把 args/reason 丢成「（无摘要）」。
    state.list = { ...state.list, rows: mergeFirstPage(state.list.rows, entries) }
    state.rows = toRowsVM(state.list.rows)
    renderList()
  } catch {
    // 轮询失败保持静默：不打断阅读，也不弹错误（下一轮会重试）
  }
}
