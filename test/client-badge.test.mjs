/**
 * test/client-badge.test.mjs —— 徽标图标与弹层的「渲染级」检查（v0.9.x）
 *
 * 三个回归点：
 *   1. BadgeIcon 产出真正的 <img src=…/api/plugin/icon/<state>>（不再用 CSS mask
 *      把彩色 PNG 压成单色剪影）；
 *   2. 点徽标 → 模块级 store 打开 → shell.overlay 席位渲染出模态；
 *   3. 遮罩 / 卡片 / 关闭按钮的点击语义（遮罩关、卡片内不关、× 关）。
 *
 * 这里不引入 react-dom：用最小 React 桩直接调用组件函数，拿回 createElement 的
 * 普通对象树，逐层断言（组件本身只依赖 createElement，不依赖渲染器）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'dist', 'client', 'client.js'), 'utf8')

function fakeReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
  }
}

/** 装一次 bundle + apply，返回 { registered, styleNodes, ctx }。每次调用都是全新模块实例（store 互不干扰）。 */
function makeApp() {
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
    localStorage: { getItem: () => null },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const context = vm.createContext({
    window,
    document,
    console,
    URL,
    fetch: async () => { throw new Error('no network in this test') },
  })
  vm.runInContext(source, context, { filename: 'client.js' })
  assert.equal(loaded.length, 1)

  const module = loaded[0].factory(() => fakeReact())
  const registered = []
  const ctx = {
    effect: (factory) => factory(),
    slots: {
      inject: (name, factory) => factory(),
      register: (definition, component) => {
        registered.push({ definition, component })
        return () => {}
      },
    },
    get: () => undefined,
    inject: () => {},
  }
  module.apply(ctx)

  const find = (name) => {
    const hit = registered.find((item) => item.definition.name === name)
    assert.ok(hit !== undefined, `没有注册 ${name}`)
    return hit.component
  }
  return { registered, styleNodes, badge: find('conversation.session.header.actions'), overlay: find('shell.overlay') }
}

/** 渲染弹层：overlay 组件 → SessionSettingsPanel vnode → 面板函数调用 → { panel, scrim }。 */
function renderOverlay(overlay) {
  const panel = overlay({})
  assert.ok(panel !== null && panel !== undefined, 'store 打开时 overlay 必须渲染出模态')
  assert.equal(typeof panel.type, 'function', 'overlay 渲染的应是一个组件（会话级设置面板）')
  return { panel, scrim: panel.type(panel.props) }
}

test('BadgeIcon：产出 <img src=…/api/plugin/icon/<state>>，不是 CSS mask 的 span', () => {
  const { badge } = makeApp()
  const vnode = badge({ sessionId: 'sess-1' })
  assert.equal(vnode.props.className, 'wjm-review-badge-wrap')

  const button = vnode.children[0]
  assert.equal(button.type, 'button')
  const icon = button.children[0]
  assert.equal(typeof icon.type, 'function', '图标必须是 BadgeIcon 组件（不是内联 span 样式）')
  assert.equal(icon.props.size, 20, '徽标图标尺寸 20')

  for (const state of ['off', 'default', 'unsupervised']) {
    const img = icon.type({ ...icon.props, state })
    assert.equal(img.type, 'img', '必须渲染真正的 <img>')
    assert.equal(img.props.src, `/wjm-review/api/plugin/icon/${state}`)
    assert.equal(img.props.alt, '')
    assert.equal(img.props.draggable, false)
    assert.equal(img.props.style.height, '20px')
    assert.equal(img.props.style.objectFit, 'contain')
    assert.equal(Object.hasOwn(img.props, 'backgroundColor'), false, '不能再拿 currentColor 当遮罩色')
  }
})

test('样式：图标不再 mask 化，弹层是 shell.overlay 上的遮罩 + 居中卡片（非 fixed 弹窗）', () => {
  const { styleNodes } = makeApp()
  const css = styleNodes[0].textContent
  assert.equal(source.includes('maskImage'), false, 'bundle 里不该再有 maskImage')
  assert.equal(source.includes('WebkitMaskImage'), false)
  assert.match(css, /\.wjm-review-scrim \{[^}]*position: fixed/u, '遮罩自己铺满视口')
  assert.match(css, /\.wjm-review-scrim \{[^}]*pointer-events: auto/u, 'overlay 层是 click-through，遮罩必须自己接管指针')
  assert.match(css, /\.wjm-review-popover \{[^}]*max-width: 570px/u)
  assert.match(css, /\.wjm-review-popover \{[^}]*max-height: 80vh/u)
  assert.equal(/\.wjm-review-popover \{[^}]*position: fixed/u.test(css), false,
    '卡片不能再 fixed 定位（会被状态栏祖先的 overflow/transform 裁剪）')
  assert.equal(css.includes('.wjm-review-badge-default .wjm-review-badge-icon'), false,
    '彩色图标不该再被 color 着色规则覆盖')
})

test('点徽标 → store 打开 → overlay 渲染遮罩与卡片，且带会话 id', () => {
  const { badge, overlay } = makeApp()
  assert.equal(overlay({}), null, '未打开时 overlay 不渲染')

  const vnode = badge({ sessionId: 'sess-9' })
  const button = vnode.children[0]
  assert.equal(button.props['aria-expanded'], 'false')
  button.props.onClick()

  const { panel, scrim } = renderOverlay(overlay)
  assert.equal(scrim.props.className, 'wjm-review-scrim')
  const card = scrim.children[0]
  assert.equal(card.props.className, 'wjm-review-popover')
  assert.equal(card.props.role, 'dialog')
  assert.equal(card.props['aria-modal'], 'true')

  assert.equal(panel.props.sessionId, 'sess-9', '会话 id 必须由 store 带进弹层（overlay 席位没有 session 注入）')

  // 再渲染一次徽标：aria-expanded 反映 store 已开。
  assert.equal(badge({ sessionId: 'sess-9' }).children[0].props['aria-expanded'], 'true')
  // 别的会话不显示为"已展开"。
  assert.equal(badge({ sessionId: 'other' }).children[0].props['aria-expanded'], 'false')
})

test('关闭语义：遮罩空白处关闭、卡片内部点击不关闭、右上 × 关闭', () => {
  const { badge, overlay } = makeApp()
  badge({ sessionId: 's' }).children[0].props.onClick()
  let { scrim } = renderOverlay(overlay)
  let card = scrim.children[0]

  // 卡片内部点击：stopPropagation，不关。
  let stopped = false
  card.props.onClick({ stopPropagation: () => { stopped = true } })
  assert.equal(stopped, true)
  assert.notEqual(overlay({}), null, '卡片内部点击不能关弹层')

  // 点在遮罩空白处（target === currentTarget）：关闭。
  const blank = {}
  scrim.props.onClick({ target: blank, currentTarget: blank })
  assert.equal(overlay({}), null, '遮罩点击必须关闭')

  // 重新打开，点右上角 ×：关闭。
  badge({ sessionId: 's' }).children[0].props.onClick()
  scrim = renderOverlay(overlay).scrim
  card = scrim.children[0]
  const head = card.children[0]
  assert.equal(head.props.className, 'wjm-review-popover-head')
  const closeButton = head.children[1]
  assert.equal(closeButton.props.className, 'wjm-review-popover-close')
  closeButton.props.onClick()
  assert.equal(overlay({}), null, '× 必须关闭弹层')
})

test('再点一次徽标可收起弹层（toggle）', () => {
  const { badge, overlay } = makeApp()
  badge({ sessionId: 's' }).children[0].props.onClick()
  assert.notEqual(overlay({}), null)
  badge({ sessionId: 's' }).children[0].props.onClick()
  assert.equal(overlay({}), null)
})
