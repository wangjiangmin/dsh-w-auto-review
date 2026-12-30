/**
 * src/webpanel/api/export.ts —— GET /api/export（JSON/CSV，列序不变）端点。
 *
 * 自旧 lib/webpanel/api.js 的 createApi 闭包机械拆分（t8）：
 * 函数体逐字保留；闭包共享的配置取值、缓存槽与端点间互访经 ctx 注入
 * （由 index.ts 按 load → validate → dto → 端点 的依赖顺序装配）。
 */
import { badRequest } from './shared.js'
import type { ApiContext } from './context.js'

/** CSV 导出列序（§5.3.5，冻结）。 */
export const CSV_COLUMNS = Object.freeze([
  'date', 'sid', 'i', 'ts', 'tool', 'scope', 'decision', 'source', 'ms', 'argsSha', 'rule', 'reason', 'args',
])

/** RFC4180 单元格转义。 */
export function csvCell(value?: any) {
  if (value === undefined || value === null) return ''
  const text = String(value)
  if (/[",\r\n]/u.test(text)) return `"${text.replaceAll('"', '""')}"`
  return text
}

export function createExportGroup(ctx: ApiContext): Record<string, any> {
  const { derived, exportMaxRows, filterRows, loadDay, parseFilters, rowsWithToolCalls, sortRows, toEntryDTO } = ctx

  /** GET /api/export → { data } | { csv } | { error } */
  async function exportData(params?: any) {
    const parsed = await parseFilters(params)
    if (parsed.error !== undefined) return parsed
    const format = params.get('format') ?? 'json'
    if (format !== 'json' && format !== 'csv') return badRequest('format 只能是 json 或 csv')
    const loaded = await loadDay(parsed.date)
    const rows = await rowsWithToolCalls(parsed, loaded.rows)
    const filtered = filterRows(rows, parsed.filters)
    if (filtered.length > exportMaxRows) {
      return badRequest(`导出条数超过上限（${exportMaxRows}）`, {
        max: exportMaxRows,
        count: filtered.length,
        hint: '请先缩小筛选范围（如指定 session 或 decision）',
      })
    }
    const sorted = sortRows(filtered)
    const snapshot = await derived()
    const entries = sorted.map((row?: any) => toEntryDTO(row, snapshot, false))
    if (format === 'json') {
      return {
        data: {
          date: parsed.date,
          filters: {
            session: parsed.filters.session ?? null,
            decision: parsed.filters.decisions === undefined ? null : [...parsed.filters.decisions],
            source: parsed.filters.sources === undefined ? null : [...parsed.filters.sources],
            tool: parsed.filters.tools === undefined ? null : [...parsed.filters.tools],
            q: parsed.filters.q ?? null,
          },
          count: entries.length,
          entries,
        },
      }
    }
    const lines: any = [CSV_COLUMNS.join(',')]
    for (const item of entries) lines.push(CSV_COLUMNS.map((column?: any) => csvCell(item[column])).join(','))
    return {
      csv: {
        body: `\uFEFF${lines.join('\r\n')}\r\n`,
        filename: `wjm-review-${parsed.date}.csv`,
      },
    }
  }

  return { exportData, CSV_COLUMNS, csvCell }
}
