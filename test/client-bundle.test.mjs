/**
 * test/client-bundle.test.mjs —— `dsh.client` 双面声明的结构闸门（v0.9.0）
 *
 * DSH 的 ClientModuleRegistry 在插件激活/条目重启时读 package.json：
 *   dsh.client.platform 必须是 'web'，exports["./client"] 必须指向存在的 bundle，
 *   并把 `/plugins/<包名>/client.js` 与 `window.__DSH_BOOT__` 行注册出去。
 * 这里按同一套规则断言，避免「测试全绿但浏览器加载 404/白屏」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('dsh.client：platform=web、inject 为字符串数组、immediately 为布尔', () => {
  const client = pkg.dsh?.client
  assert.ok(client !== undefined, 'package.json 缺少 dsh.client（客户端半个插件不会装载）')
  assert.equal(client.platform, 'web')
  assert.ok(Array.isArray(client.inject) && client.inject.length > 0)
  for (const name of client.inject) assert.equal(typeof name, 'string')
  assert.ok(client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'), '必须声明会话 UI 依赖')
  assert.equal(client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'), false,
    '设置与插件介绍面板已分开：不再注册 plugins.bundle.config，无需 ui-plugin-manager')
  assert.ok(client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'),
    '左侧栏「审核设置」入口注册到 sidebar.footer.action 席位，必须声明 ui-sidebar')
  assert.equal(typeof client.immediately, 'boolean')
})

test('exports["./client"] 指向存在的 bundle，且注册 id 与包名一致', () => {
  const rel = pkg.exports?.['./client']
  assert.equal(typeof rel, 'string', 'exports 缺少 "./client"（registry 会抛 exports no client bundle）')
  const bundlePath = path.join(root, rel)
  assert.ok(fs.existsSync(bundlePath), `${rel} 不存在`)
  const source = fs.readFileSync(bundlePath, 'utf8')
  // t14：断言只锁「行为/接线」，不锁引号形态——旧 lib JS 输出单引号，TS→esbuild 产物统一双引号，
  // 两种形态都算合法；quote() 对任意字符串字面量兼容单/双引号（含转义）。
  // 先转义除引号外的正则元字符，再把引号放宽为 ['\"]。
  const quote = (literal) => new RegExp(
    literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['"]/g, "['\"]"), 'u')
  assert.match(source, /window\.__ModuleLoader__\.load\(\{/u)
  assert.match(source, quote(`id: '${pkg.name}'`), `bundle id 必须等于包名 ${pkg.name}`)
  assert.ok(source.includes('conversation.session.header.actions'), '必须注册到会话顶部状态栏 slot')
  assert.match(source, /inject: \(sessionId\) => \(\{ sessionId, openSettings: requestGlobalSettings \}\)/u,
    'session 作用域 slot 组件收不到 owner props，必须用 inject(sessionId) 拿到会话 id')
  assert.equal(quote("ctx.slots.inject('plugins.bundle.config'").test(source), false,
    '设置与插件介绍面板必须分开：不再注册 plugins.bundle.config')
  assert.match(source, quote("ctx.slots.inject('sidebar.panellist'"), '左侧栏左上可滚动区必须有入口（v0.9.11 由底部挪上来）')
  assert.match(source, quote("ctx.slots.inject('main'"), '必须注册主面板，图标点击由壳 selectPanel 跳到它')
  assert.match(source, quote("key: 'wjm-review'"), '主面板 key 与侧栏图标 id 一致')
  assert.match(source, quote("ctx.get('layout')"), '打开设置要走 layout.selectPanel，没有 layout 才退回模态')
  assert.match(source, quote("id: 'wjm-review-settings-modal'"), '全局设置必须是插件自己的模态（shell.overlay 席位）')
  assert.equal(source.includes('openBundle('), false, 'v0.9.5 起不再跳插件详情页')
  assert.equal(source.includes('pluginNavigation'), false, '不再依赖 ui-plugin-manager 的导航服务')
})

test('bundle 只 require 运行时提供的模块（react），不打包依赖', () => {
  const source = fs.readFileSync(path.join(root, pkg.exports['./client']), 'utf8')
  const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/gu)].map((match) => match[1])
  assert.deepEqual([...new Set(requires)], ['react'])
  assert.equal(source.includes('import '), false, 'client half 必须是 CJS 工厂，不能用顶层 import')
})

test('bundle 语法合法，且不引用宿主私有路径', () => {
  const bundlePath = path.join(root, pkg.exports['./client'])
  const source = fs.readFileSync(bundlePath, 'utf8')
  // 在本进程内编译验证语法：DSH 沙箱禁止 spawn 子进程，`node --check` 走不通。
  new vm.Script(source, { filename: 'client.js' })
  assert.equal(/from ['"]\.\.?\//u.test(source), false, '不得引用相对源码路径')
  assert.equal(source.includes('file://'), false)
})

test('图标资源就位：三态 PNG 均存在且带 alpha（透明背景）', () => {
  for (const [state, file] of Object.entries({ off: 'wjm-off.png', default: 'wjm-default.png', unsupervised: 'wjm-unsupervised.png' })) {
    const iconPath = path.join(root, 'assets', 'icons', file)
    assert.ok(fs.existsSync(iconPath), `缺少 ${state} 图标 ${file}`)
    const bytes = fs.readFileSync(iconPath)
    assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG')
    // IHDR: width/height 在 16..24 字节；color type 在 25 字节（6 = RGBA）。
    assert.ok(bytes.readUInt32BE(16) >= 32 && bytes.readUInt32BE(20) >= 32, `${file} 尺寸过小`)
    assert.equal(bytes[25], 6, `${file} 必须是 RGBA（透明背景）`)
  }
})
