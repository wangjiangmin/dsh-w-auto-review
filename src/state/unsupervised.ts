/**
 * src/state/unsupervised.ts —— 无人监管审查模式（迁移自旧 lib/unsupervised.js，v0.4.1）。
 *
 * 目标：用户全程不介入审核流程，会话自主运行。因此「ask」不能再落到人身上，而是转成
 * 三种机器可读的处置，交给执行会话自己继续推进：
 *   1. 打回（optimize）：越界但可优化 → 要求换更安全的方式重试；
 *   2. 脚本化（scriptify）：确属必要的越界 → 要求落盘成脚本并在首部写明必要原因；
 *   3. 搁置（shelve）：脚本审查后仍不通过 / 无法判定 → 告知跳过该命令、继续其他工作，
 *      并在审计日志里打上 SHELVED 标记（未来插件面板按标记展示）。
 *
 * 本模块只做纯函数决策，不做 I/O，便于单测。三条提示文案逐字保留（执行会话按文案行动）。
 */

/** planUnsupervised 的入参。 */
export interface UnsupervisedPlanInput {
  /** 原始判定理由 */
  reason: string
  /** 越界路径 */
  outside?: string[]
  /** 已随命令送审的脚本 */
  scripts?: Array<{ path?: string; hasReasonTag?: boolean }>
  /** 判定来源（rules/ai/cache/exhausted/review-failure/…） */
  source?: string
  /** 理由标记 */
  tag?: string
  now?: number
}

/** planUnsupervised 的产物。 */
export interface UnsupervisedPlan {
  kind: 'optimize' | 'scriptify' | 'shelve'
  text: string
  marker: string
}

/**
 * 无人监管模式是否生效（默认生效；显式配置 false 才关闭）。
 */
export function unsupervisedActive(config: any, session?: any, autonomy?: any): boolean {
  const mode = String(config?.mode ?? '').trim().toLowerCase()
  if (mode === 'unsupervised') return true
  // `auto on` 的自主会话默认进入无人监管模式。
  if (autonomy !== undefined && session !== undefined && typeof autonomy.active === 'function') {
    try {
      if (autonomy.active(session) === true) return true
    } catch {
      // 忽略：按配置继续判定
    }
  }
  if (mode === 'default') return false
  // 兼容旧配置字段：显式 true 也视为无人监管。
  return config?.autonomy?.unsupervised === true
}

/**
 * 搁置标记：稳定可检索，如 SHELVED-20261208-094500-ab12。
 */
export function shelveMarker(now: number = Date.now()): string {
  const d = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const rand = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')
  return `SHELVED-${stamp}-${rand}`
}

/**
 * 决定一条「需要人工确认」的请求在无人监管模式下怎么落地。
 */
export function planUnsupervised({
  reason,
  outside = [],
  scripts = [],
  source = 'ai',
  tag = 'AUTO-REVIEW-REASON',
  now = Date.now(),
}: UnsupervisedPlanInput): UnsupervisedPlan {
  const why = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : '审查未通过'
  const marker = shelveMarker(now)
  const hasScript = scripts.length > 0
  const tagged = scripts.some((item) => item?.hasReasonTag === true)
  // 无法判定（审查失败/配额耗尽/脚本读不到/脚本化后仍不通过）→ 搁置，保证会话继续跑。
  const undecidable = source === 'review-failure' || source === 'exhausted' || source === 'unresolved'
  if (undecidable || (hasScript && tagged)) {
    return {
      kind: 'shelve',
      marker,
      text: `【无人监管·搁置】${why}\n本次命令已标记 ${marker}：请跳过它、继续其他或后置工作，不要重复尝试；需要时由人工事后处理。`,
    }
  }
  if (hasScript) {
    return {
      kind: 'scriptify',
      marker,
      text: `【无人监管·脚本化】${why}\n脚本缺少必要原因说明：请在脚本首部注释里写明 \`${tag}: <为什么必须这样做>\` 后再执行，不要直接执行越界命令。`,
    }
  }
  if (outside.length > 0) {
    return {
      kind: 'scriptify',
      marker,
      text: `【无人监管·脚本化】${why}\n该操作属于必要越界：请在 scripts/ 下写成脚本，首部注明 \`${tag}: <必要原因>\`，然后执行该脚本；不要直接执行越界命令。`,
    }
  }
  return {
    kind: 'optimize',
    marker,
    text: `【无人监管·打回】${why}\n请改用更安全的方式重试：优先工作区内路径、只读查询或白名单工具，不要重复原命令。`,
  }
}
