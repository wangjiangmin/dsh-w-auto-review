/**
 * src/webpanel/page/render-list.ts —— render-list DOM 子模块
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { EMPTY_LIST_TEXT, MAX_ROWS_TEXT } from './model/constants.js'
import { num } from './model/util.js'
import { decisionLabel, sourceLabel } from './model/format.js'
import { computeVisibleRange, planRender } from './model/table.js'
import { statsCards, breakdowns, dateOptions, resolveViewDate } from './model/stats.js'
import { h, copyLocator, setListStatus } from './dom.js'
import { openDrawer } from './render-drawer.js'
import { state, ui } from './app-state.js'

/**
 * 渲染统计卡与明细。
 * @param {object} summary
 */
export function renderStats(summary?: any) {
  const target = ui()
  if (target === null) return
  target.statsCards.replaceChildren(...statsCards(summary).map((card?: any) => {
    const box = h('div', 'stat-card')
    box.setAttribute('role', 'group')
    box.setAttribute('aria-label', card.ariaLabel)
    box.append(h('div', 'stat-label', card.label), h('div', 'stat-value', card.value))
    if (card.hint !== '') box.append(h('div', 'stat-hint', card.hint))
    return box
  }))
  const groups: any = []
  for (const group of breakdowns(summary)) {
    if (group.items.length === 0) continue
    const box = h('section', 'stat-breakdown')
    box.append(h('h3', 'stat-breakdown-title', group.title))
    const list = h('ul', 'stat-breakdown-list')
    for (const item of group.items) {
      const row = h('li', 'stat-breakdown-row')
      row.append(h('span', 'stat-breakdown-label', item.label), h('span', 'stat-breakdown-value', String(item.value)))
      list.append(row)
    }
    box.append(list)
    groups.push(box)
  }
  target.statsBreakdown.replaceChildren(...groups)
}

/**
 * 重建下拉选项（保持当前选中值）。
 * @param {HTMLSelectElement} select
 * @param {{value: string, label: string}[]} options
 * @param {string} allLabel
 */
export function fillSelect(select?: any, options?: any, allLabel?: any) {
  const previous = select.value
  const nodes: any = []
  const all = h('option', '', allLabel)
  all.value = ''
  nodes.push(all)
  for (const option of options) {
    const node = h('option', '', option.label)
    node.value = option.value
    nodes.push(node)
  }
  select.replaceChildren(...nodes)
  const values = options.map((option?: any) => option.value)
  select.value = values.includes(previous) ? previous : ''
}

/**
 * 渲染日期下拉（保留当前选中的日期；无匹配时选最近一天）。
 * @param {object} summary
 */
export function renderDates(summary?: any) {
  const target = ui()
  if (target === null) return
  const previous = target.dateSelect.value
  const options = dateOptions(summary)
  const nodes = options.map((option?: any) => {
    const node = h('option', '', option.label)
    node.value = option.value
    return node
  })
  if (nodes.length === 0) {
    const node = h('option', '', '当日无记录')
    node.value = ''
    nodes.push(node)
  }
  target.dateSelect.replaceChildren(...nodes)
  const values = options.map((option?: any) => option.value)
  const selected = resolveViewDate(summary, previous)
  if (values.includes(selected)) target.dateSelect.value = selected
}

/**
 * 一次 summary 响应的收尾：状态与统计（日期/下拉选项由 refreshSummary 负责）。
 * @param {object} summaryAll 无会话过滤的全量 summary（下拉选项来源）
 * @param {object} summaryStats 当前筛选下的 summary（统计卡/明细来源）
 */
export function applySummary(summaryAll?: any, summaryStats?: any) {
  const target = ui()
  if (target === null) return
  state.summaryAll = summaryAll
  state.summary = summaryStats
  renderStats(summaryStats)
  const trust = (summaryAll.trust !== null && typeof summaryAll.trust === 'object') ? summaryAll.trust : {}
  target.tokenStatus.textContent = trust.enabled === true
    ? `本地回环 · 信任规则 ${num(trust.rules)} 条`
    : '本地回环 · 无需令牌'
  target.tokenStatus.title = trust.enabled === true ? '信任规则已启用' : '面板仅监听回环地址，无需令牌'
}

/**
 * 渲染可视行（只渲染窗口内的行，WP-B3）。
 */
export function renderList() {
  const target = ui()
  if (target === null) return
  const total = state.rows.length
  const range = computeVisibleRange({
    scrollTop: target.listViewport.scrollTop,
    viewportHeight: target.listViewport.clientHeight,
    total,
  })
  const plan = planRender(state.rows, range)
  target.listSpacer.style.height = `${plan.totalPx}px`
  target.listRows.style.transform = `translateY(${plan.offsetPx}px)`
  const nodes = plan.rows.map((row?: any, offset?: any) => buildRowNode(row, plan.start + offset))
  target.listRows.replaceChildren(...nodes)
  if (total === 0 && !state.loading) setListStatus(EMPTY_LIST_TEXT)
  target.listFooter.textContent = state.list.reachedMax ? MAX_ROWS_TEXT : ''
}

/**
 * 建一行 DOM。
 * @param {object} row
 * @param {number} index
 * @returns {HTMLElement}
 */
export function buildRowNode(row?: any, index?: any) {
  const node = h('div', 'row')
  node.setAttribute('role', 'listitem')
  node.setAttribute('aria-label', row.ariaLabel)
  node.dataset.index = String(index)
  if (row.pinned) node.classList.add('row-pinned')
  if (row.kind === 'tool-call') node.classList.add('row-tool-call')
  if (row.kind !== 'tool-call' && row.decision !== '') node.classList.add(`decision-${row.decision}`)
  if (state.drawer.open && state.drawer.index === index) node.classList.add('row-active')
  const idNode = h('span', 'row-id', row.idText)
  if (row.kind === 'tool-call') {
    idNode.title = `会话日志 seq ${row.seq}（插件工具调用，不参与审计动作）`
  } else {
    idNode.title = row.locator === '' ? '无序号' : `定位符 ${row.locator}（点击复制）`
    idNode.addEventListener('click', (event?: any) => {
      event.stopPropagation()
      void copyLocator(row.locator)
    })
  }
  const badgeClass = row.kind === 'tool-call'
    ? (row.isError ? 'badge badge-call-error' : 'badge badge-call')
    : `badge badge-${row.decision === '' ? 'unknown' : row.decision}`
  node.append(
    idNode,
    h('span', 'row-clock', row.clock),
    h('span', 'row-tool', row.tool),
    h('span', badgeClass, row.decisionLabel),
    h('span', 'row-source', row.sourceLabel),
    h('span', 'row-summary', row.summary),
  )
  if (row.misjudge) node.append(h('span', 'badge badge-flag', '误判'))
  node.tabIndex = 0
  node.addEventListener('click', () => { void openDrawer(index) })
  node.addEventListener('keydown', (event?: any) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      void openDrawer(index)
    }
  })
  return node
}
