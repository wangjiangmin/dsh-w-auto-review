/**
 * src/webpanel/page/render-context.ts —— render-context DOM 子模块
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { text } from './model/util.js'
import { parseReviewContext } from './model/detail.js'
import { h, moduleTag, moduleHeading } from './dom.js'

/**
 * 「标题 + 长文本」区块。
 * @param {{label: string, text: string, chars: number, empty: boolean}} section
 * @param {string} emptyHint
 * @returns {HTMLElement}
 */
export function longTextSection(section?: any, emptyHint?: any, moduleId: any = '') {
  const box = h('section', 'drawer-section')
  box.append(moduleId === '' ? h('h4', '', section.label) : moduleHeading('h4', moduleId, section.label))
  if (section.empty) box.append(h('p', 'drawer-hint', emptyHint))
  else box.append(h('pre', 'drawer-pre', section.text))
  return box
}

/** 尝试把字符串字段当 JSON 美化；不是 JSON 就原样返回。 */
export function prettyMaybe(value?: any) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  try {
    const parsed = JSON.parse(value)
    if (parsed === null || typeof parsed !== 'object') return value
    return JSON.stringify(parsed, null, 2)
  } catch {
    return value
  }
}

export const CONTEXT_LABELS: any = [
  ['tool', '工具'],
  ['scope', '作用域'],
  ['cwd', '工作目录'],
  ['workspaceRoot', '工作区根'],
  ['declaredIntent', '声明意图'],
]

/**
 * 渲染「送审上下文」：能解析成 JSON 就按「摘要 + 参数 + 最近对话 + 其它字段」分区展示，
 * 解析失败（例如预览被截断）退回等宽文本，保证任何情况下都有内容可看。
 *
 * v0.8.2 回归修复：参数名从 `text` 改为 `raw`。原参数名遮蔽了模块级工具函数 `text()`，
 * 导致 `data.outsidePaths.map((v) => text(v))` 与 `text(turn?.role)` 抛 TypeError，
 * 整个抽屉在「送审上下文」处中断，AST / 关联信息 / 展开按钮全部不渲染。
 * @param {unknown} raw
 * @returns {HTMLElement}
 */
export function renderContextText(raw?: any) {
  const box = h('div', 'ctx-box')
  const source = typeof raw === 'string' ? raw : ''
  const data = parseReviewContext(source)
  if (data === null) {
    box.append(h('pre', 'drawer-pre', source))
    return box
  }
  if (data.contextUnavailable === true) {
    box.append(h('p', 'drawer-hint', '上下文不可用（消息派生失败）'))
  }
  const pairs: any = []
  for (const [key, label] of CONTEXT_LABELS) {
    const value = data[key]
    if (typeof value === 'string' && value.trim() !== '') pairs.push([label, value.trim()])
  }
  const outside = Array.isArray(data.outsidePaths) ? data.outsidePaths.map((value?: any) => text(value)).filter((value?: any) => value !== '') : []
  if (outside.length > 0) pairs.push(['越界路径', outside.join('、')])
  if (pairs.length > 0) {
    const section = h('section', 'ctx-section')
    section.append(moduleHeading('h4', 'C1', '摘要'))
    const dl = h('dl', 'ctx-kv')
    for (const [label, value] of pairs) dl.append(h('dt', '', label), h('dd', '', value))
    section.append(dl)
    box.append(section)
  }
  if (data.arguments !== undefined) {
    const section = h('section', 'ctx-section')
    section.append(moduleHeading('h4', 'C2', '参数'))
    const pretty = prettyMaybe(typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments, null, 2))
    section.append(h('pre', 'drawer-pre ctx-pre', pretty === '' ? '（空）' : pretty))
    box.append(section)
  }
  if (Array.isArray(data.recent) && data.recent.length > 0) {
    const section = h('section', 'ctx-section')
    section.append(moduleHeading('h4', 'C3', `最近对话（${data.recent.length} 轮）`))
    const recentOmitted = data.recentOmitted
    if (recentOmitted !== null && typeof recentOmitted === 'object') {
      const om = Number(recentOmitted.messages) || 0
      const oc = Number(recentOmitted.chars) || 0
      if (om > 0 || oc > 0) section.append(h('p', 'drawer-hint', `已省略历史 ${om} 条 / ${oc} 字符`))
    }
    for (const turn of data.recent) {
      const row = h('div', 'ctx-turn')
      const role = text(turn?.role) || '未知'
      row.append(h('span', `ctx-role ctx-role-${role}`, role))
      const turnOmitted = Number(turn?.omittedChars)
      if (Number.isFinite(turnOmitted) && turnOmitted > 0) {
        row.append(h('span', 'ctx-omitted', `（已省略 ${turnOmitted} 字符）`))
      }
      const body = typeof turn?.text === 'string' ? turn.text : (JSON.stringify(turn, null, 2) ?? '')
      row.append(h('pre', 'drawer-pre ctx-pre', body))
      section.append(row)
    }
    box.append(section)
  }
  if (Array.isArray(data.latestRoundToolCalls) && data.latestRoundToolCalls.length > 0) {
    const section = h('section', 'ctx-section')
    section.append(moduleHeading('h4', 'C4', `本轮工具调用（${data.latestRoundToolCalls.length} 条）`))
    const toolOmitted = data.latestRoundToolCallsOmitted
    if (toolOmitted !== null && typeof toolOmitted === 'object') {
      const om = Number(toolOmitted.toolCalls) || 0
      const oc = Number(toolOmitted.chars) || 0
      if (om > 0 || oc > 0) section.append(h('p', 'drawer-hint', `已省略 ${om} 条 / ${oc} 字符`))
    }
    for (const call of data.latestRoundToolCalls) {
      const row = h('div', 'ctx-turn')
      const name = text(call?.name) || '未知'
      row.append(h('span', 'ctx-role', name))
      if (call?.failed === true) row.append(h('span', 'ctx-omitted', '失败'))
      const args = typeof call?.args === 'string' ? call.args : (JSON.stringify(call?.args ?? '', null, 2) ?? '')
      row.append(h('pre', 'drawer-pre ctx-pre', args))
      section.append(row)
    }
    box.append(section)
  }
  const contextOmitted = data.contextOmitted
  if (contextOmitted !== null && typeof contextOmitted === 'object') {
    const pieces: any = []
    const rec = contextOmitted.recent
    if (rec && typeof rec === 'object') {
      const om = Number(rec.messages) || 0
      const oc = Number(rec.chars) || 0
      if (om > 0 || oc > 0) pieces.push(`省略 ${om} 条对话`)
    }
    const tc = contextOmitted.toolCalls
    if (tc && typeof tc === 'object') {
      const om = Number(tc.toolCalls) || 0
      const oc = Number(tc.chars) || 0
      if (om > 0 || oc > 0) pieces.push(`省略 ${om} 条工具调用`)
    }
    const fields = Array.isArray(contextOmitted.fields) ? contextOmitted.fields : []
    const dropped = Array.isArray(contextOmitted.droppedFields) ? contextOmitted.droppedFields : []
    const fieldCount = fields.length + dropped.length
    if (fieldCount > 0) pieces.push(`省略 ${fieldCount} 个字段`)
    if (pieces.length > 0) {
      const section = h('section', 'ctx-section')
      const hint = h('p', 'drawer-hint', null)
      hint.append(moduleTag('C5'), h('span', '', `审计收缩：${pieces.join(' / ')}`))
      section.append(hint)
      if (fieldCount > 0) {
        const details = h('details', 'ctx-details')
        details.open = true
        details.append(h('summary', '', `字段明细（${fieldCount}）`))
        details.append(h('pre', 'drawer-pre ctx-pre', JSON.stringify({ fields, droppedFields: dropped }, null, 2)))
        section.append(details)
      }
      box.append(section)
    }
  }
  const known = new Set([
    ...CONTEXT_LABELS.map(([key]) => key),
    'outsidePaths', 'arguments', 'recent',
    'recentOmitted', 'latestRoundToolCalls', 'latestRoundToolCallsOmitted',
    'contextUnavailable', 'contextOmitted',
  ])
  const rest: any = {}
  for (const [key, value] of Object.entries(data)) if (!known.has(key)) rest[key] = value
  if (Object.keys(rest).length > 0) {
    const section = h('section', 'ctx-section')
    section.append(moduleHeading('h4', 'C6', '其它字段'))
    section.append(h('pre', 'drawer-pre ctx-pre', JSON.stringify(rest, null, 2)))
    box.append(section)
  }
  return box
}
