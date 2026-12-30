/**
 * src/webpanel/api/shared.ts —— api 层共享的取值域常量与工具（自旧 api.js 模块级区域逐字迁移）。
 */
/** 按日缓存上限（§8：最多缓存 3 天）。 */
export const MAX_CACHED_DAYS = 3

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u

/** session 名：字母/数字/._-，禁止纯点号与首尾点（路径语义）；'..' 另经 resolveSession 显式拒绝。 */
export const SESSION_RE = /^(?!\.)(?!.*\.$)[A-Za-z0-9._-]{1,80}$/u

export const TOOL_RE = /^[A-Za-z0-9_.:-]{1,64}$/u

export const DECISIONS = new Set(['allow', 'deny', 'ask'])

export const SOURCES = new Set(['rules', 'ast', 'ai', 'cache', 'exhausted', 'abort', 'autonomy', 'trust', 'review-failure', 'sandbox', 'tool-call'])

export const Q_MAX = 120

/** 400 便捷构造。 */
export function badRequest(message?: any, detail?: any) {
  return { error: { status: 400, code: 'bad_request', message, ...(detail === undefined ? {} : { detail }) } }
}

/** 从（已打码的）args 摘要里粗提脚本路径；approve 的最后兜底。 */
export function extractPathFromArgs(args?: any) {
  if (typeof args !== 'string' || args === '') return undefined
  const match = args.match(/(?:[A-Za-z]:[\\/]|\/)[^\s'"`;|&<>]+\.(?:mjs|cjs|js|ts|ps1|sh|py|bat|cmd)\b/iu)
  return match === null ? undefined : match[0]
}

/** 正整数兜底。 */
export function positiveInt(value?: any, fallback?: any) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback
}
