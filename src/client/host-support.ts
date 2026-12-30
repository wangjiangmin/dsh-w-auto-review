/**
 * host-support.ts — 宿主侧 API 的模块级单例与纯工具（自 `lib/client/host-api.js` 迁出）。
 *
 * 这里放两类东西：
 * 1. **必须是模块级单例**的注册表：沙箱档位解析器 `SANDBOX_MODE_PROVIDERS`（宿主 `src/index.ts`
 *    注册、本模块读取，跨多次 `createClientApi` 调用共享，故不能进工厂闭包）；
 * 2. 无状态的纯工具：点号取值、错误 envelope、本地化文案、徽标文案、路径展开、白名单规范化、
 *    只读项快照。
 *
 * 行为逐条对齐旧实现，包括两处刻意的「不聪明」：`sandboxModeOf` 任何异常一律返回 null
 * （绝不猜测宿主沙箱），`allowedServicesOf` 去重前先小写化并去空。
 */
import path from 'node:path'
import { homedir } from 'node:os'

import { normalizeSandboxMode, SANDBOX_MODE_ZH } from './session-settings.js'
import type {
  ApiError,
  BilingualLike,
  PanelLanguage,
  ReadonlyFieldLike,
  SandboxMode,
} from './host-api-types.js'

/** 徽标图标白名单（避免路径穿越：只允许这三个逻辑名）。 */
export const ICON_FILES: Readonly<Record<string, string>> = Object.freeze({
  off: 'wjm-off.png',
  default: 'wjm-default.png',
  unsupervised: 'wjm-unsupervised.png',
})

/**
 * v0.9.4 起不再允许会话级覆盖的键（旧数据仍要能读出来提示、清掉）。
 * 与 `session-settings.ts` 的私有常量 `RETIRED_HOT_KEYS` 保持一致。
 */
export const STALE_OVERRIDE_KEYS: readonly string[] = Object.freeze(['reviewFailure', 'reviewRetries'])

/** 本包在 profile 依赖里的包名（官方更新通道按这个名字找 bundle）。 */
export const PLUGIN_NAME = 'dsh-w-auto-review'

/**
 * 会话沙箱档位解析器注册表（config 对象 → resolver）。
 *
 * 为什么需要它：`webpanel/server.ts` 只把 `config` 转给 `createClientApi`，没有转 ctx，
 * 而本模块（以及 server.ts）都不该去猜宿主沙箱；由宿主侧 `src/index.ts` 在装配面板时
 * 用 `registerSandboxModeProvider(config, fn)` 注册权威解析器，这里只负责按同一 config
 * 引用取回。没注册 / 取不到会话 / 解析异常一律 null（绝不猜测）。
 */
const SANDBOX_MODE_PROVIDERS = new WeakMap<object, (sessionId: string | undefined) => unknown>()

/**
 * 注册某份插件配置的沙箱档位解析器。
 * @param config 与 `createWebpanel` / `createClientApi` 同一引用的配置对象
 * @param provider 返回档位字符串或 null；传非函数视为注销
 * @returns 注销函数（配置热重载 / 测试清理可调用）
 */
export function registerSandboxModeProvider(
  config: unknown,
  provider: ((sessionId: string | undefined) => unknown) | null,
): () => void {
  const noop = () => {}
  if (config === null || typeof config !== 'object') return noop
  if (typeof provider !== 'function') {
    SANDBOX_MODE_PROVIDERS.delete(config as object)
    return noop
  }
  SANDBOX_MODE_PROVIDERS.set(config as object, provider)
  return () => {
    if (SANDBOX_MODE_PROVIDERS.get(config as object) === provider) SANDBOX_MODE_PROVIDERS.delete(config as object)
  }
}

/**
 * 取某会话的沙箱档位（已规范化）；未注册、未知会话或异常一律 null。
 * @param config 注册时使用的同一配置对象引用
 * @param sessionId 会话 id
 */
export function sandboxModeOf(config: unknown, sessionId: string | undefined): SandboxMode | null {
  const provider = SANDBOX_MODE_PROVIDERS.get(config as object)
  if (typeof provider !== 'function') return null
  try {
    return normalizeSandboxMode(provider(sessionId))
  } catch {
    return null
  }
}

/** 从 config 里安全地按点号路径取值。 */
export function pick(config: unknown, dotted: string): unknown {
  let current: any = config
  for (const part of dotted.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = current[part]
  }
  return current
}

/** 统一错误 envelope（与 `webpanel/api.ts` 的 `{error:{status,code,message}}` 同形）。 */
export function fail(status: number, code: string, message: string, detail?: unknown): { error: ApiError } {
  return { error: { status, code, message, ...(detail === undefined ? {} : { detail }) } }
}

/** 取本地化文案。 */
export function text(bilingual: BilingualLike, language: PanelLanguage): string {
  if (bilingual === null || typeof bilingual !== 'object') return String(bilingual ?? '')
  const dict = bilingual as { zh?: unknown; en?: unknown }
  return language === 'en'
    ? String(dict.en ?? dict.zh ?? '')
    : String(dict.zh ?? dict.en ?? '')
}

/**
 * 徽标文案：模式来自沙箱档位时附带「跟随权限（档位）」后缀，让用户看出模式从哪来。
 * @param badge `badgeState` 的结果（只用到 `state`）
 * @param modeSource `'session' | 'sandbox' | 'global'`
 * @param sandboxMode 原始档位值
 */
export function badgeLabel(
  badge: { state: string },
  modeSource: string,
  sandboxMode: unknown,
): { zh: string; en: string } {
  const base = badge.state === 'off'
    ? { zh: '审查已关闭', en: 'Review off' }
    : badge.state === 'unsupervised'
      ? { zh: '无人值守', en: 'Unattended' }
      : { zh: '审查默认', en: 'Review default' }
  const mode = normalizeSandboxMode(sandboxMode)
  if (modeSource !== 'sandbox' || mode === null) return base
  const zhMode = SANDBOX_MODE_ZH[mode] ?? mode
  return { zh: `${base.zh} · 跟随权限（${zhMode}）`, en: `${base.en} · follows permission (${mode})` }
}

/** `~` / `~/x` → 本机绝对路径；其它形式原样返回。 */
export function expandHomePath(value: string, home: string = homedir()): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2))
  return value
}

/** 规范化会话服务白名单（小写、去重、去空）。 */
export function allowedServicesOf(effective: { allowedServices?: unknown } | null | undefined): string[] {
  const raw = Array.isArray(effective?.allowedServices) ? (effective!.allowedServices as unknown[]) : []
  return [...new Set(raw
    .map((item) => String(item).trim().toLowerCase())
    .filter((item) => item !== ''))]
}

/**
 * 只读字段快照（含「需重启」原因）。
 *
 * 路径类值展开成绝对路径，用户才能直接去那个目录找文件；`webpanel.routePrefix` 给完整面板
 * URL —— 桌面端页面 origin 是 `dsh-app://app`，那是 Electron 内部协议，点不开。
 */
export function readonlySnapshot(
  fields: readonly ReadonlyFieldLike[],
  config: any,
  language: PanelLanguage,
  panelUrl: string | null,
): Array<{ key: string; label: string; value: unknown; reason: string; requiresRestart: boolean }> {
  return fields.map((field) => ({
    key: field.key,
    label: text(field.label, language),
    value: (() => {
      if (field.key === 'webpanel.routePrefix') {
        return typeof panelUrl === 'string' && panelUrl !== '' ? panelUrl : String(pick(config, field.key) ?? '—')
      }
      const value = pick(config, field.key)
      if (value === undefined) return '—'
      if (field.key === 'logDir' || field.key === 'stateFile') return expandHomePath(String(value))
      return value
    })(),
    reason: field.reason,
    requiresRestart: field.reason === 'restart',
  }))
}

/**
 * 把「默认模式」「无人值守模式」各自的判定参数整理成面板可读的两张卡（v0.9.4）。
 * 顶层 `reviewFailure` / `reviewRetries` 只在没写 `reviewProfiles` 时作为回显默认值。
 */
export function modeCards(config: any): Array<{ id: string; title: { zh: string; en: string }; hint: { zh: string; en: string }; fields: Record<string, unknown> }> {
  const profile = config?.reviewProfiles
  const value = (name: string, key: string, fallback: unknown): unknown => {
    const spec = profile?.[name]
    const raw = spec !== null && typeof spec === 'object' ? (spec as Record<string, unknown>)[key] : undefined
    return raw === undefined ? fallback : raw
  }
  const globalRaw = (key: string): unknown => (config === null || typeof config !== 'object' ? undefined : config[key])
  return [
    {
      id: 'default',
      title: { zh: '默认模式', en: 'Default mode' },
      hint: {
        zh: '需要人工确认时交给人（本机无人可问时按下面的失败处置执行）',
        en: 'A human is asked when confirmation is needed',
      },
      fields: {
        reviewFailure: value('default', 'reviewFailure', globalRaw('reviewFailure') === 'deny' ? 'deny' : 'ask'),
        reviewRetries: value('default', 'reviewRetries', Number.isInteger(globalRaw('reviewRetries')) ? globalRaw('reviewRetries') : 1),
      },
    },
    {
      id: 'unsupervised',
      title: { zh: '无人值守模式', en: 'Unattended mode' },
      hint: {
        zh: '机器自行打回/脚本化/搁置，会话不中断',
        en: 'Machine rejects, scriptifies or shelves; the session keeps running',
      },
      fields: {
        reviewFailure: value('unsupervised', 'reviewFailure', 'deny'),
        reviewRetries: value('unsupervised', 'reviewRetries', Number.isInteger(globalRaw('reviewRetries')) ? globalRaw('reviewRetries') : 1),
      },
    },
  ]
}
