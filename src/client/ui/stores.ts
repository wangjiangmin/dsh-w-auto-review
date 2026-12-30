/**
 * ui/stores.ts — 三个模块级极简 store（自 `lib/client/client.js` 迁移，逐行等价）。
 *
 * 徽标与弹层是两个互相独立的 slot 席位（`conversation.session.header.actions` /
 * `shell.overlay`），只能靠模块级 store 通信；全局设置模态同理与侧栏入口共享一份。
 * 不引宿主状态库：客户端 inject 只有 `slots`，与是否安装 ui-plugin-manager 无关。
 */

/** 弹层快照：打开时带 sessionId，关闭时归零。 */
export interface OverlaySnapshot {
  open: boolean
  sessionId: string | null
}

/** 会话级弹层开关（overlay 席位订阅；徽标按钮 setOpen）。 */
export const overlayStore = (() => {
  let snapshot: OverlaySnapshot = { open: false, sessionId: null }
  const listeners = new Set<() => void>()
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot() {
      return snapshot
    },
    /** setOpen(true | false | { open, sessionId })。 */
    setOpen(value: boolean | { open?: boolean; sessionId?: string | null }) {
      const open = typeof value === 'boolean' ? value : value?.open === true
      const sessionId = open ? (typeof value === 'boolean' ? snapshot.sessionId : value?.sessionId ?? null) : null
      if (open === snapshot.open && sessionId === snapshot.sessionId) return
      snapshot = { open, sessionId }
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch (cause) {
          console.warn('[wjm-review] 弹层订阅者抛错：', cause)
        }
      }
    },
  }
})()

/** 关闭弹层（overlay 席位、Esc、遮罩、关闭按钮共用）。 */
export function closeOverlay() {
  overlayStore.setOpen(false)
}

/**
 * 会话状态总线（v0.9.3）——
 * 徽标与设置弹层各自持有 state：以前弹层保存成功后只更新自己那份，
 * 顶部徽标停在旧值，用户看到的就是「提示已保存，但模式和徽标没变，
 * 切到别的会话再切回来才对」（徽标重新挂载时才会重新 GET）。
 * 这里让两边共享同一份快照：任何一次 GET/POST 的返回值都写进总线，
 * 订阅者（徽标 + 弹层）立即同步。
 */
export const sessionStateStore = (() => {
  const values = new Map<string | null, any>()
  const listeners = new Set<(key: string | null, value: any) => void>()
  return {
    get(key: string | null) {
      return values.get(key)
    },
    /** 写入某会话的最新快照，并通知所有订阅者。 */
    set(key: string | null, value: any) {
      values.set(key, value)
      for (const listener of [...listeners]) {
        try {
          listener(key, value)
        } catch (cause) {
          console.warn('[wjm-review] 会话状态订阅者抛错：', cause)
        }
      }
    },
    /** 订阅者收到 (key, value)；返回退订函数。 */
    subscribe(listener: (key: string | null, value: any) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
})()

/**
 * 全局设置模态（v0.9.5）——
 * 不跳「插件」详情页：会话弹层的「全局设置」与左侧栏底部入口都直接开这个模态。
 */
export const settingsStore = (() => {
  let snapshot = { open: false }
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (cause) {
        console.warn('[wjm-review] 设置模态订阅者抛错：', cause)
      }
    }
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot() {
      return snapshot
    },
    /** 打开/关闭全局设置模态。 */
    setOpen(open: boolean) {
      const next = open === true
      if (next === snapshot.open) return
      snapshot = { open: next }
      emit()
    },
  }
})()

/**
 * 「打开全局设置」的可替换实现（旧实现里是 factory 闭包变量）：
 * 默认退回插件自己的模态；apply 里按 `ctx.get('layout')` 改写本实现
 * （桌面壳有原生面板路由时走壳的导航，而不是我们的 overlay）。
 */
let openSettingsImpl: () => void = () => settingsStore.setOpen(true)

/** apply 阶段按壳布局注入实现；未注入时保持插件自己的模态。 */
export function setGlobalSettingsOpener(fn: () => void) {
  openSettingsImpl = fn
}

/** 会话弹层「全局设置」按钮与侧栏入口共用此函数。 */
export function requestGlobalSettings() {
  openSettingsImpl()
}
