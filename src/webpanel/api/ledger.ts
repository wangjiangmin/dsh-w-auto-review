/**
 * src/webpanel/api/ledger.ts —— GET /api/ledger（脚本账本）端点。
 *
 * 自旧 lib/webpanel/api.js 的 createApi 闭包机械拆分（t8）：
 * 函数体逐字保留；闭包共享的配置取值、缓存槽与端点间互访经 ctx 注入
 * （由 index.ts 按 load → validate → dto → 端点 的依赖顺序装配）。
 */
import { redactSecrets } from '../../shared/describe-call.js'
import { badRequest } from './shared.js'
import type { ApiContext } from './context.js'


export function createLedgerGroup(ctx: ApiContext): Record<string, any> {
  const { ledger, logger } = ctx

  /** GET /api/ledger → { data } | { error } */
  async function scriptLedger(params?: any) {
    const rawLimit = params.get('limit')
    let limit = 50
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^\d+$/u.test(rawLimit)) return badRequest('limit 必须是整数')
      limit = Number(rawLimit)
      if (limit < 1 || limit > 500) return badRequest('limit 必须在 1–500 之间')
    }
    let entries: any = []
    let count = 0
    const enabled = ledger?.enabled === true
    try {
      count = Number(ledger?.count?.() ?? 0)
      if (enabled) {
        entries = (await ledger.list(limit)).map((row?: any) => ({
          sha256: row.sha256,
          path: row.path,
          size: row.size,
          decision: row.decision,
          source: row.source,
          reason: redactSecrets(String(row.reason ?? '')),
          summary: row.summary,
          ts: row.lastUsedAt ?? row.reviewedAt,
        }))
      }
    } catch (error) {
      logger?.warn?.(`[wjm-review] 读取脚本档案失败：${error?.message ?? error}`)
      return { error: { status: 500, code: 'internal', message: '读取脚本档案失败（详见宿主日志）' } }
    }
    return { data: { enabled, file: ledger?.file, count, entries } }
  }

  return { scriptLedger }
}
