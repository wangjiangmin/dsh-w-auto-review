/**
 * src/tools/services.ts —— 全局后台服务目录与运行记录（迁移自旧 lib/services.js，v0.9.28）。
 *
 * 设计（用户 2026-12-23）：
 * - 服务定义（id/name/command/cwd/stopCommand/description）由插件全局设置管理，存插件自己的
 *   JSON 文件，避免往 profile cordis.patch.yml 里写对象数组；所有会话共享这份目录。
 * - 会话级通过 session override 的 allowedServicesEnabled/allowedServices 做二次白名单。
 * - 通过插件启动的服务记录 uid（不把 uid 混进任务 id），持久化进程 pid/会话/状态/日志，
 *   面板可以看状态并关闭；插件重启后按 pid 存活刷新状态。
 * - 插件只负责「按定义启动/停止」，不解析用户任意 shell 命令；服务定义是管理员在面板里维护的。
 *
 * 数据文件与日志目录沿用历史标识（~/.dsh/auto-review-wjm-services.json、
 * ~/.dsh/logs/wjm-auto-review/services）：升级后既有定义与记录必须原地可读。
 */
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** 默认服务文件（~ 由插件展开）。 */
export const DEFAULT_SERVICES_FILE = '~/.dsh/auto-review-wjm-services.json'
/** 插件工具名（规则层据此直接放行，实际权限由工具与白名单执行）。 */
export const SERVICE_TOOL_NAME = 'wjm_service'
/** 最多保留的服务定义数量。 */
export const MAX_SERVICE_DEFINITIONS = 64
/** 最多保留的运行记录数量（清掉最旧的已结束记录）。 */
export const MAX_SERVICE_RECORDS = 200
/** 服务 id 允许的字符（小写统一归一化）。 */
const SERVICE_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/u

/** 归一化后的服务定义。 */
export interface ServiceDefinition {
  id: string
  name: string
  command: string
  cwd: string
  stopCommand: string
  description: string
}

/** 磁盘上的运行记录（含命令原文，对外由 publicRecord 去掉）。 */
export interface ServiceRecord {
  uid: string
  serviceId: string
  name: string
  command?: string
  cwd?: string
  stopCommand?: string
  pid?: number | null
  sessionId?: string | null
  status: string
  startedAt?: number | null
  endedAt?: number | null
  logFile?: string | null
  platform?: string
  error?: string
  [key: string]: unknown
}

/** 对外的运行记录（不含命令原文）。 */
export type PublicServiceRecord = ReturnType<typeof publicRecordOf>

/** 服务管理器的返回结构。 */
export interface ServiceManager {
  file: string
  logDir: string
  definitions: () => ServiceDefinition[]
  listRecords: () => PublicServiceRecord[]
  getRecord: (uid: string) => PublicServiceRecord | undefined
  saveDefinitions: (raw: unknown) => { ok: boolean; definitions?: ServiceDefinition[]; errors?: string[]; reason?: string }
  start: (definition: Pick<ServiceDefinition, 'id' | 'name' | 'command' | 'cwd' | 'stopCommand'> | { id: string; command: string; name?: string; cwd?: string; stopCommand?: string }, options?: { sessionId?: string }) => { ok: boolean; record?: PublicServiceRecord; reason?: string }
  stop: (uid: string) => { ok: boolean; record?: PublicServiceRecord; reason?: string }
  listState: () => { definitions: ServiceDefinition[]; records: ServiceRecord[] }
}

function expandHome(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(homedir(), text.slice(2))
  return text
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)
}

/**
 * 归一化并校验全局服务定义。
 */
export function normalizeServiceDefinitions(raw: unknown): { definitions: ServiceDefinition[]; errors: string[] } {
  const errors: string[] = []
  if (raw === undefined || raw === null) return { definitions: [], errors }
  if (!Array.isArray(raw)) return { definitions: [], errors: ['服务定义必须是数组'] }
  if (raw.length > MAX_SERVICE_DEFINITIONS) return { definitions: [], errors: [`服务定义最多 ${MAX_SERVICE_DEFINITIONS} 项`] }
  const definitions: ServiceDefinition[] = []
  const seen = new Set<string>()
  for (let index = 0; index < raw.length; index += 1) {
    const item: any = raw[index]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`第 ${index + 1} 项服务定义必须是对象`)
      continue
    }
    const idRaw = typeof item.id === 'string' ? item.id.trim() : ''
    const id = idRaw.toLowerCase()
    if (!SERVICE_ID_RE.test(id) || hasControlChars(idRaw)) {
      errors.push(`第 ${index + 1} 项 id 非法：需为 1-64 位小写字母/数字/下划线/点/横线（如 nginx、comfyui）`)
      continue
    }
    if (seen.has(id)) {
      errors.push(`服务 id 重复：${id}`)
      continue
    }
    const command = typeof item.command === 'string' ? item.command.trim() : ''
    if (command === '') {
      errors.push(`服务 ${id} 缺少启动命令`)
      continue
    }
    if (command.length > 4000 || hasControlChars(command)) {
      errors.push(`服务 ${id} 的启动命令过长或包含非法控制字符`)
      continue
    }
    const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : id
    const stopCommand = typeof item.stopCommand === 'string' ? item.stopCommand.trim() : ''
    const cwdRaw = typeof item.cwd === 'string' ? item.cwd.trim() : ''
    const cwd = cwdRaw === '' ? '' : expandHome(cwdRaw)
    const description = typeof item.description === 'string' ? item.description.trim() : ''
    if (name.length > 120 || description.length > 500 || stopCommand.length > 4000 || cwd.length > 1024) {
      errors.push(`服务 ${id} 的字段过长（name<=120、description<=500、cwd<=1024、stopCommand<=4000）`)
      continue
    }
    if (hasControlChars(name) || hasControlChars(stopCommand) || hasControlChars(cwd) || hasControlChars(description)
      || name.includes('\n') || stopCommand.includes('\n') || description.includes('\n')) {
      errors.push(`服务 ${id} 的字段包含非法换行或控制字符`)
      continue
    }
    if (cwd !== '' && !path.isAbsolute(cwd)) {
      errors.push(`服务 ${id} 的 cwd 必须是绝对路径或 ~ 开头的路径`)
      continue
    }
    seen.add(id)
    definitions.push({ id, name, command, cwd, stopCommand, description })
  }
  return { definitions, errors }
}

/**
 * 判断某个会话是否允许使用某服务（会话白名单优先；未开启则继承全局，全部允许）。
 */
export function serviceAllowedFor(cfg: { allowedServicesEnabled?: unknown; allowedServices?: unknown } | null | undefined, serviceId: string): boolean {
  if (cfg?.allowedServicesEnabled !== true) return true
  const allowed = Array.isArray(cfg?.allowedServices)
    ? (cfg.allowedServices as unknown[]).map((item) => String(item).trim().toLowerCase()).filter((item) => item !== '')
    : []
  return allowed.includes(String(serviceId).toLowerCase())
}

function sleepSync(ms: number): void {
  // 主线程同步等待（仅用于停止后的短暂确认；最长 ~2s）。
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, ms)
}

/** 对外记录形状：隐藏命令原文，缺省字段归一为 null。 */
function publicRecordOf(record: ServiceRecord, platform: string) {
  return {
    uid: record.uid,
    serviceId: record.serviceId,
    name: record.name,
    status: record.status,
    pid: record.pid ?? null,
    sessionId: record.sessionId ?? null,
    startedAt: record.startedAt ?? null,
    endedAt: record.endedAt ?? null,
    logFile: record.logFile ?? null,
    platform: record.platform ?? platform,
    cwd: record.cwd ?? null,
  }
}

/**
 * 创建服务管理器。所有方法按需读写磁盘文件，插件重载后天然共享状态。
 */
export function createServiceManager({
  file = DEFAULT_SERVICES_FILE,
  logDir,
  logger,
  now = () => Date.now(),
  platform = process.platform,
  spawnFn = nodeSpawn,
  spawnSyncFn = nodeSpawnSync,
  killFn = (pid: number, signal?: string | number) => process.kill(pid, signal),
  isAliveFn,
  randomId,
}: {
  file?: string
  logDir?: string
  logger?: { warn?: (message: string, error?: unknown) => void }
  now?: () => number
  platform?: string
  spawnFn?: (command: string, options?: SpawnOptions) => ChildProcess
  spawnSyncFn?: typeof nodeSpawnSync
  killFn?: (pid: number, signal?: string | number) => boolean
  isAliveFn?: (pid: number) => boolean
  randomId?: () => string
} = {}): ServiceManager {
  const stateFile = expandHome(file)
  const serviceLogDir = logDir === undefined || logDir === ''
    ? path.join(homedir(), '.dsh', 'logs', 'wjm-auto-review', 'services')
    : path.join(expandHome(logDir), 'services')

  function isAlive(pid: number): boolean {
    if (typeof isAliveFn === 'function') return isAliveFn(pid)
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (error: any) {
      return error !== null && typeof error === 'object' && error.code === 'EPERM'
    }
  }

  function emptyState(): { version: number; updatedAt: number; definitions: ServiceDefinition[]; records: ServiceRecord[] } {
    return { version: 1, updatedAt: now(), definitions: [], records: [] }
  }

  function readRawState() {
    try {
      const parsed: any = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyState()
      const defs = normalizeServiceDefinitions(parsed.definitions).definitions
      const records: ServiceRecord[] = Array.isArray(parsed.records) ? parsed.records.filter((item: unknown) => item !== null && typeof item === 'object') : []
      return { version: 1, updatedAt: Number(parsed.updatedAt) || now(), definitions: defs, records }
    } catch (error: any) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return emptyState()
      logger?.warn?.('[services] 读取服务文件失败（按空状态处理）', error)
      return emptyState()
    }
  }

  function persist(definitions: ServiceDefinition[], records: ServiceRecord[]): boolean {
    try {
      mkdirSync(path.dirname(stateFile), { recursive: true })
      const tmp = `${stateFile}.${process.pid}.${now()}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ version: 1, updatedAt: now(), definitions, records }, null, 2)}\n`, 'utf8')
      renameSync(tmp, stateFile)
      return true
    } catch (error) {
      logger?.warn?.('[services] 写入服务文件失败', error)
      return false
    }
  }

  /** 重新判定运行中记录：pid 不存活 → exited。 */
  function refresh(records: ServiceRecord[]): { records: ServiceRecord[]; changed: boolean } {
    let changed = false
    const next = records.map((record) => {
      if (record.status !== 'running') return record
      if (isAlive(Number(record.pid))) return record
      changed = true
      return { ...record, status: 'exited', endedAt: record.endedAt ?? now() }
    })
    return { records: next, changed }
  }

  function trimRecords(records: ServiceRecord[]): ServiceRecord[] {
    if (records.length <= MAX_SERVICE_RECORDS) return records
    const keep: ServiceRecord[] = []
    let excess = records.length - MAX_SERVICE_RECORDS
    for (const record of records) {
      if (excess > 0 && record.status !== 'running') {
        excess -= 1
        continue
      }
      keep.push(record)
    }
    return keep.slice(-MAX_SERVICE_RECORDS)
  }

  function listState() {
    const state = readRawState()
    const refreshed = refresh(state.records)
    const records = trimRecords(refreshed.records)
    if (refreshed.changed) persist(state.definitions, records)
    return { definitions: state.definitions, records }
  }

  function definitions(): ServiceDefinition[] {
    return readRawState().definitions
  }

  /** 对外公开的运行记录（不含命令原文）。 */
  function listRecords(): PublicServiceRecord[] {
    const state = listState()
    return state.records.map((record) => publicRecordOf(record, platform))
  }

  function getRecord(uid: string): PublicServiceRecord | undefined {
    const state = listState()
    const found = state.records.find((record) => record.uid === uid)
    return found === undefined ? undefined : publicRecordOf(found, platform)
  }

  /**
   * 保存全局服务定义（覆盖式）。
   */
  function saveDefinitions(raw: unknown) {
    const normalized = normalizeServiceDefinitions(raw)
    if (normalized.errors.length > 0) return { ok: false, errors: normalized.errors, reason: normalized.errors[0] }
    const state = listState()
    const ok = persist(normalized.definitions, state.records)
    if (!ok) return { ok: false, reason: '写入服务文件失败' }
    return { ok: true, definitions: normalized.definitions }
  }

  function newUid(recordList: ServiceRecord[]): string {
    const existing = new Set(recordList.map((item) => item.uid))
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const suffix = typeof randomId === 'function'
        ? String(randomId())
        : Math.random().toString(36).slice(2, 8)
      const uid = `svc-${now().toString(36)}-${suffix}`
      if (!existing.has(uid)) return uid
    }
    return `svc-${now().toString(36)}-${recordList.length + 1}`
  }

  /**
   * 启动一个服务并记录 uid。
   */
  function start(definition: any, { sessionId }: { sessionId?: string } = {}) {
    const normalized = normalizeServiceDefinitions([definition])
    if (normalized.errors.length > 0 || normalized.definitions.length !== 1) {
      return { ok: false, reason: normalized.errors[0] ?? '服务定义非法' }
    }
    const def = normalized.definitions[0]
    const state = listState()
    const uid = newUid(state.records)
    const logFile = path.join(serviceLogDir, `${uid}.log`)
    let fd
    try {
      mkdirSync(serviceLogDir, { recursive: true })
      fd = openSync(logFile, 'a')
    } catch (error: any) {
      return { ok: false, reason: `无法打开服务日志：${error?.message ?? error}` }
    }
    let child: ChildProcess | undefined
    try {
      child = spawnFn(def.command, {
        cwd: def.cwd === '' ? undefined : def.cwd,
        shell: true,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', fd, fd],
        env: process.env,
      })
    } catch (error: any) {
      try { closeSync(fd) } catch { /* 忽略 */ }
      return { ok: false, reason: `启动服务失败：${error?.message ?? error}` }
    }
    try { closeSync(fd) } catch { /* 忽略 */ }
    const pid = typeof child?.pid === 'number' ? child.pid : null
    const record: ServiceRecord = {
      uid,
      serviceId: def.id,
      name: def.name,
      command: def.command,
      cwd: def.cwd,
      stopCommand: def.stopCommand,
      pid,
      sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
      status: pid === null ? 'failed' : 'running',
      startedAt: now(),
      endedAt: pid === null ? now() : null,
      logFile,
      platform,
    }
    try {
      if (typeof child?.once === 'function') {
        child.once('error', (error: any) => {
          try {
            const latest = listState()
            const nextRecords = latest.records.map((item) => (item.uid === uid
              ? { ...item, status: 'failed', endedAt: now(), error: error?.message ?? String(error) }
              : item))
            persist(latest.definitions, nextRecords)
          } catch { /* 忽略异步错误处理 */ }
        })
      }
      if (typeof child?.unref === 'function') child.unref()
    } catch { /* 忽略 unref 失败 */ }
    state.records.push(record)
    const records = trimRecords(state.records)
    persist(state.definitions, records)
    if (pid === null) return { ok: false, reason: '服务进程未能启动（无 pid）', record: publicRecordOf(record, platform) }
    return { ok: true, record: publicRecordOf(record, platform) }
  }

  /**
   * 停止并关闭一个服务记录。
   */
  function stop(uid: string) {
    const state = listState()
    const index = state.records.findIndex((item) => item.uid === uid)
    if (index === -1) return { ok: false, reason: '未找到服务记录' }
    let record = state.records[index]
    if (record.status !== 'running' || !isAlive(Number(record.pid))) {
      if (record.status === 'running') record = { ...record, status: 'exited', endedAt: record.endedAt ?? now() }
      return { ok: true, record: publicRecordOf(record, platform) }
    }
    const pid = Number(record.pid)
    if (typeof record.stopCommand === 'string' && record.stopCommand.trim() !== '') {
      try {
        spawnSyncFn(record.stopCommand, {
          cwd: record.cwd === '' ? undefined : record.cwd,
          shell: true,
          windowsHide: true,
          timeout: 15000,
          stdio: 'ignore',
        })
      } catch (error) {
        logger?.warn?.('[services] 执行 stopCommand 失败（继续尝试结束进程）', error)
      }
    }
    if (isAlive(pid)) {
      try {
        if (platform === 'win32') {
          spawnSyncFn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000, stdio: 'ignore' })
        } else {
          try { killFn(-pid, 'SIGTERM') } catch { killFn(pid, 'SIGTERM') }
          for (let attempt = 0; attempt < 20 && isAlive(pid); attempt += 1) sleepSync(100)
          if (isAlive(pid)) {
            try { killFn(-pid, 'SIGKILL') } catch { killFn(pid, 'SIGKILL') }
          }
        }
      } catch (error) {
        logger?.warn?.('[services] 停止进程失败', error)
      }
      for (let attempt = 0; attempt < 10 && isAlive(pid); attempt += 1) sleepSync(100)
    }
    const alive = isAlive(pid)
    const updated = alive
      ? { ...record, status: 'running' }
      : { ...record, status: 'stopped', endedAt: now() }
    state.records[index] = updated
    persist(state.definitions, state.records)
    if (alive) return { ok: false, reason: '停止超时，进程仍在运行', record: publicRecordOf(updated, platform) }
    return { ok: true, record: publicRecordOf(updated, platform) }
  }

  return {
    file: stateFile,
    logDir: serviceLogDir,
    definitions,
    listRecords,
    getRecord,
    saveDefinitions,
    start,
    stop,
    listState,
  }
}
