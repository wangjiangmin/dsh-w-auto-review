/**
 * src/shared/signals.ts —— 统一「告警信号」模型（迁移自旧 lib/signals.js，0.6.0）。
 *
 * 设计原则（用户 2026-12-08 明确纠正）：
 *   每一层都是**识别告警器**，不是过滤器。
 *   任何一层发现了事实（越界、AST 命中、脚本正文读不到、说明过短、编码异常……），
 *   都必须以信号形式留给下游，绝不允许「因为不符合本层口径」而静默丢弃原始信息。
 *
 * 因此本模块只提供「产生/合并/渲染信号」的纯函数：
 *   · 不判定、不拦截、不删减；
 *   · level 只是给审查模型的排序提示（info < warn < high），不是放行/拒绝的依据；
 *   · 最终拍板永远是 AI 审查员（或用户显式配置的硬规则）。
 *
 * 无顶层副作用（只有常量与纯函数）。
 */

/** 信号等级：只影响排序与展示，不直接决定放行/拒绝。 */
export const LEVELS = ['info', 'warn', 'high'] as const

/** 信号等级类型。 */
export type SignalLevel = (typeof LEVELS)[number]

/** 等级排序权重（越大越靠前）。 */
const WEIGHT: Record<string, number> = { high: 3, warn: 2, info: 1 }

/**
 * 一条告警信号。
 * - `source`：产生信号的层 rules | ast | scripts | intent | context | probe | host
 * - `code`：稳定的机器可读标识（审计聚合用，不要带变量部分）
 * - `level`：严重度提示（仅排序用）
 * - `message`：给人看的一句话（中文）
 * - `meta`：附带的原始事实（路径、规则 id、字节数……）
 */
export interface Signal {
  source: string
  code: string
  level: SignalLevel
  message: string
  meta?: Record<string, unknown>
}

/**
 * 造一条信号。字段一律做类型收敛，保证写进 payload/JSON 时稳定。
 *
 * @param source 产生信号的层
 * @param code 稳定的机器可读标识
 * @param level 严重度提示（非法值回落 info）
 * @param message 给人看的一句话
 * @param meta 附带的原始事实
 */
export function createSignal(
  source: string,
  code: string,
  level?: SignalLevel,
  message?: string,
  meta?: Record<string, unknown>,
): Signal {
  const signal: Signal = {
    source: typeof source === 'string' && source !== '' ? source : 'unknown',
    code: typeof code === 'string' && code !== '' ? code : 'unspecified',
    level: (LEVELS as readonly string[]).includes(String(level)) ? (level as SignalLevel) : 'info',
    message: typeof message === 'string' ? message : String(message ?? ''),
  }
  if (meta !== null && typeof meta === 'object') signal.meta = meta
  return signal
}

/**
 * 类型守卫：只认「有 source + code 两个字符串字段」的对象。
 * 上游各层可能来自不同模块，故意不做全字段校验——宽松匹配才不会静默丢信号。
 */
function isSignal(value: unknown): value is Signal {
  return value !== null && typeof value === 'object'
    && typeof (value as any).source === 'string'
    && typeof (value as any).code === 'string'
}

/**
 * 往数组里追加信号（就地 push，返回同一个数组，便于链式调用）。
 * 对空值/非对象输入一律忽略，永不抛错。
 *
 * @param into 目标数组
 * @param items 信号、信号数组、undefined/null 混合
 */
export function addSignals(into: Signal[], ...items: Array<Signal | Signal[] | undefined | null>): Signal[] {
  const list = Array.isArray(into) ? into : []
  for (const item of items) {
    if (item === undefined || item === null) continue
    if (Array.isArray(item)) {
      for (const one of item) if (isSignal(one)) list.push(one)
      continue
    }
    if (isSignal(item)) list.push(item)
  }
  return list
}

/**
 * 稳定排序（high → warn → info，同级保持产生顺序）并去重（source+code+message）。
 * 只做展示排序，不做任何过滤——同一 code 不同 message 会保留两条。
 */
export function orderSignals(signals: Signal[]): Signal[] {
  const list = Array.isArray(signals) ? signals.filter(isSignal) : []
  const seen = new Map<string, Signal>()
  for (const signal of list) {
    const key = `${signal.source}\u0000${signal.code}\u0000${signal.message}`
    if (!seen.has(key)) seen.set(key, signal)
  }
  return [...seen.values()]
    .map((signal, index) => ({ signal, index }))
    .sort((a, b) => (WEIGHT[b.signal.level] ?? 0) - (WEIGHT[a.signal.level] ?? 0) || a.index - b.index)
    .map((item) => item.signal)
}

/**
 * 把信号渲染成一行行「[层/等级] code：message」文本，供拒绝/审批理由与日志使用。
 *
 * @param signals 信号数组
 * @param max 最多渲染几条（超出补一句「另有 N 条」）
 */
export function renderSignals(signals: Signal[], max: number = 6): string {
  const list = orderSignals(signals)
  if (list.length === 0) return ''
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : list.length
  const lines = list.slice(0, limit).map((signal) => `[${signal.source}/${signal.level}] ${signal.code}：${signal.message}`)
  if (list.length > limit) lines.push(`…另有 ${list.length - limit} 条信号`)
  return lines.join('\n')
}
