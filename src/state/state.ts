/**
 * src/state/state.ts —— 会话状态层（迁移自旧 lib/state.js；契约 CONTRACT.md §2，方案 §8 / §17-A1、A3、A4）。
 *
 * 职责：
 * - 每会话独立的令牌桶（默认 10 次 / 60 000 ms，`now` 可注入，便于测试）；
 * - 判定缓存（键含 session.id 的旧模式与 v0.7.2 的 tool-args-ast 模式，命中不扣配额）；
 * - reviewer 会话豁免标记（A1）、审查统计（延迟均值给 status 用）；
 * - 审查路由覆盖（会话级 / 全局持久化）、A3 快照 hydrate/snapshot。
 *
 * 约束：纯 ESM、无顶层副作用；所有 Map 都挂在闭包里，`forget(session)` 必须清干净。
 * 所有方法都是同步的（A4：配额扣减与缓存写入之间不允许出现 await）。
 *
 * 兼容点（改动会破坏既有 stateFile / 缓存语义，禁止顺手调整）：
 * - 缓存键的分隔符是 **NUL 字符**（旧源码写成 `\0` 转义），两种模式同一个分隔符；
 * - `snapshot()` 形状 `{schemaVersion:1, routeOverrides:{global,sessions}, exempt:[]}` 不变，
 *   旧插件写下的 stateFile 可被新项目直接 hydrate；
 * - 会话级配额、豁免、路由覆盖只在内存，`forget` 必须清干净。
 */

import { digestOf as digestText, hashArgs, hashArgsFull } from '../shared/hashing.js'
import type { LoggerLike } from '../shared/types.js'

/** 缓存存活时间（默认 10 分钟；v0.7.2 D7 由 `cacheTtlMs` 配置）。 */
const CACHE_TTL_MS = 600_000
/** 缓存总条目上限（默认 1024；v0.7.2 D7 由 `cacheLimit` 配置）。 */
const CACHE_LIMIT = 1024
/** 令牌桶窗口：60 000 ms（契约 §2）。 */
const QUOTA_WINDOW_MS = 60_000
/** 单会话待结算的审查起点条数上限，防止异常路径堆积。 */
const PENDING_LIMIT = 64
/** 会话条目上限：长期运行（桌面端一开一整天、多 agent 并行）时防止 Map 无限增长。 */
const SESSIONS_LIMIT = 200
/** 浮点余量：10 次连续扣减后 tokens 可能残留 1e-16。 */
const EPSILON = 1e-9
/** 重复命中计数保留窗口（v0.9.18）：10 分钟内的同签名送审次数才累计。 */
const REPEAT_WINDOW_MS = 600_000
/** 重复命中计数的签名种类上限（工具名/命令头组合有限，防异常增长）。 */
const REPEAT_LIMIT = 64
/** 会话状态形状版本，写进快照的 schemaVersion。 */
const SCHEMA_VERSION = 1
/** 缓存里顺带保留的上下文长度上限（字符）：复用判定时审计仍能看到送审内容。 */
const CACHE_CONTEXT_MAX = 8000

/**
 * 缓存键分隔符：NUL 字符（码点 0）。旧 lib/state.js 两处写法实测均为单反斜杠转义
 * （L198 `${session.id}\0${exec.name}\0${digest}`、L221 `].join('\0')`），运行时同为 NUL，
 * 因此两种 cacheKeyMode 共用一个分隔符；`forget()` 的 NUL 前缀（旧 L475）在两种模式下都能匹配。
 */
const KEY_SEP = '\0'

export type DecisionKind = 'allow' | 'deny' | 'ask'
export type CounterKind = 'review' | 'allow' | 'deny' | 'ask' | 'cacheHit'

export interface AiDecision {
  decision: DecisionKind
  reason?: string
  context?: string
}

export interface Counters {
  reviews: number
  allows: number
  denies: number
  asks: number
  cacheHits: number
  msTotal: number
  msCount: number
}

export interface PendingMark {
  token?: string
  at: number
}

export interface RepeatMark {
  count: number
  at: number
  hinted?: boolean
}

export interface SessionEntry {
  tokens: number
  refilledAt: number
  turn: number
  counters: Counters
  pending: PendingMark[]
  repeat: Map<string, RepeatMark>
}

export interface CacheEntry {
  decision: DecisionKind
  reason?: string
  context?: string
  expires: number
}

export interface Route {
  provider: string
  model: string
}

export interface RouteWithSource extends Route {
  source: 'session' | 'global'
}

/** 缓存作用域（v0.7.2 D7：工作区/审批策略/沙箱档位/会话白名单/AST 结论）。 */
export interface CacheScope {
  workspaceRoot?: string
  policy?: string
  ast?: any
  sandbox?: string
  allowedDirs?: string[]
}

export interface SessionStats {
  reviews: number
  allows: number
  denies: number
  asks: number
  cacheHits: number
  avgMs: number
}

/** A3 持久化快照的形状。 */
export interface StateSnapshot {
  schemaVersion: number
  routeOverrides: { global: Route | null; sessions: Record<string, Route> }
  exempt: string[]
}

/** `createState` 的返回面（22 个方法，全部同步）。 */
export interface StateMachine {
  consume(session: any, now?: number): boolean
  remaining(session: any, now?: number): number
  cached(exec: any, now?: number, scope?: CacheScope): AiDecision | undefined
  remember(exec: any, decision: AiDecision, now?: number, scope?: CacheScope): void
  forget(session: any): void
  markExempt(sessionId: string): void
  unmarkExempt(sessionId: string): void
  isExempt(sessionId: string): boolean
  stats(session: any): SessionStats
  routeOverride(session: any): RouteWithSource | undefined
  setRouteOverride(session: any, route: Route | null): void
  exhaustedReason(config?: any): string
  hydrate(saved: Record<string, any> | null): void
  snapshot(): StateSnapshot
  note(session: any, kind: CounterKind): void
  uncount(session: any, kind: CounterKind): void
  refund(session: any): void
  noteRepeat(session: any, signature: string, now?: number, ttlMs?: number): number
  repeatInfo(session: any, signature: string, now?: number, ttlMs?: number): { count: number; hinted: boolean }
  markHinted(session: any, signature: string): void
  sessionCount(): number
  noteTurn(session: any): void
}

/**
 * 创建状态机。所有状态都在本次调用的闭包里，多个实例互不干扰（测试友好）。
 * @param ctx 宿主 Context（当前只用于 debug 日志，可为 undefined）
 * @param config 已校验的插件配置（读 `maxReviewsPerMinute` / `hashBudgetBytes` / `cacheKeyMode` 等）
 */
export function createState(ctx: any, config: any): StateMachine {
  /** 会话级状态。 */
  const sessions = new Map<string, SessionEntry>()
  /** 判定缓存：旧模式键含 session.id，两种模式共享同一 LRU 预算。 */
  const cache = new Map<string, CacheEntry>()
  /** A1：reviewer 子代理会话豁免集合。 */
  const exempt = new Set<string>()
  /** 会话级审查路由覆盖（内存，不持久化）。 */
  const sessionRoutes = new Map<string, Route>()

  /** 全局审查路由（A3 持久化；null 表示回退会话路由）。 */
  let globalRoute: Route | null = null

  const logger = safeLogger(ctx)

  /** 令牌桶容量：每次调用时读配置，配置热改可立刻生效。 */
  function capacity(): number {
    const raw = Number(config?.maxReviewsPerMinute)
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 10
  }

  /**
   * 把入参统一解析成 Session：既接受 Session，也接受 ToolExecution（兼容方案 §5.1 的 `consume(exec)` 写法）。
   */
  function asSession(target: any): { id: string } | undefined {
    if (target === null || typeof target !== 'object') return undefined
    const looksLikeExec =
      'callId' in target || 'rootCallId' in target || 'arguments' in target || 'agent' in target
    const session = looksLikeExec ? target.agent?.session : target
    return session !== null && typeof session === 'object' && typeof session.id === 'string'
      ? session
      : undefined
  }

  /** 取（或惰性创建）会话条目。 */
  function entryOf(session: { id: string }): SessionEntry {
    let entry = sessions.get(session.id)
    if (entry !== undefined) {
      // 命中即视为最近使用：重插到 Map 尾部，LRU 淘汰才不会误杀活跃会话。
      sessions.delete(session.id)
      sessions.set(session.id, entry)
      return entry
    }
    entry = {
      tokens: capacity(),
      refilledAt: Date.now(),
      turn: 0,
      counters: { reviews: 0, allows: 0, denies: 0, asks: 0, cacheHits: 0, msTotal: 0, msCount: 0 },
      pending: [],
      repeat: new Map(),
    }
    sessions.set(session.id, entry)
    // LRU：超上限时淘汰最久未访问的会话条目（其缓存条目按 TTL 自然过期）。
    while (sessions.size > SESSIONS_LIMIT) {
      const oldest = sessions.keys().next()
      if (oldest.done === true) break
      sessions.delete(oldest.value)
    }
    return entry
  }

  /** 线性补充令牌并夹到容量上限。@returns 补充后的容量 */
  function refill(entry: SessionEntry, now: number): number {
    const cap = capacity()
    const elapsed = now - entry.refilledAt
    if (elapsed > 0) entry.tokens = Math.min(cap, entry.tokens + (elapsed * cap) / QUOTA_WINDOW_MS)
    if (entry.tokens > cap) entry.tokens = cap
    entry.refilledAt = now
    return cap
  }

  /** 统一时间源：允许注入 now（测试/回放），非法值回落 Date.now()。 */
  function timeOf(now: number | undefined): number {
    return typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  }

  /** 上下文摘要：只给缓存用，超长截断。 */
  function cacheContextOf(value: unknown): string | undefined {
    if (typeof value !== 'string' || value === '') return undefined
    return value.length > CACHE_CONTEXT_MAX ? value.slice(0, CACHE_CONTEXT_MAX) : value
  }

  function cacheKeyOf(exec: any, scope?: CacheScope): string | undefined {
    const session = asSession(exec)
    if (exec === null || typeof exec !== 'object') return undefined
    if (typeof exec.name !== 'string' || exec.name.length === 0) return undefined
    // 旧行为（session-tool-args）：键含 session.id，只在本会话内命中。
    if (config?.cacheKeyMode === 'session-tool-args') {
      if (session === undefined) return undefined
      try {
        const digest = hashArgs(exec.arguments, Number(config?.hashBudgetBytes) || 32768)
        return `${session.id}${KEY_SEP}${exec.name}${KEY_SEP}${digest}`
      } catch (error) {
        logger.debug('cache key 计算失败，本次不缓存', error)
        return undefined
      }
    }
    // v0.7.2 D7：工作区 + 审批策略 + 工具 + **完整参数哈希** + AST 结论摘要。
    // 不含 session.id（同一命令在新会话里也能命中）也不含送审上下文（上下文只影响审计展示）。
    try {
      const policy = scope?.policy === 'always' || scope?.policy === 'never' ? scope.policy : 'default'
      const allowedDirs = Array.isArray(scope?.allowedDirs)
        ? scope.allowedDirs.map((item: any) => String(item)).join('\n')
        : ''
      return [
        digestOf(typeof scope?.workspaceRoot === 'string' ? scope.workspaceRoot : ''),
        digestOf(policy),
        // 2026-12-16 权限对齐：沙箱档位进键（read-only/workspace-write/danger-full-access 判定不同）。
        digestOf(typeof scope?.sandbox === 'string' ? scope.sandbox : ''),
        // v0.9.22：会话级目录白名单影响「是否越界」，必须进键（名单变化后旧缓存不再命中）。
        digestOf(allowedDirs),
        exec.name,
        hashArgsFull(exec.arguments),
        astDigestOf(scope?.ast),
      ].join(KEY_SEP)
    } catch (error) {
      logger.debug('cache key 计算失败，本次不缓存', error)
      return undefined
    }
  }

  /** 短摘要（16 位 hex）：缓存键只用来区分，不需要抗碰撞强度。 */
  function digestOf(text: unknown): string {
    return digestText(String(text ?? ''))
  }

  /**
   * AST 结论摘要（D7）：只保留「会改变判定」的三项，不放 ruleIds 全集以外的细节。
   */
  function astDigestOf(ast: any): string {
    if (ast === undefined || ast === null || typeof ast !== 'object') return 'noast'
    const verdict = typeof ast.verdict === 'string' ? ast.verdict : ''
    const ruleIds = Array.isArray(ast.ruleIds) ? ast.ruleIds.map(String).sort().join(',') : ''
    return digestOf(`${verdict}|${ast.readonly === true ? 1 : 0}|${ruleIds}`)
  }

  /** 生效的缓存 TTL（毫秒）：配置热改立即生效。 */
  function ttlMs(): number {
    const raw = Number(config?.cacheTtlMs)
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : CACHE_TTL_MS
  }

  /** 生效的缓存条目上限。 */
  function limitOf(): number {
    const raw = Number(config?.cacheLimit)
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : CACHE_LIMIT
  }

  /** @returns 用于把 consume 与 remember 配对的调用标识 */
  function tokenOf(exec: any): string | undefined {
    if (exec === null || typeof exec !== 'object') return undefined
    const token = exec.token ?? exec.callId
    return typeof token === 'string' && token.length > 0 ? token : undefined
  }

  /** 写入缓存并维护 LRU 上限（重插即最新）。 */
  function setCache(key: string, entry: CacheEntry): void {
    cache.delete(key)
    cache.set(key, entry)
    while (cache.size > limitOf()) {
      const oldest = cache.keys().next()
      if (oldest.done === true) break
      cache.delete(oldest.value)
    }
  }

  function normalizeRoute(value: any): Route | null {
    if (value === null || typeof value !== 'object') return null
    const provider = value.provider
    const model = value.model
    if (typeof provider !== 'string' || provider.length === 0) return null
    if (typeof model !== 'string' || model.length === 0) return null
    return { provider, model }
  }

  /** 结算一次审查耗时：优先按 token 精确配对，其次按 FIFO 取最早未结算的起点。 */
  function settleLatency(entry: SessionEntry, token: string | undefined, at: number): void {
    let index = -1
    if (token !== undefined) {
      index = entry.pending.findIndex((mark) => mark.token === token)
      if (index < 0) index = entry.pending.findIndex((mark) => mark.token === undefined)
    }
    if (index < 0) index = entry.pending.length > 0 ? 0 : -1
    if (index < 0) return
    const [mark] = entry.pending.splice(index, 1)
    entry.counters.msTotal += Math.max(0, at - mark.at)
    entry.counters.msCount += 1
  }

  return {
    /**
     * 扣一次配额（令牌桶）。同步执行，无 await，天然原子（A4）。
     * @param session Session 或 ToolExecution
     * @returns true=本次可审查
     */
    consume(session: any, now?: number): boolean {
      const resolved = asSession(session)
      if (resolved === undefined) return false
      const at = timeOf(now)
      const entry = entryOf(resolved)
      refill(entry, at)
      if (entry.tokens + EPSILON < 1) return false
      entry.tokens = Math.max(0, entry.tokens - 1)
      entry.counters.reviews += 1
      entry.pending.push({ token: tokenOf(session), at })
      if (entry.pending.length > PENDING_LIMIT) entry.pending.shift()
      return true
    },

    /** 剩余配额（向下取整，供 status 展示）。 */
    remaining(session: any, now?: number): number {
      const resolved = asSession(session)
      if (resolved === undefined) return 0
      const entry = entryOf(resolved)
      refill(entry, timeOf(now))
      return Math.max(0, Math.floor(entry.tokens + EPSILON))
    },

    /**
     * 累计「同一签名」的实际送审次数（v0.9.18）。
     *
     * 只有真正调用 AI 审查的调用才计：规则层放行、缓存命中都不计；
     * 窗口外的旧计数丢弃，避免跨小时累积导致误提示。
     * @param signature 工具名，或「工具名|命令头」
     * @returns 本窗口内累计次数（含本次）
     */
    noteRepeat(session: any, signature: string, now?: number, ttlMs: number = REPEAT_WINDOW_MS): number {
      const resolved = asSession(session)
      if (resolved === undefined || typeof signature !== 'string' || signature === '') return 0
      const at = timeOf(now)
      const entry = entryOf(resolved)
      const previous = entry.repeat.get(signature)
      const count = previous !== undefined && at - previous.at <= ttlMs ? previous.count + 1 : 1
      entry.repeat.set(signature, { count, at, hinted: previous?.hinted === true })
      while (entry.repeat.size > REPEAT_LIMIT) {
        const oldest = entry.repeat.keys().next()
        if (oldest.done === true) break
        entry.repeat.delete(oldest.value)
      }
      return count
    },

    /** 读重复命中信息（不写，供提示判定用）。 */
    repeatInfo(session: any, signature: string, now?: number, ttlMs: number = REPEAT_WINDOW_MS): { count: number; hinted: boolean } {
      const resolved = asSession(session)
      if (resolved === undefined || typeof signature !== 'string') return { count: 0, hinted: false }
      const previous = entryOf(resolved).repeat.get(signature)
      if (previous === undefined) return { count: 0, hinted: false }
      if (timeOf(now) - previous.at > ttlMs) return { count: 0, hinted: false }
      return { count: previous.count, hinted: previous.hinted === true }
    },

    /** 标记该签名已提示过加白名单（同一签名只提示一次）。 */
    markHinted(session: any, signature: string): void {
      const resolved = asSession(session)
      if (resolved === undefined || typeof signature !== 'string') return
      const entry = entryOf(resolved)
      const previous = entry.repeat.get(signature)
      if (previous !== undefined) entry.repeat.set(signature, { ...previous, hinted: true })
    },

    /**
     * 查缓存。命中刷新 LRU 位置并累加 cacheHits；返回的只是 AI 判定，不是最终决策（D6）。
     */
    cached(exec: any, now?: number, scope?: CacheScope): AiDecision | undefined {
      const key = cacheKeyOf(exec, scope)
      if (key === undefined) return undefined
      const hit = cache.get(key)
      if (hit === undefined) return undefined
      const at = timeOf(now)
      if (at >= hit.expires) {
        cache.delete(key)
        return undefined
      }
      cache.delete(key)
      cache.set(key, hit)
      const session = asSession(exec)
      if (session !== undefined) entryOf(session).counters.cacheHits += 1
      const decision = hit.decision
      const result: AiDecision = hit.reason === undefined ? { decision } : { decision, reason: hit.reason }
      if (typeof hit.context === 'string' && hit.context !== '') result.context = hit.context
      return result
    },

    /**
     * 记下 AI 判定：写缓存、累加 allow/deny/ask、结算本次审查耗时（consume 与 remember 之间的墙钟差）。
     */
    remember(exec: any, decision: AiDecision, now?: number, scope?: CacheScope): void {
      const session = asSession(exec)
      const at = timeOf(now)
      const kind = decision !== null && typeof decision === 'object' ? decision.decision : undefined
      const normalized: AiDecision = kind === 'allow'
        ? { decision: 'allow', reason: asReason(decision.reason) }
        : kind === 'ask'
          ? { decision: 'ask', reason: asReason(decision.reason) }
          : { decision: 'deny', reason: asReason(decision?.reason) }
      if (session !== undefined) {
        const entry = entryOf(session)
        if (normalized.decision === 'allow') entry.counters.allows += 1
        else if (normalized.decision === 'ask') entry.counters.asks += 1
        else entry.counters.denies += 1
        settleLatency(entry, tokenOf(exec), at)
      }
      const key = cacheKeyOf(exec, scope)
      if (key !== undefined) {
        const context = cacheContextOf((decision as any)?.context)
        setCache(key, { ...normalized, context, expires: at + ttlMs() })
      }
    },

    /**
     * 清理会话级状态（`session/disposed` 调用）：条目、路由覆盖、豁免标记、缓存前缀全部删除。
     */
    forget(session: any): void {
      const resolved = asSession(session)
      if (resolved === undefined) return
      const id = resolved.id
      sessions.delete(id)
      sessionRoutes.delete(id)
      exempt.delete(id)
      // D7 起默认缓存键不含会话（跨会话共享同一命令的判定），无法再按会话前缀精确清理；
      // 会话销毁时整表清空：缓存只是省一次 AI 调用，清掉只影响命中率，不会放宽判定。
      if (config?.cacheKeyMode === 'session-tool-args') {
        const prefix = `${id}${KEY_SEP}`
        for (const key of Array.from(cache.keys())) {
          if (key.startsWith(prefix)) cache.delete(key)
        }
      } else {
        cache.clear()
      }
    },

    /** A1：标记豁免（审查者子代理会话）。 */
    markExempt(sessionId: string): void {
      if (typeof sessionId === 'string' && sessionId.length > 0) exempt.add(sessionId)
    },

    /** A1：解除豁免。 */
    unmarkExempt(sessionId: string): void {
      if (typeof sessionId === 'string') exempt.delete(sessionId)
    },

    /** A1：是否处于审查豁免中。 */
    isExempt(sessionId: string): boolean {
      return typeof sessionId === 'string' && exempt.has(sessionId)
    },

    /** 会话统计快照（status 用）。`avgMs` 为最近若干次审查的平均耗时（整数毫秒）。 */
    stats(session: any): SessionStats {
      const resolved = asSession(session)
      const counters = resolved === undefined ? undefined : sessions.get(resolved.id)?.counters
      const avgMs = counters !== undefined && counters.msCount > 0
        ? Math.round(counters.msTotal / counters.msCount)
        : 0
      return {
        reviews: counters?.reviews ?? 0,
        allows: counters?.allows ?? 0,
        denies: counters?.denies ?? 0,
        asks: counters?.asks ?? 0,
        cacheHits: counters?.cacheHits ?? 0,
        avgMs,
      }
    },

    /**
     * 审查路由：会话级覆盖优先（source=session），其次持久化的全局路由（source=global），
     * 都没有则返回 undefined，由审查层回退到当前会话路由。
     */
    routeOverride(session: any): RouteWithSource | undefined {
      const resolved = asSession(session)
      if (resolved !== undefined) {
        const route = sessionRoutes.get(resolved.id)
        if (route !== undefined) return { ...route, source: 'session' }
      }
      if (globalRoute !== null) return { ...globalRoute, source: 'global' }
      return undefined
    },

    /** 设置/清除审查路由；`session` 传 undefined/null 即设置全局路由（会被 snapshot 持久化）。 */
    setRouteOverride(session: any, route: Route | null): void {
      const normalized = route === null || route === undefined ? null : normalizeRoute(route)
      const resolved = asSession(session)
      if (resolved === undefined) {
        globalRoute = normalized
        return
      }
      if (normalized === null) sessionRoutes.delete(resolved.id)
      else sessionRoutes.set(resolved.id, normalized)
    },

    /** 配额耗尽时的中文理由（deny 文案）。含配额大小与临时关闭方式。 */
    exhaustedReason(activeConfig?: any): string {
      const source = activeConfig ?? config
      const raw = Number(source?.maxReviewsPerMinute)
      const limit = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : capacity()
      return (
        `[auto-review] 本会话的自动审查配额已用尽（每分钟最多 ${limit} 次），` +
        '为避免无审查放行，本次调用已被拦截。请稍等片刻再重试，' +
        '如确需放行，请在插件管理里禁用本插件（本插件不提供会话级开关）。'
      )
    },

    /** A3 载入：接受 `snapshot()` 的产物；任何坏数据静默忽略（缺省/越界/类型不对都跳过）。 */
    hydrate(saved: Record<string, any> | null): void {
      if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return
      try {
        const version = saved.schemaVersion
        // 未知版本整体忽略，避免误读未来格式。
        if (version !== undefined && version !== SCHEMA_VERSION) {
          logger.debug('stateFile schemaVersion 不识别，忽略', version)
          return
        }
        const routesBag = saved.routeOverrides
        if (routesBag !== null && typeof routesBag === 'object' && !Array.isArray(routesBag)) {
          const globalCandidate = normalizeRoute(routesBag.global)
          if (globalCandidate !== null) globalRoute = globalCandidate
          const sessionBag = routesBag.sessions
          if (sessionBag !== null && typeof sessionBag === 'object' && !Array.isArray(sessionBag)) {
            for (const [sessionId, value] of Object.entries(sessionBag)) {
              const route = normalizeRoute(value)
              if (route !== null && sessionId.length > 0) sessionRoutes.set(sessionId, route)
            }
          }
        }
        const exemptList = saved.exempt
        if (Array.isArray(exemptList)) {
          for (const sessionId of exemptList) {
            if (typeof sessionId === 'string' && sessionId.length > 0) exempt.add(sessionId)
          }
        }
      } catch (error) {
        logger.debug('stateFile 内容损坏，已忽略', error)
      }
    },

    /**
     * A3 保存：返回可直接 `JSON.stringify` 的小对象。
     * 形状：`{schemaVersion: 1, routeOverrides: {global, sessions}, exempt: []}`。
     * 开关只由宿主插件管理控制，不落状态文件（v0.2.3）。
     */
    snapshot(): StateSnapshot {
      const sessionBag: Record<string, Route> = {}
      for (const [sessionId, route] of sessionRoutes) sessionBag[sessionId] = { ...route }
      return {
        schemaVersion: SCHEMA_VERSION,
        routeOverrides: {
          global: globalRoute === null ? null : { ...globalRoute },
          sessions: sessionBag,
        },
        exempt: Array.from(exempt),
      }
    },

    /**
     * 命令层补充计数入口（契约 §2 之外的扩展）：ask 这类最终决策只有编排层的 decide() 知道，
     * 故留一个显式落点；调用方可选，不调也不影响其它方法。
     */
    note(session: any, kind: CounterKind): void {
      const resolved = asSession(session)
      if (resolved === undefined) return
      const counters = entryOf(resolved).counters
      if (kind === 'review') counters.reviews += 1
      else if (kind === 'allow') counters.allows += 1
      else if (kind === 'deny') counters.denies += 1
      else if (kind === 'ask') counters.asks += 1
      else if (kind === 'cacheHit') counters.cacheHits += 1
    },

    /**
     * 撤回一次计数（不创建条目）：用于「AI 判定 deny、最终落地为 ask」这类计数迁移，
     * 让 stats 里 denies 不把同一轮审查记两遍。
     */
    uncount(session: any, kind: CounterKind): void {
      const resolved = asSession(session)
      if (resolved === undefined) return
      const counters = sessions.get(resolved.id)?.counters
      if (counters === undefined) return
      if (kind === 'review') counters.reviews = Math.max(0, counters.reviews - 1)
      else if (kind === 'allow') counters.allows = Math.max(0, counters.allows - 1)
      else if (kind === 'deny') counters.denies = Math.max(0, counters.denies - 1)
      else if (kind === 'ask') counters.asks = Math.max(0, counters.asks - 1)
      else if (kind === 'cacheHit') counters.cacheHits = Math.max(0, counters.cacheHits - 1)
    },

    /**
     * 退还一次配额（审查被宿主取消 / 未真正发生判定时调用）：令牌 +1、审查计数 -1，
     * 并撤掉对应的待结算起点，避免把中止的调用算进吞吐。
     */
    refund(session: any): void {
      const resolved = asSession(session)
      if (resolved === undefined) return
      const entry = entryOf(resolved)
      entry.tokens = Math.min(capacity(), entry.tokens + 1)
      entry.counters.reviews = Math.max(0, entry.counters.reviews - 1)
      const token = tokenOf(session)
      let index = entry.pending.length - 1
      if (token !== undefined) {
        const found = entry.pending.findIndex((mark) => mark.token === token)
        if (found >= 0) index = found
      }
      if (index >= 0) entry.pending.splice(index, 1)
    },

    /** 当前驻留的会话条目数（诊断 / 内存上限回归用）。 */
    sessionCount(): number {
      return sessions.size
    },

    /** 记录一次 turn/start（方案 §5.1 的 `state.noteTurn`），仅用于 status 展示。 */
    noteTurn(session: any): void {
      const resolved = asSession(session)
      if (resolved === undefined) return
      entryOf(resolved).turn += 1
    },
  }
}

/** 只暴露字符串理由：非字符串一律视为「未给出理由」。 */
function asReason(reason: any): string | undefined {
  return typeof reason === 'string' && reason.length > 0 ? reason : undefined
}

/**
 * 取 ctx.logger；宿主未注入 logger 时退化为空实现（测试桩 ctx 可能没有）。
 * logger 名与旧实现一致（`wjm-auto-review`）：宿主侧日志筛选按这个名字，改名会让历史筛选失效。
 */
function safeLogger(ctx: any): LoggerLike {
  const noop = (): void => {}
  try {
    const logger = ctx?.logger?.('wjm-auto-review')
    if (logger !== undefined && logger !== null) {
      return {
        debug: typeof logger.debug === 'function' ? logger.debug.bind(logger) : noop,
        info: typeof logger.info === 'function' ? logger.info.bind(logger) : noop,
        warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : noop,
      }
    }
  } catch {
    // ctx 是桩或半成品 → 忽略
  }
  return { debug: noop, info: noop, warn: noop }
}
