/**
 * test/client-state-sync.test.mjs —— 徽标与设置弹层的「共享状态」回归（v0.9.3）
 *
 * 用户报的现象：弹层里切到「无人值守」提示已保存，再点「默认」却看不到变化，
 * 切走会话再切回来又变成对的。
 * 根因：徽标与弹层各持一份 state，弹层保存成功后只更新自己那份；徽标只在挂载时
 * GET 一次，所以停在旧值（重新挂载 = 切会话往返时才刷新）。
 * 修复：模块级 `sessionStateStore` 总线，GET/POST 的返回值都写进去，两边订阅。
 *
 * 这里不引入 react-dom：
 *   1. 把 client.js 里的 store IIFE 抽出来在 vm 里跑，直接测 get/set/subscribe 语义；
 *   2. 用源码断言锁住「两处 useState 初值 + 两处订阅 + 四处写入」的接线；
 *   3. 用 store 模拟「弹层保存 → 徽标订阅者收到新值」，即用户报的那个场景。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'dist', 'client', 'client.js'), 'utf8')

/** 抽出 `const sessionStateStore = (() => { … })()` 这一段，并在 vm 里求值。 */
function loadStore() {
  // t14：同一 store 在旧 JS 里是 `const … = (() => {`（缩进 4 层、结尾 `})()`），
  // 在 TS→esbuild 产物里是 `var … = /* @__PURE__ */ (() => {`（顶层缩进 0、结尾 `})();`）。
  // 声明关键字、PURE 注释与缩进都是构建形态差异，不是行为；这里两种都认，
  // 结束行按「首个 trim 后为 })() / })(); 的行」定位，语义断言强度不变。
  const decl = /(?:const|let|var) sessionStateStore = (?:\/\* @__PURE__ \*\/ )?\(\(\) => \{/u.exec(source)
  assert.notEqual(decl, null, 'client.js 里必须有 sessionStateStore 定义')
  const start = decl.index
  const lines = source.slice(start).split('\n')
  const endLine = lines.findIndex((line, index) => index > 0 && /^\}\)\(\);?$/u.test(line.trim()))
  assert.notEqual(endLine, -1, 'sessionStateStore 定义必须以 `})()` 结束')
  const code = lines.slice(0, endLine + 1).join('\n')
  const context = vm.createContext({ console })
  return { store: vm.runInContext(`${code}\nsessionStateStore`, context), code }
}

test('sessionStateStore：set 通知订阅者 (key, value)，按 key 区分会话', () => {
  const { store } = loadStore()
  const seen = []
  const off = store.subscribe((key, value) => seen.push([key, value]))

  store.set('sess-a', { badge: { state: 'unsupervised' } })
  store.set('sess-b', { badge: { state: 'default' } })

  assert.deepEqual(seen, [
    ['sess-a', { badge: { state: 'unsupervised' } }],
    ['sess-b', { badge: { state: 'default' } }],
  ])
  assert.deepEqual(store.get('sess-a'), { badge: { state: 'unsupervised' } })
  assert.deepEqual(store.get('sess-b'), { badge: { state: 'default' } })
  assert.equal(store.get('never-seen'), undefined)

  off()
  store.set('sess-a', { badge: { state: 'off' } })
  assert.equal(seen.length, 2, '退订后不再收到通知')
  assert.deepEqual(store.get('sess-a'), { badge: { state: 'off' } }, '退订只影响通知，不影响快照')
})

test('sessionStateStore：单个订阅者抛错不能打断其它订阅者', () => {
  const { store } = loadStore()
  const seen = []
  store.subscribe(() => {
    throw new Error('boom')
  })
  store.subscribe((key) => seen.push(key))
  const warn = console.warn
  console.warn = () => {}
  try {
    store.set('sess-x', { badge: { state: 'default' } })
  } finally {
    console.warn = warn
  }
  assert.deepEqual(seen, ['sess-x'])
})

test('接线：徽标与弹层都从总线取初值、都订阅、刷新结果写回总线', () => {
  const initialisers = source.match(/useState\(\(\) => sessionStateStore\.get\(stateKey\) \?\? null\)/g) ?? []
  assert.equal(initialisers.length, 2, '徽标与弹层各一处「从总线取初值」')

  const subscriptions = source.match(/sessionStateStore\.subscribe\(/g) ?? []
  assert.equal(subscriptions.length, 2, '徽标与弹层各一处订阅')

  // 会话级弹层保留目录白名单写入口（其它热生效项在全局设置面板里），重置仍不在弹层下发。
  // t14：URL 字面量引号随构建形态变化，两个判定都用引号无关的正则——
  // 否则双引号产物会让下面的「不再下发重置」断言空过（假绿）。
  const writes = source.match(/sessionStateStore\.set\(stateKey, next\)/g) ?? []
  assert.ok(writes.length >= 2, `刷新结果要写回总线（实际 ${writes.length} 处）`)
  assert.equal(/postPatch\(\s*['"]\/api\/plugin\/session-settings['"]/u.test(source), true, '弹层可下发会话级目录白名单')
  assert.equal(/postPatch\(\s*['"]\/api\/plugin\/session-reset['"]/u.test(source), false, '弹层不再下发重置')
})

test('场景回归：弹层保存「默认」后，徽标订阅者立刻拿到新状态（不必切会话）', () => {
  const { store } = loadStore()
  // 徽标挂载：先 GET 到「无人值守」
  store.set('sess-1', { badge: { state: 'unsupervised', mode: 'unsupervised' } })
  let badgeState = store.get('sess-1').badge.state
  const off = store.subscribe((key, value) => {
    if (key === 'sess-1') badgeState = value.badge.state
  })
  assert.equal(badgeState, 'unsupervised', '挂载时显示当前值')

  // 弹层 POST /session-settings { mode: 'default' } 的响应直接写进总线
  store.set('sess-1', { badge: { state: 'default', mode: 'default' } })
  assert.equal(badgeState, 'default', '徽标必须立即跟着变（v0.9.3 修复点）')

  off()
})
