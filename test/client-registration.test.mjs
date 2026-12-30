/**
 * test/client-registration.test.mjs —— 客户端 half 的**动态**装配检查（v0.9.5）
 *
 * client-bundle.test.mjs 只做静态断言（文件/字符串），这条补上「真的跑一遍」：
 * 用 vm 造一个最小 window/document + __ModuleLoader__ + ctx（slots / 可选
 * pluginNavigation / get），断言 apply() 注册了会话徽标、两个 shell.overlay
 * 弹层（会话级设置、全局设置模态）、左侧栏入口，且：
 *   - 顶层 inject 只有 slots（任何可选服务缺失都不能让整个插件不挂载）；
 *   - 「全局设置」是插件自己的模态，不再经 pluginNavigation 跳插件详情页；
 *   - 设置与插件介绍面板分开：不注册 plugins.bundle.config；
 *   - 会话弹层只剩「本会话审查 / 审查语言」，模式与失败处置由顶部三态按钮取代。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'dist', 'client', 'client.js'), 'utf8')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

/** 最小 React 桩：只记录 createElement 调用，不渲染、不跑 effect。 */
function fakeReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: () => ({ current: null }),
    useCallback: (fn) => fn,
    useEffect: () => {},
  }
}

/** 装载 bundle（vm 上下文里带最小 window/document），返回 { loaded, document, styleNodes } */
function loadBundle() {
  const loaded = []
  const styleNodes = []
  const document = {
    getElementById: (id) => styleNodes.find((node) => node.id === id) ?? null,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
    head: { appendChild: (node) => styleNodes.push(node) },
  }
  const window = {
    __ModuleLoader__: { load: (definition) => loaded.push(definition) },
    __WJM_REVIEW_PREFIX__: '/wjm-review',
    location: { origin: 'http://127.0.0.1:1' },
    localStorage: { getItem: () => null },
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1440,
  }
  const context = vm.createContext({
    window,
    document,
    console,
    URL,
    fetch: async () => { throw new Error('no network in this test') },
  })
  vm.runInContext(source, context, { filename: 'client.js' })
  return { loaded, document, styleNodes }
}

/**
 * 最小 ctx：`slots.inject` 记录席位名并立即装配（等价于生产里 slot 声明就绪）；
 * `get('pluginNavigation')` 由 withNavigation 控制（v0.9.5 起插件不再需要它）。
 */
function makeContext({ withNavigation = true } = {}) {
  const registered = []
  const injectedSlots = []
  const opened = []

  const slots = {
    inject: (name, factory) => {
      injectedSlots.push(name)
      return factory()
    },
    register: (definition, component) => {
      registered.push({ definition, component })
      return () => {}
    },
  }

  const services = {
    pluginNavigation: withNavigation ? { openBundle: (name) => opened.push(name) } : undefined,
  }

  const ctx = {
    effect: (factory) => factory(),
    get: (name) => services[name],
    slots,
    inject: (_deps, _callback) => {},
  }
  return { ctx, registered, injectedSlots, opened }
}

/** 装载 + 装配一次，返回所有登记结果。 */
function applyBundle(options) {
  const { loaded, styleNodes } = loadBundle()
  assert.equal(loaded.length, 1, '必须恰好装载一个模块')
  const definition = loaded[0]
  assert.equal(definition.id, pkg.name, 'bundle id 必须等于包名（registry 按包名找 client.js）')
  assert.equal(typeof definition.factory, 'function')

  const module = definition.factory((name) => {
    assert.equal(name, 'react')
    return fakeReact()
  })
  const harness = makeContext(options)
  module.apply(harness.ctx)
  return { module, styleNodes, ...harness }
}

test('inject：只硬依赖 slots（任何可选服务缺失都不该让整个插件不挂载）', () => {
  const { module, injectedSlots } = applyBundle()
  assert.deepEqual([...module.inject], ['slots'])
  assert.deepEqual(injectedSlots, [
    'conversation.session.header.actions',
    'shell.overlay',
    'shell.overlay',
    'sidebar.panellist',
    'main',
    'plugins.detail.badge',
    'plugins.detail.actions',
    'plugins.detail.section',
  ])
})

test('apply：注册徽标 + 会话弹层 + 全局设置模态 + 侧栏图标与主面板，并注入样式', () => {
  const { registered, styleNodes } = applyBundle()
  const byName = (name, id) => registered.find((item) =>
    item.definition.name === name && (id === undefined || item.definition.id === id))

  const badge = byName('conversation.session.header.actions')
  assert.ok(badge !== undefined, '必须注册会话顶部徽标')
  assert.equal(badge.definition.order, 40)

  const sessionOverlay = byName('shell.overlay', 'wjm-review-session-settings')
  assert.ok(sessionOverlay !== undefined, '会话弹层必须注册到 frame 级 shell.overlay（否则被状态栏裁剪 = 点击没反应）')
  assert.equal(sessionOverlay.definition.order, 60)

  const settingsModal = byName('shell.overlay', 'wjm-review-settings-modal')
  assert.ok(settingsModal !== undefined, '全局设置必须是插件自己的模态，而不是跳插件详情页')
  assert.equal(settingsModal.definition.order, 61)

  const sidebar = byName('sidebar.panellist', 'wjm-review')
  assert.ok(sidebar !== undefined, '左侧栏左上可滚动区必须有「自动审核」入口')
  assert.equal(sidebar.definition.id, 'wjm-review', '侧栏图标 id 必须与主面板 key 一致，壳靠它 selectPanel')
  assert.equal(sidebar.definition.order, 40)
  assert.equal(sidebar.component.name, 'AutoReviewPanelIcon')

  const main = byName('main')
  assert.ok(main !== undefined, '必须注册 main 主面板：点侧栏图标进这一个页面')
  assert.equal(main.definition.key, 'wjm-review')
  assert.equal(main.component.name, 'AutoReviewPage')

  const settings = byName('plugins.bundle.config')
  assert.equal(settings, undefined, '设置与插件介绍面板必须分开：不再注册 plugins.bundle.config')

  assert.equal(styleNodes.length, 1, '样式必须挂到 document.head')
  const css = styleNodes[0].textContent
  for (const cls of ['.wjm-panel', '.wjm-review-scrim', '.wjm-profile-card', '.wjm-main-page']) {
    assert.ok(css.includes(cls), `样式里必须有 ${cls}`)
  }
})

test('会话弹层：三态按钮可切换本会话模式，热生效控件整块移除', () => {
  const panel = source.slice(
    source.indexOf('function SessionSettingsPanel'),
    source.indexOf('function SessionSettingsOverlay'),
  )
  assert.ok(panel.includes('会话级审查设置'), '弹层标题必须保留')
  // t14：TS→esbuild 产物字符串字面量统一双引号，旧 JS 为单引号；两种形态都算合法。
  assert.match(panel, /label\(['"]模式['"], ?['"]Mode['"]/, '三态按钮（关闭/默认/无人值守）由这里提供')
  assert.ok(panel.includes('saveMode'), '三态按钮必须跳到会话级模式写入函数')
  assert.ok(panel.includes("onClick: () => void saveMode(item.id)"), '三态按钮点击必须调用模式保存')
  assert.equal(panel.includes('切换模式请在「全局设置」里改'), false, '三态按钮不再是只读回显')
  // v0.9.6 起热生效整块（本会话审查 / 审查语言 / 保存 / 恢复全局）由设置面板承担，弹层不再保留。
  assert.equal(panel.includes('可热生效'), false, '热生效分组必须移除')
  assert.equal(panel.includes('恢复全局'), false, '恢复全局按钮随整块移除')
  assert.equal(panel.includes('reviewFailure'), false, '失败处置按模式在全局配置里配，会话级不再出现')
  assert.equal(panel.includes('reviewRetries'), false, '重试次数按模式在全局配置里配，会话级不再出现')
  assert.equal(panel.includes('失败处置'), false)
  assert.match(panel, /label\(['"]高级设置（需重启 DSH 生效）['"]/, 'v0.9.11 起改叫「高级设置」并由弹层展示')
})

test('「全局设置」打开插件自己的模态：不再调用 pluginNavigation.openBundle', () => {
  const { registered, opened, styleNodes } = applyBundle()
  const badge = registered.find((item) => item.definition.name === 'conversation.session.header.actions')
  const props = badge.definition.inject('sess-1')
  assert.equal(props.sessionId, 'sess-1')
  assert.equal(typeof props.openSettings, 'function')
  props.openSettings()
  assert.deepEqual(opened, [], 'v0.9.5 起不得再跳插件详情页')
  assert.equal(styleNodes.length, 1, '打开模态不该影响样式注入')
})

test('宿主服务缺失时不崩：八个注册照常完成', () => {
  const { registered } = applyBundle({ withNavigation: false })
  const names = registered.map((item) => item.definition.name)
  assert.deepEqual(names, [
    'conversation.session.header.actions',
    'shell.overlay',
    'shell.overlay',
    'sidebar.panellist',
    'main',
    'plugins.detail.badge',
    'plugins.detail.actions',
    'plugins.detail.section',
  ])
  const badge = registered.find((item) => item.definition.name === 'conversation.session.header.actions')
  assert.doesNotThrow(() => badge.definition.inject('sess-1').openSettings())
})
