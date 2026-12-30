/**
 * src/tools/dir.ts —— 会话目录授权工具（迁移自旧 lib/dir-tool.js，v0.9.41）。
 *
 * 模型在需要访问工作区外目录时调用 wjm_request_dir 向用户申请；
 * 必须由用户在交互卡片中明确选择「允许」，才会把目录写入本会话的目录白名单并同步到沙箱。
 * 用户拒绝、取消或宿主没有问答服务时，不修改任何白名单。
 */
import fs from 'node:fs'
import path from 'node:path'

import { MAX_ALLOWED_DIRS } from '../client/session-settings.js'

export const DIR_TOOL_NAME = 'wjm_request_dir'
export const DIR_TOOL_LABEL = '目录授权申请（插件工具，用户确认后加入本会话白名单）'

const QUESTION_ID = 'wjm-request-dir'
const ALLOW_LABEL = '允许'
const DENY_LABEL = '拒绝'

const DESCRIPTION = [
  "Request the user to add an outside-workspace directory to this session's directory whitelist.",
  'Use this when a task needs to access files outside the workspace and no existing whitelisted directory covers them.',
  'The user must explicitly approve the exact absolute path; after approval that directory receives workspace-equivalent access in this session only',
  '(read, write, delete, and sandbox writable root). The path must be an existing directory outside the workspace.',
  'Never assume approval; wait for the tool result before accessing the directory.',
].join(' ')

/** 工具返回值（与 output.schema 一致；status 用于审计归类）。 */
export interface DirToolResult {
  ok: boolean
  message: string
  status?: string
  path?: string
}

/**
 * 路径比较键：去尾部尾斜杠，Windows 下大小写不敏感。
 */
function dirKey(value: string): string {
  const trimmed = String(value).trim().replace(/[\\/]+$/u, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/**
 * 读取已存在路径的真实绝对路径；失败时退回词法绝对路径。
 */
function realPathOrResolved(value: string): string {
  const resolved = path.resolve(value)
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

/**
 * 判断 target 是否等于 root 或位于 root 之下（按真实路径比较）。
 */
function isWithin(root: string, target: string): boolean {
  const parent = dirKey(root)
  const child = dirKey(target)
  if (parent === '' || child === '') return false
  const separator = path.sep
  return child === parent || child.startsWith(`${parent}${separator}`)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** createDirTool 的依赖注入面（装配层在 index.ts 提供）。 */
export interface DirToolDeps {
  workspaceRootOf: (exec: any) => string | undefined
  effectiveConfigOf: (session: any) => Promise<any>
  sessionIdOf: (exec: any) => string | undefined
  setOverride: (sessionId: string, patch: Record<string, any>) => any
  syncAllowedDirs: (sessionId: string) => Promise<void> | void
  askUser: (request: any) => Promise<any>
  logger?: {
    info?: (message: string) => void
    warn?: (message: string, error?: unknown) => void
  }
}

/**
 * 构造 wjm_request_dir 工具。
 */
export function createDirTool({ workspaceRootOf, effectiveConfigOf, sessionIdOf, setOverride, syncAllowedDirs, askUser, logger }: DirToolDeps): any {
  return {
    name: DIR_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path of an existing directory outside the workspace to request access to.',
        },
        reason: {
          type: 'string',
          description: 'Short reason why this session needs access to the directory.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          status: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
      render(_args: any, value: DirToolResult) {
        return [{ type: 'text', text: String(value?.message ?? '') }]
      },
    },
    async execute(args: any, exec: any): Promise<DirToolResult> {
      let target: string | undefined
      try {
        const rawPath = typeof args?.path === 'string' ? args.path.trim() : ''
        const reason = typeof args?.reason === 'string' ? args.reason.trim().slice(0, 500) : ''
        if (rawPath === '') {
          return { ok: false, status: 'invalid', message: 'path 不能为空，请提供工作区外的绝对目录路径' }
        }
        if (rawPath.length > 512) {
          return { ok: false, status: 'invalid', message: 'path 过长（最多 512 个字符）' }
        }
        if (/[\u0000-\u001f]/u.test(rawPath)) {
          return { ok: false, status: 'invalid', message: 'path 包含非法控制字符' }
        }
        if (!path.isAbsolute(rawPath)) {
          return { ok: false, status: 'invalid', message: `path 必须是绝对路径：${rawPath.slice(0, 120)}` }
        }
        try {
          target = fs.realpathSync.native(path.resolve(rawPath))
        } catch (error) {
          return {
            ok: false,
            status: 'not-found',
            message: `目录不存在或无法访问：${rawPath.slice(0, 200)}（${errorMessage(error)}）`,
          }
        }
        let stat
        try {
          stat = fs.statSync(target)
        } catch (error) {
          return { ok: false, status: 'not-found', path: target, message: `无法读取目录信息：${errorMessage(error)}` }
        }
        if (!stat.isDirectory()) {
          return { ok: false, status: 'not-directory', path: target, message: `路径不是目录：${target}` }
        }

        const sessionId = typeof sessionIdOf === 'function' ? sessionIdOf(exec) : undefined
        if (typeof sessionId !== 'string' || sessionId === '') {
          return { ok: false, status: 'invalid', path: target, message: '无法识别当前会话，不能写入会话级目录白名单' }
        }
        const session = exec?.agent?.session
        if (session?.header?.origin === 'subagent') {
          return { ok: false, status: 'invalid', path: target, message: '子代理会话不能申请目录授权，请由主会话发起' }
        }
        const workspaceRootRaw = typeof workspaceRootOf === 'function' ? workspaceRootOf(exec) : undefined
        if (typeof workspaceRootRaw !== 'string' || workspaceRootRaw.trim() === '') {
          return { ok: false, status: 'invalid', path: target, message: '无法确定当前会话工作区，暂不能申请目录授权' }
        }
        const workspaceRoot = realPathOrResolved(workspaceRootRaw)
        if (isWithin(workspaceRoot, target)) {
          return {
            ok: true,
            status: 'inside-workspace',
            path: target,
            message: `该目录位于当前会话工作区内，无需加入白名单：${target}`,
          }
        }

        const cfg = await effectiveConfigOf(session)
        if (cfg?.enabled === false) {
          return {
            ok: false,
            status: 'disabled',
            path: target,
            message: '本会话已关闭自动审查插件，目录白名单不会生效；请先在插件设置中启用本会话审查后再申请。',
          }
        }

        const existing = Array.isArray(cfg?.allowedDirs)
          ? cfg.allowedDirs.filter((item: unknown) => typeof item === 'string' && (item as string).trim() !== '').map((item: string) => item.trim())
          : []
        const targetKey = dirKey(target)
        const alreadyListed = existing.some((item: string) => dirKey(item) === targetKey)
        if (alreadyListed && cfg?.allowedDirsEnabled !== false) {
          return {
            ok: true,
            status: 'already-allowed',
            path: target,
            message: `该目录已在本会话目录白名单中生效，无需重复申请：${target}`,
          }
        }
        if (!alreadyListed && existing.length >= MAX_ALLOWED_DIRS) {
          return {
            ok: false,
            status: 'limit',
            path: target,
            message: `本会话目录白名单已达上限（${MAX_ALLOWED_DIRS} 个），请先在会话设置中移除不需要的目录。`,
          }
        }

        const question = `允许将以下目录加入本会话的目录白名单吗？\n${target}`
        const detail = [
          alreadyListed ? '该目录已在列表中，但目录白名单目前未启用。' : '',
          reason === '' ? '' : `申请原因：${reason}`,
          '允许后，本会话对该目录的读写、删除与沙箱写入均与工作区同权限，仅本会话生效。',
        ].filter((line) => line !== '').join('\n')

        let answer
        try {
          answer = await askUser({
            questions: [{
              id: QUESTION_ID,
              header: '目录授权',
              question,
              detail,
              options: [
                { label: ALLOW_LABEL, description: '加入本会话白名单并立即生效' },
                { label: DENY_LABEL, description: '不修改白名单' },
              ],
              multiSelect: false,
            }],
            agent: exec?.agent,
            signal: exec?.signal,
          })
        } catch (error: any) {
          const code = error?.code
          const name = error?.name
          if (exec?.signal?.aborted === true || name === 'AbortError' || code === 'ABORTED') {
            return { ok: false, status: 'cancelled', path: target, message: '目录授权请求已取消，未修改会话白名单' }
          }
          if (code === 'NO_PROVIDER' || code === 'NO_USER_QUESTIONS') {
            return {
              ok: false,
              status: 'unavailable',
              path: target,
              message: '当前宿主没有可用的用户问答服务，无法征求授权；未修改会话白名单。请让用户在会话设置中添加目录。',
            }
          }
          logger?.warn?.('[dir-tool] 请求用户授权失败', error)
          return {
            ok: false,
            status: 'failed',
            path: target,
            message: `请求用户授权失败：${errorMessage(error)}；未修改会话白名单`,
          }
        }

        const item = Array.isArray(answer?.answers)
          ? answer.answers.find((entry: any) => entry?.id === QUESTION_ID)
          : undefined
        const selected: string[] = Array.isArray(item?.selected) ? item.selected.map((value: unknown) => String(value)) : []
        if (selected.includes(DENY_LABEL)) {
          return { ok: false, status: 'denied', path: target, message: `用户拒绝了将目录加入本会话白名单：${target}` }
        }
        if (!selected.includes(ALLOW_LABEL)) {
          return { ok: false, status: 'cancelled', path: target, message: '用户未完成目录授权（已取消），未修改会话白名单' }
        }

        const nextDirs = alreadyListed ? existing : [...existing, target]
        let written
        try {
          written = setOverride(sessionId, { allowedDirsEnabled: true, allowedDirs: nextDirs })
        } catch (error) {
          logger?.warn?.('[dir-tool] 写入会话目录白名单失败', error)
          return {
            ok: false,
            status: 'write-failed',
            path: target,
            message: `写入会话目录白名单失败：${errorMessage(error)}`,
          }
        }
        if (written?.ok !== true) {
          const first = Array.isArray(written?.errors) && written.errors.length > 0 ? written.errors[0]?.message : undefined
          return {
            ok: false,
            status: 'write-failed',
            path: target,
            message: `写入会话目录白名单失败：${typeof first === 'string' && first !== '' ? first : '未知原因'}`,
          }
        }
        try {
          await syncAllowedDirs(sessionId)
        } catch (error) {
          logger?.warn?.('[dir-tool] 目录已写入，但同步沙箱可写根失败', error)
        }
        try {
          logger?.info?.(`[dir-tool] 目录白名单已获用户授权：session=${sessionId} dir=${target}`)
        } catch {
          // 日志失败不影响已写入的授权结果。
        }
        return {
          ok: true,
          status: 'allowed',
          path: target,
          message: `已加入本会话目录白名单并启用：${target}`,
        }
      } catch (error) {
        logger?.warn?.('[dir-tool] 执行失败', error)
        return {
          ok: false,
          status: 'failed',
          ...(typeof target === 'string' ? { path: target } : {}),
          message: `目录授权工具执行失败：${errorMessage(error)}`,
        }
      }
    },
  }
}
