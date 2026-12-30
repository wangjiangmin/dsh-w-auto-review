/**
 * ui/page.ts — 左侧栏入口图标与 `main` 主面板（自 `lib/client/client.js` 迁移）。
 *
 * `sidebar.panellist`（左上可滚动图标区）的 id 必须与 `main` 面板 key 一致
 * （'wjm-review'）：点击由壳调 `layout.selectPanel(key)` 跳进主面板。
 */

import { h } from './react.js'
import { GlobalSettingsPanel } from './global-settings.js'

/** 侧栏图标（`sidebar.panellist` 席位，v0.9.11）：标签由壳从注册元数据取，这里只画图标。 */
export function AutoReviewPanelIcon({ size }: { size?: number } = {}) {
  const edge = typeof size === 'number' && size > 0 ? size : 16
  return h('svg', {
    width: edge,
    height: edge,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { d: 'M8 1.8 13 3.6v4.1c0 3-2.1 5.4-5 6.5-2.9-1.1-5-3.5-5-6.5V3.6L8 1.8Z' }),
  h('path', { d: 'm5.8 7.9 1.6 1.6 3-3.1' }),
  )
}

/**
 * 主面板页面（`main` 席位，v0.9.11）：左侧栏「自动审核」点进来就是这一个设置页，
 * 与会话弹层的「全局设置」路由到同一份 GlobalSettingsPanel，不再有第二套面板。
 */
export function AutoReviewPage() {
  return h('div', { className: 'wjm-main-page' },
    h('div', { className: 'wjm-main-page-inner' }, h(GlobalSettingsPanel)),
  )
}
