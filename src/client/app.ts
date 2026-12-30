/**
 * app.ts — 客户端插件装配（自 `lib/client/client.js` 的 factory 返回值迁移）。
 *
 * 只有 `slots` 是硬依赖：徽标、会话弹层、全局设置模态与插件页区块都只靠 slot 注册，
 * 不再依赖 ui-plugin-manager（v0.9.5 起「全局设置」是插件自己的模态，左侧栏有入口）。
 * 宿主 layout 服务可选：有就跳主面板，没有退回模态。
 */

import { settingsStore, setGlobalSettingsOpener, requestGlobalSettings } from './ui/stores.js'
import { ReviewBadge } from './ui/badge.js'
import { SessionSettingsOverlay, SettingsOverlay } from './ui/session-panel.js'
import { AutoReviewPanelIcon, AutoReviewPage } from './ui/page.js'
import { UpdateBadge, UpdateAction, UpdateSection } from './ui/update.js'
import { label, navigatorLanguage } from './ui/prefix.js'
import { CSS, STYLE_ID } from './ui/styles.js'

/** 装配一次注入的样式（`document.head`），effect 卸载时移除。 */
function injectStyle(ctx: ClientContext): void {
  ctx.effect(() => {
    if (document.getElementById(STYLE_ID) === null) {
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }
    return () => {
      document.getElementById(STYLE_ID)?.remove()
    }
  })
}

/** 本插件用到的宿主客户端服务面（只声明实际用到的那一小截）。 */
export interface ClientContext {
  /** 注册一个可清理的副作用（返回的卸载函数由宿主在插件停用时调用）。 */
  effect: (factory: () => void | (() => void)) => void
  /** 取可选的宿主服务；不存在时返回 undefined。 */
  get?: (name: string) => unknown
  /** 席位声明与注册。 */
  slots: {
    /** 声明席位依赖，就绪后装配（这里等价于立即执行）。 */
    inject: (name: string, factory: () => unknown) => unknown
    /** 注册一个条目到席位。 */
    register: (definition: Record<string, unknown>, component: unknown) => () => void
  }
}

/** 插件导出：inject 只有 slots，apply 完成八个席位注册与样式注入。 */
export const clientPlugin = {
  // 只有 `slots` 是硬依赖：徽标、会话弹层、全局设置模态与插件页区块都只靠 slot 注册，
  // 不再依赖 ui-plugin-manager（v0.9.5 起「全局设置」是插件自己的模态，左侧栏底部有入口）。
  inject: ['slots'],
  apply(ctx: ClientContext) {
    // v0.9.11：会话弹层的「全局设置」不再开独立模态，改成跳到左侧栏「自动审核」主面板；
    // 宿主没有 layout 服务（旧版本/测试桩）时保留模态作为退路。
    const layout = typeof ctx.get === 'function' ? ctx.get('layout') as { selectPanel?: (key: string) => void } | undefined : undefined
    if (layout !== undefined && layout !== null && typeof layout.selectPanel === 'function') {
      setGlobalSettingsOpener(() => {
        try {
          layout.selectPanel('wjm-review')
        } catch {
          settingsStore.setOpen(true)
        }
      })
    }
    injectStyle(ctx)

    // session 作用域的 slot 把 sessionId 作为 `inject` 的第一个位置参数传入
    // （dsh-client-ui-renderer/src/client/scoped-slots.tsx 的 runInject），
    // 组件本身收不到 owner props（`renderSlot(..., {})`），所以必须走 inject。
    ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
      name: 'conversation.session.header.actions',
      id: 'wjm-review-badge',
      order: 40,
      inject: (sessionId) => ({ sessionId, openSettings: requestGlobalSettings }),
    }, ReviewBadge))

    // 弹层挂在 frame 级浮动层 `shell.overlay` 上：它在所有列之外、也不在任何
    // 滚动容器里，不会被会话顶部状态栏的 overflow/transform 裁剪。
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'wjm-review-session-settings',
      order: 60,
    }, SessionSettingsOverlay))

    // 全局设置模态也挂在 overlay 层：会话弹层里的按钮与左侧栏入口都能打开它。
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'wjm-review-settings-modal',
      order: 61,
    }, SettingsOverlay))

    // 侧栏入口（v0.9.11）：`sidebar.panellist` 是左上可滚动区（插件/自动化任务/记忆系统
    // 那组）的图标列表，id 必须与下面的 main 面板 key 一致；点击由壳调 layout.selectPanel。
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: 'wjm-review',
      order: 40,
      label: () => label('自动审核', 'Auto review', navigatorLanguage()),
    }, AutoReviewPanelIcon))

    // 主面板：与会话弹层的「全局设置」是同一份设置页（GlobalSettingsPanel）。
    ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: 'wjm-review',
      order: 40,
      label: () => label('自动审核', 'Auto review', navigatorLanguage()),
    }, AutoReviewPage))

    // 插件详情页扩展（v0.9.14）：标题旁标签、页头更新按钮、内容下方的版本说明。
    // 三条都在官方插件管理页声明，条目自己判断 subject 是否为本 bundle。
    ctx.slots.inject('plugins.detail.badge', () => ctx.slots.register({
      name: 'plugins.detail.badge',
      id: 'wjm-review-update-badge',
      order: 60,
    }, UpdateBadge))

    ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
      name: 'plugins.detail.actions',
      id: 'wjm-review-update-action',
      order: 60,
    }, UpdateAction))

    ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
      name: 'plugins.detail.section',
      id: 'wjm-review-update-section',
      order: 60,
    }, UpdateSection))
  },
}

export default clientPlugin
