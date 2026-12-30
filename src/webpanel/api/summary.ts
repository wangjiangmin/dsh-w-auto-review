/**
 * src/webpanel/api/summary.ts —— GET /api/summary 端点。
 *
 * 自旧 lib/webpanel/api.js 的 createApi 闭包机械拆分（t8）：
 * 函数体逐字保留；闭包共享的配置取值、缓存槽与端点间互访经 ctx 注入
 * （由 index.ts 按 load → validate → dto → 端点 的依赖顺序装配）。
 */
import type { ApiContext } from './context.js'


export function createSummaryGroup(ctx: ApiContext): Record<string, any> {
  const { aggregate, datesWithData, derived, loadDay, loadDayCounts, resolveDate, resolveSession, summaryDays, titles, trustRules } = ctx

  /** GET /api/summary → { data } | { error } */
  async function summary(params?: any) {
    const resolved = await resolveDate(params, false)
    if (resolved.error !== undefined) return resolved
    const session = resolveSession(params)
    if (session.error !== undefined) return session
    const startedAt = Date.now()
    const allDates = await datesWithData()
    const recent = allDates.slice(-summaryDays)
    // v0.9.8：趋势计数并发取（此前 30 天串行读全部文件，首屏要几十秒）。
    const counts = await Promise.all(recent.map((day?: any) => loadDayCounts(day)))
    // 历史趋势全部命中（内存计数或落盘索引）即 indexHit；当天明细仍要解析一次，故 cache 单独看。
    const indexHit = counts.every((item?: any) => item.cache !== 'cold')
    const loaded = await loadDay(resolved.date)
    const cacheWarm = loaded.cache !== 'cold'
    const snapshot = await derived()
    const trustRulesCount = trustRules === undefined ? 0 : await trustRules.count()

    const rows = session.session === undefined
      ? loaded.rows
      : loaded.rows.filter((row?: any) => row.sid === session.session)
    const agg: any = { total: 0, byDecision: { allow: 0, deny: 0, ask: 0 }, bySource: {}, byTool: new Map(), bySession: new Map() }
    for (const row of rows) aggregate(agg, row.sid, row.entry)
    const dateRows = recent.map((day?: any, index?: any) => ({
      date: day,
      total: counts[index].agg.total,
      deny: counts[index].agg.byDecision.deny,
      ask: counts[index].agg.byDecision.ask,
    }))
    return {
      data: {
        date: resolved.date,
        dates: dateRows,
        total: agg.total,
        byDecision: agg.byDecision,
        bySource: agg.bySource,
        byTool: [...agg.byTool.values()].sort((a?: any, b?: any) => b.count - a.count),
        sessions: [...agg.bySession.values()]
          .sort((a?: any, b?: any) => b.total - a.total)
          .map((item?: any) => ({ ...item, sessionTitle: titles.titleOf(item.sid) })),
        marks: { misjudge: snapshot.counts.marks },
        trust: { enabled: trustRules?.enabled === true, rules: trustRulesCount },
        performance: { ms: Date.now() - startedAt, cache: cacheWarm ? 'warm' : 'cold', indexHit },
      },
    }
  }

  return { summary }
}
