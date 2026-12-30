/**
 * src/tools/delete.ts —— 插件自带的跨平台「删除到回收站」工具（迁移自旧 lib/delete-tool.js，v0.9.35 内化实现）。
 *
 * 删除由 recycle/ 直接完成：Windows 通过内联 PowerShell 调用系统 Shell API（不落盘脚本），
 * POSIX 按 FreeDesktop 回收站规范移动，绝不回退永久删除。规则层会直接放行本工具，
 * 并拒绝 shell 里的删除命令，引导模型改用本工具。
 *
 * 边界：会话工作区与白名单目录内直接执行；工作区外需 AI 审查批准后执行；
 * 磁盘根目录、家目录本身与工作区/白名单根目录禁止删除。
 */
import os from 'node:os'
import path from 'node:path'

import { pathInside } from '../trash/index.js'
import { recyclePaths } from '../recycle/index.js'
import type { RecycleOutcome, RecycleRefusal } from '../recycle/limits.js'

/** 工具名（规则层据此直接放行：删除动作本身已是安全实现）。 */
export const DELETE_TOOL_NAME = 'wjm_delete'

/** 审计/文案里的规则标签。 */
export const DELETE_TOOL_LABEL = '删除到回收站（插件工具，可恢复）'

const DESCRIPTION = [
  'Delete files or directories by moving them to the system recycle bin (Windows Recycle Bin, Linux Trash, or macOS Trash) so deletion is recoverable.',
  'Use this tool for every deletion inside the current session workspace or a directory whitelisted for this session.',
  'Do not use shell delete commands (rm, del, Remove-Item, etc.) or permanent-delete tools (ops_remove, etc.) for these targets: the plugin rejects them while recycle mode is enabled.',
  'Paths may be absolute or workspace-relative. Deleting outside the session workspace or a whitelisted directory requires review approval; the plugin sends such requests to its AI reviewer and executes them only after approval.',
  'The workspace root, whitelisted roots, filesystem roots, and the home directory itself cannot be deleted; targets that cannot be safely recycled are refused instead of permanently deleted.',
].join(' ')

/** 平台口径（决定路径比较与回收站实现分支）。 */
type PlatformFlavor = 'win32' | 'posix'

/** 工具返回值（与 output.schema 一致）。 */
export interface DeleteToolResult {
  ok: boolean
  moved: string[]
  refused: RecycleRefusal[]
}

/**
 * 词法归一化（去掉尾分隔符、Windows 转小写），用于「是不是工作区根目录」比较。
 */
function normalizeLocal(value: string, platform: PlatformFlavor): string {
  const isWin = platform === 'win32'
  const resolved = isWin ? path.win32.resolve(value) : path.posix.resolve(value)
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/u, '') : resolved
  return isWin ? trimmed.toLowerCase() : trimmed
}

/**
 * 目标是否是磁盘根目录或家目录本身（工作区外路径也禁止删除这两类目标）。
 */
function isRootOrHome(target: string, platform: PlatformFlavor): boolean {
  const key = normalizeLocal(target, platform)
  const root = platform === 'win32' ? path.win32.parse(key).root : path.posix.parse(key).root
  if (key === normalizeLocal(root, platform)) return true
  try {
    const home = platform === 'win32' ? path.win32.resolve(os.homedir()) : path.posix.resolve(os.homedir())
    return key === normalizeLocal(home, platform)
  } catch {
    return false
  }
}

/**
 * 展开 `~` / `~/x` / `~\x`；无法确定家目录时返回 undefined。
 */
function expandHome(raw: string, platform: PlatformFlavor): string | undefined {
  const text = String(raw ?? '')
  if (!(text === '~' || text.startsWith('~/') || text.startsWith('~\\'))) return text
  const home = os.homedir()
  if (typeof home !== 'string' || home.trim() === '') return undefined
  if (text === '~') return home
  const rest = text.slice(2).replace(/^[\\/]+/u, '')
  return platform === 'win32'
    ? path.win32.join(home, rest.replace(/\//gu, '\\'))
    : path.posix.join(home.replace(/\\/gu, '/'), rest.replace(/\\/gu, '/'))
}

/** createDeleteTool 的依赖注入面（装配层在 index.ts 提供）。 */
export interface DeleteToolDeps {
  workspaceRootOf: (exec: any) => string | undefined
  extraRootsOf?: (exec: any) => Promise<string[]> | string[]
  consumeOutsideApproval?: (exec: any) => boolean
  trash: { platform: PlatformFlavor; maxBytes?: number; maxEntries?: number }
  logger?: { warn?: (message: string, error?: unknown) => void }
  recycle?: (input: { paths: string[]; platform?: PlatformFlavor | NodeJS.Platform; maxBytes?: number; maxEntries?: number; logger?: any }) => Promise<RecycleOutcome>
}

/**
 * 构造工具定义。手写 JSON Schema（与宿主 `defineTool` 产物同形），避免插件硬依赖 dsh-tools。
 * @returns 可直接交给 ctx.tools.register 的工具定义
 */
export function createDeleteTool({ workspaceRootOf, extraRootsOf, consumeOutsideApproval, trash, logger, recycle = recyclePaths }: DeleteToolDeps): any {
  const platform: PlatformFlavor = trash.platform === 'win32' ? 'win32' : 'posix'
  return {
    name: DELETE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute or workspace-relative paths to delete (files or directories).',
        },
        maxBytes: {
          type: 'number',
          description: 'Optional size cap in bytes for one target; larger targets are refused instead of deleted.',
        },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          moved: { type: 'array', items: { type: 'string' } },
          refused: {
            type: 'array',
            items: {
              type: 'object',
              properties: { path: { type: 'string' }, reason: { type: 'string' } },
              required: ['path', 'reason'],
              additionalProperties: false,
            },
          },
        },
        required: ['ok', 'moved', 'refused'],
        additionalProperties: false,
      },
      render(_args: any, value: DeleteToolResult) {
        const parts: string[] = []
        if (value.moved.length > 0) parts.push(`已移入回收站：${value.moved.join('、')}`)
        if (value.refused.length > 0) {
          parts.push(`被拒绝：${value.refused.map((row) => `${row.path}（${row.reason}）`).join('、')}`)
        }
        return [{ type: 'text', text: parts.join('；') || '未删除任何目标' }]
      },
    },
    async execute(args: any, exec: any): Promise<DeleteToolResult> {
      const workspaceRoot = workspaceRootOf(exec)
      /** 本次调用是否已获 AI 审查或用户审批放行（由编排层按 callId 一次性消费）。 */
      let outsideApproved = false
      if (typeof consumeOutsideApproval === 'function') {
        try {
          outsideApproved = consumeOutsideApproval(exec) === true
        } catch (error) {
          logger?.warn?.('[delete-tool] 读取外部删除审批失败（按未审批处理）', error)
        }
      }
      let extraRoots: string[] = []
      if (typeof extraRootsOf === 'function') {
        try {
          const listed = await extraRootsOf(exec)
          if (Array.isArray(listed)) extraRoots = listed.filter((root) => typeof root === 'string' && root.trim() !== '')
        } catch (error) {
          logger?.warn?.('[delete-tool] 读取目录白名单失败（按无白名单处理）', error)
        }
      }
      const paths: string[] = Array.isArray(args?.paths) ? args.paths.map((item: unknown) => String(item)) : []
      const refused: RecycleRefusal[] = []
      const accepted: string[] = []
      /** 已接受的规范化路径，用于去重与剔除被父目录覆盖的子项 */
      const acceptedByKey = new Map<string, string>()
      for (const raw of paths) {
        const expanded = expandHome(raw, platform)
        if (expanded === undefined) {
          refused.push({ path: raw, reason: '无法展开家目录路径，请改用绝对路径' })
          continue
        }
        const target = path.isAbsolute(expanded) ? expanded : path.resolve(workspaceRoot ?? process.cwd(), expanded)
        if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') {
          refused.push({ path: target, reason: '当前会话没有工作区，无法确认删除范围' })
          continue
        }
        const inWhitelisted = extraRoots.some((root) => pathInside(root, target, platform))
        if (!pathInside(workspaceRoot, target, platform) && !inWhitelisted) {
          if (!outsideApproved) {
            refused.push({ path: target, reason: '工作区外删除需要 AI 审查批准，本工具不直接执行未批准的越界删除' })
            continue
          }
        }
        const key = normalizeLocal(target, platform)
        if (key === normalizeLocal(workspaceRoot, platform)
          || extraRoots.some((root) => key === normalizeLocal(root, platform))) {
          refused.push({ path: target, reason: '不能删除会话工作区根目录' })
          continue
        }
        if (isRootOrHome(target, platform)) {
          refused.push({ path: target, reason: '不能删除磁盘根目录或家目录本身' })
          continue
        }
        if (acceptedByKey.has(key)) continue
        // 父目录已在本批里：子项随父目录一起进回收站，不重复提交（否则父目录先处理后子项会被报「目标不存在」）。
        let coveredByParent = false
        for (const existing of acceptedByKey.values()) {
          if (pathInside(existing, target, platform)) { coveredByParent = true; break }
        }
        if (coveredByParent) continue
        // 新目标包含本批已接受的子项：移除子项，只提交父目录。
        for (const [existingKey, existing] of [...acceptedByKey]) {
          if (!pathInside(target, existing, platform)) continue
          acceptedByKey.delete(existingKey)
          const index = accepted.indexOf(existing)
          if (index >= 0) accepted.splice(index, 1)
        }
        acceptedByKey.set(key, target)
        accepted.push(target)
      }
      if (accepted.length === 0) return { ok: false, moved: [], refused }

      const maxBytes = Number.isFinite(Number(args?.maxBytes)) && Number(args?.maxBytes) > 0
        ? Math.trunc(Number(args.maxBytes))
        : (Number.isFinite(trash.maxBytes) && (trash.maxBytes as number) > 0 ? trash.maxBytes : undefined)
      try {
        const outcome = await recycle({
          paths: accepted,
          platform,
          maxBytes,
          maxEntries: trash.maxEntries,
          logger,
        })
        const moved = Array.isArray(outcome?.moved) ? outcome.moved : []
        const recycleRefused = Array.isArray(outcome?.refused) ? outcome.refused : []
        const allRefused = recycleRefused.concat(refused)
        return { ok: allRefused.length === 0 && moved.length === accepted.length, moved, refused: allRefused }
      } catch (error) {
        logger?.warn?.('[delete-tool] 回收站删除失败', error)
        const detail = error instanceof Error ? error.message : ''
        return {
          ok: false,
          moved: [],
          refused: accepted.map((item) => ({ path: item, reason: detail === '' ? '回收站删除失败' : `回收站删除失败：${detail}` }))
            .concat(refused),
        }
      }
    },
  }
}
