/**
 * test/webpanel-server.test.mjs —— v0.8.2 面板开关 / 去 token 回归。
 *
 * 用户 2026-12-16 硬口径：
 *  - 只监听回环 + 手动开启 → 风险很小，**不要任何 token 鉴权**；
 *  - 页面刷新必须能用（连续两次无 token 请求都要 200），链接里不许出现 `?token=`；
 *  - `webpanel.enabled=false` 时不挂载 HTTP 服务，也不创建任何 token 文件；
 *  - `/auto-review panel on|off` 幂等切换运行时状态，help 必须列出 panel。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../dist/index.js'
import { DEFAULTS } from '../dist/config/index.js'
import { makeAgent, makeCtx, makeLlm, makeSession } from './_fake.mjs'
import { localDate, makeReq, makeRes, writeAuditDay } from './_webpanel.mjs'

const LEGACY_TOKEN_FILE = path.join(os.homedir(), '.dsh', 'wjm-review-panel.token')

/** 显式开启 trust 的配置骨架（其余走 DEFAULTS，日志/状态/账本全部落临时目录）。 */
function makeConfig(dir, overrides = {}) {
  const base = {
    ...structuredClone(DEFAULTS),
    stateFile: path.join(dir, 'state.json'),
    logDir: path.join(dir, 'logs'),
    webpanel: {
      ...structuredClone(DEFAULTS.webpanel),
      actionLog: path.join(dir, 'panel.jsonl'),
      ...(overrides.webpanel ?? {}),
    },
  }
  delete base.webpanel.tokenFile
  return { ...base, ...overrides, webpanel: { ...base.webpanel, ...(overrides.webpanel ?? {}) } }
}

/** 假宿主 webServer：只记录注册，提供固定的 host/port。 */
function makeWebServer({ host = '127.0.0.1', port = 1772 } = {}) {
  const registrations = []
  const disposed = []
  return {
    host,
    port,
    registrations,
    disposed,
    register(entry) {
      registrations.push(entry)
      return () => disposed.push(entry.path)
    },
  }
}

/** 把面板路由当真实 HTTP 处理：host 头 + 方法 + body。 */
async function request(entry, { url, method = 'GET', headers = {}, body, peer } = {}) {
  const req = makeReq({ url, method, headers, body })
  const res = makeRes()
  await entry.handler(req, res, peer)
  return res
}

function mount(dir, server, overrides = {}) {
  const session = makeSession({ config: { provider: 'test-provider', model: 'test-model' } })
  const ctx = makeCtx({ session, llm: makeLlm([]), services: { webServer: server } })
  const config = makeConfig(dir, overrides)
  apply(ctx, config)
  const command = ctx.commands.find('auto-review')
  assert.ok(command !== undefined, '必须注册 /auto-review 命令')
  return { ctx, config, command, agent: makeAgent(session) }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-panel-server-'))
}

test('enabled=false：不注册路由、不创建 token 文件，panel 提示持久化开关', async () => {
  const dir = tmpDir()
  const server = makeWebServer()
  const before = fs.existsSync(LEGACY_TOKEN_FILE) ? fs.statSync(LEGACY_TOKEN_FILE).mtimeMs : undefined
  const { command, agent } = mount(dir, server, { webpanel: { enabled: false } })

  assert.equal(server.registrations.length, 0, 'enabled=false 不得注册面板路由')
  assert.equal(fs.existsSync(path.join(dir, 'panel.token')), false, '不得创建 token 文件')
  const after = fs.existsSync(LEGACY_TOKEN_FILE) ? fs.statSync(LEGACY_TOKEN_FILE).mtimeMs : undefined
  assert.equal(after, before, '不得读写/重建旧 token 文件')

  const info = await command.handler({ agent, rawInput: ' panel' })
  assert.equal(info.kind, 'error')
  assert.match(info.text, /webpanel\.enabled=false/u)

  const on = await command.handler({ agent, rawInput: ' panel on' })
  assert.equal(on.kind, 'error', '配置总开关关闭时运行时不能越过')
  assert.match(on.text, /webpanel\.enabled/u)
})

test('enabled=true：无 token 的 GET 页面/summary 连续两次都 200，刷新可用且地址不带 token', async () => {
  const dir = tmpDir()
  const date = localDate()
  writeAuditDay(path.join(dir, 'logs'), date, {
    'sess-1': [{ ts: new Date().toISOString(), sid: 'sess-1', tool: 'ops_bash', decision: 'allow', source: 'rules', args: 'git status', ms: 1 }],
  })
  const server = makeWebServer({ port: 1772 })
  const { command, agent } = mount(dir, server)
  const entry = server.registrations[0]
  assert.equal(entry.path, '/wjm-review')

  const page1 = await request(entry, { url: '/wjm-review/' })
  const page2 = await request(entry, { url: '/wjm-review/' })
  assert.equal(page1.status, 200, '首次无 token 访问必须 200')
  assert.equal(page2.status, 200, '刷新（第二次无 token 访问）必须 200')
  assert.match(String(page1.body), /<html/iu)
  assert.equal(/token=/u.test(String(page1.body)), false, '页面不得再拼 ?token=')

  const summary1 = await request(entry, { url: `/wjm-review/api/summary?date=${localDate()}` })
  const summary2 = await request(entry, { url: `/wjm-review/api/summary?date=${localDate()}` })
  assert.equal(summary1.status, 200, '无 token 的 /api/summary 必须 200')
  assert.equal(summary2.status, 200, '刷新后的 /api/summary 必须 200')

  const info = await command.handler({ agent, rawInput: ' panel' })
  assert.equal(info.kind, 'success')
  assert.match(info.text, /http:\/\/127\.0\.0\.1:1772\/wjm-review\//u)
  assert.equal(/token/iu.test(info.text), false, '访问地址不得带 token')

  assert.equal(fs.existsSync(path.join(dir, 'panel.token')), false, '面板不得再创建 token 文件')
})

test('安全边界只保留回环 Host + 写动作 Origin 校验（403 文案不含 token）', async () => {
  const dir = tmpDir()
  const date = localDate()
  writeAuditDay(path.join(dir, 'logs'), date, {
    'sess-1': [{ ts: new Date().toISOString(), sid: 'sess-1', tool: 'ops_bash', decision: 'allow', source: 'rules', args: 'git status', ms: 1 }],
  })
  const server = makeWebServer()
  mount(dir, server)
  const entry = server.registrations[0]

  const evilHost = await request(entry, { url: '/wjm-review/', headers: { host: 'evil.example.com' } })
  assert.equal(evilHost.status, 403)
  assert.equal(/token/iu.test(String(evilHost.body)), false)

  const evilOrigin = await request(entry, {
    url: '/wjm-review/api/action',
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example.com' },
    body: { action: 'mark-misjudge', date, sid: 'sess-1', i: 0 },
  })
  assert.equal(evilOrigin.status, 403, '跨源写动作必须拒绝')

  const loopbackOrigin = await request(entry, {
    url: '/wjm-review/api/action',
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:1772' },
    body: { action: 'mark-misjudge', date, sid: 'sess-1', i: 0 },
  })
  assert.equal(loopbackOrigin.status, 200, '同源写请求必须放行到业务层')
})

test('远程设备：DSH 已认证 Peer 的非回环 Host 可读写；无 Peer 时仍拒绝', async () => {
  const dir = tmpDir()
  const date = localDate()
  writeAuditDay(path.join(dir, 'logs'), date, {
    'sess-1': [{ ts: new Date().toISOString(), sid: 'sess-1', tool: 'ops_bash', decision: 'allow', source: 'rules', args: 'git status', ms: 1 }],
  })
  const server = makeWebServer({ host: '192.168.1.5', port: 1772 })
  mount(dir, server)
  const entry = server.registrations[0]

  const page = await request(entry, { url: '/wjm-review/', headers: { host: '192.168.1.5:1772' }, peer: {} })
  assert.equal(page.status, 200, '已登录 DSH 的远程设备应能打开面板')

  const withoutPeer = await request(entry, { url: '/wjm-review/', headers: { host: '192.168.1.5:1772' } })
  assert.equal(withoutPeer.status, 403, '未带 Peer 的非回环请求必须拒绝')

  const remotePost = await request(entry, {
    url: '/wjm-review/api/action',
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://192.168.1.5:1772', host: '192.168.1.5:1772' },
    body: { action: 'mark-misjudge', date, sid: 'sess-1', i: 0 },
    peer: {},
  })
  assert.equal(remotePost.status, 200, '已登录 DSH 的远程设备同源 POST 应放行到业务层')
})

test('panel on/off：幂等切换运行时状态，off 卸装路由、on 重新注册', async () => {
  const dir = tmpDir()
  const server = makeWebServer()
  const { command, agent } = mount(dir, server)
  assert.equal(server.registrations.length, 1)

  const off1 = await command.handler({ agent, rawInput: ' panel off' })
  assert.equal(off1.kind, 'success')
  assert.match(off1.text, /关闭/u)
  assert.equal(server.disposed.length, 1, 'off 必须卸装路由')

  const off2 = await command.handler({ agent, rawInput: ' panel off' })
  assert.equal(off2.kind, 'success')
  assert.match(off2.text, /本来就没运行/u)
  assert.equal(server.disposed.length, 1, '重复 off 不得重复卸装')

  const info = await command.handler({ agent, rawInput: ' panel' })
  assert.equal(info.kind, 'error')
  assert.match(info.text, /运行时关闭/u)

  const on1 = await command.handler({ agent, rawInput: ' panel on' })
  assert.equal(on1.kind, 'success')
  assert.equal(server.registrations.length, 2, 'on 必须重新注册')
  assert.equal(/token/iu.test(on1.text), false)

  const on2 = await command.handler({ agent, rawInput: ' panel on' })
  assert.equal(on2.kind, 'success')
  assert.match(on2.text, /本来就在运行/u)
  assert.equal(server.registrations.length, 2, '重复 on 必须幂等')

  const bad = await command.handler({ agent, rawInput: ' panel maybe' })
  assert.equal(bad.kind, 'error')
  assert.match(bad.text, /panel \[on\|off\]/u)
})

test('help 与 input.hint 都列出 panel（含 on|off），与真实解析一致', async () => {
  const dir = tmpDir()
  const server = makeWebServer()
  const { command, agent } = mount(dir, server)

  const help = await command.handler({ agent, rawInput: ' help' })
  assert.equal(help.kind, 'success')
  assert.match(help.text, /panel \[on\|off\]/u)
  assert.equal(/token/iu.test(help.text), false)
  assert.match(command.input.hint, /panel \[on\|off\]/u)
})

test('disposer：卸载实例后再次热重载不重复注册（幂等）', async () => {
  const dir = tmpDir()
  const server = makeWebServer()
  const session = makeSession({ config: { provider: 'test-provider', model: 'test-model' } })
  const ctx = makeCtx({ session, llm: makeLlm([]), services: { webServer: server } })
  const config = makeConfig(dir)
  apply(ctx, config)
  assert.equal(server.registrations.length, 1)
  // 同 ctx 再次 apply（热重载）会先 dispose 旧实例，再重新挂载一次，且不得叠加
  apply(ctx, config)
  assert.equal(server.registrations.length, 2)
  assert.equal(server.disposed.length, 1)
})
