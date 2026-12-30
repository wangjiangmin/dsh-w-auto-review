/**
 * src/recycle/limits.ts —— 回收站限额归一化与结果结构（旧 lib/recycle.js 私有常量/工具）。
 */

/** 移入回收站失败的目标与原因。 */
export interface RecycleRefusal {
  path: string
  reason: string
}

/** recyclePaths / recycleWindows / recyclePosix 的统一返回结构。 */
export interface RecycleOutcome {
  /** 已确认移入回收站（或仅移除符号链接）的路径。 */
  moved: string[]
  /** 逐目标的拒绝/失败原因。 */
  refused: RecycleRefusal[]
  /** 附加说明（符号链接未进回收站等）。 */
  notes: string[]
}

export const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024
export const DEFAULT_MAX_ENTRIES = 5000

/** 上限归一化：非法/非正数取默认值。 */
export function normalizeLimits({ maxBytes, maxEntries }: { maxBytes?: number; maxEntries?: number }): { maxBytes: number; maxEntries: number } {
  return {
    maxBytes: Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.trunc(Number(maxBytes)) : DEFAULT_MAX_BYTES,
    maxEntries: Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0 ? Math.trunc(Number(maxEntries)) : DEFAULT_MAX_ENTRIES,
  }
}
