/**
 * src/pipeline/audit.ts —— apply 期审计接线（迁移自旧 lib/index.js 的 apply 中段）。
 *
 * 覆盖三块共享可变状态与其访问器：
 * 1. 工作区外删除的审批票据（v0.9.38）：规则/AI/用户审批放行时登记，wjm_delete 执行时一次性消费；
 * 2. 会话级目录白名单 → DSH 沙箱可写根（v0.9.22）：登记/释放/幂等同步；
 * 3. `approval/decided` 审计：用户每次批准/拒绝都落一条 type='approval' 记录。
 *
 * 纯函数 auditUsageOf / bounceMetaOf / shortText 也归这里（判定链与审批审计共用同一口径）。
 */
import { PLUGIN_NAME, PLUGIN_VERSION } from './support.js'
import { normalizePathForCompare } from './sandbox.js'
import { DELETE_TOOL_NAME } from '../tools/delete.js'

/**
 * 审计 usage 归一（D6/B6）：camelCase 为主，snake_case 兼容旧探针/旧日志；缺项写 null。
 * @param usage review() 回传的用量（可能为 undefined）
 * @param enabled config.auditUsage
 */
export function auditUsageOf(usage: any, enabled?: boolean): Record<string, any> {
  if (enabled === false) return {}
  const source = usage !== null && typeof usage === 'object' ? usage : {}
  const pick = (keys: string[]): number | null => {
    for (const key of keys) {
      const value = Number(source[key])
      if (source[key] !== undefined && source[key] !== null && Number.isFinite(value)) return value
    }
    return null
  }
  const prompt = pick(['promptTokens', 'prompt_tokens', 'input_tokens'])
  const completion = pick(['completionTokens', 'completion_tokens', 'output_tokens'])
  const total = pick(['totalTokens', 'total_tokens']) ?? (prompt !== null && completion !== null ? prompt + completion : null)
  return {
    usage: {
      promptTokens: prompt,
      completionTokens: completion,
      totalTokens: total,
      // 兼容旧字段名（docs/verification 的探针按 snake_case 断言）
      prompt_tokens: prompt,
      completion_tokens: completion,
    },
  }
}

/** 单行截断（前序尝试的错误详情用）。 */
export function shortText(text: unknown, maxChars?: number): string {
  const value = typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : ''
  if (value === '') return ''
  const limit = Number.isFinite(maxChars) && (maxChars as number) > 0 ? Math.floor(maxChars as number) : 120
  return value.length <= limit ? value : `${value.slice(0, Math.max(1, limit - 1))}…`
}

/**
 * 审计 bounce 归一（D6/B6）：统一为 `bounce: true|false` + `bounceKind`，兼容旧的 `bounce:{kind}`。
 * `config.auditBounce === false` 时不写任何 bounce 字段。
 */
export function bounceMetaOf(extra: any, config: any): Record<string, any> {
  const meta = extra !== undefined && extra !== null && typeof extra === 'object' ? { ...extra } : {}
  const legacy = meta.bounce
  delete meta.bounce
  const declaredKind = meta.bounceKind
  delete meta.bounceKind
  if (config?.auditBounce === false) return meta
  const kind = typeof legacy === 'object' && legacy !== null ? legacy.kind : declaredKind
  if (typeof kind === 'string' && kind !== '') {
    meta.bounce = true
    meta.bounceKind = kind
  } else {
    meta.bounce = false
  }
  return meta
}

/** 审批审计写入器（audit/log 的 record；测试可注入桩）。 */
export interface ApprovalLogLike {
  record: (row: Record<string, any>) => void
}

export interface AuditWiringDeps {
  ctx: any
  logger: { debug: (...a: any[]) => void, info: (...a: any[]) => void, warn: (...a: any[]) => void }
  log: ApprovalLogLike
  /** 会话生效配置解析（目录白名单同步用）。 */
  effectiveConfigOf: (session: any) => Promise<any>
  /** 会话生效配置的白名单提取（cfg.allowedDirsEnabled=false 时为空）。 */
  allowedDirsOf: (cfg: any) => string[]
  /** 卸载回收登记。 */
  track: (dispose: () => void) => void
}

/**
 * apply 期审计接线：删除审批票据 + 目录白名单→沙箱可写根 + approval/decided 审计。
 *
 * 行为与旧版逐项一致；唯一修正是旧 `approval/decided` 引用了未定义的 `version` 变量
 * （ReferenceError 被外层 try 吞掉，审批审计从未落盘）——新版按常量补齐，见 t7 交付报告。
 */
export function createAuditWiring({ ctx, logger, log, effectiveConfigOf, allowedDirsOf, track }: AuditWiringDeps) {
  // —— 工作区外删除的审批票据（v0.9.38）——
  const deleteApprovals = new Set<string>()
  const deleteApprovalKey = (event: any): string | undefined => {
    const callId = event?.callId
    return typeof callId === 'string' && callId !== '' ? callId : undefined
  }
  const markDeleteApproval = (event: any): void => {
    const key = deleteApprovalKey(event)
    if (key !== undefined) deleteApprovals.add(key)
  }
  const consumeDeleteApproval = (event: any): boolean => {
    const key = deleteApprovalKey(event)
    return key !== undefined && deleteApprovals.delete(key)
  }

  // —— 会话级目录白名单 → DSH 沙箱可写根（v0.9.22，用户 2026-12-22）——
  // 列入白名单的目录要与工作区同权限：规则层把它们当「区内」，同时登记为该会话的
  // 沙箱额外可写根（仅 workspace-write 生效；read-only 不授予、danger-full-access 无边界）。
  const allowedDirRoots = new Map<string, Map<string, { dir: string, dispose: any }>>()

  /** 释放某会话已登记的全部白名单目录（会话销毁 / 名单清空 / 插件卸载）。 */
  function releaseAllowedDirs(sessionId: string): void {
    const dirs = allowedDirRoots.get(sessionId)
    if (dirs === undefined) return
    for (const record of dirs.values()) {
      try {
        record.dispose?.()
      } catch (error) {
        logger.debug('释放沙箱可写根出错（已忽略）', error)
      }
    }
    allowedDirRoots.delete(sessionId)
  }

  /** 释放所有会话的沙箱可写根（插件卸载）。 */
  function releaseAllAllowedDirs(): void {
    for (const sessionId of [...allowedDirRoots.keys()]) releaseAllowedDirs(sessionId)
  }
  track(() => releaseAllAllowedDirs())

  /**
   * 把某会话的目录白名单同步为 DSH 沙箱可写根（幂等）：新增登记、移出释放。
   * 宿主不提供 registerWritableRoot 时跳过（规则层仍按白名单判定，但 DSH 沙箱可能仍拒绝写入）。
   */
  function syncAllowedDirs(session: any, dirs: string[]): void {
    const sessionId = typeof session?.id === 'string' && session.id !== '' ? session.id : undefined
    if (sessionId === undefined) return
    let policy: any
    try {
      policy = typeof ctx?.get === 'function' ? ctx.get('sandboxPolicy') : undefined
    } catch {
      policy = undefined
    }
    const register = typeof policy?.registerWritableRoot === 'function'
      ? policy.registerWritableRoot.bind(policy)
      : undefined
    const wanted = new Map<string, string>()
    for (const dir of dirs) wanted.set(normalizePathForCompare(dir), dir)
    const current = allowedDirRoots.get(sessionId) ?? new Map<string, { dir: string, dispose: any }>()
    for (const [key, record] of [...current.entries()]) {
      if (wanted.has(key)) continue
      try {
        record.dispose?.()
      } catch (error) {
        logger.debug('释放沙箱可写根出错（已忽略）', error)
      }
      current.delete(key)
    }
    if (register !== undefined) {
      for (const [key, dir] of wanted) {
        if (current.has(key)) continue
        try {
          const dispose = register(session, dir)
          current.set(key, { dir, dispose })
        } catch (error) {
          logger.warn(`[auto-review] 目录白名单登记到沙箱失败（规则层仍生效）：${dir}`, error)
        }
      }
    }
    if (current.size > 0) allowedDirRoots.set(sessionId, current)
    else allowedDirRoots.delete(sessionId)
  }

  /**
   * 会话级设置保存后主动同步一次沙箱可写根（host-api 回调；会话可能尚未存在于内存）。
   */
  async function syncAllowedDirsById(sessionId: string): Promise<void> {
    try {
      const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
      const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
      if (session === undefined || session === null) return
      const cfg = await effectiveConfigOf(session)
      syncAllowedDirs(session, cfg.enabled === true ? allowedDirsOf(cfg) : [])
    } catch (error) {
      logger.debug('同步目录白名单到沙箱失败（已忽略）', error)
    }
  }

  /**
   * `approval/decided` 审计行（v1 修正：旧版 `plugin: { name, version }` 引用未定义变量，
   * 整条记录从未写成功；现在用常量补齐，形状仍为 { name, version }）。
   */
  function recordApprovalAudit(event: any): void {
    try {
      if (event?.toolName === DELETE_TOOL_NAME
        && typeof event?.decision?.outcome === 'string'
        && event.decision.outcome.startsWith('allowed')) {
        markDeleteApproval(event)
      }
      const sessionId = event?.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      const reason = typeof event?.decision?.reason === 'string' ? event.decision.reason : undefined
      log.record({
        type: 'approval',
        version: 1,
        sessionId,
        plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
        callId: typeof event?.callId === 'string' ? event.callId : undefined,
        toolName: typeof event?.toolName === 'string' ? event.toolName : undefined,
        decision: event?.decision?.outcome,
        reason,
        displayReason: typeof event?.displayReason === 'string' ? event.displayReason : undefined,
      })
    } catch (error) {
      logger.warn('[auto-review] 审批审计写入失败（已忽略）', error)
    }
  }

  return {
    markDeleteApproval,
    consumeDeleteApproval,
    releaseAllowedDirs,
    releaseAllAllowedDirs,
    syncAllowedDirs,
    syncAllowedDirsById,
    recordApprovalAudit,
  }
}
