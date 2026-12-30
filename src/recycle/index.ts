/**
 * src/recycle/index.ts —— 插件内化的跨平台「移入系统回收站」入口（v0.9.35，用户 2026-12-25）。
 *
 * 不再依赖 `~/.dsh/scripts/trash.ps1|trash.sh` 或包内脚本资产：
 *   - Windows：内联 PowerShell 脚本（通过 -EncodedCommand，不落盘脚本文件），
 *     先探测 `$Recycle.Bin` 可写，再按上限保护，删除后校验新的 `$I` 索引（windows.ts）；
 *   - POSIX：Node 直接实现 FreeDesktop 回收站规范，macOS 移动到 ~/.Trash（posix.ts）。
 *
 * 返回统一结构 `{ moved, refused, notes }`：moved 是已确认移入回收站（或仅移除符号链接）的路径，
 * refused 是逐目标的拒绝/失败原因，notes 是附加说明（符号链接未进回收站等）。
 * 失败一律 refused，绝不回退永久删除。
 */
import { recycleWindows } from './windows.js'
import { recyclePosix } from './posix.js'
import type { RecycleOutcome, RecycleRefusal } from './limits.js'

export { buildWindowsRecycleInvocation, recycleWindows } from './windows.js'
export { recyclePosix, trashInfoContent } from './posix.js'
export { DEFAULT_MAX_BYTES, DEFAULT_MAX_ENTRIES } from './limits.js'
export type { RecycleOutcome, RecycleRefusal } from './limits.js'

/**
 * 把路径移入系统回收站。
 */
export async function recyclePaths({ paths, platform = process.platform, maxBytes, maxEntries, logger, env = process.env }: {
  paths: string[]
  platform?: NodeJS.Platform
  maxBytes?: number
  maxEntries?: number
  logger?: any
  env?: NodeJS.ProcessEnv
}): Promise<RecycleOutcome> {
  const list = Array.isArray(paths) ? paths.map((item) => String(item)) : []
  if (list.length === 0) return { moved: [], refused: [], notes: [] }
  if (platform === 'win32') return recycleWindows({ paths: list, maxBytes, maxEntries, logger })
  return recyclePosix({ paths: list, maxBytes, maxEntries, platform, env })
}
