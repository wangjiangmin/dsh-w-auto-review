/**
 * src/webpanel/api/dto.ts —— 行排序/过滤/派生标记与 entry DTO 组装。
 *
 * 自旧 lib/webpanel/api.js 的 createApi 闭包机械拆分（t8）：
 * 函数体逐字保留；闭包共享的配置取值、缓存槽与端点间互访经 ctx 注入
 * （由 index.ts 按 load → validate → dto → 端点 的依赖顺序装配）。
 */
import { redactSecrets } from '../../shared/describe-call.js'
import { parseAuditContext, previewAuditContext } from '../../audit/context.js'
import { isFullArgsSha } from '../trust.js'
import type { ApiContext } from './context.js'


export function createDtoGroup(ctx: ApiContext): Record<string, any> {
  const { contextPreviewChars, logger, store, titles, toolCalls } = ctx

  /** 置顶判定（§5.5 冻结）。 */
  function isPinned(entry?: any) {
    if (entry?.decision === 'deny' || entry?.decision === 'ask') return true
    const source = entry?.source
    return source === 'abort' || source === 'exhausted' || source === 'review-failure'
  }

  /** 行 → 排序键。 */
  function keyOf(row?: any) {
    const raw = typeof row.entry?.ts === 'string' ? Date.parse(row.entry.ts) : NaN
    return { p: isPinned(row.entry) ? 0 : 1, t: Number.isFinite(raw) ? raw : 0, s: row.sid, i: row.i }
  }

  /** 排序键比较（<0 表示 a 在前）：p 升序、ts 降序、sid 升序、i 降序。 */
  function compareKeys(a?: any, b?: any) {
    if (a.p !== b.p) return a.p - b.p
    if (a.t !== b.t) return b.t - a.t
    if (a.s !== b.s) return a.s < b.s ? -1 : 1
    if (a.i !== b.i) return b.i - a.i
    return 0
  }

  /** 稳定排序。 */
  function sortRows(rows?: any) {
    return rows
      .map((row?: any) => ({ row, key: keyOf(row) }))
      .sort((a?: any, b?: any) => compareKeys(a.key, b.key))
      .map((item?: any) => item.row)
  }

  /** 按过滤条件筛行。 */
  function filterRows(rows?: any, filters?: any) {
    return rows.filter((row?: any) => {
      if (filters.session !== undefined && row.sid !== filters.session) return false
      const entry = row.entry
      if (filters.decisions !== undefined && !filters.decisions.has(entry?.decision)) return false
      if (filters.sources !== undefined && !filters.sources.has(entry?.source)) return false
      if (filters.tools !== undefined && !filters.tools.has(entry?.tool)) return false
      if (filters.q !== undefined) {
        const resultText = entry?.kind === 'tool-call' && typeof entry.result === 'string' ? entry.result : ''
        const hay = `${typeof entry?.args === 'string' ? entry.args : ''}\n${typeof entry?.reason === 'string' ? entry.reason : ''}\n${resultText}`.toLowerCase()
        if (!hay.includes(filters.q)) return false
      }
      return true
    })
  }


  /** 面板账本派生视图（失败按空处理）。 */
  async function derived() {
    if (store === undefined) {
      return { marks: new Map(), trust: new Map(), counts: { actions: 0, trust: 0, marks: 0 }, fingerprint: 'no-store' }
    }
    try {
      return await store.snapshot()
    } catch (error) {
      logger?.warn?.(`[wjm-review] 读取面板账本快照失败：${error?.message ?? error}`)
      return { marks: new Map(), trust: new Map(), counts: { actions: 0, trust: 0, marks: 0 }, fingerprint: 'error' }
    }
  }

  /**
   * 行 → EntryDTO：原始字段透传 + 服务端补充；args/context 服务端打码。
   * @param {any} row
   * @param {any} snapshot derived()
   * @param {boolean} fullContext
   */
  function toEntryDTO(row?: any, snapshot?: any, fullContext?: any) {
    const entry = row.entry ?? {}
    const dto: any = { ...entry }
    dto.id = `${row.sid}:${row.i}`
    dto.date = row.date
    dto.sid = row.sid
    dto.sessionTitle = titles.titleOf(row.sid)
    dto.i = row.i
    // 设计 §5.3.2 的 durationMs 与审计实写字段 ms 等价：保留 ms（前端已用），补 durationMs 别名。
    if (Number.isFinite(Number(entry.ms))) dto.durationMs = Number(entry.ms)
    const rawContext = typeof entry.context === 'string' ? entry.context : undefined
    delete dto.context
    if (rawContext !== undefined && rawContext !== '') {
      if (fullContext) dto.context = redactSecrets(rawContext)
      else {
        // 结构化预览：能解析出 <tool-call-data> JSON 时用同一套结构化收缩，
        // 保证预览始终是合法 JSON；解析失败（旧记录或 legacy 截断文本）回退 slice。
        const parsed = parseAuditContext(rawContext)
        if (parsed !== null) {
          const preview = previewAuditContext(parsed, contextPreviewChars)
          if (preview.text !== undefined) {
            dto.contextPreview = redactSecrets(preview.text)
          } else {
            dto.contextPreview = redactSecrets(rawContext.slice(0, contextPreviewChars))
          }
        } else {
          dto.contextPreview = redactSecrets(rawContext.slice(0, contextPreviewChars))
        }
      }
      dto.contextChars = rawContext.length
      dto.contextTruncated = entry.contextTruncated === true || rawContext.length > contextPreviewChars
    }
    if (typeof entry.args === 'string') dto.args = redactSecrets(entry.args)
    if (typeof entry.params === 'string') dto.params = redactSecrets(entry.params)
    if (typeof entry.result === 'string') dto.result = redactSecrets(entry.result)
    const mark = snapshot.marks.get(`${row.date}\u0000${row.sid}\u0000${row.i}`)
    dto.marks = {
      misjudge: mark !== undefined,
      ...(mark?.note !== undefined ? { note: mark.note } : {}),
      ...(mark?.at !== undefined ? { at: mark.at } : {}),
    }
    dto.trust = {
      covered: typeof entry.tool === 'string' && isFullArgsSha(entry.argsShaFull)
        ? snapshot.trust.get(`${entry.tool}\u0000${entry.argsShaFull}`) !== undefined
        : false,
    }
    return dto
  }


  /** 审计行 +（可选）插件工具调用行。会话集合取自当日审计涉及到的 sid。 */
  async function rowsWithToolCalls(parsed?: any, auditRows?: any) {
    if (parsed.includeToolCalls !== true) return auditRows
    const sids: any = [...new Set(auditRows.map((row?: any) => row.sid))]
    let toolRows: any = []
    try {
      toolRows = await toolCalls.callsForDate({ date: parsed.date, sids })
    } catch (error) {
      logger?.warn?.(`[wjm-review] 读取插件工具调用失败：${error?.message ?? error}`)
      toolRows = []
    }
    return auditRows.concat(Array.isArray(toolRows) ? toolRows : [])
  }

  return { isPinned, keyOf, compareKeys, sortRows, filterRows, derived, toEntryDTO, rowsWithToolCalls }
}
