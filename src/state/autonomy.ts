/**
 * src/state/autonomy.ts —— 自主模式（迁移自旧 lib/autonomy.js，v0.2.9）
 *
 * 职责边界（重要）：本插件**不提供续跑能力**。续跑由宿主的 @deepseek-ai/dsh-goal
 * （GoalService，服务名 `goals`）与 @deepseek-ai/dsh-goal-round-driver 负责：
 * `goals.create(agent, { objective, maxGoalRounds })` 会把 goal 置为 active + armed，
 * round driver 在每轮结束后自动开新轮。插件只做三件事：
 *   1. 把"用户要求自主"翻译成一次 goal 创建 / 暂停；
 *   2. 在每次审查判定后累计护栏计数，越界即暂停 goal；
 *   3. 把自主状态写进审计日志（scope=autonomy）。
 *
 * 因此宿主没装 goal 服务时，`auto on` 会明确报错而不是假装成功。
 */

/** 自主模式护栏上限（config.autonomy 归一后的形状）。 */
export interface AutonomyLimits {
  maxGoalRounds: number
  maxWallClockMinutes: number
  maxTotalReviews: number
  maxConsecutiveDenials: number
  objective: string
}

/** 宿主 goal 服务返回的 goal 视图（只用到这几个字段）。 */
export interface GoalView {
  id?: string
  revision?: number
  objective?: string
  phase?: string
  activation?: string
  roundsStarted?: number
  maxGoalRounds?: number
}

/** 自主模式会话级状态。 */
class AutonomySession {
  goalId: string
  revision: number
  startedAt: number
  reviews: number
  denials: number
  breached: { code: string; detail: string } | undefined

  constructor(goal: GoalView | undefined | null, _limits: AutonomyLimits, now: number) {
    this.goalId = goal?.id ?? ''
    this.revision = goal?.revision ?? 0
    this.startedAt = now
    this.reviews = 0
    this.denials = 0
    this.breached = undefined
  }
}

/**
 * @param text 待截断文本
 * @param max 保留字符数
 */
function clip(text: unknown, max: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, max)}…`
}

/**
 * 从会话消息里取最近一条用户文本作为默认目标（goal 必须有一个 objective）。
 * 只读 text/input_text 块，跳过工具调用与工具结果。
 */
export function lastUserObjective(session: any, max = 200): string {
  const derive = session?.deriveMessages
  if (typeof derive !== 'function') return ''
  let messages: unknown
  try {
    messages = derive.call(session)
  } catch {
    return ''
  }
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message === null || typeof message !== 'object') continue
    if ((message as any).role !== 'user') continue
    const content = (message as any).content
    if (typeof content === 'string' && content.trim() !== '') return clip(content, max)
    if (!Array.isArray(content)) continue
    const parts: string[] = []
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      const type = (part as any).type ?? (part as any).kind
      if (type !== 'text' && type !== 'input_text') continue
      if (typeof (part as any).text === 'string') parts.push((part as any).text)
    }
    const text = parts.join('\n').trim()
    if (text !== '') return clip(text, max)
  }
  return ''
}

/**
 * 归一 config.autonomy 为护栏上限；非法值回落默认（40 / 120 / 2000 / 3）。
 */
export function limitsOf(config: any): AutonomyLimits {
  const a = config?.autonomy ?? {}
  const num = (value: unknown, fallback: number): number =>
    (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback)
  return {
    maxGoalRounds: Math.max(1, num(a.maxGoalRounds, 40)),
    maxWallClockMinutes: num(a.maxWallClockMinutes, 120),
    maxTotalReviews: num(a.maxTotalReviews, 2000),
    maxConsecutiveDenials: num(a.maxConsecutiveDenials, 3),
    objective: typeof a.objective === 'string' ? a.objective.trim() : '',
  }
}

/** 取宿主 goal 服务（`ctx.get('goals')`）；拿不到返回 undefined。 */
function goalsOf(ctx: any): any {
  const get = ctx?.get
  if (typeof get !== 'function') return undefined
  try {
    return get.call(ctx, 'goals')
  } catch {
    return undefined
  }
}

/**
 * @param ms 毫秒
 * @returns 中文时长（`N 分钟` / `N 小时 M 分钟`）
 */
function fmtDuration(ms: number): string {
  const minutes = Math.floor(ms / 60000)
  if (minutes < 60) return `${minutes} 分钟`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
}

/** 自主模式对外接口形状（与旧 createAutonomy 返回值一致）。 */
export interface AutonomyController {
  note: (session: any, entry: { decision?: string }) => { code: string; detail: string } | undefined
  start: (request: { ctx: any; agent: any; session: any }) => { ok: boolean; text: string }
  stop: (request: { ctx: any; agent: any; session: any; reason?: string }) => { ok: boolean; text: string }
  trip: (request: { ctx: any; agent: any; session: any; code: string; detail: string }) => { code: string; detail: string }
  stat: (request: { ctx: any; agent: any; session: any }) => string
  limits: () => AutonomyLimits
  active: (session: any) => boolean
}

/**
 * 创建自主模式控制器。
 */
export function createAutonomy({ config, logger }: { config: any; logger?: any }): AutonomyController {
  /** 会话 id → 自主状态 */
  const sessions = new Map<string, AutonomySession>()

  function keyOf(session: any): string {
    const id = session?.id
    return typeof id === 'string' && id !== '' ? id : '_unknown'
  }

  function limits(): AutonomyLimits {
    return limitsOf(config)
  }

  /**
   * 记录一次审查判定，返回是否需要熔断。
   */
  function note(session: any, entry: { decision?: string }): { code: string; detail: string } | undefined {
    const key = keyOf(session)
    const state = sessions.get(key)
    if (state === undefined) return undefined
    state.reviews += 1
    if (entry?.decision === 'deny') state.denials += 1
    else state.denials = 0
    const view = limits()
    const elapsed = Date.now() - state.startedAt
    let code: string | undefined
    let detail: string | undefined
    if (view.maxWallClockMinutes > 0 && elapsed > view.maxWallClockMinutes * 60000) {
      code = 'wall-clock'
      detail = `自主模式已运行 ${fmtDuration(elapsed)}，超过上限 ${view.maxWallClockMinutes} 分钟`
    } else if (view.maxTotalReviews > 0 && state.reviews > view.maxTotalReviews) {
      code = 'review-budget'
      detail = `自主模式审查次数 ${state.reviews} 已超过上限 ${view.maxTotalReviews}`
    } else if (view.maxConsecutiveDenials > 0 && state.denials >= view.maxConsecutiveDenials) {
      code = 'consecutive-denials'
      detail = `连续 ${state.denials} 次审查拒绝，达到熔断阈值 ${view.maxConsecutiveDenials}`
    }
    if (code === undefined) return undefined
    state.breached = { code, detail: detail! }
    logger?.warn?.(`[auto-review] 自主模式熔断（${code}）：${detail}`)
    return { code, detail: detail! }
  }

  /**
   * 开启自主模式。
   */
  function start({ ctx, agent, session }: { ctx: any; agent: any; session: any }): { ok: boolean; text: string } {
    const goals = goalsOf(ctx)
    if (goals === undefined || typeof goals.create !== 'function') {
      return {
        ok: false,
        text: '[auto-review] 无法进入自主模式：宿主没有启用 goal 服务（@deepseek-ai/dsh-goal）。'
          + '自主续跑由宿主的 goal 功能提供，本插件只负责护栏与审查。',
      }
    }
    if (agent === undefined || agent === null) {
      return { ok: false, text: '[auto-review] 当前命令没有归属 agent，无法开启自主模式。' }
    }
    const view = limits()
    let current: GoalView | undefined
    try {
      current = goals.get(agent)
    } catch (error: any) {
      return { ok: false, text: `[auto-review] 读取 goal 失败：${error?.message ?? error}` }
    }
    if (current !== undefined && current !== null && current.phase === 'active' && current.activation === 'armed') {
      sessions.set(keyOf(session), new AutonomySession(current, view, Date.now()))
      return {
        ok: true,
        text: `[auto-review] 自主模式已在运行（goal ${current.id}，已用 ${current.roundsStarted}/${current.maxGoalRounds} 轮）。`,
      }
    }
    let goal: GoalView
    try {
      if (current !== undefined && current !== null && current.phase !== 'complete') {
        goal = goals.resume(agent, { id: current.id, revision: current.revision })
      } else {
        const objective = view.objective !== '' ? view.objective : lastUserObjective(session, 200)
        if (objective === '') {
          return {
            ok: false,
            text: '[auto-review] 自主模式需要一个目标：请先发一条说明任务的消息，或在配置里设置 autonomy.objective。',
          }
        }
        goal = goals.create(agent, { objective, maxGoalRounds: view.maxGoalRounds })
      }
    } catch (error: any) {
      return { ok: false, text: `[auto-review] 开启自主模式失败：${error?.message ?? error}` }
    }
    sessions.set(keyOf(session), new AutonomySession(goal, view, Date.now()))
    logger?.info?.(`[auto-review] 自主模式已开启（goal ${goal.id}，objective「${clip(goal.objective, 60)}」，上限 ${view.maxGoalRounds} 轮）`)
    return {
      ok: true,
      text: [
        `[auto-review] 自主模式已开启（goal ${goal.id}）。`,
        `目标：${clip(goal.objective, 120)}`,
        `护栏：最多 ${view.maxGoalRounds} 轮｜审查上限 ${view.maxTotalReviews} 次｜连续拒绝 ${view.maxConsecutiveDenials} 次熔断｜最长 ${view.maxWallClockMinutes} 分钟`,
        '关闭：/auto-review auto off',
      ].join('\n'),
    }
  }

  /**
   * 关闭自主模式（暂停 goal，会话内容与已审记录保留）。
   */
  function stop({ ctx, agent, session, reason = '用户关闭' }: { ctx: any; agent: any; session: any; reason?: string }): { ok: boolean; text: string } {
    const goals = goalsOf(ctx)
    const key = keyOf(session)
    sessions.delete(key)
    if (goals === undefined || typeof goals.pause !== 'function' || agent === undefined || agent === null) {
      return { ok: true, text: `[auto-review] 自主模式已关闭（${reason}）。` }
    }
    let current: GoalView | undefined
    try {
      current = goals.get(agent)
    } catch {
      current = undefined
    }
    if (current === undefined || current === null || current.phase === 'complete') {
      return { ok: true, text: `[auto-review] 自主模式已关闭（${reason}）；当前没有进行中的 goal。` }
    }
    if (current.phase !== 'active') {
      return { ok: true, text: `[auto-review] 自主模式已关闭（${reason}）；goal 当前为 ${current.phase}，无需暂停。` }
    }
    try {
      const paused = goals.pause(agent, { id: current.id, revision: current.revision })
      return { ok: true, text: `[auto-review] 自主模式已关闭（${reason}）；goal ${paused.id} 已暂停，可再次 auto on 继续。` }
    } catch (error: any) {
      return { ok: false, text: `[auto-review] 关闭自主模式时暂停 goal 失败：${error?.message ?? error}` }
    }
  }

  /**
   * 熔断：暂停 goal 并清掉会话状态。
   */
  function trip({ ctx, agent, session, code, detail }: { ctx: any; agent: any; session: any; code: string; detail: string }): { code: string; detail: string } {
    sessions.delete(keyOf(session))
    const goals = goalsOf(ctx)
    if (goals !== undefined && typeof goals.pause === 'function' && agent !== undefined && agent !== null) {
      try {
        const current = goals.get(agent)
        if (current !== undefined && current !== null && current.phase === 'active') {
          goals.pause(agent, { id: current.id, revision: current.revision })
        }
      } catch (error: any) {
        logger?.warn?.(`[auto-review] 熔断时暂停 goal 失败：${error?.message ?? error}`)
      }
    }
    logger?.warn?.(`[auto-review] 自主模式已熔断（${code}）：${detail}`)
    return { code, detail }
  }

  /**
   * 状态文本。
   */
  function stat({ ctx, agent, session }: { ctx: any; agent: any; session: any }): string {
    const view = limits()
    const state = sessions.get(keyOf(session))
    const lines: string[] = []
    if (state === undefined) {
      lines.push('自主模式：关闭')
    } else {
      const elapsed = fmtDuration(Date.now() - state.startedAt)
      lines.push(
        `自主模式：开启（goal ${state.goalId}，已运行 ${elapsed}）`,
        `护栏计数：审查 ${state.reviews}/${view.maxTotalReviews}｜连续拒绝 ${state.denials}/${view.maxConsecutiveDenials}｜时限 ${view.maxWallClockMinutes} 分钟`,
      )
      if (state.breached !== undefined) lines.push(`⚠ 已熔断：${state.breached.code} —— ${state.breached.detail}`)
    }
    const goals = goalsOf(ctx)
    if (goals !== undefined && typeof goals.get === 'function' && agent !== undefined && agent !== null) {
      try {
        const current = goals.get(agent)
        if (current !== undefined && current !== null) {
          lines.push(
            `宿主 goal：${current.phase} / ${current.activation}，已用 ${current.roundsStarted}/${current.maxGoalRounds} 轮`,
            `目标：${clip(current.objective, 120)}`,
          )
        }
      } catch {
        // 读不到 goal 不影响状态展示
      }
    } else if (goals === undefined) {
      lines.push('宿主 goal 服务：不可用（无法续跑）')
    }
    lines.push('用法：/auto-review auto on｜off｜stat')
    return lines.join('\n')
  }

  /**
   * 该会话是否处于自主（auto on）运行状态。
   */
  function active(session: any): boolean {
    const state = sessions.get(keyOf(session))
    return state !== undefined && state.breached === undefined
  }

  return { note, start, stop, trip, stat, limits, active }
}
