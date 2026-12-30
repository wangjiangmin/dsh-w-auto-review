/**
 * ui/session-panel.ts — 会话级设置弹层与两个 overlay 席位（自 `lib/client/client.js` 迁移）。
 *
 * 会话级设置弹层挂在 `shell.overlay`（frame 级浮动层）上，而不是渲染在徽标内部：
 * 会话顶部状态栏的祖先带 overflow / transform，`position: fixed` 弹层会被裁剪或
 * 落到错误的包含块（用户看到的就是「点击徽标没反应」）。
 */

import { h, useCallback, useEffect, useState } from './react.js'
import { STATES, label, stateMeta } from './prefix.js'
import { fetchState, getJson, postPatch } from './api.js'
import { closeOverlay, overlayStore, sessionStateStore, settingsStore, requestGlobalSettings } from './stores.js'
import { BadgeIcon, readonlyNode } from './badge.js'
import { GlobalSettingsPanel } from './global-settings.js'

/** 弹层卡片正文：会话级设置（三态、热键、只读项、恢复全局、全局设置直达）。 */
export function SessionSettingsPanel({ sessionId, onClose, openSettings }: {
  sessionId?: string | null
  onClose?: () => void
  openSettings?: () => void
}) {
  const stateKey = sessionId ?? null
  const [state, setState] = useState<any>(() => sessionStateStore.get(stateKey) ?? null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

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

  // 徽标 / 弹层共享同一份快照：任一处拿到新状态，另一处立即跟着变。
  useEffect(() => {
    const off = sessionStateStore.subscribe((changedKey: string | null, value: any) => {
      if (changedKey === stateKey) setState(value)
    })
    return off
  }, [stateKey])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Esc 关闭：模态挂在 frame 级 overlay 上，键盘监听挂在 window 即可。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose?.()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose])

  const close = () => onClose?.()

  const language = state?.language ?? 'zh'
  const current = state?.badge?.state ?? 'default'
  const allowedEnabled = state?.effective?.allowedDirsEnabled !== false
  const allowedDirs: string[] = Array.isArray(state?.effective?.allowedDirs) ? state.effective.allowedDirs : []
  const [dirDraft, setDirDraft] = useState('')
  const [dirBusy, setDirBusy] = useState(false)
  const [modeBusy, setModeBusy] = useState(false)
  const [servicesData, setServicesData] = useState<any>(null)
  const [servicesError, setServicesError] = useState<string | null>(null)
  const [serviceBusy, setServiceBusy] = useState(false)

  const loadServices = useCallback(async () => {
    try {
      const data = await getJson(`/api/plugin/services?sessionId=${encodeURIComponent(sessionId ?? '')}`)
      setServicesData(data)
      setServicesError(null)
    } catch (cause) {
      setServicesError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [sessionId])

  useEffect(() => {
    void loadServices()
  }, [loadServices])

  /**
   * 切换本会话审查模式：写入会话级覆盖，优先级高于沙箱档位推导与全局默认。
   * off 对应 `{ enabled: false }`（mode 仍保留，重新开启时不会丢）；另两态写 mode 并确保 enabled。
   */
  const saveMode = async (nextState: string) => {
    if (modeBusy || current === nextState) return
    setModeBusy(true)
    try {
      const patch = nextState === 'off'
        ? { enabled: false }
        : { enabled: true, mode: nextState }
      const data = await postPatch('/api/plugin/session-settings', { sessionId, patch })
      sessionStateStore.set(stateKey, data)
      setState(data)
      const meta = stateMeta(nextState)
      setNotice({
        kind: 'ok',
        text: label(`已切换到「${meta.zh}」（本会话）`, `Switched to ${meta.en} (this session)`, language),
      })
    } catch (cause) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setModeBusy(false)
    }
  }

  /** 保存目录白名单（整表提交）：成功后写入状态总线，徽标与弹层同步。 */
  const saveDirs = async (nextEnabled: boolean, nextDirs: string[]) => {
    setDirBusy(true)
    try {
      const data = await postPatch('/api/plugin/session-settings', {
        sessionId,
        patch: { allowedDirsEnabled: nextEnabled, allowedDirs: nextDirs },
      })
      sessionStateStore.set(stateKey, data)
      setState(data)
      setNotice({ kind: 'ok', text: label('目录白名单已保存', 'Directory whitelist saved', language) })
      return true
    } catch (cause) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
      return false
    } finally {
      setDirBusy(false)
    }
  }

  /** 保存本会话服务白名单（整表提交）。 */
  const saveServices = async (nextEnabled: boolean, nextAllowed: string[]) => {
    setServiceBusy(true)
    try {
      const data = await postPatch('/api/plugin/session-settings', {
        sessionId,
        patch: { allowedServicesEnabled: nextEnabled, allowedServices: nextAllowed },
      })
      sessionStateStore.set(stateKey, data)
      setState(data)
      setNotice({ kind: 'ok', text: label('本会话服务授权已保存', 'Session service access saved', language) })
      void loadServices()
      return true
    } catch (cause) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
      return false
    } finally {
      setServiceBusy(false)
    }
  }

  const stopService = async (uid: string) => {
    setServiceBusy(true)
    try {
      const data = await postPatch('/api/plugin/services', { action: 'stop', uid, sessionId })
      setServicesData(data)
      setNotice({ kind: 'ok', text: label(`服务 ${uid} 已关闭`, `Service ${uid} stopped`, language) })
    } catch (cause) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setServiceBusy(false)
    }
  }

  const addDir = () => {
    const draft = dirDraft.trim()
    if (draft === '') return
    if (allowedDirs.some((item) => item.trim().toLowerCase() === draft.toLowerCase())) {
      setNotice({ kind: 'error', text: label('该目录已在白名单中', 'Directory already listed', language) })
      return
    }
    void saveDirs(allowedEnabled, [...allowedDirs, draft]).then((ok) => {
      if (ok) setDirDraft('')
    })
  }

  const servicesEnabled = state?.effective?.allowedServicesEnabled === true
  const allowedServices: string[] = Array.isArray(state?.effective?.allowedServices) ? state.effective.allowedServices : []
  const serviceDefs = Array.isArray(servicesData?.definitions) ? servicesData.definitions : []
  const sessionRecords = (Array.isArray(servicesData?.records) ? servicesData.records : [])
    .filter((record: any) => record.sessionId === sessionId)


  // 全屏遮罩 + 居中卡片：卡片自身吃掉点击，只有点在遮罩空白处才关闭。
  return h('div', {
    className: 'wjm-review-scrim',
    onClick: (event: any) => {
      if (event.target === event.currentTarget) close()
    },
  },
    h('div', {
      className: 'wjm-review-popover',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': label('会话级审查设置', 'Session review settings', language),
      onClick: (event: any) => event.stopPropagation?.(),
    },
      h('div', { className: 'wjm-review-popover-head' },
        h('strong', null, label('会话级审查设置', 'Session review settings', language)),
        h('button', {
          type: 'button',
          className: 'wjm-review-popover-close',
          'aria-label': label('关闭', 'Close', language),
          title: label('关闭', 'Close', language),
          onClick: () => close(),
        }, '×'),
      ),
      state === null
        ? h('div', { className: 'wjm-review-error' }, error ?? label('读取状态失败', 'Failed to read status', language),
          h('button', { type: 'button', className: 'wjm-review-secondary', onClick: () => void refresh() },
            label('重试', 'Retry', language)),
        )
        : [
          h('div', { className: 'wjm-review-group', key: 'modes' },
            h('div', { className: 'wjm-review-group-title' }, label('模式', 'Mode', language)),
            h('div', { className: 'wjm-review-segmented', role: 'group' },
              STATES.map((item) => h('button', {
                key: item.id,
                type: 'button',
                'aria-pressed': current === item.id ? 'true' : 'false',
                disabled: modeBusy,
                className: `wjm-review-segment${current === item.id ? ' is-active' : ''}`,
                title: label(item.hintZh, item.hintEn, language),
                onClick: () => void saveMode(item.id),
              },
              h(BadgeIcon, { state: item.id, size: 16 }),
              h('span', null, label(item.zh, item.en, language)),
              )),
            ),
          ),
          h('div', { className: 'wjm-review-group', key: 'whitelist' },
            h('div', { className: 'wjm-review-group-title' },
              label('目录白名单', 'Directory whitelist', language)),
            h('div', { className: 'wjm-review-muted' },
              label('列入的目录在本会话内与工作区同权限（读写删除均按区内处理）。',
                'Listed directories share workspace permissions in this session.', language)),
            h('label', { className: 'wjm-dir-toggle' },
              h('input', {
                type: 'checkbox',
                checked: allowedEnabled,
                disabled: dirBusy,
                onChange: (event: any) => void saveDirs(event.target.checked, allowedDirs),
              }),
              h('span', null, label('启用目录白名单', 'Enable directory whitelist', language)),
            ),
            allowedDirs.length === 0
              ? null
              : h('ul', { className: 'wjm-dir-list' },
                allowedDirs.map((dir) => h('li', { key: dir, className: 'wjm-dir-item' },
                  h('code', { className: 'wjm-review-value', title: dir }, dir),
                  h('button', {
                    type: 'button',
                    className: 'wjm-dir-remove',
                    disabled: dirBusy,
                    title: label('移除该目录', 'Remove this directory', language),
                    'aria-label': label('移除该目录', 'Remove this directory', language),
                    onClick: () => void saveDirs(allowedEnabled, allowedDirs.filter((item) => item !== dir)),
                  }, '×')))),
            h('div', { className: 'wjm-dir-add' },
              h('input', {
                type: 'text',
                className: 'wjm-dir-input',
                value: dirDraft,
                disabled: dirBusy,
                placeholder: label('输入目录的绝对路径，回车添加', 'Absolute directory path, press Enter to add', language),
                onChange: (event: any) => setDirDraft(event.target.value),
                onKeyDown: (event: any) => {
                  if (event.key === 'Enter') {
                    event.preventDefault?.()
                    addDir()
                  }
                },
              }),
              h('button', {
                type: 'button',
                className: 'wjm-review-secondary',
                disabled: dirBusy || dirDraft.trim() === '',
                onClick: () => addDir(),
              }, label('添加', 'Add', language)),
            ),
          ),
          h('div', { className: 'wjm-review-group', key: 'services' },
            h('div', { className: 'wjm-review-group-title' },
              label('本会话服务授权', 'Session service access', language)),
            h('div', { className: 'wjm-review-muted' },
              label('服务定义在「全局设置 → 后台服务」维护；这里只决定本会话允许启动/关闭哪些服务。',
                'Service definitions live in Global settings → Services; here you choose which this session may start or stop.', language)),
            servicesError !== null
              ? h('div', { className: 'wjm-review-error' }, label(`服务状态读取失败：${servicesError}`, `Services unavailable: ${servicesError}`, language))
              : null,
            servicesData !== null && servicesData.available === false
              ? h('div', { className: 'wjm-review-muted' }, label('后台服务管理器不可用', 'Service manager unavailable', language))
              : null,
            h('label', { className: 'wjm-dir-toggle' },
              h('input', {
                type: 'checkbox',
                checked: servicesEnabled,
                disabled: serviceBusy,
                onChange: (event: any) => void saveServices(event.target.checked, allowedServices),
              }),
              h('span', null, label('启用本会话服务白名单', 'Enable session service allowlist', language)),
            ),
            serviceDefs.length === 0
              ? h('div', { className: 'wjm-review-muted' },
                label('全局设置里还没有定义服务', 'No services are defined in global settings yet', language))
              : h('ul', { className: 'wjm-dir-list' },
                serviceDefs.map((def: any) => h('li', { key: def.id, className: 'wjm-dir-item' },
                  h('label', { className: 'wjm-dir-toggle' },
                    h('input', {
                      type: 'checkbox',
                      checked: allowedServices.includes(def.id),
                      disabled: serviceBusy,
                      onChange: (event: any) => {
                        const next = event.target.checked
                          ? [...allowedServices, def.id]
                          : allowedServices.filter((item) => item !== def.id)
                        void saveServices(servicesEnabled, next)
                      },
                    }),
                    h('span', null, `${def.name ?? def.id} (${def.id})`),
                  ),
                  h('code', { className: 'wjm-review-value', title: def.command }, def.command),
                ))),
            sessionRecords.length === 0
              ? null
              : h('div', { className: 'wjm-services' },
                h('div', { className: 'wjm-review-muted' }, label('本会话启动的服务', 'Services started by this session', language)),
                h('ul', { className: 'wjm-dir-list' },
                  sessionRecords.map((record: any) => h('li', { key: record.uid, className: 'wjm-dir-item' },
                    h('span', { className: 'wjm-review-value' },
                      `${record.name ?? record.serviceId} · uid=${record.uid} · ${record.status}${record.pid ? ` · pid=${record.pid}` : ''}`),
                    record.status === 'running'
                      ? h('button', {
                          type: 'button',
                          className: 'wjm-review-secondary',
                          disabled: serviceBusy,
                          onClick: () => void stopService(record.uid),
                        }, label('关闭', 'Stop', language))
                      : null,
                  ))),
                ),
            ),
          h('div', { className: 'wjm-review-group', key: 'advanced' },
            h('div', { className: 'wjm-review-group-title' },
              label('高级设置（需重启 DSH 生效）', 'Advanced (needs a DSH restart)', language)),
            state.readonly.map((item: any) => h('div', { className: 'wjm-row wjm-row-block', key: item.key },
              h('span', { className: 'wjm-row-label', title: item.key }, item.label),
              readonlyNode(item, state.panelBaseUrl),
            )),
            h('div', { className: 'wjm-review-muted' },
              label('规则清单与路径在「自动审核」页的高级设置里编辑', 'Edit rule lists and paths in the Advanced section of the Auto review panel', language)),
          ),
          notice === null
            ? null
            : h('div', { className: notice.kind === 'ok' ? 'wjm-review-ok' : 'wjm-review-error' }, notice.text),
          h('div', { className: 'wjm-review-foot' },
            h('button', {
              type: 'button',
              className: 'wjm-review-secondary',
              onClick: () => {
                close()
                openSettings?.()
              },
            }, label('全局设置', 'Global settings', language)),
            h('span', { className: 'wjm-review-muted' },
              `${label('会话', 'session', language)} ${String(sessionId ?? '—')} · ${state.inherited !== true
                ? label('本会话覆盖', 'session override', language)
                : state.effective?.modeSource === 'sandbox'
                  ? label('跟随沙箱', 'follows sandbox', language)
                  : label('继承全局', 'inherits global', language)}`),
          ),
        ],
      ),
    )
}

/** `shell.overlay` 席位：订阅 store，打开时渲染会话级设置模态。 */
export function SessionSettingsOverlay() {
  const [snapshot, setSnapshot] = useState(overlayStore.getSnapshot())
  useEffect(() => overlayStore.subscribe(() => setSnapshot(overlayStore.getSnapshot())), [])
  if (snapshot.open !== true) return null
  return h(SessionSettingsPanel, {
    sessionId: snapshot.sessionId,
    onClose: closeOverlay,
    openSettings: requestGlobalSettings,
  })
}

/** `shell.overlay` 席位：全局设置模态（会话弹层按钮与左侧栏入口共用同一份）。 */
export function SettingsOverlay() {
  const [snapshot, setSnapshot] = useState(settingsStore.getSnapshot())
  useEffect(() => settingsStore.subscribe(() => setSnapshot(settingsStore.getSnapshot())), [])
  const open = snapshot.open === true
  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') settingsStore.setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])
  if (!open) return null
  return h('div', { className: 'wjm-review-scrim', onClick: () => settingsStore.setOpen(false) },
    h('div', {
      className: 'wjm-review-popover wjm-review-popover-wide',
      role: 'dialog',
      'aria-label': '自动审核',
      onClick: (event: any) => event.stopPropagation(),
    },
    h('div', { className: 'wjm-review-popover-head' },
      h('strong', null, '自动审核'),
      h('button', {
        type: 'button',
        className: 'wjm-review-popover-close',
        'aria-label': '关闭',
        onClick: () => settingsStore.setOpen(false),
      }, '×'),
    ),
    h(GlobalSettingsPanel),
    ),
  )
}
