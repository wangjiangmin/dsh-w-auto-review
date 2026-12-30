/**
 * ui/prefix.ts — 浏览器半的路由前缀、i18n 与三态元数据（自 `lib/client/client.js` 迁移）。
 *
 * 前缀取法与旧实现一致（config.webpanel.routePrefix 默认 `/wjm-review`，改动需重启 DSH）：
 * 依次尝试 `window.__WJM_REVIEW_PREFIX__` → `localStorage['wjm-review.prefix']` → 默认值。
 * 本模块在 loader factory 执行期求值 `PREFIX`（与旧实现相同：整包装载一次、前缀固定）。
 */

/** 默认面板前缀（末尾不带斜杠）。 */
export const DEFAULT_PREFIX = '/wjm-review'

declare global {
  interface Window {
    /** 宿主注入的面板前缀（与旧实现同名同语义；优先级见 `resolvePrefix`）。 */
    __WJM_REVIEW_PREFIX__?: string
  }
}

/** localStorage 里的前缀覆盖键（调试用，与旧实现一致）。 */
export const PREFIX_STORAGE_KEY = 'wjm-review.prefix'

/** 解析面板前缀（末尾不带斜杠）。 */
export function resolvePrefix(): string {
  try {
    const injected = typeof window.__WJM_REVIEW_PREFIX__ === 'string' ? window.__WJM_REVIEW_PREFIX__ : ''
    const stored = window.localStorage?.getItem(PREFIX_STORAGE_KEY) ?? ''
    const value = (injected || stored || DEFAULT_PREFIX).trim()
    return value.replace(/\/+$/u, '') || DEFAULT_PREFIX
  } catch {
    return DEFAULT_PREFIX
  }
}

/** 全模块共享的前缀常量（与旧实现一致：装载时求值一次）。 */
export const PREFIX = resolvePrefix()

/** 审查三态元数据（state 常量在 UI 里以 i18n 字典兜底，避免依赖宿主语言服务）。 */
export interface StateMeta {
  /** 状态 id（off / default / unsupervised）。 */
  id: string
  /** 中文文案。 */
  zh: string
  /** 英文文案。 */
  en: string
  /** 中文提示。 */
  hintZh: string
  /** 英文提示。 */
  hintEn: string
}

/** 三态 → 徽标文案。 */
export const STATES: StateMeta[] = [
  {
    id: 'off',
    zh: '关闭',
    en: 'Off',
    hintZh: '本会话不审查任何工具调用',
    hintEn: 'No tool call in this session is reviewed',
  },
  {
    id: 'default',
    zh: '默认',
    en: 'Default',
    hintZh: '需要人工确认时交给人',
    hintEn: 'Ask a human when confirmation is needed',
  },
  {
    id: 'unsupervised',
    zh: '无人值守',
    en: 'Unattended',
    hintZh: '机器自行打回/脚本化/搁置，会话不中断',
    hintEn: 'Machine rejects, scriptifies or shelves; the session keeps running',
  },
]

/** 按 id 取三态元数据；未知 id 回落到「默认」（与旧实现一致，STATES[1]）。 */
export function stateMeta(id: string): StateMeta {
  return STATES.find((item) => item.id === id) ?? STATES[1]
}

/** 中英双语文案选择（宿主语言服务不可用时的兜底，与旧实现一致）。 */
export function label(zh: string, en: string, language?: string): string {
  return language === 'en' ? en : zh
}

/** 注册元数据（侧栏图标标签）没有状态可读，按浏览器语言给中英两种文案。 */
export function navigatorLanguage(): string {
  try {
    return String(window.navigator?.language ?? '').toLowerCase().startsWith('en') ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}
