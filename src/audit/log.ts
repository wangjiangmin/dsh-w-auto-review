/**
 * src/audit/log.ts —— 审计日志（JSONL，迁移自旧 lib/log.js）
 * 归属：orchestrator（CONTRACT.md §6）。纯 ESM，无顶层副作用。
 *
 * 存储布局（v0.2.5 起）：
 *   <dir>/YYYY-MM-DD/<session_id>.jsonl    ← 按「日期目录 + 会话文件」两级切分
 *   <dir>/YYYY-MM-DD.jsonl                 ← 旧版单文件布局，仍可读、按年龄清理
 *
 * 设计要点：
 * - 一行一个 JSON 对象；目录懒创建（recursive）。
 * - 所有写入串到一条 Promise 链上（`queue = queue.then(...)`），并发 record 不会撕行（A4）。
 * - 写失败只 warn，绝不向调用方抛错（审计日志失败不能阻断工具调用）。
 * - 保留策略两条，可独立开关（0 = 不限）：
 *     keepDays     —— 删除早于「最近 keepDays 天（含今天）」的日期目录/旧单文件；
 *     maxTotalBytes—— 总量超限时从最旧的日期目录（及旧单文件）开始删，今天的不删。
 *   每 CLEAN_EVERY 条、以及 dispose() 时执行一次。
 * - 会话 id 只作为文件名，做白名单清洗；非法字符改用 `_h<sha256 前 16 位>`，绝不拼出目录穿越。
 * - 只写本地文件；不读、不改任何宿主配置。
 */

import fsp from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { expandHome } from '../shared/paths.js'

/** 兼容旧 `import { expandHome } from './log.js'`：单一实现在 shared/paths.ts（t1 module-map §1.3）。 */
export { expandHome }

/** 一条审计记录（业务侧自由扩展字段；`ts` 由本模块写入）。 */
export type AuditEntry = Record<string, any>

/** 宿主 logger 用到的子集。 */
export interface AuditLogger {
  warn?: (...args: any[]) => void
  debug?: (...args: any[]) => void
}

/** 目录概况（doctor / 状态面板用）。 */
export interface AuditLogStats {
  dir: string
  totalBytes: number
  files: number
  dates: string[]
  keepDays: number
  maxTotalBytes: number
}

/** createAuditLog 的入参。 */
export interface AuditLogOptions {
  /** 日志目录，支持 `~` 前缀。 */
  dir?: string
  /** 宿主 logger（只用到 warn）。 */
  logger?: AuditLogger
  /** 保留天数，0 = 不按时间清理；默认 30。 */
  keepDays?: number
  /** 总量上限（字节），0 = 不按大小清理；默认 200 MiB。 */
  maxTotalBytes?: number
  /** 时间源（测试注入用），默认 `() => new Date()`。 */
  now?: () => Date
}

/** 审计日志实例（与旧 createAuditLog 返回值一致，含 readDate/listDates/countDate）。 */
export interface AuditLog {
  record: (entry: AuditEntry) => Promise<void>
  tail: (n?: number) => Promise<AuditEntry[]>
  tailDate: (date: string, n?: number) => Promise<AuditEntry[]>
  countDate: (date: string) => Promise<{ total: number; deny: number; ask: number }>
  tailSession: (sessionId: string, n?: number) => Promise<AuditEntry[]>
  stats: () => Promise<AuditLogStats>
  prune: () => Promise<void>
  dispose: () => Promise<void>
  listDates: () => Promise<string[]>
  readDate: (date: string) => Promise<Array<{ file: string; entries: AuditEntry[] }>>
  dir: string
}

/** 日期目录名（严格格式，避免误删用户放进目录的其它东西）。 */
const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/
/** 旧版单日文件 `YYYY-MM-DD.jsonl`（只读+清理，不再写入）。 */
const LEGACY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
/** 会话日志文件名（白名单字符，防止 `..` / 分隔符）。 */
const SESSION_FILE_RE = /^[A-Za-z0-9._-]{1,80}\.jsonl$/
/** 未知会话的兜底文件名。 */
const UNKNOWN_SESSION = '_unknown'
/** tail 系列默认条数。 */
const DEFAULT_TAIL = 10
/** 每写入多少条做一次保留清理（dispose 时无论条数都会清理）。 */
const CLEAN_EVERY = 200
/** 保留天数兜底值（与 config 的 logKeepDays 默认一致）。 */
const DEFAULT_KEEP_DAYS = 30
/** 总量上限兜底值（与 config 的 logMaxTotalBytes 默认一致：200 MiB）。 */
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024

/**
 * 本地日期 → `YYYY-MM-DD`（按本地时区切目录，避免 UTC 与用户认知错位）。
 */
function formatDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * `YYYY-MM-DD` → 本地零点毫秒时间戳；非法输入返回 undefined。
 */
function parseDateStart(text: string): number | undefined {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined
  const [y, m, d] = text.split('-').map(Number)
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return undefined
  return new Date(y, m - 1, d).getTime()
}

/**
 * 条数参数归一：非法/非正数回落默认 10。
 */
function normalizeCount(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TAIL
  return Math.floor(n)
}

/**
 * 会话 id → 安全文件名（不含扩展名）。
 */
function safeSessionName(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return UNKNOWN_SESSION
  const value = sessionId.trim()
  if (/^[A-Za-z0-9._-]{1,60}$/.test(value) && !value.startsWith('.')) return value
  return `_h${createHash('sha256').update(value).digest('hex').slice(0, 16)}`
}

/**
 * 创建审计日志。
 */
export function createAuditLog(options: AuditLogOptions = {}): AuditLog {
  const rawDir = typeof options.dir === 'string' && options.dir.trim() !== ''
    ? options.dir
    : '~/.dsh/logs/wjm-auto-review'
  const dir = expandHome(rawDir) || path.join(os.homedir(), '.dsh', 'logs', 'wjm-auto-review')

  const keepDaysRaw = Number(options.keepDays)
  const keepDays = Number.isFinite(keepDaysRaw)
    ? Math.max(0, Math.floor(keepDaysRaw))
    : DEFAULT_KEEP_DAYS
  const maxBytesRaw = Number(options.maxTotalBytes)
  const maxTotalBytes = Number.isFinite(maxBytesRaw)
    ? Math.max(0, Math.floor(maxBytesRaw))
    : DEFAULT_MAX_TOTAL_BYTES

  const now = typeof options.now === 'function' ? options.now : () => new Date()
  const logger: AuditLogger = options.logger ?? {}

  function warn(message: string, detail?: unknown): void {
    try {
      if (typeof logger.warn === 'function') logger.warn(message, detail ?? '')
    } catch {
      // logger 自身坏了也不能影响主流程
    }
  }

  /** 单写队列：record 只往队尾追加，永不并发 append。 */
  let queue: Promise<void> = Promise.resolve()
  /** 目录创建只做一次；失败后置空以便下次重试。 */
  let ensurePromise: Promise<void> | null = null
  let sinceClean = 0
  let disposed = false
  let closedWarned = false

  /** 日期目录 / 旧单文件的绝对路径。 */
  function dateDir(date: string): string {
    return path.join(dir, date)
  }

  /** 某天某会话的日志文件路径。 */
  function sessionFile(date: string, sessionId: unknown): string {
    return path.join(dateDir(date), `${safeSessionName(sessionId)}.jsonl`)
  }

  /** 懒创建根目录（并发安全：共用同一个 Promise）。 */
  async function ensureRoot(): Promise<void> {
    if (ensurePromise === null) {
      ensurePromise = fsp.mkdir(dir, { recursive: true }).then(() => undefined).catch((error) => {
        ensurePromise = null
        throw error
      })
    }
    await ensurePromise
  }

  /**
   * 真正落盘一行。
   * @param entry 已补 ts 的记录
   * @param stamp 写入时刻（决定日期目录，跨零点不会串目录）
   */
  async function appendLine(entry: AuditEntry, stamp: Date): Promise<void> {
    const date = formatDate(stamp)
    const sessionId = entry?.sid
    const file = sessionFile(date, sessionId)
    await ensureRoot()
    await fsp.mkdir(dateDir(date), { recursive: true })
    await fsp.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
  }

  /**
   * 删掉目录树（失败只 warn）。
   */
  async function removeTree(target: string): Promise<void> {
    try {
      await fsp.rm(target, { recursive: true, force: true })
    } catch (error) {
      warn(`清理审计日志失败：${path.basename(target)}`, error)
    }
  }

  /**
   * 统计一个目录树的字节数（不跟随符号链接）。
   */
  async function sizeOf(target: string): Promise<number> {
    let total = 0
    let stack: Array<{ path: string }> = [{ path: target }]
    while (stack.length > 0) {
      const current = stack.pop() as { path: string }
      let info
      try {
        info = await fsp.lstat(current.path)
      } catch {
        continue
      }
      if (info.isDirectory()) {
        try {
          const names = await fsp.readdir(current.path)
          for (const name of names) stack.push({ path: path.join(current.path, name) })
        } catch {
          // 目录读不到就跳过
        }
      } else if (info.isFile()) {
        total += info.size
      }
    }
    return total
  }

  /**
   * 保留清理：先按时间，再按总量；今天（stamp 当天）的目录永不删。
   */
  async function prune(stamp: Date): Promise<void> {
    let names: string[]
    try {
      names = await fsp.readdir(dir)
    } catch (error: any) {
      const code = error?.code
      if (code !== 'ENOENT') warn('清理审计日志失败：无法读取日志目录', error)
      return
    }

    const today = formatDate(stamp)
    const todayStart = new Date(stamp.getFullYear(), stamp.getMonth(), stamp.getDate()).getTime()
    const days: Array<{ name: string; start: number }> = []
    for (const name of names) {
      if (!DATE_DIR_RE.test(name) && !LEGACY_FILE_RE.test(name)) continue
      if (DATE_DIR_RE.test(name)) {
        try {
          const info = await fsp.lstat(path.join(dir, name))
          if (!info.isDirectory()) continue
        } catch {
          continue
        }
      }
      const start = parseDateStart(name.slice(0, 10))
      if (start === undefined) continue
      days.push({ name, start })
    }
    days.sort((a, b) => a.start - b.start) // 旧 → 新

    // ① 按时间：保留最近 keepDays 天（含今天）→ 更早的删除
    if (keepDays > 0) {
      const cutoff = todayStart - (keepDays - 1) * 24 * 60 * 60 * 1000
      for (const day of days) {
        if (day.start >= cutoff) continue
        if (day.name === today) continue
        await removeTree(path.join(dir, day.name))
        day.name = '' // 标记已删
      }
    }

    // ② 按总量：从最旧的开始删，直到总量达标（今天的不删）
    if (maxTotalBytes > 0) {
      const remaining = days.filter((day) => day.name !== '')
      const sized: Array<{ day: { name: string; start: number }; bytes: number }> = []
      for (const day of remaining) {
        sized.push({ day, bytes: await sizeOf(path.join(dir, day.name)) })
      }
      let total = sized.reduce((sum, item) => sum + item.bytes, 0)
      for (const item of sized) {
        if (total <= maxTotalBytes) break
        if (item.day.name === today) continue
        await removeTree(path.join(dir, item.day.name))
        total -= item.bytes
      }
    }
  }

  /**
   * 追加一条审计记录。同步入队、异步落盘；返回队列尾（业务侧无需 await，测试可用来等待落盘）。
   */
  function record(entry: AuditEntry): Promise<void> {
    if (disposed) {
      if (!closedWarned) {
        closedWarned = true
        warn('审计日志已关闭（dispose 之后调用），后续记录被丢弃')
      }
      return Promise.resolve()
    }
    let source: any = entry
    if (source === null || typeof source !== 'object' || Array.isArray(source)) {
      source = { note: String(source) }
    }
    const stamp = now()
    const line: AuditEntry = { ts: stamp.toISOString(), ...source }

    queue = queue
      .then(() => appendLine(line, stamp))
      .then(() => {
        sinceClean += 1
        if (sinceClean >= CLEAN_EVERY) {
          sinceClean = 0
          return prune(stamp)
        }
        return undefined
      })
      .catch((error) => {
        warn('审计日志写入失败（已丢弃该条记录）', error)
      })
    return queue
  }

  /**
   * 读取单个文件，逐行解析；坏行跳过（不因为一行损坏丢掉整份日志）。
   */
  async function readEntries(file: string): Promise<AuditEntry[]> {
    let text: string
    try {
      text = await fsp.readFile(file, 'utf8')
    } catch (error: any) {
      const code = error?.code
      if (code !== 'ENOENT') warn(`读取审计日志失败：${file}`, error)
      return []
    }
    const entries: AuditEntry[] = []
    for (const rawLine of text.split('\n')) {
      const trimmed = rawLine.trim()
      if (trimmed === '') continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(parsed)
      } catch {
        // 坏行（极端情况下的半行）直接跳过
      }
    }
    return entries
  }

  /**
   * 列出某天的所有日志文件（会话文件 + 旧单文件）。
   */
  async function filesOfDate(date: string): Promise<string[]> {
    const files: string[] = []
    const legacy = path.join(dir, `${date}.jsonl`)
    try {
      await fsp.access(legacy)
      files.push(legacy)
    } catch {
      // 没有旧单文件
    }
    try {
      const names = await fsp.readdir(dateDir(date))
      for (const name of names) {
        if (!SESSION_FILE_RE.test(name)) continue
        files.push(path.join(dateDir(date), name))
      }
    } catch (error: any) {
      const code = error?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') warn('读取审计日志日期目录失败', error)
    }
    return files
  }

  /** 列出已有日期（升序：旧 → 新）。 */
  async function listDates(): Promise<string[]> {
    const dates: string[] = []
    try {
      const names = await fsp.readdir(dir)
      for (const name of names) {
        if (DATE_DIR_RE.test(name)) {
          try {
            const info = await fsp.lstat(path.join(dir, name))
            if (info.isDirectory()) dates.push(name)
          } catch {
            // 忽略
          }
        } else if (LEGACY_FILE_RE.test(name)) {
          dates.push(name.slice(0, 10))
        }
      }
    } catch (error: any) {
      const code = error?.code
      if (code !== 'ENOENT') warn('读取审计日志目录失败', error)
    }
    return [...new Set(dates)].sort()
  }

  /** 等待队列里已有的写入全部落盘（不吞掉队列上的 warn）。 */
  async function flushQueue(): Promise<void> {
    try {
      await queue
    } catch {
      // queue 已在 record 里 catch 过，这里只是双保险
    }
  }

  /**
   * 指定日期（本地 `YYYY-MM-DD`）的全部审计行，按文件分组返回（供面板做按日缓存）。
   * 与 tailDate 不同：不设条数上限；坏行由 readEntries 跳过（面板 `i` 以解析成功的行序为准）。
   */
  async function readDate(date: string): Promise<Array<{ file: string; entries: AuditEntry[] }>> {
    await flushQueue()
    if (typeof date !== 'string' || !DATE_DIR_RE.test(date)) return []
    const out: Array<{ file: string; entries: AuditEntry[] }> = []
    for (const file of await filesOfDate(date)) out.push({ file, entries: await readEntries(file) })
    return out
  }

  /**
   * 时间戳排序键（坏值排最前，保证稳定）。
   */
  function tsOf(entry: AuditEntry): number {
    const raw = typeof entry?.ts === 'string' ? Date.parse(entry.ts) : NaN
    return Number.isFinite(raw) ? raw : 0
  }

  /**
   * 最近 n 条（跨日期、跨会话合并，按时间升序返回）。
   */
  async function tail(n: number = DEFAULT_TAIL): Promise<AuditEntry[]> {
    const want = normalizeCount(n)
    await flushQueue()
    const dates = (await listDates()).reverse() // 新 → 旧
    const collected: AuditEntry[] = []
    for (const date of dates) {
      for (const file of await filesOfDate(date)) {
        collected.push(...(await readEntries(file)))
      }
      if (collected.length >= want) break
    }
    collected.sort((a, b) => tsOf(a) - tsOf(b))
    return collected.slice(-want)
  }

  /**
   * 指定日期（本地 `YYYY-MM-DD`）末尾 n 条（该日所有会话合并）。
   */
  async function tailDate(date: string, n: number = DEFAULT_TAIL): Promise<AuditEntry[]> {
    const want = normalizeCount(n)
    await flushQueue()
    if (typeof date !== 'string' || !DATE_DIR_RE.test(date)) return []
    const collected: AuditEntry[] = []
    for (const file of await filesOfDate(date)) {
      collected.push(...(await readEntries(file)))
    }
    collected.sort((a, b) => tsOf(a) - tsOf(b))
    return collected.slice(-want)
  }

  /**
   * 指定日期（本地 `YYYY-MM-DD`）的审计条数统计（该日所有会话合并）。
   * 与 tailDate 不同：这里不设条数上限，供 status 展示真实总量。
   */
  async function countDate(date: string): Promise<{ total: number; deny: number; ask: number }> {
    await flushQueue()
    if (typeof date !== 'string' || !DATE_DIR_RE.test(date)) return { total: 0, deny: 0, ask: 0 }
    let total = 0
    let deny = 0
    let ask = 0
    for (const file of await filesOfDate(date)) {
      for (const row of await readEntries(file)) {
        total += 1
        if (row?.decision === 'deny') deny += 1
        else if (row?.decision === 'ask') ask += 1
      }
    }
    return { total, deny, ask }
  }

  /**
   * 指定会话最近 n 条（跨日期，按时间升序）。
   */
  async function tailSession(sessionId: string, n: number = DEFAULT_TAIL): Promise<AuditEntry[]> {
    const want = normalizeCount(n)
    await flushQueue()
    const name = `${safeSessionName(sessionId)}.jsonl`
    const dates = (await listDates()).reverse()
    const collected: AuditEntry[] = []
    for (const date of dates) {
      collected.push(...(await readEntries(path.join(dateDir(date), name))))
      if (collected.length >= want) break
    }
    collected.sort((a, b) => tsOf(a) - tsOf(b))
    return collected.slice(-want)
  }

  /**
   * 目录概况（doctor / 状态面板用）。
   */
  async function stats(): Promise<AuditLogStats> {
    await flushQueue()
    const dates = await listDates()
    let files = 0
    for (const day of dates) files += (await filesOfDate(day)).length
    return {
      dir,
      totalBytes: await sizeOf(dir),
      files,
      dates,
      keepDays,
      maxTotalBytes,
    }
  }

  /**
   * 关闭日志：等队列落空 → 执行一次保留清理。可重复调用。
   */
  async function dispose(): Promise<void> {
    disposed = true
    await flushQueue()
    await prune(now())
  }

  return { record, tail, tailDate, countDate, tailSession, stats, prune: () => prune(now()), dispose, listDates, readDate, dir }
}
