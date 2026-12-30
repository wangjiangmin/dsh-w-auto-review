/**
 * ui/api.ts — 面板侧宿主回环 HTTP（自 `lib/client/client.js` 迁移，逐行等价）。
 *
 * 端点（不直读磁盘，全部走 webpanel 路由）：
 *   GET  <prefix>/api/plugin/state?sessionId=…
 *   POST <prefix>/api/plugin/session-settings { sessionId, patch }
 * 图标来自同一条路由的 /api/plugin/icon/<state>（透明彩色 PNG，<img> 原色显示）。
 * `postPatch` 是会话设置 PATCH 的唯一入口，`sessionStateStore` 依赖它作为唯一写入方。
 */

import { PREFIX } from './prefix.js'

/** 会话状态的宿主返回结构（面板只读消费，字段与 host-api 的 state payload 对齐）。 */
export interface SessionStatePayload {
  language?: string
  badge?: { state?: string }
  inherited?: boolean
  effective?: {
    mode?: string
    modeSource?: string
    allowedDirsEnabled?: boolean
    allowedDirs?: string[]
    allowedServicesEnabled?: boolean
    allowedServices?: string[]
    [key: string]: unknown
  }
  readonly?: Array<{ key: string; label: string; value: unknown }>
  panelBaseUrl?: string | null
  [key: string]: unknown
}

/** 拉取宿主状态。 */
export async function fetchState(sessionId?: string | null): Promise<SessionStatePayload> {
  const query = sessionId === undefined || sessionId === null ? '' : `?sessionId=${encodeURIComponent(sessionId)}`
  const response = await fetch(`${PREFIX}/api/plugin/state${query}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`状态接口 HTTP ${response.status}`)
  const payload = await response.json()
  if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
    throw new Error(payload?.error?.message ?? '状态接口返回不合法')
  }
  return payload.data
}

/** 写会话级覆盖（POST）。 */
export async function postPatch(path: string, body: unknown): Promise<any> {
  const response = await fetch(`${PREFIX}${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  })
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}`)
  }
  if (!response.ok || payload?.ok !== true) {
    const detail = payload?.error?.detail
    const extra = Array.isArray(detail) ? `（${detail.map((item: any) => item.message).join('；')}）` : ''
    throw new Error(`${payload?.error?.message ?? `HTTP ${response.status}`}${extra}`)
  }
  return payload.data
}

/** 通用 GET：全局配置 / 工具清单 / 服务清单共用（非 2xx 或 ok!==true 抛错）。 */
export async function getJson(path: string): Promise<any> {
  const response = await fetch(`${PREFIX}${path}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  })
  let payload: any = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok || payload?.ok !== true) {
    throw new Error(payload?.error?.message ?? `HTTP ${response.status}`)
  }
  return payload.data
}
