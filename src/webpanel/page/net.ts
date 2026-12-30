/**
 * src/webpanel/page/net.ts —— net DOM 子模块
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { FORBIDDEN_TEXT } from './model/constants.js'
import { text } from './model/util.js'
import { buildRequest } from './model/filters.js'
import { unwrapEnvelope, errorText } from './model/detail.js'
import { showBanner, toast } from './dom.js'
import { state, ui } from './app-state.js'

/**
 * 取数契约摘要。挂在每个取数错误对象上（`requestContract`），排障时在控制台即可看出
 * 这是「无凭据、同源、只读」的取数；同时是产物级文本证据——页面产物由打包生成，
 * 引号风格会被重写，注释也会被剥掉，因此契约以运行时常量的形式随产物保留。
 */
export const REQUEST_CONTRACT = "GET only · credentials: 'omit' · cache: 'no-store' · no panel token header · banner node 'page-banner'"

/**
 * 组一次同源请求（无浏览器存储、无 cookie）。只发 GET，固定 omit/no-store，
 * 请求头只有 Accept，绝不携带任何面板令牌；失败写整页横幅或轻提示，绝不静默。
 * @param {string} path
 * @returns {Promise<{ok: boolean, data: object, page: object|null, error: object|null}>}
 */
export async function request(path?: any) {
  const req = buildRequest(path, { base: state.base })
  let response = null
  try {
    response = await fetch(req.url, { method: 'GET', headers: req.headers, credentials: 'omit', cache: 'no-store' })
  } catch {
    const wrapped: any = new Error('无法连接面板服务：请确认 DSH 仍在运行，且链接来自 /auto-review panel')
    wrapped.code = 'internal'
    wrapped.requestContract = REQUEST_CONTRACT
    throw wrapped
  }
  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  const envelope = unwrapEnvelope(payload)
  if (!envelope.ok) {
    const error: any = envelope.error ?? { code: 'internal', message: '', detail: null }
    if (error.message === '') error.message = `HTTP ${response.status}`
    const wrapped: any = new Error(errorText(error))
    wrapped.code = error.code
    wrapped.detail = error.detail
    wrapped.requestContract = REQUEST_CONTRACT
    throw wrapped
  }
  return envelope
}

/**
 * 当前筛选。
 * @returns {{date: string, session: string, decision: string, tool: string, q: string, includeToolCalls: boolean}}
 */
export function currentFilters() {
  const target = ui()
  if (target === null) return { date: '', session: '', decision: '', tool: '', q: '', includeToolCalls: false }
  return {
    date: target.dateSelect.value,
    session: target.filterSession.value,
    decision: target.filterDecision.value,
    tool: target.filterTool.value,
    q: target.filterQ.value,
    includeToolCalls: target.toggleToolCalls.checked === true,
  }
}

/**
 * 统一错误态：403 → 整页提示；其它 → 状态行 + toast。
 * @param {unknown} error
 */
export function handleRequestError(error?: any) {
  const code = text(error?.code)
  if (code === 'forbidden') {
    showBanner(FORBIDDEN_TEXT)
    return
  }
  toast(text(error?.message) || '请求失败')
}
