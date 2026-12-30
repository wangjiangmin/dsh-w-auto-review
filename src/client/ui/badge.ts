/**
 * ui/badge.ts — 会话顶部三态徽标与只读项展示（自 `lib/client/client.js` 迁移）。
 *
 * 徽标席位：`conversation.session.header.actions`（list/session scope），与会话标题、
 * agent 预设标签同属会话顶部状态栏，order 40 排在静态信息之后。徽标只显示三态并
 * 负责打开弹层（弹层在 `shell.overlay` 席位上，见 ui/session-panel.ts）。
 */

import { h, useCallback, useEffect, useState } from './react.js'
import { PREFIX, label, stateMeta } from './prefix.js'
import { fetchState } from './api.js'
import { overlayStore, sessionStateStore, closeOverlay } from './stores.js'

/** 徽标图标：直接用宿主路由提供的原始彩色 PNG（透明背景），不做单色化。 */
export function BadgeIcon({ state, size = 18, className }: { state: string; size?: number; className?: string }) {
  const url = `${PREFIX}/api/plugin/icon/${state}`
  return h('img', {
    className,
    src: url,
    alt: '',
    draggable: false,
    style: {
      height: `${size}px`,
      width: 'auto',
      maxWidth: `${size * 2}px`,
      objectFit: 'contain',
      display: 'block',
      flex: '0 0 auto',
    },
  })
}

/** 只读项展示值：宿主已把面板地址拼成完整 URL、路径展开成绝对路径，这里原样显示。 */
export function readonlyValue(item: { key: string; value?: unknown }): string {
  return String(item.value)
}

/**
 * 只读项节点：面板地址渲染成可点开的链接（地址由宿主给出，桌面端也能落到真实服务），其余用 code。
 * @param item 宿主 READONLY 项
 * @param panelUrl `state.panelBaseUrl`
 */
export function readonlyNode(item: { key: string; value?: unknown }, panelUrl: string | null | undefined) {
  const value = readonlyValue(item)
  if (item.key === 'webpanel.routePrefix' && typeof panelUrl === 'string' && panelUrl !== '') {
    return h('a', {
      className: 'wjm-review-value wjm-review-link',
      href: panelUrl,
      target: '_blank',
      rel: 'noreferrer',
      title: value,
    }, value)
  }
  return h('code', { className: 'wjm-review-value', title: value }, value)
}

/** 会话顶部徽标：只显示三态 + 打开弹层（弹层在 shell.overlay 席位上）。 */
export function ReviewBadge({ sessionId }: { sessionId?: string | null }) {
  const stateKey = sessionId ?? null
  const [state, setState] = useState<any>(() => sessionStateStore.get(stateKey) ?? null)
  const [error, setError] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState(overlayStore.getSnapshot())

  const refresh = useCallback(async () => {
    try {
      const next = await fetchState(sessionId)
      sessionStateStore.set(stateKey, next)
      setState(next)
      setError(null)
      return next
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return null
    }
  }, [sessionId, stateKey])

  // 订阅共享快照：弹层里点了「默认 / 无人值守 / 关闭」后，徽标立即跟着变，
  // 不用等切走会话再切回来（v0.9.3 修复）。
  useEffect(() => {
    const off = sessionStateStore.subscribe((changedKey: string | null, value: any) => {
      if (changedKey === stateKey) setState(value)
    })
    return off
  }, [stateKey])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 弹层的开合在 store 里：徽标只负责显示 aria-expanded。
  useEffect(() => overlayStore.subscribe(() => setSnapshot(overlayStore.getSnapshot())), [])

  const language = state?.language ?? 'zh'
  const current = state?.badge?.state ?? 'default'
  const meta = stateMeta(current)
  const title = state === null
    ? label('审查状态不可用', 'Review status unavailable', language)
    : `${label(meta.zh, meta.en, language)} · ${label(meta.hintZh, meta.hintEn, language)}`
  const open = snapshot.open === true && snapshot.sessionId === (sessionId ?? null)
  const badgeClass = `wjm-review-badge wjm-review-badge-${error === null ? current : 'unknown'}`

  const toggle = () => {
    if (overlayStore.getSnapshot().open === true) closeOverlay()
    else overlayStore.setOpen({ open: true, sessionId: sessionId ?? null })
  }

  return h('span', { className: 'wjm-review-badge-wrap' },
    h('button', {
      type: 'button',
      className: badgeClass,
      title: `${title}${error === null ? '' : `：${error}`}`,
      'aria-haspopup': 'dialog',
      'aria-expanded': open ? 'true' : 'false',
      'aria-label': title,
      onClick: toggle,
    },
    h(BadgeIcon, { state: current, size: 20, className: 'wjm-review-badge-icon' }),
    h('span', { className: 'wjm-review-badge-text' }, label(meta.zh, meta.en, language)),
    ),
  )
}
