/**
 * src/integrations/session-settings.ts —— 会话级设置的运行时解析（旧 lib/session-settings-runtime.js）。
 *
 * 职责：把 `client/session-settings` 的覆盖合并进本次调用，并记住每个会话最近一次
 * 推导出的模式与来源（审计行用）。任何异常都回退全局 config，绝不让审查链路崩。
 */
import { pathToFileURL } from 'node:url'

/** 会话最近一次推导出的模式来源（审计行用）。 */
export type ModeSource = 'session' | 'sandbox' | 'global'

export interface SessionSettingsRuntime {
  modeOf: (session: any) => string | null
  modeSourceOf: (session: any) => ModeSource | null
  effectiveConfigOf: (session: any) => Promise<any>
}

/**
 * @param deps.config 全局配置（合并基准，绝不写回）
 * @param deps.resolveSandboxMode 会话权威沙箱档位解析器（未知时返回 null，绝不猜测）
 */
export function createSessionSettingsRuntime({
  config,
  resolveSandboxMode,
}: {
  config: any
  resolveSandboxMode: (session: any) => string | null
}): SessionSettingsRuntime {
  /**
   * 2026-12-17 模式跟随沙箱：会话最近一次推导出的 mode 来源（审计行用）。
   * 键为会话 key 与 session.id 两种形态；session/disposed 时清理。
   */
  const sessionModeSource = new Map<string, ModeSource>()

  /**
   * 2026-12-19 审计：会话最近一次生效的插件模式（沙箱跟随与 reviewProfiles 解析后的最终值）。
   * 与 sessionModeSource 同生命周期、同键；审计行用来说明「这次判定发生在哪个模式」。
   */
  const sessionMode = new Map<string, string>()

  /** 审计用：会话最近一次推导出的 mode 来源；从未推导过 → null（字段仍存在）。 */
  function modeSourceOf(session: any): ModeSource | null {
    try {
      const id = session?.id
      if (typeof id === 'string' && id !== '' && sessionModeSource.has(id)) return sessionModeSource.get(id) ?? null
    } catch {
      // 读取会话 id 失败不影响审计的其他字段。
    }
    return null
  }

  /** 审计用：会话最近一次生效的插件模式；从未推导过 → null（字段仍存在，便于区分「没推导」与「等于全局」）。 */
  function modeOf(session: any): string | null {
    try {
      const id = session?.id
      if (typeof id === 'string' && id !== '' && sessionMode.has(id)) return sessionMode.get(id) ?? null
    } catch {
      // 读取会话 id 失败不影响审计的其他字段。
    }
    return null
  }

  /**
   * 2026-12-16 会话级设置：把 impl-ui 的 `client/session-settings` 覆盖合并进本次调用。
   *
   * 语义：全局 config 是默认值，override 只覆盖白名单键（enabled/mode/reviewFailure/reviewRetries/
   * language/aiDenyAction）；合并结果只在此次调用内使用，绝不写回全局对象（避免跨会话串味）。
   * 2026-12-17 模式跟随沙箱：把本会话权威档位（sandboxMode）作为 options.sandboxMode 传入，
   * 无显式覆盖时 mode 由档位推导（read-only→off / workspace-write→default / danger-full-access→
   * unsupervised），档位未知则回落全局；modeFollowsSandbox=false 时行为与旧版一致。
   * 容错：模块不存在、抛错、返回非对象、字段非法 → 一律回退全局 config，不得让审查链路崩。
   */
  async function effectiveConfigOf(session: any): Promise<any> {
    let key: string | undefined
    try {
      // 惰性 import：impl-ui 的模块可能尚未落地，缺失时保持现状（不阻塞交付）。
      // 测试可用 WJM_REVIEW_SESSION_SETTINGS_MODULE 指向夹具模块（绝对路径），默认真实模块路径。
      const injected = typeof process.env.WJM_REVIEW_SESSION_SETTINGS_MODULE === 'string'
        ? (process.env.WJM_REVIEW_SESSION_SETTINGS_MODULE as string).trim()
        : ''
      const mod: any = injected === ''
        ? await import('../client/session-settings.js')
        : await import(pathToFileURL(injected).href)
      if (typeof mod?.sessionKeyFrom !== 'function' || typeof mod?.effectiveConfig !== 'function') return config
      key = mod.sessionKeyFrom(session)
      if (typeof key !== 'string' || key.trim() === '') return config
      const next = mod.effectiveConfig(config, key, { sandboxMode: resolveSandboxMode(session) })
      const merged = next !== null && typeof next === 'object' && !Array.isArray(next) ? next : config
      // v0.9.4：reviewFailure / reviewRetries 由「当前模式对应的 reviewProfiles」解析。
      // 旧夹具/旧模块可能不导出它，此时 cfg 里的字段已足够，不因此回退整份配置。
      if (typeof mod?.applyModeProfile === 'function') {
        try {
          mod.applyModeProfile(merged)
        } catch {
          // 解析失败保持 cfg 原值（fail-safe 交给 reviewFailure 兜底）
        }
      }
      const source = merged?.modeSource
      const effectiveMode = typeof merged?.mode === 'string' && merged.mode !== '' ? merged.mode : config.mode
      if (source === 'session' || source === 'sandbox' || source === 'global') {
        sessionModeSource.set(key, source)
        if (typeof session?.id === 'string' && session.id !== '') sessionModeSource.set(session.id, source)
        sessionMode.set(key, effectiveMode)
        if (typeof session?.id === 'string' && session.id !== '') sessionMode.set(session.id, effectiveMode)
      } else {
        sessionModeSource.delete(key)
        sessionMode.delete(key)
        if (typeof session?.id === 'string') {
          sessionModeSource.delete(session.id)
          sessionMode.delete(session.id)
        }
      }
      return merged
    } catch {
      if (typeof key === 'string') {
        sessionModeSource.delete(key)
        sessionMode.delete(key)
      }
      return config
    }
  }

  return { modeOf, modeSourceOf, effectiveConfigOf }
}
