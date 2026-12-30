/**
 * src/tools/service.ts —— 插件自带的后台服务工具 wjm_service（迁移自旧 lib/service-tool.js，v0.9.28）。
 *
 * 为什么用工具而不是让模型拼 shell：服务启动后由插件托管、记录 uid/pid/会话，
 * 面板能显示状态并关闭；服务定义由用户在全局设置里维护，会话只按白名单调用，
 * 避免任意命令借「白名单」名义绕过审查。
 */
import { SERVICE_TOOL_NAME, type ServiceDefinition, type ServiceManager, type PublicServiceRecord } from './services.js'

export const SERVICE_TOOL_LABEL = '后台服务管理（插件工具，按全局定义与会话白名单）'

const DESCRIPTION = [
  'Manage background services defined in the auto-review plugin settings.',
  'Actions: list (show defined services and running records), start (start a service by id and return its uid),',
  'status (with uid: show one record; without uid: list records), stop (stop a running service by uid).',
  'Starting/stopping is limited by the current session allowlist; if denied, ask the user to enable it in the session service settings.',
].join(' ')

/** 工具返回的服务记录视图（省略未提供的可选字段）。 */
export type CompactRecord = Record<string, unknown>

/** 工具返回的服务定义视图（省略空字段）。 */
export type CompactDefinition = Record<string, unknown>

/** 工具返回值（与 output.schema 一致）。 */
export interface ServiceToolResult {
  ok: boolean
  message: string
  uid?: string
  serviceId?: string
  name?: string
  status?: string
  services?: CompactRecord[]
  definitions?: CompactDefinition[]
  [key: string]: unknown
}

/** 压缩记录：只带对模型有用的字段。 */
function compactRecord(record: PublicServiceRecord): CompactRecord {
  const out: CompactRecord = {
    uid: record.uid,
    serviceId: record.serviceId,
    name: record.name,
    status: record.status,
  }
  if (typeof record.pid === 'number') out.pid = record.pid
  if (typeof record.sessionId === 'string' && record.sessionId !== '') out.sessionId = record.sessionId
  if (typeof record.startedAt === 'number') out.startedAt = record.startedAt
  if (typeof record.endedAt === 'number') out.endedAt = record.endedAt
  if (typeof record.logFile === 'string' && record.logFile !== '') out.logFile = record.logFile
  return out
}

/** 压缩定义：只带非空的可选字段。 */
function compactDefinition(def: ServiceDefinition): CompactDefinition {
  const out: CompactDefinition = { id: def.id, name: def.name, command: def.command }
  if (def.cwd !== '') out.cwd = def.cwd
  if (def.stopCommand !== '') out.stopCommand = def.stopCommand
  if (def.description !== '') out.description = def.description
  return out
}

function allowedFor(cfg: any, serviceId: unknown): boolean {
  return cfg?.allowedServicesEnabled !== true
    || (Array.isArray(cfg?.allowedServices)
      && cfg.allowedServices.map((item: unknown) => String(item).trim().toLowerCase()).includes(String(serviceId).toLowerCase()))
}

/** createServiceTool 的依赖注入面（装配层在 index.ts 提供）。 */
export interface ServiceToolDeps {
  manager: ServiceManager
  effectiveConfigOf: (session: any) => Promise<any>
  sessionIdOf: (exec: any) => string | undefined
  logger?: { warn?: (message: string, error?: unknown) => void }
}

/**
 * 构造 wjm_service 工具。
 */
export function createServiceTool({ manager, effectiveConfigOf, sessionIdOf, logger }: ServiceToolDeps): any {
  return {
    name: SERVICE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'start', 'stop', 'status'],
          description: 'list=列出定义与运行记录；start=按 service id 启动；status=按 uid 查询或列出全部；stop=按 uid 关闭',
        },
        service: {
          type: 'string',
          description: 'start 时的服务 id（全局设置里定义的小写 id，如 nginx）',
        },
        uid: {
          type: 'string',
          description: 'status/stop 时要操作的服务记录 uid（如 svc-...）',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          uid: { type: 'string' },
          serviceId: { type: 'string' },
          name: { type: 'string' },
          status: { type: 'string' },
          services: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                uid: { type: 'string' },
                serviceId: { type: 'string' },
                name: { type: 'string' },
                status: { type: 'string' },
                pid: { type: 'number' },
                sessionId: { type: 'string' },
                startedAt: { type: 'number' },
                endedAt: { type: 'number' },
                logFile: { type: 'string' },
              },
              required: ['uid', 'serviceId', 'name', 'status'],
              additionalProperties: false,
            },
          },
          definitions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                command: { type: 'string' },
                cwd: { type: 'string' },
                stopCommand: { type: 'string' },
                description: { type: 'string' },
              },
              required: ['id', 'name', 'command'],
              additionalProperties: false,
            },
          },
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
      render(_args: any, value: ServiceToolResult) {
        return [{ type: 'text', text: String(value?.message ?? '') }]
      },
    },
    async execute(args: any, exec: any): Promise<ServiceToolResult> {
      try {
        const action = typeof args?.action === 'string' ? args.action : ''
        const sessionId = typeof sessionIdOf === 'function' ? sessionIdOf(exec) : undefined
        const session = exec?.agent?.session
        const cfg = await effectiveConfigOf(session)
        const definitions = manager.definitions()
        const compactDefs = definitions.map(compactDefinition)

        if (action === 'list') {
          const records = manager.listRecords().map(compactRecord)
          const defText = definitions.length === 0
            ? '（全局还没有定义服务，请在插件「全局设置 → 后台服务」里添加）'
            : definitions.map((def) => `${def.id}${def.name !== def.id ? `(${def.name})` : ''}`).join('、')
          return {
            ok: true,
            message: `全局服务定义：${defText}；运行记录 ${records.length} 条`,
            services: records,
            definitions: compactDefs,
          }
        }

        if (action === 'start') {
          const wanted = typeof args?.service === 'string' ? args.service.trim().toLowerCase() : ''
          if (wanted === '') {
            return { ok: false, message: 'start 需要 service（服务 id）', definitions: compactDefs }
          }
          const def = definitions.find((item) => item.id === wanted)
          if (def === undefined) {
            return {
              ok: false,
              message: `未找到服务「${wanted}」。已定义：${definitions.map((item) => item.id).join('、') || '（无）'}`,
              definitions: compactDefs,
            }
          }
          if (!allowedFor(cfg, def.id)) {
            return {
              ok: false,
              message: `本会话未授权启动服务「${def.id}」。请在会话弹层 → 本会话服务授权里开启白名单并勾选它，或在全局设置里关闭会话限制`,
            }
          }
          const started = manager.start(def, { sessionId })
          if (started.ok !== true) {
            return {
              ok: false,
              message: `启动服务「${def.id}」失败：${started.reason ?? '未知原因'}`,
              ...(started.record === undefined ? {} : compactRecord(started.record)),
            }
          }
          const record = compactRecord(started.record)
          return {
            ok: true,
            message: `服务「${def.name}」已启动：uid=${record.uid} pid=${record.pid ?? '?'} 状态=${record.status}`,
            ...record,
          }
        }

        if (action === 'status') {
          const uid = typeof args?.uid === 'string' ? args.uid.trim() : ''
          if (uid !== '') {
            const found = manager.getRecord(uid)
            if (found === undefined) return { ok: false, message: `未找到服务记录 uid=${uid}` }
            const record = compactRecord(found)
            return { ok: true, message: `uid=${uid} 状态=${record.status}`, ...record }
          }
          const records = manager.listRecords().map(compactRecord)
          return {
            ok: true,
            message: `运行记录 ${records.length} 条：${records.map((item) => `${item.uid}=${item.status}`).join('、') || '（无）'}`,
            services: records,
            definitions: compactDefs,
          }
        }

        if (action === 'stop') {
          const uid = typeof args?.uid === 'string' ? args.uid.trim() : ''
          if (uid === '') return { ok: false, message: 'stop 需要 uid' }
          const found = manager.getRecord(uid)
          if (found === undefined) return { ok: false, message: `未找到服务记录 uid=${uid}` }
          const own = typeof sessionId === 'string' && sessionId !== ''
            && found.sessionId === sessionId
          if (!own && !allowedFor(cfg, found.serviceId)) {
            return { ok: false, message: `本会话没有权限停止服务「${found.serviceId}」（uid=${uid}）` }
          }
          const stopped = manager.stop(uid)
          const record = stopped.record === undefined ? compactRecord(found) : compactRecord(stopped.record)
          if (stopped.ok !== true) {
            return { ok: false, message: `停止服务 uid=${uid} 失败：${stopped.reason ?? '未知原因'}`, ...record }
          }
          return { ok: true, message: `服务 uid=${uid} 已关闭（状态=${record.status}）`, ...record }
        }

        return { ok: false, message: `未知 action：${action || '（空）'}（支持 list/start/status/stop）` }
      } catch (error: any) {
        logger?.warn?.('[service-tool] 执行失败', error)
        return { ok: false, message: `服务工具执行失败：${error?.message ?? error}` }
      }
    },
  }
}
