/**
 * src/webpanel/page/render-drawer.ts —— render-drawer DOM 子模块
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { ROW_HEIGHT, EMPTY_DETAIL_TEXT } from './model/constants.js'
import { text } from './model/util.js'
import { buildEntryPath } from './model/filters.js'
import { formatStamp } from './model/format.js'
import { sessionDisplay } from './model/stats.js'
import { toDetailVM } from './model/detail.js'
import { h, moduleHeading, moduleCaption, toast, copyLocator } from './dom.js'
import { request } from './net.js'
import { renderList } from './render-list.js'
import { longTextSection, renderContextText } from './render-context.js'
import { state, ui } from './app-state.js'

/**
 * 打开详情抽屉。
 * @param {number} index
 */
export async function openDrawer(index?: any) {
  const target = ui()
  if (target === null) return
  const row = state.rows[index]
  if (row === undefined) return
  if (row.kind === 'tool-call' && row.toolCall !== null) {
    state.drawer = {
      open: true,
      index,
      entry: { ...row.toolCall, kind: 'tool-call' },
      extras: null,
      full: null,
      loading: false,
      error: '',
    }
    target.drawer.hidden = false
    renderDrawer()
    renderList()
    return
  }
  state.drawer = { open: true, index, entry: null, extras: null, full: null, loading: true, error: '' }
  target.drawer.hidden = false
  renderDrawer()
  renderList()
  try {
    // M6 详情抽屉默认直接取完整送审上下文，不再先展示 4096 字符预览再让用户点「展开全文」。
    const envelope = await request(buildEntryPath({ date: row.date, sid: row.sid, i: row.i, context: 'full' }))
    state.drawer.entry = envelope.data.entry ?? null
    state.drawer.extras = { marks: envelope.data.marks, related: envelope.data.related }
    state.drawer.full = envelope.data.entry ?? null
    state.drawer.loading = false
    state.drawer.error = ''
  } catch (error) {
    state.drawer.loading = false
    state.drawer.error = text(error?.message) || '详情加载失败'
  }
  renderDrawer()
}

/**
 * 展开全文 context（`?context=full`）。
 */
export async function expandContext() {
  const row = state.rows[state.drawer.index]
  const entry = state.drawer.entry
  if (row === undefined || entry === null) return
  try {
    const envelope = await request(buildEntryPath({ date: row.date, sid: row.sid, i: row.i, context: 'full' }))
    state.drawer.full = envelope.data.entry ?? null
    renderDrawer()
  } catch (error) {
    toast(text(error?.message) || '展开失败')
  }
}

/** 关闭抽屉。 */
export function closeDrawer() {
  const target = ui()
  if (target === null) return
  state.drawer = { open: false, index: -1, entry: null, extras: null, full: null, loading: false, error: '' }
  target.drawer.hidden = true
  renderList()
}

/**
 * 抽屉内上下切换。
 * @param {number} step
 */
export function moveDrawer(step?: any) {
  if (!state.drawer.open) return
  const next = state.drawer.index + step
  if (next < 0 || next >= state.rows.length) return
  const viewport = ui()?.listViewport
  if (viewport !== undefined && viewport !== null) {
    const top = next * ROW_HEIGHT
    const bottom = top + ROW_HEIGHT
    if (top < viewport.scrollTop) viewport.scrollTop = top
    else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight
  }
  void openDrawer(next)
}

/**
 * 渲染插件工具调用详情（列表 DTO 已带参数与结果，无需再请求）。
 * @param {object} entry
 * @returns {HTMLElement[]}
 */
export function renderToolCallDrawer(entry?: any) {
  const parts: any = []
  parts.push(moduleCaption('D1', '工具调用记录'))
  parts.push(h('div', 'drawer-subtitle', sessionDisplay(entry)))
  const meta = h('dl', 'drawer-meta')
  const rows: any = [
    ['时间', formatStamp(entry.ts)],
    ['工具', text(entry.tool) || '—'],
    ['会话', sessionDisplay(entry)],
    ['调用 ID', text(entry.callId) || '—'],
    ['会话日志序号', Number.isInteger(entry.seq) && entry.seq >= 0 ? String(entry.seq) : '—'],
    ['结果状态', entry.isError === true ? '失败（isError）' : '已返回'],
  ]
  for (const [label, value] of rows) meta.append(h('dt', '', label), h('dd', '', value))
  parts.push(meta)

  const args = h('section', 'drawer-section')
  args.append(moduleHeading('h4', 'D4', '调用参数'))
  if (text(entry.params) === '') {
    args.append(h('p', 'drawer-hint', '无参数记录'))
  } else {
    args.append(h('pre', 'drawer-pre', text(entry.params)))
    if (entry.paramsTruncated === true) args.append(h('p', 'drawer-hint', '参数已截断'))
  }
  parts.push(args)

  const result = h('section', 'drawer-section')
  result.append(moduleHeading('h4', 'D5', '调用结果'))
  if (text(entry.result) === '') {
    result.append(h('p', 'drawer-hint', '未找到对应的结果记录'))
  } else {
    result.append(h('pre', 'drawer-pre', text(entry.result)))
    if (entry.resultTruncated === true) result.append(h('p', 'drawer-hint', '结果已截断'))
  }
  parts.push(result)
  return parts
}

/**
 * 渲染抽屉（loading / error / 详情）。
 */
export function renderDrawer() {
  const target = ui()
  if (target === null) return
  const drawer = state.drawer
  if (!drawer.open) {
    target.drawerBody.replaceChildren()
    target.drawerTitle.textContent = ''
    return
  }
  if (drawer.loading) {
    target.drawerTitle.textContent = '加载中…'
    target.drawerBody.replaceChildren(h('div', 'drawer-hint', '正在读取详情…'))
    return
  }
  if (drawer.error !== '') {
    target.drawerTitle.textContent = '详情加载失败'
    const box = h('div', 'drawer-error')
    box.append(h('div', '', drawer.error))
    const retry = h('button', 'button', '重试')
    retry.type = 'button'
    retry.addEventListener('click', () => { void openDrawer(drawer.index) })
    box.append(retry)
    target.drawerBody.replaceChildren(box)
    return
  }
  const entry = drawer.entry
  if (entry === null) {
    target.drawerTitle.textContent = '详情'
    target.drawerBody.replaceChildren(h('div', 'drawer-hint', EMPTY_DETAIL_TEXT))
    return
  }
  if (entry.kind === 'tool-call') {
    target.drawerTitle.textContent = `${text(entry.tool) || '—'} · 工具调用`
    target.drawerBody.replaceChildren(...renderToolCallDrawer(entry))
    return
  }
  const vm = toDetailVM(entry, {
    marks: drawer.extras?.marks,
    related: drawer.extras?.related,
    full: drawer.full,
  })
  target.drawerTitle.textContent = vm.title
  const parts: any = []
  parts.push(moduleCaption('D1', '记录概要'))
  parts.push(h('div', 'drawer-subtitle', vm.subtitle))

  const rawIndex = Number.isInteger(entry.i) ? entry.i : -1
  if (rawIndex >= 0) {
    const locator = `${text(entry.date) || '—'}/${text(entry.sid) || 'unknown'}#${rawIndex}`
    const locatorBox = h('div', 'drawer-locator')
    locatorBox.append(h('span', 'drawer-locator-label', '定位符'))
    const locatorButton = h('button', 'drawer-locator-value', locator)
    locatorButton.type = 'button'
    locatorButton.title = '点击复制，用于让 AI 直接定位这条审计记录'
    locatorButton.addEventListener('click', () => { void copyLocator(locator) })
    locatorBox.append(locatorButton)
    parts.push(locatorBox)
  }

  const meta = h('dl', 'drawer-meta')
  for (const row of vm.rows) {
    meta.append(h('dt', '', row.label), h('dd', '', row.value))
  }
  parts.push(meta)

  if (vm.outside.length > 0) {
    const outside = h('section', 'drawer-section')
    outside.append(moduleHeading('h4', 'D2', '工作区外路径'))
    const list = h('ul', 'drawer-outside')
    for (const value of vm.outside) list.append(h('li', '', value))
    outside.append(list)
    parts.push(outside)
  }

  if (vm.scriptVerification.present) {
    const verification = vm.scriptVerification
    const box = h('section', 'drawer-section')
    box.append(moduleHeading('h4', 'D3', '脚本核验'))
    const meta = h('dl', 'drawer-meta')
    for (const row of verification.rows) meta.append(h('dt', '', row.label), h('dd', '', row.value))
    box.append(meta)
    if (verification.scripts.length > 0) {
      const list = h('ul', 'drawer-scripts')
      for (const row of verification.scripts) list.append(h('li', '', row.label))
      box.append(list)
    }
    // v0.9.44：长脚本子会话只读分析报告（用途/机制/风险 + 复用与有效期）。
    const analysis = verification.analysis
    if (analysis && (analysis.analyses.length > 0 || analysis.failures.length > 0)) {
      const heading = h('h5', 'drawer-subheading', `长脚本只读分析${analysis.budgetMs !== null ? `（放宽审查超时预算 ${analysis.budgetMs} ms）` : ''}`)
      box.append(heading)
      const list = h('ul', 'drawer-scripts drawer-analysis')
      for (const row of analysis.analyses) {
        if (row === null || typeof row !== 'object') continue
        const detail = (row.analysis !== null && typeof row.analysis === 'object') ? row.analysis : {}
        const li = h('li', 'drawer-analysis-item', '')
        li.append(h('strong', '', `${row.path}（${row.reused === true ? '复用缓存' : '新分析'}）`))
        if (detail.purpose) li.append(h('div', 'drawer-analysis-line', `用途：${detail.purpose}`))
        if (detail.mechanism) li.append(h('div', 'drawer-analysis-line', `机制：${detail.mechanism}`))
        if (detail.summary) li.append(h('div', 'drawer-analysis-line', `摘要：${detail.summary}`))
        const risks = Array.isArray(detail.risks) && detail.risks.length > 0 ? detail.risks.join('；') : '未列明'
        li.append(h('div', 'drawer-analysis-line', `风险：${risks}`))
        const stamps = [
          detail.model ? `模型 ${detail.model}` : '',
          row.analyzedAt ? `分析于 ${row.analyzedAt}` : '',
          row.expiresAt ? `有效期至 ${row.expiresAt}` : '',
        ].filter((part?: any) => part !== '')
        if (stamps.length > 0) li.append(h('div', 'drawer-analysis-line drawer-hint', stamps.join(' · ')))
        list.append(li)
      }
      for (const row of analysis.failures) {
        if (row === null || typeof row !== 'object') continue
        list.append(h('li', 'drawer-analysis-item', `【分析失败】${row.path}：${row.error || '未知错误'}`))
      }
      box.append(list)
    }
    parts.push(box)
  } else if (vm.scriptRefs.length > 0) {
    const scripts = h('section', 'drawer-section')
    scripts.append(moduleHeading('h4', 'D3', '脚本核验（识别到的脚本/路径）'))
    const list = h('ul', 'drawer-scripts')
    for (const ref of vm.scriptRefs) list.append(h('li', '', ref.label))
    scripts.append(list)
    parts.push(scripts)
  }

  parts.push(longTextSection(vm.args, '无参数摘要', 'D4'))
  parts.push(longTextSection(vm.reason, '无判定理由', 'D5'))

  const context = h('section', 'drawer-section')
  context.append(moduleHeading('h4', 'D6', '送审上下文'))
  if (vm.context.text === '') {
    context.append(h('p', 'drawer-hint', '该条未记录上下文'))
  } else {
    context.append(renderContextText(vm.context.text))
    if (vm.context.canExpand) {
      const button = h('button', 'button', vm.context.expandLabel)
      button.type = 'button'
      button.addEventListener('click', () => { void expandContext() })
      context.append(button)
    }
    if (vm.context.truncated) context.append(h('p', 'drawer-hint', `已截断，原文 ${vm.context.chars} 字符`))
  }
  parts.push(context)

  const ast = h('section', 'drawer-section')
  ast.append(moduleHeading('h4', 'D7', 'AST 事实'))
  if (!vm.ast.present) {
    ast.append(h('p', 'drawer-hint', '该条未记录 AST 事实'))
  } else {
    const astMeta = h('dl', 'drawer-meta')
    for (const row of vm.ast.rows) astMeta.append(h('dt', '', row.label), h('dd', '', row.value))
    ast.append(astMeta)
    if (vm.ast.factsText !== '') ast.append(h('pre', 'drawer-pre', vm.ast.factsText))
  }
  parts.push(ast)

  const related = h('section', 'drawer-section')
  related.append(moduleHeading('h4', 'D8', '关联信息'))
  const relatedMeta = h('dl', 'drawer-meta')
  relatedMeta.append(h('dt', '', '误判标记'), h('dd', '', vm.marks.misjudge ? '已标记（仅本面板统计）' : '未标记'))
  relatedMeta.append(h('dt', '', '信任规则'), h('dd', '', vm.trust.covered ? '已覆盖（工具 + 参数完全一致）' : '未覆盖'))
  relatedMeta.append(h('dt', '', '脚本档案'), h('dd', '', vm.ledger.exists ? `已建档（${vm.ledger.decision || 'allow'}）` : '未建档'))
  if (vm.ledger.path !== '') relatedMeta.append(h('dt', '', '脚本路径'), h('dd', '', vm.ledger.path))
  related.append(relatedMeta)
  parts.push(related)

  target.drawerBody.replaceChildren(...parts)
}
