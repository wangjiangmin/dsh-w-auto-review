/**
 * src/webpanel/api/index.ts —— 面板只读查询层（与旧 lib/webpanel/api.js 行为等价）。
 *
 * 参数校验 → 日志读取（按日缓存）→ 过滤/排序/游标 → EntryDTO（打码）。
 * 不碰 HTTP：入参是 `URLSearchParams`，出参是 `{ data, page }` 或 `{ error }`，
 * 由 `server.js` 负责 envelope / 安全头 / 状态码。也不写任何文件。
 *
 * 旧实现是单个 createApi 闭包；这里保持同样的运行时结构：先建一份上下文
 * （配置取值、缓存槽、注入的依赖），再按依赖顺序装配各分组并挂回 ctx。
 * 端点路径、查询参数、错误码（400/401/403/404/405/409/415/500）与 CSV 列序全部不变。
 */
import { createApiContext } from './context.js'
import { positiveInt } from './shared.js'
import { createSessionTitles } from '../titles.js'
import { createToolCallLog } from '../tool-calls.js'
import { createLoadGroup } from './load.js'
import { createValidateGroup } from './validate.js'
import { createDtoGroup } from './dto.js'
import { createSummaryGroup } from './summary.js'
import { createEntriesGroup } from './entries.js'
import { createLedgerGroup } from './ledger.js'
import { createExportGroup } from './export.js'

/**
 * 创建面板只读查询层。
 * @param options.config 插件配置（读 webpanel.*）
 * @param options.log createAuditLog 实例（listDates/readDate）
 * @param options.ledger createScriptLedger 实例（entry 的 related.ledger）
 * @param options.store createPanelStore 实例（marks/trust 派生）
 * @param options.trustRules createTrustRules（summary.trust.rules）
 */
export function createApi({ config, logger, log, ledger, store, trustRules, sessionTitles, sessionToolCalls, now = () => new Date() }: any): {
  summary: (params: any) => any
  entries: (params: any) => any
  entry: (params: any) => any
  scriptLedger: (params: any) => any
  exportData: (params: any) => any
  locateEntry: (locator: any) => any
} {
  const ctx = createApiContext()
  Object.assign(ctx, { config, logger, log, ledger, store, trustRules, now })

  const wp = config?.webpanel ?? {}
  const pageSize = positiveInt(wp.pageSize, 30)
  const maxLimit = Math.max(pageSize, positiveInt(wp.maxLimit, 200))
  const exportMaxRows = positiveInt(wp.exportMaxRows, 5000)
  const contextPreviewChars = positiveInt(wp.contextPreviewChars, 4096)
  const summaryDays = positiveInt(wp.summaryDays, 30)
  // v0.8.1：会话 id → DSH 标题（只读 projcache；缺失返回 null）。
  const titles = sessionTitles === undefined || sessionTitles === null ? createSessionTitles() : sessionTitles
  // M5「显示工具调用」数据源（只读 DSH 会话日志；测试可注入）。
  const toolCalls = sessionToolCalls === undefined || sessionToolCalls === null
    ? createToolCallLog({ logger })
    : sessionToolCalls

  /** @type {Map<string, {files: Array<{path: string, size: number, mtimeMs: number}>, rows: any[], agg: any, touchedAt: number}>} */
  const dayCache = new Map()
  /**
   * v0.9.8：只存「按天计数」的缓存（趋势图用）。与 dayCache 分开，避免把 30 天的逐条 entry 常驻内存。
   * @type {Map<string, {files: any[], agg: any, touchedAt: number}>}
   */
  const countCache = new Map()
  const MAX_COUNT_DAYS = 32
  /**
   * v0.9.8：计数索引落盘。首屏最贵的是「把多天审计文件全解析一遍」，而趋势只用到 total/deny/ask；
   * 把每份日志的 (size,mtimeMs) 指纹连同计数写进 `.panel-counts.json`，指纹没变就直接复用。
   * 文件损坏/无写权限一律忽略（回退实时解析），绝不阻塞面板。
   */
  const COUNT_INDEX_NAME = '.panel-counts.json'
  // load.ts 从 ctx 取这两个常量（落盘索引名与内存计数天数上限）。
  ctx.MAX_COUNT_DAYS = MAX_COUNT_DAYS
  ctx.COUNT_INDEX_NAME = COUNT_INDEX_NAME
  ctx.countIndexLoaded = false
  ctx.countIndexTimer = undefined
  Object.assign(ctx, { wp, pageSize, maxLimit, exportMaxRows, contextPreviewChars, summaryDays, titles, toolCalls, dayCache, countCache })

  Object.assign(ctx, createLoadGroup(ctx))
  Object.assign(ctx, createValidateGroup(ctx))
  Object.assign(ctx, createDtoGroup(ctx))
  Object.assign(ctx, createSummaryGroup(ctx))
  Object.assign(ctx, createEntriesGroup(ctx))
  Object.assign(ctx, createLedgerGroup(ctx))
  Object.assign(ctx, createExportGroup(ctx))

  return {
    summary: ctx.summary,
    entries: ctx.entries,
    entry: ctx.entry,
    scriptLedger: ctx.scriptLedger,
    exportData: ctx.exportData,
    locateEntry: ctx.locateEntry,
  }
}
