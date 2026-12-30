/**
 * src/webpanel/api/entries.ts —— GET /api/entries、/api/entry 与定位符解析端点。
 *
 * 自旧 lib/webpanel/api.js 的 createApi 闭包机械拆分（t8）：
 * 函数体逐字保留；闭包共享的配置取值、缓存槽与端点间互访经 ctx 注入
 * （由 index.ts 按 load → validate → dto → 端点 的依赖顺序装配）。
 */
import path from 'node:path'
import { DATE_RE, SESSION_RE, badRequest, extractPathFromArgs } from './shared.js'
import type { ApiContext } from './context.js'


export function createEntriesGroup(ctx: ApiContext): Record<string, any> {
  const { compareKeys, datesWithData, derived, encodeCursor, filterRows, isCalendarDate, keyOf, ledger, loadDay, parseFilters, resolveDate, resolveSession, rowsWithToolCalls, sortRows, toEntryDTO } = ctx

  /** GET /api/entries → { data, page } | { error } */
  async function entries(params?: any) {
    const parsed = await parseFilters(params)
    if (parsed.error !== undefined) return parsed
    const loaded = await loadDay(parsed.date)
    const rows = await rowsWithToolCalls(parsed, loaded.rows)
    const filtered = filterRows(rows, parsed.filters)
    if (parsed.explicit === false && rows.length === 0) {
      return { data: { entries: [] }, page: { nextCursor: null, hasMore: false, total: 0 } }
    }
    const sorted = sortRows(filtered)
    const from = parsed.cursor === undefined
      ? 0
      : (() => {
          const found = sorted.findIndex((row?: any) => compareKeys(keyOf(row), parsed.cursor) > 0)
          return found < 0 ? sorted.length : found
        })()
    const slice = sorted.slice(from, from + parsed.limit + 1)
    const hasMore = slice.length > parsed.limit
    const visible = slice.slice(0, parsed.limit)
    const snapshot = await derived()
    const last = visible[visible.length - 1]
    return {
      data: { entries: visible.map((row?: any) => toEntryDTO(row, snapshot, false)) },
      page: {
        nextCursor: hasMore && last !== undefined ? encodeCursor(keyOf(last)) : null,
        hasMore,
        total: filtered.length,
      },
    }
  }

  /** GET /api/entry → { data } | { error } */
  async function entry(params?: any) {
    const resolved = await resolveDate(params, true)
    if (resolved.error !== undefined) return resolved
    const session = resolveSession(params, 'sid')
    if (session.error !== undefined) return session
    if (session.session === undefined) return badRequest('entry 需要 date、sid、i 三个参数')
    const rawI = params.get('i')
    if (rawI === null || rawI === '') return badRequest('entry 需要 date、sid、i 三个参数')
    if (!/^\d+$/u.test(rawI)) return badRequest('i 必须是非负整数')
    const i = Number(rawI)
    const loaded = await loadDay(resolved.date)
    const row = loaded.rows.find((item?: any) => item.sid === session.session && item.i === i)
    if (row === undefined) return { error: { status: 404, code: 'not_found', message: '没有找到该条目（date/sid/i 不匹配）' } }
    const snapshot = await derived()
    const dto = toEntryDTO(row, snapshot, params.get('context') === 'full')
    let scriptPath = Array.isArray(row.entry?.scriptPaths) && typeof row.entry.scriptPaths[0] === 'string'
      ? row.entry.scriptPaths[0]
      : undefined
    if (scriptPath === undefined) scriptPath = extractPathFromArgs(row.entry?.args)
    let ledgerInfo: any = { exists: false }
    if (scriptPath !== undefined && ledger !== undefined) {
      try {
        const found = await ledger.find(scriptPath)
        if (found !== undefined) {
          ledgerInfo = {
            exists: true,
            decision: found.decision,
            path: found.path,
            sha256: typeof found.sha256 === 'string' ? `${found.sha256.slice(0, 12)}…` : undefined,
          }
        }
      } catch {
        // 档案读失败不影响详情
      }
    }
    const mark = snapshot.marks.get(`${resolved.date}\u0000${row.sid}\u0000${row.i}`)
    return {
      data: {
        entry: dto,
        marks: { misjudge: mark !== undefined, note: mark?.note ?? null, at: mark?.at ?? null },
        related: { ledger: ledgerInfo, trust: { covered: dto.trust.covered } },
      },
    }
  }

  /**
   * 按 `date/sid/i` 定位审计行（动作端点用）。
   * @returns {Promise<{row: any, date: string, sid: string, i: number} | {error: object}>}
   */
  async function locateEntry(body?: any) {
    const date = typeof body?.date === 'string' ? body.date : ''
    const sid = typeof body?.sid === 'string' ? body.sid : ''
    const i = Number(body?.i)
    if (date === '' || sid === '' || !Number.isInteger(i)) {
      return badRequest('需要 date、sid、i（或显式给出 path/sha256）')
    }
    if (!DATE_RE.test(date) || date.includes('..') || !isCalendarDate(date) || !SESSION_RE.test(sid) || sid.includes('..') || i < 0) {
      return badRequest('date/sid/i 格式不合法')
    }
    const dates = await datesWithData()
    if (!dates.includes(date)) return { error: { status: 404, code: 'not_found', message: `没有 ${date} 的审计记录` } }
    const loaded = await loadDay(date)
    const row = loaded.rows.find((item?: any) => item.sid === sid && item.i === i)
    if (row === undefined) return { error: { status: 404, code: 'not_found', message: '没有找到该条目' } }
    return { row, date, sid, i }
  }

  return { entries, entry, locateEntry }
}
