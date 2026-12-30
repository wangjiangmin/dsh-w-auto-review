/**
 * src/webpanel/page/mount.ts —— mount DOM 子模块
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { POLL_INTERVAL_MS } from './model/constants.js'
import { collectDom } from './dom.js'
import { renderList } from './render-list.js'
import { closeDrawer, moveDrawer } from './render-drawer.js'
import { loadPage, bootstrap, exportAs, onFiltersChanged, reload, pollOnce } from './reload.js'
import { state, ui, setDom, app } from './app-state.js'

/**
 * 接线事件。
 */
export function wireEvents() {
  const target = ui()
  if (target === null) return
  target.dateSelect.addEventListener('change', () => { void reload({ withSummary: true }) })
  target.filterSession.addEventListener('change', () => { void reload({ withSummary: true }) })
  target.filterDecision.addEventListener('change', () => { void reload({ withSummary: false }) })
  target.filterTool.addEventListener('change', () => { void reload({ withSummary: false }) })
  target.filterQ.addEventListener('input', onFiltersChanged)
  target.toggleToolCalls.addEventListener('change', () => { void reload({ withSummary: false }) })
  target.filterReset.addEventListener('click', () => {
    target.filterQ.value = ''
    target.filterSession.value = ''
    target.filterDecision.value = ''
    target.filterTool.value = ''
    target.toggleToolCalls.checked = false
    void reload({ withSummary: true })
  })
  target.exportJson.addEventListener('click', () => { void exportAs('json') })
  target.exportCsv.addEventListener('click', () => { void exportAs('csv') })
  target.followLatest.addEventListener('change', () => {
    state.followLatest = target.followLatest.checked === true
    state.lastPollAt = 0
  })
  target.listViewport.addEventListener('scroll', () => {
    renderList()
    const node = target.listViewport
    if (node.scrollTop + node.clientHeight >= node.scrollHeight - 200) {
      void loadPage(false)
    }
  })
  target.drawerClose.addEventListener('click', () => closeDrawer())
  target.drawer.addEventListener('click', (event?: any) => {
    if (event.target === target.drawer) closeDrawer()
  })
  document.addEventListener('keydown', (event?: any) => {
    if (!state.drawer.open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      closeDrawer()
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      moveDrawer(1)
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveDrawer(-1)
    }
  })
  window.addEventListener('resize', () => renderList())
  document.addEventListener('visibilitychange', () => {
    if (document.hidden !== true) state.lastPollAt = 0
  })
}

/**
 * 页面入口。
 */
export function mount() {
  const d = collectDom()
  if (d === null) return
  setDom(d)
  state.followLatest = d.followLatest.checked === true
  state.base = document.baseURI
  wireEvents()
  void bootstrap()
  app.pollTimer = setInterval(() => { void pollOnce() }, POLL_INTERVAL_MS)
}
