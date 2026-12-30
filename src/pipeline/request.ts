/**
 * src/pipeline/request.ts —— 审批事件接线（迁移自旧 lib/index.js apply 中段）。
 *
 * 两个监听器：
 * ① `approval/request` 提权兜底（v0.9.20）：elevationPolicy='rules' 时规则层放行、
 *    'ai' 时规则/AI 放行的提权调用直接答复 allowed-once，不再弹审批；
 * ② `approval/decided` 审计：用户每次批准/拒绝都落一条 type='approval' 记录，
 *    并把「用户批过的 wjm_delete」登记为工作区外删除票据（票据本体在 audit.ts）。
 */
import { consumeElevationGrant, elevationPolicyOf } from './support.js'

/**
 * 注册审批监听（ctx.on 缺失时整体跳过——与旧版一致，绝不让注册失败连坐审查）。
 *
 * 提权兜底读全局 config 的 elevationPolicy：提权票据生命周期是进程级（ELEVATION_GRANTS
 * 在 support.ts），与旧版相同，不随会话覆盖变化；decided 审计的写入器由 audit.ts 提供。
 *
 * @param ctx Cordis 上下文
 * @param config 已合并默认值的配置
 * @param deps recordApprovalAudit：audit.ts 接线的审批审计写入；logger/track：apply 期资源
 */
export function registerApprovalListeners(
  ctx: any,
  config: any,
  deps: {
    logger: { debug: (...a: any[]) => void, info: (...a: any[]) => void, warn: (...a: any[]) => void }
    track: (dispose: () => void) => void
    recordApprovalAudit: (event: any) => void
  },
): void {
  const { logger, track, recordApprovalAudit } = deps
  try {
    if (typeof ctx.on !== 'function') return
    track(ctx.on('approval/request', (event: any, next: () => any) => {
      try {
        const elevationPolicy = elevationPolicyOf(config)
        if (elevationPolicy !== 'next') {
          const ticket = consumeElevationGrant(event?.callId)
          // rules 只采纳规则层放行的票据；ai 采纳任何已放行票据（含审查模型放行）。
          const auto = ticket !== null && (elevationPolicy === 'ai' || ticket.viaAi === false)
          if (auto) {
            logger.info(`[auto-review] 提权兜底：${String(event?.toolName ?? '?')} 已审查放行，跳过审批弹窗`)
            return 'allowed-once'
          }
        }
      } catch (error) {
        logger.warn('[auto-review] 提权兜底判定失败（交回用户）', error)
      }
      return next()
    }))
    track(ctx.on('approval/decided', (event: any) => {
      recordApprovalAudit(event)
    }))
  } catch (error) {
    logger.warn('[auto-review] 审批监听注册失败（已忽略）', error)
  }
}
