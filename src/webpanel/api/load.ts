/**
 * src/webpanel/api/load.ts —— 审计日志按天读取、聚合缓存与计数索引落盘。
 *
 * 自旧 lib/webpanel/api.js 的 createApi 闭包机械拆分（t8）：
 * 函数体逐字保留；闭包共享的配置取值、缓存槽与端点间互访经 ctx 注入
 * （由 index.ts 按 load → validate → dto → 端点 的依赖顺序装配）。
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { MAX_CACHED_DAYS } from './shared.js'
import type { ApiContext } from './context.js'


export function createLoadGroup(ctx: ApiContext): Record<string, any> {
  const { COUNT_INDEX_NAME, MAX_COUNT_DAYS, countCache, dayCache, log, logger, now } = ctx

  /** 本地日期 YYYY-MM-DD。 */
  function todayOf(date: any = now()) {
    const pad = (value?: any) => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }

  /** 计数索引文件路径；取不到（log 无 dir）返回空串。 */
  function countIndexPath() {
    try {
      const dir = typeof log?.dir === 'string' ? log.dir : ''
      return dir === '' ? '' : path.join(dir, COUNT_INDEX_NAME)
    } catch {
      return ''
    }
  }

  /** 首次用到时把落盘索引读进 countCache（只认带完整 files 指纹与计数的条目）。 */
  async function loadCountIndex() {
    if (ctx.countIndexLoaded) return
    ctx.countIndexLoaded = true
    const file = countIndexPath()
    if (file === '') return
    let parsed: any
    try {
      parsed = JSON.parse(await fsp.readFile(file, 'utf8'))
    } catch {
      return
    }
    const days = parsed !== null && typeof parsed === 'object' ? parsed.days : undefined
    if (days === null || typeof days !== 'object') return
    for (const [date, rawEntry] of Object.entries(days)) {
      const raw: any = rawEntry
      if (countCache.has(date)) continue
      if (raw === null || typeof raw !== 'object') continue
      if (!Array.isArray(raw.files)) continue
      const files = raw.files
        .filter((item?: any) => item !== null && typeof item === 'object' && typeof item.path === 'string')
        .map((item?: any) => ({ path: item.path, size: Number(item.size) || 0, mtimeMs: Number(item.mtimeMs) || 0 }))
      if (files.length === 0) continue
      const total = Number(raw.total)
      if (!Number.isFinite(total) || total < 0) continue
      countCache.set(date, {
        files,
        agg: {
          total,
          byDecision: { allow: Number(raw.allow) || 0, deny: Number(raw.deny) || 0, ask: Number(raw.ask) || 0 },
          bySource: {},
          byTool: new Map(),
          bySession: new Map(),
        },
        touchedAt: Number(raw.at) || 0,
      })
    }
  }

  /** 落盘计数索引（合并写；失败只 warn，绝不影响请求）。 */
  function persistCountIndex() {
    const file = countIndexPath()
    if (file === '') return
    const days: any = {}
    for (const [date, row] of countCache.entries()) {
      days[date] = {
        files: row.files,
        total: row.agg.total,
        allow: row.agg.byDecision.allow,
        deny: row.agg.byDecision.deny,
        ask: row.agg.byDecision.ask,
        at: row.touchedAt,
      }
    }
    const body = `${JSON.stringify({ version: 1, days })}\n`
    const temp = `${file}.tmp`
    void (async () => {
      try {
        await fsp.writeFile(temp, body, 'utf8')
        await fsp.rename(temp, file)
      } catch (error) {
        logger?.warn?.(`[wjm-review] 写计数索引失败（忽略）：${error?.message ?? error}`)
      }
    })()
  }

  /** 合并多次落盘请求（一次请求可能新增多天计数）。 */
  function schedulePersistCountIndex() {
    if (ctx.countIndexTimer !== undefined) return
    ctx.countIndexTimer = setTimeout(() => {
      ctx.countIndexTimer = undefined
      persistCountIndex()
    }, 200)
  }

  /** 某日的审计文件清单（与 lib/log.js 同规则：日目录 + 旧版单文件）。 */
  async function filesOfDate(date?: any) {
    const out: any = []
    const dir = path.join(log.dir, date)
    try {
      const names = await fsp.readdir(dir)
      for (const name of names.sort()) {
        if (!name.endsWith('.jsonl')) continue
        const file = path.join(dir, name)
        try {
          const info = await fsp.stat(file)
          if (info.isFile()) out.push({ path: file, size: info.size, mtimeMs: info.mtimeMs })
        } catch {
          // 并发删除：忽略
        }
      }
    } catch {
      // 目录不存在
    }
    const legacy = path.join(log.dir, `${date}.jsonl`)
    try {
      const info = await fsp.stat(legacy)
      if (info.isFile()) out.push({ path: legacy, size: info.size, mtimeMs: info.mtimeMs })
    } catch {
      // 不存在
    }
    return out
  }

  /** `(size,mtimeMs)` 快照是否完全一致。 */
  function sameStats(a?: any, b?: any) {
    if (a.length !== b.length) return false
    return a.every((item?: any, index?: any) => item.path === b[index].path && item.size === b[index].size && item.mtimeMs === b[index].mtimeMs)
  }

  /**
   * 读取/复用某日数据（含聚合）。
   * @param {string} date
   * @returns {Promise<{rows: any[], agg: any, cache: 'cold' | 'warm'}>}
   */
  async function loadDay(date?: any) {
    const stats = await filesOfDate(date)
    const cached = dayCache.get(date)
    if (cached !== undefined && sameStats(cached.files, stats)) {
      cached.touchedAt = Date.now()
      return { rows: cached.rows, agg: cached.agg, cache: 'warm' }
    }
    let files: any = []
    try {
      files = await log.readDate(date)
    } catch (error) {
      logger?.warn?.(`[wjm-review] 读取 ${date} 审计日志失败：${error?.message ?? error}`)
      files = []
    }
    /** @type {any[]} */
    const rows: any = []
    const agg: any = {
      total: 0,
      byDecision: { allow: 0, deny: 0, ask: 0 },
      bySource: {},
      byTool: new Map(),
      bySession: new Map(),
    }
    for (const file of files) {
      const sidFromFile = path.basename(file.file, '.jsonl')
      let index = 0
      for (const entry of file.entries) {
        const sid = typeof entry?.sid === 'string' && entry.sid !== '' ? entry.sid : sidFromFile
        rows.push({ date, sid, i: index, entry })
        index += 1
        aggregate(agg, sid, entry)
      }
    }
    dayCache.set(date, { files: stats, rows, agg, touchedAt: Date.now() })
    if (dayCache.size > MAX_CACHED_DAYS) {
      const oldest = [...dayCache.entries()].sort((a?: any, b?: any) => a[1].touchedAt - b[1].touchedAt)[0]
      if (oldest !== undefined) dayCache.delete(oldest[0])
    }
    return { rows, agg, cache: 'cold' }
  }

  /**
   * 读取/复用某日的计数（不保留逐条 row）。
   * 首屏趋势只用到 total/deny/ask；把 30 天每一天的每条 entry 全部常驻内存会让面板首屏吃掉数百 MB。
   * @param {string} date
   * @returns {Promise<{agg: any, cache: 'cold' | 'warm'}>}
   */
  async function loadDayCounts(date?: any) {
    await loadCountIndex()
    const stats = await filesOfDate(date)
    const warmDay = dayCache.get(date)
    if (warmDay !== undefined && sameStats(warmDay.files, stats)) {
      warmDay.touchedAt = Date.now()
      return { agg: warmDay.agg, cache: 'warm' }
    }
    const cached = countCache.get(date)
    if (cached !== undefined && sameStats(cached.files, stats)) {
      cached.touchedAt = Date.now()
      return { agg: cached.agg, cache: 'warm' }
    }
    let files: any = []
    try {
      files = await log.readDate(date)
    } catch (error) {
      logger?.warn?.(`[wjm-review] 读取 ${date} 审计日志失败：${error?.message ?? error}`)
      files = []
    }
    const agg: any = {
      total: 0,
      byDecision: { allow: 0, deny: 0, ask: 0 },
      bySource: {},
      byTool: new Map(),
      bySession: new Map(),
    }
    for (const file of files) {
      const sidFromFile = path.basename(file.file, '.jsonl')
      for (const entry of file.entries) {
        const sid = typeof entry?.sid === 'string' && entry.sid !== '' ? entry.sid : sidFromFile
        aggregate(agg, sid, entry)
      }
    }
    countCache.set(date, { files: stats, agg, touchedAt: Date.now() })
    if (countCache.size > MAX_COUNT_DAYS) {
      const oldest = [...countCache.entries()].sort((a?: any, b?: any) => a[1].touchedAt - b[1].touchedAt)[0]
      if (oldest !== undefined) countCache.delete(oldest[0])
    }
    schedulePersistCountIndex()
    return { agg, cache: 'cold' }
  }

  /** 单行并入聚合。 */
  function aggregate(agg?: any, sid?: any, entry?: any) {
    agg.total += 1
    const decision = entry?.decision
    if (decision === 'allow' || decision === 'deny' || decision === 'ask') agg.byDecision[decision] += 1
    const source = typeof entry?.source === 'string' && entry.source !== '' ? entry.source : 'unknown'
    agg.bySource[source] = (agg.bySource[source] ?? 0) + 1
    const tool = typeof entry?.tool === 'string' && entry.tool !== '' ? entry.tool : 'unknown'
    const toolRow = agg.byTool.get(tool) ?? { tool, count: 0, deny: 0 }
    toolRow.count += 1
    if (decision === 'deny') toolRow.deny += 1
    agg.byTool.set(tool, toolRow)
    const sessionRow = agg.bySession.get(sid) ?? { sid, total: 0, deny: 0, ask: 0 }
    sessionRow.total += 1
    if (decision === 'deny') sessionRow.deny += 1
    else if (decision === 'ask') sessionRow.ask += 1
    agg.bySession.set(sid, sessionRow)
  }

  /** 已有日期集合（升序）。 */
  async function datesWithData() {
    try {
      return await log.listDates()
    } catch (error) {
      logger?.warn?.(`[wjm-review] 列举审计日期失败：${error?.message ?? error}`)
      return []
    }
  }


  return { todayOf, countIndexPath, loadCountIndex, persistCountIndex, schedulePersistCountIndex, filesOfDate, sameStats, loadDay, loadDayCounts, aggregate, datesWithData }
}
