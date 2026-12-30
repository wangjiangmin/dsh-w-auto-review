// src/client/session-settings.ts —— 会话级设置存储（自旧 lib/client/session-settings.js 1:1 迁移，v0.9.0）
//
// 目标：让「会话顶部三态徽标 + 会话级设置弹层」改的配置只作用于**当前会话**，
// 且宿主侧下一次审查立刻按新值执行（无需重启 DSH）。
//
// 设计约束（与宿主审查管线的接线契约，见 docs/guide/client-badge.md）：
//   1. 纯 Node 内置模块、零依赖、同步读盘、**无缓存**：客户端写完，宿主下一次调用
//      立刻读到（accept 会实测「保存后下一次审查即用新值」）。
//   2. 只允许覆盖「能热生效」的键（HOT_KEYS）。端口/日志目录/状态文件/prompt 这类
//      需要重启或影响挂载的键一律不进覆盖表，只作只读展示（READONLY_FIELDS）。
//   3. 文件损坏、键非法、值越域 → 一律**忽略该条**，回退全局配置，绝不抛错给宿主。
//   4. 宿主侧接线方式（src/host 负责，惰性 import + try/catch）：
//        const mod = await import('../client/session-settings.js')
//        const eff = mod.effectiveConfig(config, mod.sessionKeyFrom(session))
//      文件缺失时 effectiveConfig 原样返回入参 config（同一引用），零开销。
//
// v1.0.0 兼容约束：状态文件路径仍叫 `~/.dsh/storages/wjm-auto-review/`、环境变量
// 仍叫 WJM_REVIEW_SESSION_SETTINGS_FILE——运行时数据标识随数据保留。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 三态徽标状态。 */
export type BadgeStateId = 'off' | 'default' | 'unsupervised'
/** DSH 沙箱档位。 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
/** 中英双语文案。 */
export interface Bilingual {
  zh: string
  en: string
}
/** 会话级覆盖记录（热键子集 + 可选时间戳；旧数据可能含退役键）。 */
export interface SessionOverride {
  [key: string]: unknown
}

/** 存储格式版本。 */
export const SETTINGS_VERSION = 1

/** 允许「会话级热生效」的键（顺序即弹层展示顺序）。 */
// v0.9.5：会话级重新支持「模式」切换——用户需要在会话内动态改模式。
// 弹层不给它单独渲染下拉：顶部的「关闭 / 默认 / 无人值守」三态按钮就是唯一的入口，
// 三种状态分别对应 {enabled:false} / {mode:'default'} / {mode:'unsupervised'}。
// reviewFailure / reviewRetries 仍属判定策略，只在全局按「默认 / 无人值守」分表配置。
export const HOT_KEYS: readonly string[] = Object.freeze([
  'enabled', 'mode', 'language', 'allowedDirsEnabled', 'allowedDirs',
  'allowedServicesEnabled', 'allowedServices',
])
// 仍可被旧数据覆盖的键：只用于「把上一版写下的覆盖清掉」，不再接受新写入。
const RETIRED_HOT_KEYS: readonly string[] = Object.freeze(['reviewFailure', 'reviewRetries'])

/** 单个热键的取值域与展示文案。 */
export interface HotKeySpec {
  /** boolean | enum | integer | paths | services */
  type: 'boolean' | 'enum' | 'integer' | 'paths' | 'services'
  values: readonly (string | number)[] | readonly string[]
  /** 'hot' 表示宿主读配置时即时生效；'restart' 的键不会出现在这里。 */
  reload: 'hot'
  label: Bilingual
  hint: Bilingual
}

/**
 * 热键的取值域与展示文案。
 */
export const HOT_SCHEMA: Readonly<Record<string, HotKeySpec>> = Object.freeze({
  enabled: Object.freeze({
    type: 'boolean',
    values: Object.freeze([]),
    reload: 'hot',
    label: Object.freeze({ zh: '本会话审查', en: 'Review in this session' }),
    hint: Object.freeze({
      zh: '关闭后本会话的每一次工具调用都不再送审（其它会话不受影响）。',
      en: 'When off, tool calls in this session are no longer reviewed; other sessions keep their own setting.',
    }),
  }),
  mode: Object.freeze({
    type: 'enum',
    values: Object.freeze(['default', 'unsupervised']),
    reload: 'hot',
    label: Object.freeze({ zh: '审查模式', en: 'Review mode' }),
    hint: Object.freeze({
      zh: '默认：需要人工确认时交给人；无人值守：机器自行打回/脚本化/搁置，会话不中断。',
      en: 'Default asks a human when confirmation is needed; Unattended lets the machine reject, scriptify or shelve instead.',
    }),
  }),
  reviewFailure: Object.freeze({
    type: 'enum',
    values: Object.freeze(['ask', 'deny']),
    reload: 'hot',
    label: Object.freeze({ zh: '审查失败处置', en: 'On review failure' }),
    hint: Object.freeze({
      zh: '审查过程本身失败（超时、路由不可用、输出不合法）时：ask=交人工，deny=直接拒绝。',
      en: 'When the review itself fails (timeout, no route, invalid output): ask a human, or deny outright.',
    }),
  }),
  reviewRetries: Object.freeze({
    type: 'integer',
    values: Object.freeze([0, 1, 2]),
    reload: 'hot',
    label: Object.freeze({ zh: '失败重试次数', en: 'Failure retries' }),
    hint: Object.freeze({
      zh: '审查失败（超时/请求失败）后自动重试次数，0 表示不重试。',
      en: 'Automatic retries after a recoverable review failure; 0 disables retries.',
    }),
  }),
  language: Object.freeze({
    type: 'enum',
    values: Object.freeze(['zh', 'en']),
    reload: 'hot',
    label: Object.freeze({ zh: '审查语言', en: 'Review language' }),
    hint: Object.freeze({
      zh: '审查提示词与审查结论使用的语言。',
      en: 'Language used by the review prompt and its verdicts.',
    }),
  }),
  // v0.9.22（用户 2026-12-22）：会话级目录白名单——列入的目录在本会话内与工作区同权限
  // （规则层/沙箱对齐按工作区内处理，并同步到 DSH 沙箱可写根）。
  allowedDirsEnabled: Object.freeze({
    type: 'boolean',
    values: Object.freeze([]),
    reload: 'hot',
    label: Object.freeze({ zh: '启用目录白名单', en: 'Enable directory whitelist' }),
    hint: Object.freeze({
      zh: '开启时下面列出的目录在本会话内与工作区享有相同权限；关闭后列表保留但不生效。',
      en: 'When on, directories listed below share the workspace permissions in this session; when off the list is kept but ignored.',
    }),
  }),
  allowedDirs: Object.freeze({
    type: 'paths',
    values: Object.freeze([]),
    reload: 'hot',
    label: Object.freeze({ zh: '白名单目录', en: 'Whitelisted directories' }),
    hint: Object.freeze({
      zh: '追加的目录（绝对路径，可多个）：本会话内对这些目录的读写删除与工作区内同权限。',
      en: 'Extra directories (absolute paths): reads, writes and deletes inside them are treated like workspace access in this session.',
    }),
  }),
  // v0.9.28（用户 2026-12-23）：会话级后台服务白名单——开启后本会话只能启动/停止
  // 勾选的服务；关闭时继承全局（全局定义的服务都可用）。
  allowedServicesEnabled: Object.freeze({
    type: 'boolean',
    values: Object.freeze([]),
    reload: 'hot',
    label: Object.freeze({ zh: '启用本会话服务白名单', en: 'Enable session service allowlist' }),
    hint: Object.freeze({
      zh: '开启后本会话只能启动/停止下面勾选的服务；关闭时继承全局（所有全局定义的服务都可用）。',
      en: 'When on, this session can only start/stop the selected services; when off it inherits the global defaults (all defined services).',
    }),
  }),
  allowedServices: Object.freeze({
    type: 'services',
    values: Object.freeze([]),
    reload: 'hot',
    label: Object.freeze({ zh: '本会话允许的服务', en: 'Services allowed in this session' }),
    hint: Object.freeze({
      zh: '勾选的全局服务 id（全局设置里定义）；仅在开启本会话服务白名单时生效。',
      en: 'Global service ids (defined in global settings); effective only while the session allowlist is enabled.',
    }),
  }),
})

/** 会话级目录白名单条目上限（防止无界覆盖膨胀）。 */
export const MAX_ALLOWED_DIRS = 32
/** 会话级服务白名单条目上限。 */
const MAX_ALLOWED_SERVICES = 64

/** 值校验的统一结果。 */
export type ValueCheck = { ok: true; value: unknown } | { ok: false; message: string }
type ListCheck = { ok: true; value: string[] } | { ok: false; message: string }

/**
 * 判断字符串是否是绝对目录路径（Windows 盘符 / UNC / POSIX）。
 */
function isAbsoluteDir(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\')
}

/**
 * 校验并归一化会话级目录白名单：去首尾空白、去重（大小写/分隔符不敏感）、必须为绝对路径。
 */
function normalizeAllowedDirs(raw: unknown): ListCheck {
  if (!Array.isArray(raw)) return { ok: false, message: 'allowedDirs 必须是目录数组' }
  if (raw.length > MAX_ALLOWED_DIRS) return { ok: false, message: `allowedDirs 最多 ${MAX_ALLOWED_DIRS} 个目录` }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, message: 'allowedDirs 的每一项必须是路径字符串' }
    const trimmed = item.trim()
    if (trimmed === '' || trimmed.length > 512) {
      return { ok: false, message: 'allowedDirs 的路径不能为空且不超过 512 个字符' }
    }
    if (/[\u0000-\u001f]/u.test(trimmed)) {
      return { ok: false, message: 'allowedDirs 的路径包含非法控制字符' }
    }
    if (!isAbsoluteDir(trimmed)) {
      return { ok: false, message: `allowedDirs 必须是绝对路径：${trimmed.slice(0, 80)}` }
    }
    const key = trimmed.replace(/[\\/]+$/u, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return { ok: true, value: out }
}

/**
 * 校验并归一化会话级服务白名单：小写服务 id 数组，去重。
 */
function normalizeAllowedServices(raw: unknown): ListCheck {
  if (!Array.isArray(raw)) return { ok: false, message: 'allowedServices 必须是服务 id 数组' }
  if (raw.length > MAX_ALLOWED_SERVICES) return { ok: false, message: `allowedServices 最多 ${MAX_ALLOWED_SERVICES} 个服务` }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, message: 'allowedServices 的每一项必须是服务 id 字符串' }
    const id = item.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/u.test(id)) {
      return { ok: false, message: `allowedServices 的服务 id 非法：${id.slice(0, 80) || '（空）'}` }
    }
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return { ok: true, value: out }
}

/** 只读展示项（不可会话级覆盖）。 */
export interface ReadonlyField {
  key: string
  reason: 'restart'
  label: Bilingual
}

/**
 * 只读展示（不可会话级覆盖）：改了要重启 DSH 或影响挂载/IO 位置。
 * `reason: 'restart'` 会在弹层里显式标注「需重启」。
 */
export const READONLY_FIELDS: readonly ReadonlyField[] = Object.freeze([
  Object.freeze({ key: 'webpanel.routePrefix', reason: 'restart' as const, label: Object.freeze({ zh: '面板地址', en: 'Panel address' }) }),
  Object.freeze({ key: 'webpanel.enabled', reason: 'restart' as const, label: Object.freeze({ zh: 'Web 面板', en: 'Web panel' }) }),
  Object.freeze({ key: 'logDir', reason: 'restart' as const, label: Object.freeze({ zh: '审计日志目录', en: 'Audit log directory' }) }),
  Object.freeze({ key: 'stateFile', reason: 'restart' as const, label: Object.freeze({ zh: '插件状态文件', en: 'Plugin state file' }) }),
  Object.freeze({ key: 'ast.mode', reason: 'restart' as const, label: Object.freeze({ zh: 'AST 判定模式', en: 'AST mode' }) }),
])

/** 默认存储文件：`~/.dsh/storages/wjm-auto-review/session-settings.json`。 */
export function defaultSettingsFile(env: NodeJS.ProcessEnv = process.env): string {
  const custom = typeof env?.WJM_REVIEW_SESSION_SETTINGS_FILE === 'string' ? env.WJM_REVIEW_SESSION_SETTINGS_FILE.trim() : ''
  if (custom !== '') return custom
  return path.join(os.homedir(), '.dsh', 'storages', 'wjm-auto-review', 'session-settings.json')
}

/**
 * 从会话对象取稳定会话键。
 * 字符串入参按 trim 后返回；对象依次尝试 `id` / `sessionId` / `key`；取不到返回 undefined。
 */
export function sessionKeyFrom(session: unknown): string | undefined {
  if (typeof session === 'string') {
    const key = session.trim()
    return key === '' ? undefined : key
  }
  if (session === null || typeof session !== 'object') return undefined
  for (const field of ['id', 'sessionId', 'key', 'sessionID']) {
    const value = (session as Record<string, unknown>)[field]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/** 存储结构。 */
export interface SettingsStoreFile {
  version: number
  updatedAt: number
  sessions: Record<string, SessionOverride>
}

interface SettingsOptions {
  file?: string
  env?: NodeJS.ProcessEnv
}

/** 空存储骨架。 */
function emptySettings(): SettingsStoreFile {
  return { version: SETTINGS_VERSION, updatedAt: 0, sessions: {} }
}

/**
 * 读取存储文件（容错：缺失/损坏/结构不对 → 空骨架）。
 */
export function readSettings(options: SettingsOptions = {}): SettingsStoreFile {
  const file = options.file ?? defaultSettingsFile(options.env)
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return emptySettings()
  }
  let parsed: { sessions?: unknown; updatedAt?: unknown } | null
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptySettings()
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return emptySettings()
  const sessions = parsed.sessions !== null && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)
    ? parsed.sessions as Record<string, unknown>
    : {}
  const clean: Record<string, SessionOverride> = {}
  for (const [key, value] of Object.entries(sessions)) {
    if (typeof key !== 'string' || key.trim() === '') continue
    const override = normalizeOverride(value)
    if (override !== undefined) clean[key] = override
  }
  return {
    version: SETTINGS_VERSION,
    updatedAt: Number.isFinite(parsed.updatedAt) ? Number(parsed.updatedAt) : 0,
    sessions: clean,
  }
}

/**
 * 归一化一条覆盖记录：只保留白名单内的合法键；一个合法键都没有 → undefined。
 */
export function normalizeOverride(value: unknown): SessionOverride | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: SessionOverride = {}
  for (const key of [...HOT_KEYS, ...RETIRED_HOT_KEYS]) {
    if (!Object.hasOwn(value, key)) continue
    const one = validateValue(key, (value as Record<string, unknown>)[key], { allowRetired: true })
    if (one.ok) out[key] = one.value
  }
  if (Object.keys(out).length === 0) return undefined
  if (Number.isFinite((value as Record<string, unknown>).updatedAt)) out.updatedAt = (value as Record<string, unknown>).updatedAt
  return out
}

/**
 * 校验单个热键的取值。
 */
export function validateValue(key: string, raw: unknown, { allowRetired = false }: { allowRetired?: boolean } = {}): ValueCheck {
  const spec: HotKeySpec | undefined = HOT_SCHEMA[key]
  if (spec === undefined) {
    if (allowRetired === true && RETIRED_HOT_KEYS.includes(key)) {
      if (key === 'reviewRetries') {
        return Number.isInteger(raw) ? { ok: true, value: raw } : { ok: false, message: `${key} 必须是整数` }
      }
      return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false, message: `${key} 必须是字符串` }
    }
    return { ok: false, message: `不允许会话级覆盖的键：${key}` }
  }
  if (spec.type === 'boolean') {
    if (typeof raw !== 'boolean') return { ok: false, message: `${key} 必须是布尔值` }
    return { ok: true, value: raw }
  }
  if (spec.type === 'enum') {
    if (typeof raw !== 'string' || !(spec.values as readonly string[]).includes(raw)) {
      return { ok: false, message: `${key} 只能是 ${spec.values.join(' / ')}` }
    }
    return { ok: true, value: raw }
  }
  if (spec.type === 'integer') {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || !(spec.values as readonly number[]).includes(raw)) {
      return { ok: false, message: `${key} 只能是 ${spec.values.join(' / ')}` }
    }
    return { ok: true, value: raw }
  }
  if (spec.type === 'paths') {
    const checked = normalizeAllowedDirs(raw)
    if (checked.ok === false) return { ok: false, message: `${key}：${checked.message}` }
    return { ok: true, value: checked.value }
  }
  if (spec.type === 'services') {
    const checked = normalizeAllowedServices(raw)
    if (checked.ok === false) return { ok: false, message: `${key}：${checked.message}` }
    return { ok: true, value: checked.value }
  }
  return { ok: false, message: `${key} 的校验器缺失` }
}

/** patch 校验的统一结果。 */
export type PatchCheck = { ok: true; value: Record<string, unknown> } | { ok: false; errors: Array<{ key: string; message: string }> }


/**
 * 校验一个 patch（对象里只能出现热键）。
 */
export function validatePatch(patch: unknown): PatchCheck {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, errors: [{ key: '', message: 'patch 必须是 JSON 对象' }] }
  }
  const errors: Array<{ key: string; message: string }> = []
  const value: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(patch)) {
    // 退役键（reviewFailure / reviewRetries）只允许读旧数据后清除，不接受新写入：
    // 它们现在按「默认模式 / 无人值守模式」在全局设置里分开配。
    if (RETIRED_HOT_KEYS.includes(key)) {
      errors.push({ key, message: `${key} 不再支持会话级覆盖，请在「全局设置」里按模式配置（v0.9.4 起）` })
      continue
    }
    const one = validateValue(key, raw)
    if (one.ok) value[key] = one.value
    else errors.push({ key, message: (one as { ok: false; message: string }).message })
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value }
}

/** 原子写：同目录 tmp → rename（Windows 上 rename 覆盖已存在文件可用）。 */
function writeSettings(settings: SettingsStoreFile, file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * 取某会话的覆盖记录（无 → undefined）。同步、无缓存。
 */
export function getOverride(sessionKey: string | undefined, options: SettingsOptions = {}): SessionOverride | undefined {
  if (typeof sessionKey !== 'string' || sessionKey.trim() === '') return undefined
  const settings = readSettings(options)
  const entry = settings.sessions[sessionKey.trim()]
  return entry === undefined ? undefined : { ...entry }
}

/** 沙箱档位 → 插件模式的推导映射（与 docs/reference/sandbox-alignment.md 的权限对齐口径一致）。 */
export const SANDBOX_MODE_TO_PLUGIN_MODE: Readonly<Record<SandboxMode, BadgeStateId>> = Object.freeze({
  'read-only': 'off',
  'workspace-write': 'default',
  'danger-full-access': 'unsupervised',
})

/** 沙箱档位的中文标签（状态/徽标文案用）。 */
export const SANDBOX_MODE_ZH: Readonly<Record<SandboxMode, string>> = Object.freeze({
  'read-only': '仅可查看',
  'workspace-write': '工作区内修改',
  'danger-full-access': '完全权限',
})

/**
 * 规范化沙箱档位：只认已知三档，其余（缺失/异常）一律 null，绝不猜测。
 */
export function normalizeSandboxMode(value: unknown): SandboxMode | null {
  const mode = String(value ?? '').trim().toLowerCase()
  return Object.hasOwn(SANDBOX_MODE_TO_PLUGIN_MODE, mode) ? (mode as SandboxMode) : null
}

/** 有效配置的形状（宿主 config 是动态对象，这里只描述本模块写入的字段）。 */
export interface EffectiveConfigShape {
  enabled?: boolean
  mode?: string
  modeSource?: 'session' | 'sandbox' | 'global'
  sandboxMode?: SandboxMode | null
  reviewFailure?: string
  reviewRetries?: number
  language?: string
  allowedDirsEnabled?: boolean
  allowedDirs?: string[]
  allowedServicesEnabled?: boolean
  allowedServices?: string[]
  modeFollowsSandbox?: boolean
  reviewProfiles?: Record<string, unknown>
  [key: string]: unknown
}

interface EffectiveOptions extends SettingsOptions {
  /** 传入（哪怕 null）即启用沙箱档位对齐；不传保持旧语义。 */
  sandboxMode?: unknown
}

/**
 * 合并出「本会话的有效配置」：只覆盖热键，其余键原样保留。
 * 优先级：会话显式覆盖 `mode` > `modeFollowsSandbox && 沙箱档位已知` 的推导值 > 全局 `config.mode`。
 * 未传 `options.sandboxMode` 时保持旧行为（没有覆盖时**原样返回入参对象**，同一引用）。
 * 传了 `options.sandboxMode`（哪怕是 null）时返回克隆并附 `modeSource`、`sandboxMode` 两个描述字段。
 */
export function effectiveConfig<T extends EffectiveConfigShape | null | undefined>(config: T, sessionKey: string | undefined, options: EffectiveOptions = {}): T {
  const override = getOverride(sessionKey, options)
  const tracksSandbox = Object.hasOwn(options, 'sandboxMode')
  if (!tracksSandbox && override === undefined) {
    // 无覆盖、也无档位信息：没有 reviewProfiles 时保持「原样返回入参对象」的旧语义；
    // 配了分模式策略则返回浅拷贝并套用，避免把解析结果写进宿主共享的 config。
    const profile = (config as EffectiveConfigShape | null)?.reviewProfiles
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) return config
    return applyModeProfile({ ...(config as EffectiveConfigShape) }) as T
  }
  const merged: EffectiveConfigShape = { ...(config as EffectiveConfigShape) }
  if (override !== undefined) {
    for (const key of HOT_KEYS) {
      if (override[key] !== undefined) merged[key] = override[key]
    }
  }
  if (tracksSandbox) {
    const sandboxMode = normalizeSandboxMode(options.sandboxMode)
    // v0.9.5：优先级「会话覆盖 mode > 跟随沙箱档位 > 全局 mode」。会话里主动选了
    // 「默认 / 无人值守」，就必须在本次会话内稳定生效，不能被沙箱档位推导盖掉。
    const followed = (config as EffectiveConfigShape | null)?.modeFollowsSandbox !== false && sandboxMode !== null
    const modeSource = override?.mode !== undefined ? 'session' : (followed ? 'sandbox' : 'global')
    if (modeSource === 'sandbox') merged.mode = SANDBOX_MODE_TO_PLUGIN_MODE[sandboxMode as SandboxMode]
    merged.modeSource = modeSource
    merged.sandboxMode = sandboxMode
  }
  // 按「生效后的模式」取该模式那一份失败处置/重试策略（未配 reviewProfiles 时为空操作）。
  applyModeProfile(merged)
  return merged as T
}

/** setOverride / clearOverride 的公共选项。 */
interface MutationOptions extends SettingsOptions {
  now?: () => number
}

/**
 * 写入（合并）某会话的覆盖记录。
 */
export function setOverride(sessionKey: string, patch: Record<string, unknown>, options: MutationOptions = {}): { ok: true; override: SessionOverride; settings: SettingsStoreFile } | { ok: false; errors: Array<{ key: string; message: string }> } {
  const key = sessionKeyFrom(sessionKey)
  if (key === undefined) return { ok: false, errors: [{ key: '', message: '缺少 sessionId' }] }
  const checked = validatePatch(patch)
  if (checked.ok === false) return { ok: false, errors: checked.errors }
  const file = options.file ?? defaultSettingsFile(options.env)
  const now = typeof options.now === 'function' ? options.now() : Date.now()
  const settings = readSettings({ file })
  const previous = settings.sessions[key] ?? {}
  const override = { ...previous, ...checked.value, updatedAt: now }
  settings.sessions[key] = override
  settings.updatedAt = now
  writeSettings(settings, file)
  return { ok: true, override: { ...override }, settings }
}

/**
 * 把「退役键」（reviewFailure / reviewRetries）从所有会话的覆盖里删掉。
 */
export function dropRetiredKeys(file: string): { sessions: number; removed: number } {
  const settings = readSettings({ file })
  let sessions = 0
  let removed = 0
  for (const [key, entry] of Object.entries(settings.sessions ?? {})) {
    if (entry === null || typeof entry !== 'object') continue
    let touched = false
    for (const retired of RETIRED_HOT_KEYS) {
      if (Object.hasOwn(entry, retired)) {
        delete entry[retired]
        removed += 1
        touched = true
      }
    }
    if (touched === true) {
      sessions += 1
      if (Object.keys(entry).length === 0) delete settings.sessions[key]
    }
  }
  if (removed > 0) {
    settings.updatedAt = Date.now()
    writeSettings(settings, file)
  }
  return { sessions, removed }
}

/**
 * 清空某会话的覆盖（恢复继承全局）。
 */
export function clearOverride(sessionKey: string, options: MutationOptions & { dropRetired?: boolean } = {}): { ok: true; removed: boolean; retired?: { sessions: number; removed: number } | null; settings: SettingsStoreFile } | { ok: false; errors: Array<{ key: string; message: string }> } {
  const key = sessionKeyFrom(sessionKey)
  if (key === undefined) return { ok: false, errors: [{ key: '', message: '缺少 sessionId' }] }
  const file = options.file ?? defaultSettingsFile(options.env)
  const now = typeof options.now === 'function' ? options.now() : Date.now()
  const settings = readSettings({ file })
  const removed = Object.hasOwn(settings.sessions, key)
  // v0.9.4：维护动作「清除旧版遗留的会话级判定策略覆盖」——沙箱对齐推导出的
  // mode=follower 会写成字面 'default'，一旦进覆盖表就永久压住全局与档位跟随，
  // 用户改全局也没反应。这里把这些键从该会话的覆盖里删掉，只保留仍支持的键。
  let retired: { sessions: number; removed: number } | null = null
  if (removed) {
    delete settings.sessions[key]
    settings.updatedAt = now
    writeSettings(settings, file)
  }
  if (options.dropRetired === true) {
    retired = dropRetiredKeys(file)
    if (retired.removed > 0) settings.updatedAt = now
  }
  return { ok: true, removed, retired, settings }
}

/** 分模式策略里单模式的形状。 */
interface ModeProfileSpec {
  reviewFailure?: unknown
  reviewRetries?: unknown
}

/**
 * 按最终生效的 mode，从 `reviewProfiles.<mode>` 里取该模式的判定策略，
 * 覆盖到 config 上（v0.9.4「默认模式 / 无人值守模式 可分开配置」）。
 *
 * 优先级：reviewProfiles.<mode>.<key> > 顶层 <key>（旧口径）> 默认值。
 * 原地修改并返回 config；reviewProfiles 缺失/非法时保持原值。
 */
export function applyModeProfile<T extends EffectiveConfigShape | null | undefined>(config: T): T {
  if (config === null || typeof config !== 'object') return config
  const target = config as EffectiveConfigShape
  const mode = String(target.mode ?? '').trim().toLowerCase() === 'unsupervised' ? 'unsupervised' : 'default'
  const profiles = target.reviewProfiles
  const raw = profiles !== null && typeof profiles === 'object' && !Array.isArray(profiles) ? (profiles as Record<string, unknown>)[mode] : undefined
  const spec = (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined) as ModeProfileSpec | undefined
  if (spec === undefined) {
    if (target.reviewFailure === undefined) target.reviewFailure = mode === 'unsupervised' ? 'deny' : 'ask'
    if (target.reviewRetries === undefined) target.reviewRetries = 1
    return config
  }
  if (spec.reviewFailure === 'deny' || spec.reviewFailure === 'ask') target.reviewFailure = spec.reviewFailure
  else if (target.reviewFailure === undefined) target.reviewFailure = mode === 'unsupervised' ? 'deny' : 'ask'
  if (Number.isInteger(spec.reviewRetries) && (spec.reviewRetries as number) >= 0) target.reviewRetries = spec.reviewRetries as number
  else if (target.reviewRetries === undefined) target.reviewRetries = 1
  return config
}

/**
 * 由全局配置 + 覆盖推出三态徽标状态。
 * 优先级：会话覆盖 > 全局；`enabled === false` 一律「关闭」。
 * `mode === 'off'`（如跟随 read-only 沙箱）也呈现为「关闭」，但 `enabled` 保持 true——off 是模式而非禁用。
 */
export function badgeState(config: EffectiveConfigShape | null | undefined, override: SessionOverride | undefined): { state: BadgeStateId; enabled: boolean; mode: BadgeStateId } {
  const enabled = (override?.enabled as boolean | undefined) ?? config?.enabled
  const raw = String(override?.mode ?? config?.mode ?? '').trim().toLowerCase()
  const mode: BadgeStateId = raw === 'unsupervised' ? 'unsupervised' : raw === 'off' ? 'off' : 'default'
  if (enabled !== true) return { state: 'off', enabled: false, mode }
  if (mode === 'off') return { state: 'off', enabled: true, mode }
  return { state: mode === 'unsupervised' ? 'unsupervised' : 'default', enabled: true, mode }
}
