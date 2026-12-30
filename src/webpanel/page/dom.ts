/**
 * src/webpanel/page/dom.ts —— dom DOM 子模块
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { text } from './model/util.js'
import { ui } from './app-state.js'

/**
 * 取 DOM 引用；缺任何一个必需节点都返回 null（页面骨架被改坏时优雅降级）。
 * @returns {object|null}
 */
export function collectDom() {
  const ids: any = {
    banner: 'page-banner',
    dateSelect: 'date-select',
    followLatest: 'follow-latest',
    tokenStatus: 'token-status',
    statsCards: 'stats-cards',
    statsBreakdown: 'stats-breakdown',
    filterSession: 'filter-session',
    filterDecision: 'filter-decision',
    filterTool: 'filter-tool',
    filterQ: 'filter-q',
    filterReset: 'filter-reset',
    toggleToolCalls: 'toggle-tool-calls',
    exportJson: 'export-json',
    exportCsv: 'export-csv',
    listStatus: 'list-status',
    listViewport: 'list-viewport',
    listSpacer: 'list-spacer',
    listRows: 'list-rows',
    listFooter: 'list-footer',
    drawer: 'drawer',
    drawerTitle: 'drawer-title',
    drawerBody: 'drawer-body',
    drawerClose: 'drawer-close',
    toast: 'toast',
  }
  /** @type {Record<string, HTMLElement>} */
  const nodes: any = {}
  for (const key of Object.keys(ids)) {
    const node = document.getElementById(ids[key])
    if (node === null) return null
    nodes[key] = node
  }
  return nodes
}

/**
 * 建节点的小工具（只用 textContent，不拼 HTML 字符串）。
 * @param {string} tag
 * @param {string} [className]
 * @param {unknown} [content]
 * @returns {HTMLElement}
 */
export function h(tag?: any, className: any = '', content: any = null) {
  const node = document.createElement(tag)
  if (className !== '') node.className = className
  if (content !== null && content !== undefined) node.textContent = String(content)
  return node
}

/**
 * 生成模块编号徽标，便于用户按编号反馈界面问题。
 * @param {string} moduleId
 * @returns {HTMLElement}
 */
export function moduleTag(moduleId?: any) {
  return h('span', 'module-tag', moduleId)
}

/**
 * 生成带模块编号的标题节点（编号与文本是两个子节点，后续不会被 textContent 覆盖）。
 * @param {string} tag
 * @param {string} moduleId
 * @param {string} label
 * @param {string} [className]
 * @returns {HTMLElement}
 */
export function moduleHeading(tag?: any, moduleId?: any, label?: any, className: any = '') {
  const node = h(tag, className, null)
  node.append(moduleTag(moduleId), h('span', '', label))
  return node
}

/**
 * 生成带模块编号的小标题行。
 * @param {string} moduleId
 * @param {string} label
 * @returns {HTMLElement}
 */
export function moduleCaption(moduleId?: any, label?: any) {
  const node = h('div', 'module-caption', null)
  node.append(moduleTag(moduleId), h('span', '', label))
  return node
}

/**
 * 整页提示（403 等阻断性错误）。绝不白屏。
 * @param {string} message
 */
export function showBanner(message?: any) {
  const target = ui()
  if (target === null) return
  target.banner.textContent = message
  target.banner.hidden = false
}

/** 关掉整页提示。 */
export function clearBanner() {
  const target = ui()
  if (target === null) return
  target.banner.hidden = true
  target.banner.textContent = ''
}

/**
 * 轻提示。
 * @param {string} message
 * @param {number} [ms]
 */
export function toast(message?: any, ms: any = 3200) {
  const target = ui()
  if (target === null) return
  target.toast.textContent = text(message)
  target.toast.hidden = false
  window.setTimeout(() => {
    target.toast.hidden = true
  }, ms)
}

/**
 * 复制定位符（列表标识符点击）：优先 Clipboard API，失败退回 execCommand。
 * @param {string} locator
 * @returns {Promise<void>}
 */
export async function copyLocator(locator?: any) {
  const value = text(locator)
  if (value === '') return
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(value)
      toast(`已复制定位符：${value}`)
      return
    }
  } catch {
    // 落到下面的兜底
  }
  try {
    const area = document.createElement('textarea')
    area.value = value
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    document.execCommand('copy')
    area.remove()
    toast(`已复制定位符：${value}`)
  } catch {
    toast(`复制失败，请手动记录：${value}`)
  }
}

/**
 * 列表区状态行。
 * @param {string} message
 */
export function setListStatus(message?: any) {
  const target = ui()
  if (target === null) return
  target.listStatus.textContent = text(message)
}

/**
 * 下载文本（Blob + 临时 a 标签；不写浏览器存储）。
 * @param {string} content
 * @param {string} filename
 * @param {string} mime
 */
export function downloadText(content?: any, filename?: any, mime?: any) {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
}
