/**
 * src/webpanel/api/validate.ts —— 查询参数解析与取值域校验（错误码 400/404 语义不变）。
 *
 * 自旧 lib/webpanel/api.js 的 createApi 闭包机械拆分（t8）：
 * 函数体逐字保留；闭包共享的配置取值、缓存槽与端点间互访经 ctx 注入
 * （由 index.ts 按 load → validate → dto → 端点 的依赖顺序装配）。
 */
import { DATE_RE, DECISIONS, Q_MAX, SESSION_RE, SOURCES, TOOL_RE, badRequest } from './shared.js'
import type { ApiContext } from './context.js'


export function createValidateGroup(ctx: ApiContext): Record<string, any> {
  const { datesWithData, maxLimit, pageSize, todayOf } = ctx

  /** `date`：格式非法 400；显式给出但目录不存在 404；缺省取今天。 */
  async function resolveDate(params?: any, required?: any): Promise<any> {
    const raw = params.get('date')
    if (raw === null || raw === '') {
      if (required) return badRequest('date 是必填参数（YYYY-MM-DD）')
      return { date: todayOf(), explicit: false }
    }
    if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || !DATE_RE.test(raw)) {
      return badRequest('date 必须是 YYYY-MM-DD（且不允许路径字符）')
    }
    if (!isCalendarDate(raw)) return badRequest('date 不是真实存在的日期（月份 1–12、日期须与当月匹配）')
    const dates = await datesWithData()
    if (!dates.includes(raw)) {
      return { error: { status: 404, code: 'not_found', message: `没有 ${raw} 的审计记录` } }
    }
    return { date: raw, explicit: true }
  }

  /** `session`（可选）。entry 端点用 `sid`，因此名字可配。 */
  function resolveSession(params?: any, name: any = 'session'): any {
    const raw = params.get(name)
    if (raw === null || raw === '') return { session: undefined }
    if (raw.includes('..') || !SESSION_RE.test(raw)) {
      return badRequest(`${name} 只能由字母/数字/._- 组成（1–80 字符，不带 .jsonl）`)
    }
    return { session: raw }
  }

  /** `YYYY-MM-DD` 是否是真实日历日期（挡掉 2026-13-01 / 2026-02-30）。 */
  function isCalendarDate(text?: any) {
    const [year, month, day] = text.split('-').map(Number)
    const date = new Date(Date.UTC(year, month - 1, day))
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  }

  /** 逗号分隔枚举（decision/source/tool）；`all` 或缺省 = 不过滤。 */
  function resolveEnum(params?: any, name?: any, allowed?: any): any {
    const raw = params.get(name)
    if (raw === null || raw === '' || raw === 'all') return {}
    const values = raw.split(',').map((item?: any) => item.trim()).filter((item?: any) => item !== '')
    if (values.length === 0) return {}
    for (const value of values) {
      if (allowed !== undefined && !allowed.has(value)) {
        return badRequest(`${name} 只能是 ${[...allowed].join('|')}（可逗号组合）`)
      }
      if (allowed === undefined && !TOOL_RE.test(value)) return badRequest(`${name} 格式不合法`)
    }
    return { values: new Set(values) }
  }

  /** `limit` / `cursor` / `q`。 */
  function resolvePage(params?: any): any {
    const rawLimit = params.get('limit')
    let limit = pageSize
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^\d+$/u.test(rawLimit)) return badRequest('limit 必须是整数')
      limit = Number(rawLimit)
      if (limit < 1 || limit > maxLimit) return badRequest(`limit 必须在 1–${maxLimit} 之间`)
    }
    const rawCursor = params.get('cursor')
    let cursor: any
    if (rawCursor !== null && rawCursor !== '') {
      cursor = decodeCursor(rawCursor)
      if (cursor === undefined) return badRequest('cursor 不是合法游标')
    }
    const rawQ = params.get('q')
    let q: any
    if (rawQ !== null && rawQ !== '') {
      if (rawQ.length > Q_MAX) return badRequest(`q 长度不能超过 ${Q_MAX} 字符`)
      q = rawQ.toLowerCase()
    }
    return { limit, cursor, q }
  }

  /** base64url 游标 → 对象；非法 undefined。 */
  function decodeCursor(raw?: any): any {
    try {
      const text = Buffer.from(raw, 'base64url').toString('utf8')
      if (Buffer.byteLength(text, 'utf8') > 512) return undefined
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object') return undefined
      if (parsed.v !== 1) return undefined
      if (parsed.p !== 0 && parsed.p !== 1) return undefined
      if (typeof parsed.t !== 'number' || !Number.isFinite(parsed.t)) return undefined
      if (typeof parsed.s !== 'string') return undefined
      if (!Number.isInteger(parsed.i)) return undefined
      return { v: 1, p: parsed.p, t: parsed.t, s: parsed.s, i: parsed.i }
    } catch {
      return undefined
    }
  }

  /** 排序键 → base64url 游标。 */
  function encodeCursor(key?: any) {
    return Buffer.from(JSON.stringify({ v: 1, p: key.p, t: key.t, s: key.s, i: key.i }), 'utf8').toString('base64url')
  }


  /** 过滤参数集合（entries / export 共用）。 */
  async function parseFilters(params?: any): Promise<any> {
    const resolved = await resolveDate(params, false)
    if (resolved.error !== undefined) return resolved
    const session = resolveSession(params)
    if (session.error !== undefined) return session
    const decisions = resolveEnum(params, 'decision', DECISIONS)
    if (decisions.error !== undefined) return decisions
    const sources = resolveEnum(params, 'source', SOURCES)
    if (sources.error !== undefined) return sources
    const tools = resolveEnum(params, 'tool', undefined)
    if (tools.error !== undefined) return tools
    const rawToolCalls = params.get('includeToolCalls')
    let includeToolCalls = false
    if (rawToolCalls !== null && rawToolCalls !== '') {
      if (rawToolCalls === '1' || rawToolCalls === 'true') includeToolCalls = true
      else if (rawToolCalls !== '0' && rawToolCalls !== 'false') {
        return badRequest('includeToolCalls 只能是 0 或 1')
      }
    }
    const page = resolvePage(params)
    if (page.error !== undefined) return page
    return {
      date: resolved.date,
      explicit: resolved.explicit,
      includeToolCalls,
      filters: {
        session: session.session,
        decisions: decisions.values,
        sources: sources.values,
        tools: tools.values,
        q: page.q,
      },
      limit: page.limit,
      cursor: page.cursor,
    }
  }

  return { resolveDate, resolveSession, isCalendarDate, resolveEnum, resolvePage, decodeCursor, encodeCursor, parseFilters }
}
