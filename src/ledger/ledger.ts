/**
 * src/ledger/ledger.ts —— 脚本档案（迁移自旧 lib/ledger.js）
 *
 * 脚本档案：按「内容哈希」记住已经审过的脚本，未变更就不再重复送审全文。
 *
 * 用户需求（2026-12-07）：某个脚本审过一次后应建立档案，重复调用时只要脚本未修改，
 * 就不必重新审整个脚本，凭档案即可放行。
 *
 * 安全要点：
 *   1) 键是 sha256(文件全文)，不是路径 —— 路径相同但内容被改 → 哈希变 → 自动重审；
 *   2) 只记录 decision='allow' 的结论，deny/ask 不建档案；
 *   3) 档案文件本身可被同权限攻击者篡改（威胁模型边界与审计日志一致，方案 §7.5）。
 *   4) 长脚本的子会话分析报告也存放在同一条档案（entry.analysis，按 ttlHours 过期，
 *      命中的重复调用只刷新过期时间）；只有 decision='allow' 才会被 lookup() 当作信任档案。
 *
 * 兼容性约束（t1 基线）：档案路径 `~/.dsh/auto-review-wjm-scripts.json`、`maxEntries=500`、
 * `{version:1, updatedAt, scripts:{<sha>:{…}}}` 磁盘格式与字段名逐字不变。
 * `expandHome` 的全项目单一实现已上移到 `shared/paths.ts`（此处 re-export 保持旧导入路径可用）。
 */

import fsp from 'node:fs/promises'
import path from 'node:path'
import type { LoggerLike } from '../shared/types.js'
import { expandHome } from '../shared/paths.js'

/** 兼容旧 `import { expandHome } from './ledger.js'`：单一实现在 shared/paths.ts。 */
export { expandHome }

const DEFAULT_FILE = '~/.dsh/auto-review-wjm-scripts.json'
const MAX_ENTRIES = 500
const FLUSH_DELAY_MS = 1500
const MAX_HASH_BYTES = 8 * 1024 * 1024
const DEFAULT_ANALYSIS_TTL_HOURS = 720

/** 分析报告字段上限：报告只作审查前置条件，不追求完整正文。 */
const ANALYSIS_LIMITS = {
  purpose: 600,
  mechanism: 2500,
  summary: 500,
  risks: 8,
  riskItem: 300,
  model: 120,
}

/** 归一化后的长脚本分析报告。 */
export interface ScriptAnalysis {
  purpose: string
  mechanism: string
  risks: string[]
  summary: string
  model?: string
}

/** 带时间戳、落进档案的分析报告。 */
export interface StoredScriptAnalysis extends ScriptAnalysis {
  analyzedAt: string
  expiresAt: string
}

/** 档案条目（磁盘上 `scripts[sha]` 的形状）。 */
export interface LedgerEntry {
  path: string
  sha256: string
  size: number
  /** `'allow' | 'deny' | 'analysis'`（analysis = 只有分析报告、从未审查）。 */
  decision: string
  source: string
  reason: string
  summary: string
  hits: number
  reviewedAt: string
  lastUsedAt: string
  analysis?: StoredScriptAnalysis
}

/** `record()` 的入参。 */
export interface LedgerRecordInput {
  path?: string
  sha256: string
  size?: number
  decision?: string
  reason?: string
  source?: string
  summary?: string
}

/** `recordAnalysis()` 的入参。 */
export interface LedgerAnalysisInput {
  path?: string
  sha256: string
  size?: number
  analysis: unknown
}

/** 脚本档案对外接口（与旧 createScriptLedger 返回值一致）。 */
export interface ScriptLedger {
  readonly enabled: boolean
  readonly file: string
  count: () => number
  lookup: (sha256: string) => LedgerEntry | undefined
  record: (input: LedgerRecordInput) => Promise<LedgerEntry | undefined>
  analysisOf: (sha256: string) => StoredScriptAnalysis | undefined
  recordAnalysis: (input: LedgerAnalysisInput) => Promise<LedgerEntry | undefined>
  revoke: (input: { sha256?: string; path?: string }) => Promise<number>
  list: (limit?: number) => Promise<LedgerEntry[]>
  find: (pathname: string) => Promise<LedgerEntry | undefined>
  load: () => Promise<void>
  flush: () => Promise<void>
}

/**
 * 归一化一份分析报告；所有字段截断到上限，空报告返回 undefined。
 * 过期时间由调用方写入。
 */
export function normalizeScriptAnalysis(raw: unknown): ScriptAnalysis | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const source = raw as Record<string, any>
  const str = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '')
  const purpose = str(source.purpose, ANALYSIS_LIMITS.purpose)
  const mechanism = str(source.mechanism, ANALYSIS_LIMITS.mechanism)
  const summary = str(source.summary, ANALYSIS_LIMITS.summary) || purpose
  if (purpose === '' && mechanism === '' && summary === '') return undefined
  const rawRisks = Array.isArray(source.risks) ? source.risks : []
  const risks = rawRisks
    .map((item: any) => str(typeof item === 'string' ? item : (item?.text ?? item?.description ?? ''), ANALYSIS_LIMITS.riskItem))
    .filter((item: string) => item !== '')
    .slice(0, ANALYSIS_LIMITS.risks)
  const model = str(source.model, ANALYSIS_LIMITS.model)
  const out: ScriptAnalysis = { purpose, mechanism, risks, summary }
  if (model !== '') out.model = model
  return out
}

/**
 * 分析报告保留时长（毫秒）：ttlHours 缺省/非法回落到 720 小时（30 天）。
 */
export function analysisTtlMsOf(hours: unknown): number {
  const value = Number(hours)
  const safe = Number.isFinite(value) && value > 0 ? value : DEFAULT_ANALYSIS_TTL_HOURS
  return Math.floor(safe * 60 * 60 * 1000)
}

/**
 * 给脚本文件算内容指纹；超过 8MB 只哈希头部 + 大小（脚本极少有这么大）。
 */
export async function fileSha256(file: string): Promise<string | undefined> {
  try {
    const handle = await fsp.open(file, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) return undefined
      if (stat.size > MAX_HASH_BYTES) {
        const head = Buffer.alloc(256 * 1024)
        const { bytesRead } = await handle.read(head, 0, head.length, 0)
        const { createHash } = await import('node:crypto')
        return `big:${stat.size}:${createHash('sha256').update(head.subarray(0, bytesRead)).digest('hex')}`
      }
      const buf = await handle.readFile()
      const { createHash } = await import('node:crypto')
      return createHash('sha256').update(buf).digest('hex')
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

/**
 * 创建脚本档案实例（每个 apply 一个）。
 */
export function createScriptLedger({ config, logger }: { config: any; logger?: LoggerLike }): ScriptLedger {
  const settings = config?.scriptLedger ?? {}
  const enabled = settings.enabled !== false
  const file = expandHome(typeof settings.file === 'string' && settings.file !== '' ? settings.file : DEFAULT_FILE)
  const maxEntries = Number.isFinite(settings.maxEntries) && settings.maxEntries > 0
    ? Math.floor(settings.maxEntries)
    : MAX_ENTRIES
  const analysisSettings = config?.scriptAnalysis ?? {}
  const analysisTtlMs = analysisTtlMsOf(analysisSettings.ttlHours)

  /** sha256 → 档案条目 */
  let entries = new Map<string, LedgerEntry>()
  let loaded = false
  let dirty = false
  /** 延迟落盘定时器 */
  let timer: ReturnType<typeof setTimeout> | undefined

  const now = (): string => new Date().toISOString()

  async function load(): Promise<void> {
    if (loaded) return
    loaded = true
    try {
      const text = await fsp.readFile(file, 'utf8')
      const parsed = JSON.parse(text)
      const scripts = parsed?.scripts
      if (scripts !== null && typeof scripts === 'object') {
        for (const [sha, entry] of Object.entries(scripts)) {
          if (entry !== null && typeof entry === 'object') entries.set(sha, { ...(entry as object), sha256: sha } as LedgerEntry)
        }
      }
      logger?.debug?.(`[auto-review] 脚本档案已加载：${entries.size} 条`)
    } catch (error: any) {
      if (error?.code !== 'ENOENT') logger?.warn?.(`[auto-review] 脚本档案读取失败：${error?.message ?? error}`)
    }
  }

  async function flush(): Promise<void> {
    if (!dirty) return
    dirty = false
    try {
      // 清理过期的分析报告：保留审查结论（allow/deny），仅丢弃 analysis；
      // 「只有分析、从未审查」的条目整条删除，避免记录表越积越多。
      const nowMs = Date.now()
      for (const [sha, entry] of [...entries.entries()]) {
        const analysis = entry?.analysis
        if (analysis === undefined || analysis === null) {
          if (entry?.decision === 'analysis') entries.delete(sha)
          continue
        }
        const expires = Date.parse(String(analysis.expiresAt ?? ''))
        if (!Number.isFinite(expires) || expires <= nowMs) {
          delete entry.analysis
          if (entry.decision === 'analysis') entries.delete(sha)
        }
      }
      await fsp.mkdir(path.dirname(file), { recursive: true })
      // 用户对 ~/.dsh 下文件极敏感：整体重写前先留一份 .bak，写坏可回滚。
      try {
        await fsp.copyFile(file, `${file}.bak`)
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error
      }
      const trim = [...entries.values()]
        .sort((a, b) => String(b.lastUsedAt ?? '').localeCompare(String(a.lastUsedAt ?? '')))
        .slice(0, maxEntries)
      const scripts = Object.fromEntries(trim.map((entry) => [entry.sha256, entry]))
      const body = JSON.stringify({ version: 1, updatedAt: now(), scripts }, null, 2)
      const tmp = `${file}.tmp-${process.pid}`
      await fsp.writeFile(tmp, body, 'utf8')
      await fsp.rename(tmp, file)
    } catch (error: any) {
      logger?.warn?.(`[auto-review] 脚本档案写入失败：${error?.message ?? error}`)
    }
  }

  function schedule(): void {
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, FLUSH_DELAY_MS)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  async function ensure(): Promise<void> {
    if (!loaded) await load()
  }

  return {
    get enabled() {
      return enabled
    },
    get file() {
      return file
    },
    count() {
      return entries.size
    },
    /**
     * 命中档案（只认 allow）；命中即累加使用次数。
     */
    lookup(sha256: string): LedgerEntry | undefined {
      if (!enabled || typeof sha256 !== 'string' || sha256 === '') return undefined
      const entry = entries.get(sha256)
      if (entry === undefined || entry.decision !== 'allow') return undefined
      entry.hits = Number(entry.hits ?? 0) + 1
      entry.lastUsedAt = now()
      dirty = true
      schedule()
      return entry
    },
    /**
     * 建/更新一条档案。
     */
    async record(input: LedgerRecordInput): Promise<LedgerEntry | undefined> {
      if (!enabled) return undefined
      const sha = String(input?.sha256 ?? '')
      if (sha === '') return undefined
      await ensure()
      const previous = entries.get(sha)
      const entry: LedgerEntry = {
        path: String(input?.path ?? previous?.path ?? ''),
        sha256: sha,
        size: Number.isFinite(input?.size as number) ? (input.size as number) : previous?.size ?? 0,
        decision: input?.decision === 'deny' ? 'deny' : 'allow',
        source: String(input?.source ?? 'ai'),
        reason: String(input?.reason ?? previous?.reason ?? '').slice(0, 300),
        summary: String(input?.summary ?? previous?.summary ?? '').slice(0, 200),
        hits: Number(previous?.hits ?? 0),
        reviewedAt: previous?.reviewedAt ?? now(),
        lastUsedAt: now(),
      }
      // 已有分析报告随档案保留（过期与否由 analysisOf 判定，不因重新审查而丢失复用）。
      if (previous?.analysis !== undefined && previous.analysis !== null) entry.analysis = previous.analysis
      if (previous?.source === 'user' && entry.source === 'ai') entry.source = 'user'
      entries.set(sha, entry)
      dirty = true
      schedule()
      return entry
    },
    /**
     * 命中长脚本分析报告：仅当未过期时返回；命中即刷新过期时间（重复调用不重复分析）。
     * 不修改审查结论，也不影响 lookup() 的 allow 信任语义。
     */
    analysisOf(sha256: string): StoredScriptAnalysis | undefined {
      if (!enabled || typeof sha256 !== 'string' || sha256 === '') return undefined
      const entry = entries.get(sha256)
      const analysis = entry?.analysis
      if (analysis === undefined || analysis === null || typeof analysis !== 'object') return undefined
      const expires = Date.parse(String(analysis.expiresAt ?? ''))
      if (!Number.isFinite(expires) || expires <= Date.now()) return undefined
      analysis.expiresAt = new Date(Date.now() + analysisTtlMs).toISOString()
      entry!.lastUsedAt = now()
      dirty = true
      schedule()
      return analysis
    },
    /**
     * 写入/更新长脚本分析报告。没有审查结论的条目记为 decision='analysis'
     * （不会被 lookup() 当作信任档案），等审查放行后再由 record() 升级为 allow。
     */
    async recordAnalysis(input: LedgerAnalysisInput): Promise<LedgerEntry | undefined> {
      if (!enabled) return undefined
      const sha = String(input?.sha256 ?? '')
      if (sha === '') return undefined
      await ensure()
      const normalized = normalizeScriptAnalysis(input?.analysis)
      if (normalized === undefined) return undefined
      const previous = entries.get(sha)
      const entry: LedgerEntry = previous ?? {
        path: String(input?.path ?? ''),
        sha256: sha,
        size: Number.isFinite(input?.size as number) ? (input.size as number) : 0,
        decision: 'analysis',
        source: 'analysis',
        reason: '',
        summary: normalized.summary.slice(0, 200),
        hits: 0,
        reviewedAt: '',
        lastUsedAt: now(),
      }
      entry.path = String(input?.path ?? entry.path ?? '')
      if (Number.isFinite(input?.size as number)) entry.size = input.size as number
      if (entry.decision === 'analysis' || entry.summary === undefined || entry.summary === '') {
        entry.summary = normalized.summary.slice(0, 200)
      }
      entry.analysis = {
        ...normalized,
        analyzedAt: now(),
        expiresAt: new Date(Date.now() + analysisTtlMs).toISOString(),
      }
      entry.lastUsedAt = now()
      entries.set(sha, entry)
      dirty = true
      schedule()
      return entry
    },
    /**
     * 撤销：按哈希或按路径。
     */
    async revoke(input: { sha256?: string; path?: string }): Promise<number> {
      await ensure()
      let removed = 0
      const sha = typeof input?.sha256 === 'string' ? input.sha256 : ''
      if (sha !== '') {
        if (entries.delete(sha)) removed += 1
      }
      const target = typeof input?.path === 'string' ? input.path : ''
      if (target !== '') {
        const lowered = target.toLowerCase()
        for (const [key, entry] of [...entries.entries()]) {
          if (String(entry.path ?? '').toLowerCase() === lowered) {
            entries.delete(key)
            removed += 1
          }
        }
      }
      if (removed > 0) {
        dirty = true
        schedule()
      }
      return removed
    },
    async list(limit = 20): Promise<LedgerEntry[]> {
      await ensure()
      const rows = [...entries.values()].sort(
        (a, b) => String(b.lastUsedAt ?? '').localeCompare(String(a.lastUsedAt ?? '')),
      )
      return rows.slice(0, Math.max(1, limit))
    },
    async find(pathname: string): Promise<LedgerEntry | undefined> {
      await ensure()
      if (typeof pathname !== 'string' || pathname === '') return undefined
      const lowered = pathname.toLowerCase()
      for (const entry of entries.values()) {
        if (String(entry.path ?? '').toLowerCase() === lowered) return entry
      }
      return undefined
    },
    load,
    flush,
  }
}
