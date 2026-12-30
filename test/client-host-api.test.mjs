/**
 * test/client-host-api.test.mjs —— 客户端通道（v0.9.0）：状态读取 / 会话级写入 / 图标 / 回归
 *
 * 走真实 HTTP 适配层（createWebpanel.handleRequest + 假 req/res），断言：
 *  - GET  /api/plugin/state 返回三态徽标 + 热键表 + 只读清单（含 requiresRestart）
 *  - POST /api/plugin/session-settings 落盘并立刻反映到 state，且宿主 effectiveConfig 同文件读到
 *  - 非法取值 / 缺 sessionId / 未知路径 / 错误方法 / 无 content-type 全部按要求拒绝
 *  - 图标端点返回 PNG
 *  - **旧路由不回归**：既有 /api/summary 仍然 200
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createWebpanel } from '../dist/webpanel/server.js'
import { createAuditLog } from '../dist/audit/log.js'
import { createPanelStore } from '../dist/webpanel/store.js'
import { effectiveConfig } from '../dist/client/session-settings.js'
import { registerSandboxModeProvider } from '../dist/client/host-api.js'
import { createServiceManager } from '../dist/tools/services.js'
import { bodyJson, makeLogger, makeReq, makeRes, writeAuditDay, localDate } from './_webpanel.mjs'

/** 一个带全局配置的面板（全部落临时目录）。 */
const PATCH_SAMPLE = `# 测试用 profile 补丁
plugins:
  - id: w-auto-review
    name: dsh-w-auto-review
    base: "../workspace/dsh-w-auto-review"
    config:
      enabled: true
      language: zh
      mode: default
      reviewProfiles:
        default:
          reviewFailure: deny
          reviewRetries: 2
        unsupervised:
          reviewFailure: deny
          reviewRetries: 1
    disabled: false
`

function makePanel({ global = {}, webpanel = {}, sandboxMode = null, ctx, syncAllowedDirs, services } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-client-api-'))
  const settingsFile = path.join(root, 'storages', 'session-settings.json')
  process.env.WJM_REVIEW_SESSION_SETTINGS_FILE = settingsFile
  // 全局配置补丁 / 面板运行时开关也指向临时目录（不碰真实 profile）。
  const patchFile = path.join(root, 'cordis.patch.yml')
  fs.writeFileSync(patchFile, PATCH_SAMPLE, 'utf8')
  process.env.WJM_PROFILE_PATCH = patchFile
  const runtimeFile = path.join(root, 'panel-runtime.json')
  process.env.WJM_PANEL_RUNTIME_FILE = runtimeFile
  // 备份目录指到临时目录（沙箱里家目录不可写，且测试不该污染真实备份）。
  process.env.WJM_REVIEW_BACKUP_DIR = path.join(root, 'backups')
  const logger = makeLogger()
  const logDir = path.join(root, 'logs')
  writeAuditDay(logDir, localDate(), { 'sess-old': [{ ts: new Date().toISOString(), tool: 'bash', decision: 'allow', source: 'rules', args: 'git status', ms: 1 }] })
  const log = createAuditLog({ dir: logDir, logger, keepDays: 7, maxTotalBytes: 64 * 1024 * 1024 })
  const config = {
    enabled: true,
    mode: 'default',
    reviewFailure: 'ask',
    reviewRetries: 1,
    language: 'zh',
    aiDenyAction: 'deny',
    logDir,
    stateFile: path.join(root, 'state.json'),
    webpanel: {
      enabled: true,
      routePrefix: '/wjm-review',
      actionLog: path.join(root, 'panel.jsonl'),
      pageSize: 50,
      maxLimit: 200,
      exportMaxRows: 5000,
      contextPreviewChars: 4096,
      summaryDays: 30,
      trust: { enabled: false },
      ...webpanel,
    },
    ...global,
  }
  const store = createPanelStore({ config, logger })
  // 模式跟随沙箱（v0.9.2）：宿主挂载时会注册 provider；测试按需注册固定档位。
  if (sandboxMode !== null) registerSandboxModeProvider(config, () => sandboxMode)
  const panel = createWebpanel({ config, logger, log, store, ctx, syncAllowedDirs, services })
  const prefix = panel.prefix

  async function call(urlPath, init = {}) {
    const headers = { ...(init.headers ?? {}) }
    if (init.body !== undefined && headers['content-type'] === undefined) headers['content-type'] = 'application/json'
    const req = makeReq({ url: urlPath, method: init.method ?? 'GET', headers, body: init.body })
    const res = makeRes()
    await panel.handleRequest(req, res)
    return { res, json: bodyJson(res) }
  }

  return { root, settingsFile, patchFile, runtimeFile, prefix, panel, call }
}

test('GET /api/plugin/state：返回三态徽标、热键表与只读清单', async () => {
  const { call, prefix, root } = makePanel()
  try {
    const { res, json } = await call(`${prefix}/api/plugin/state?sessionId=sess-1`)
    assert.equal(res.status, 200)
    assert.equal(json.ok, true)
    const data = json.data
    assert.equal(data.badge.state, 'default')
    assert.equal(data.badge.icon, '/api/plugin/icon/default')
    assert.equal(data.sessionId, 'sess-1')
    assert.equal(data.inherited, true)
    assert.deepEqual(data.hot.map((item) => item.key), ['enabled', 'language', 'allowedDirsEnabled', 'allowedDirs', 'allowedServicesEnabled', 'allowedServices'])
    assert.equal(data.hot.find((item) => item.key === 'language').value, 'zh')
    assert.equal(data.effective.allowedDirsEnabled, true)
    assert.deepEqual(data.effective.allowedDirs, [])
    const routePrefix = data.readonly.find((item) => item.key === 'webpanel.routePrefix')
    assert.ok(routePrefix !== undefined && routePrefix.requiresRestart === true)
    // 桌面端页面 origin 是 dsh-app://app，拼不出能点的地址；宿主必须给完整 URL。
    assert.equal(routePrefix.value, `http://127.0.0.1:1772${prefix}/`)
    assert.equal(data.panelBaseUrl, `http://127.0.0.1:1772${prefix}/`)
    assert.equal(data.plugin.name, 'w-auto-review')
    assert.equal(data.effective.enabled, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('panelBaseUrl：优先宿主实际监听地址（桌面端 dsh-app:// 不泄漏到界面）', async () => {
  const ctx = { get: (name) => (name === 'webServer' ? { origin: 'http://127.0.0.1:5000' } : undefined) }
  const { call, prefix, root } = makePanel({ ctx })
  try {
    const { json } = await call(`${prefix}/api/plugin/state?sessionId=sess-1`)
    assert.equal(json.data.panelBaseUrl, `http://127.0.0.1:5000${prefix}/`)
    const item = json.data.readonly.find((entry) => entry.key === 'webpanel.routePrefix')
    assert.equal(item.value, `http://127.0.0.1:5000${prefix}/`)
    assert.equal(String(item.value).startsWith('dsh-app://'), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('POST session-settings：落盘、立即反映到 state，宿主 effectiveConfig 同文件读到', async () => {
  const { call, prefix, settingsFile, root } = makePanel()
  try {
    const posted = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 'sess-1', patch: { enabled: false, language: 'en' } },
    })
    assert.equal(posted.res.status, 200, posted.res.body)
    assert.equal(posted.json.data.badge.state, 'off')
    assert.equal(posted.json.data.inherited, false)
    assert.equal(posted.json.data.effective.language, 'en')

    // 再查一次（模拟刷新/其它标签页）
    const again = await call(`${prefix}/api/plugin/state?sessionId=sess-1`)
    assert.equal(again.json.data.badge.state, 'off')

    // 另一个会话不受影响
    const other = await call(`${prefix}/api/plugin/state?sessionId=sess-2`)
    assert.equal(other.json.data.badge.state, 'default')
    assert.equal(other.json.data.effective.language, 'zh')

    // 落盘结构
    const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    assert.equal(raw.sessions['sess-1'].enabled, false)
    assert.equal(raw.sessions['sess-1'].language, 'en')

    // 宿主热路径：同文件立刻生效（不重启）
    const global = { enabled: true, mode: 'default', reviewFailure: 'ask', reviewRetries: 1, language: 'zh' }
    assert.equal(effectiveConfig(global, 'sess-1', { file: settingsFile }).language, 'en')
    assert.equal(effectiveConfig(global, 'sess-1', { file: settingsFile }).enabled, false)
    assert.equal(effectiveConfig(global, 'sess-2', { file: settingsFile }).language, 'zh')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('会话级目录白名单（v0.9.22）：POST 保存目录并回调宿主同步沙箱可写根', async () => {
  const synced = []
  const { call, prefix, settingsFile, root } = makePanel({
    syncAllowedDirs: (sessionId) => {
      synced.push(sessionId)
    },
  })
  try {
    const posted = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 'sess-dirs', patch: { allowedDirsEnabled: true, allowedDirs: ['D:\\extra', 'D:\\extra\\'] } },
    })
    assert.equal(posted.res.status, 200, posted.res.body)
    assert.equal(posted.json.data.effective.allowedDirsEnabled, true)
    assert.deepEqual(posted.json.data.effective.allowedDirs, ['D:\\extra'], '重复目录应去重')
    assert.deepEqual(synced, ['sess-dirs'], '保存后应通知宿主同步沙箱可写根')

    const again = await call(`${prefix}/api/plugin/state?sessionId=sess-dirs`)
    assert.equal(again.json.data.effective.allowedDirsEnabled, true)
    assert.deepEqual(again.json.data.effective.allowedDirs, ['D:\\extra'])

    const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    assert.deepEqual(raw.sessions['sess-dirs'].allowedDirs, ['D:\\extra'])

    // 关闭开关但保留列表：列表仍落盘、随后 reset 清除并再次通知同步
    const off = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 'sess-dirs', patch: { allowedDirsEnabled: false } },
    })
    assert.equal(off.res.status, 200, off.res.body)
    assert.equal(off.json.data.effective.allowedDirsEnabled, false)
    assert.deepEqual(off.json.data.effective.allowedDirs, ['D:\\extra'])

    const reset = await call(`${prefix}/api/plugin/session-reset`, {
      method: 'POST',
      body: { sessionId: 'sess-dirs' },
    })
    assert.equal(reset.res.status, 200, reset.res.body)
    assert.deepEqual(synced, ['sess-dirs', 'sess-dirs', 'sess-dirs'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('会话级目录白名单（v0.9.22）：非法目录（相对路径）400 且不落盘', async () => {
  const { call, prefix, settingsFile, root } = makePanel()
  try {
    const bad = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 'sess-bad', patch: { allowedDirs: ['relative/dir'] } },
    })
    assert.equal(bad.res.status, 400, bad.res.body)
    assert.match(JSON.stringify(bad.json), /绝对路径/)
    assert.equal(fs.existsSync(settingsFile), false, '非法写入不得创建存储文件')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('三态切关闭：enabled=false 覆盖后徽标为 off，reset 后恢复继承', async () => {
  const { call, prefix, root } = makePanel()
  try {
    const off = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 'sess-off', patch: { enabled: false } },
    })
    assert.equal(off.res.status, 200, off.res.body)
    assert.equal(off.json.data.badge.state, 'off')

    const reset = await call(`${prefix}/api/plugin/session-reset`, {
      method: 'POST',
      body: { sessionId: 'sess-off' },
    })
    assert.equal(reset.res.status, 200, reset.res.body)
    assert.equal(reset.json.data.badge.state, 'default')
    assert.equal(reset.json.data.inherited, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('写入校验：越域值 / 未知键 / 缺 sessionId / 空 patch 全部 400 且不落盘', async () => {
  const { call, prefix, settingsFile, root } = makePanel()
  try {
    const badValue = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 's1', patch: { mode: 'god-mode' } },
    })
    assert.equal(badValue.res.status, 400)
    assert.equal(badValue.json.error.code, 'invalid_setting')

    const unknownKey = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 's1', patch: { routePrefix: '/evil' } },
    })
    assert.equal(unknownKey.res.status, 400)

    const noSession = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { patch: { mode: 'default' } },
    })
    assert.equal(noSession.res.status, 400)
    assert.match(noSession.json.error.message, /sessionId/u)

    const empty = await call(`${prefix}/api/plugin/session-settings`, { method: 'POST', body: { sessionId: 's1', patch: {} } })
    assert.equal(empty.res.status, 400)

    assert.equal(fs.existsSync(settingsFile), false, '全部被拒时不得创建存储文件')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('传输层约束：未知路径 404、PUT 405、POST 无 content-type 415', async () => {
  const { call, prefix, root } = makePanel()
  try {
    const unknown = await call(`${prefix}/api/plugin/nope`)
    assert.equal(unknown.res.status, 404)

    const put = await call(`${prefix}/api/plugin/state`, { method: 'PUT' })
    assert.equal(put.res.status, 405)

    const req = makeReq({
      url: `${prefix}/api/plugin/session-settings`,
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: { sessionId: 's1', patch: { mode: 'default' } },
    })
    const res = makeRes()
    await (await import('../dist/webpanel/server.js')).createWebpanel({
      config: { webpanel: { enabled: true, routePrefix: prefix, trust: { enabled: false } } },
      logger: makeLogger(),
    }).handleRequest(req, res)
    assert.equal(res.status, 415)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('图标端点返回 PNG；未知图标 404', async () => {
  const { call, prefix, root } = makePanel()
  try {
    for (const name of ['off', 'default', 'unsupervised']) {
      const { res } = await call(`${prefix}/api/plugin/icon/${name}`)
      assert.equal(res.status, 200, `${name} 图标缺失`)
      assert.equal(res.headers['content-type'], 'image/png')
      assert.ok(res.body.length > 1000, `${name} 图标内容过小`)
    }
    const missing = await call(`${prefix}/api/plugin/icon/../secret`)
    assert.notEqual(missing.res.status, 200)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('旧路由不回归：既有 /api/summary 仍 200，页面资源仍可取', async () => {
  const { call, prefix, root } = makePanel()
  try {
    const summary = await call(`${prefix}/api/summary`)
    assert.equal(summary.res.status, 200, summary.res.body)
    assert.equal(summary.json.ok, true)

    const page = await call(`${prefix}/`)
    assert.equal(page.res.status, 200)
    assert.match(String(page.res.body), /<html/u)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
    delete process.env.WJM_PROFILE_PATCH
    delete process.env.WJM_PANEL_RUNTIME_FILE
  }
})

test('GET /api/plugin/global：白名单项 + 只读项 + 由 Host 派生访问地址', async () => {
  const { call, prefix, root, patchFile } = makePanel()
  try {
    const { res, json } = await call(`${prefix}/api/plugin/global`)
    assert.equal(res.status, 200, res.body)
    assert.equal(json.ok, true)
    assert.equal(json.data.patchFile, patchFile)
    assert.equal(json.data.patchFound, true)
    assert.equal(json.data.webpanel.url, 'http://127.0.0.1:1772/wjm-review/')
    assert.equal(json.data.webpanel.configEnabled, true)
    assert.equal(json.data.webpanel.runtimeEnabled, true)
    assert.equal(json.data.hotReload.mode, 'recompose')
    assert.equal(json.data.items.find((item) => item.key === 'reviewProfiles.default.reviewRetries').value, 2)
    assert.equal(json.data.items.find((item) => item.key === 'reviewProfiles.unsupervised.reviewFailure').value, 'deny')
    assert.equal(json.data.items.some((item) => item.key === 'mode'), false, '顶层 mode 不再是可写项')
    assert.equal(json.data.global.profiles.length, 2)
    assert.equal(json.data.global.profiles[0].id, 'default')
    assert.equal(json.data.global.profiles[0].fields.reviewRetries, 2)
    assert.equal(json.data.global.profiles[1].id, 'unsupervised')
    assert.ok(json.data.readonly.some((item) => item.key === 'webpanel.routePrefix' && item.reason === 'restart'))
    assert.ok(json.data.items.some((item) => item.key === 'dangerousPatterns'), '规则清单现在是可编辑项')
    assert.ok(json.data.items.some((item) => item.key === 'development' && item.type === 'boolean'), '开发模式开关')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
    delete process.env.WJM_PROFILE_PATCH
    delete process.env.WJM_PANEL_RUNTIME_FILE
  }
})

test('POST /api/plugin/global：非法 400 不落盘，合法 200 写补丁 + 备份 + 返回值已生效视图', async () => {
  const { call, prefix, root, patchFile } = makePanel()
  const before = fs.readFileSync(patchFile, 'utf8')
  try {
    const bad = await call(`${prefix}/api/plugin/global`, { method: 'POST', body: { patch: { mode: 'autopilot' } } })
    assert.equal(bad.res.status, 400)
    assert.equal(bad.json.error.code, 'invalid_config')
    assert.equal(fs.readFileSync(patchFile, 'utf8'), before, '非法值不得落盘')

    const ok = await call(`${prefix}/api/plugin/global`, {
      method: 'POST',
      body: { patch: { 'reviewProfiles.unsupervised.reviewRetries': 3, 'reviewProfiles.default.reviewFailure': 'ask', reviewerTools: true } },
    })
    assert.equal(ok.res.status, 200, ok.res.body)
    assert.deepEqual(ok.json.data.changed.sort(), ['reviewProfiles.default.reviewFailure', 'reviewProfiles.unsupervised.reviewRetries', 'reviewerTools'].sort())
    assert.equal(ok.json.data.hotReloadPending, true)
    assert.ok(fs.existsSync(ok.json.data.backup))
    assert.equal(ok.json.data.items.find((item) => item.key === 'reviewProfiles.unsupervised.reviewRetries').value, 3)
    assert.equal(ok.json.data.global.profiles.find((item) => item.id === 'default').fields.reviewFailure, 'ask')
    const text = fs.readFileSync(patchFile, 'utf8')
    assert.ok(text.includes('reviewRetries: 3'))
    assert.ok(text.includes('reviewFailure: ask'))
    // 顶层两个旧键不再开放写入
    const retired = await call(`${prefix}/api/plugin/global`, { method: 'POST', body: { patch: { reviewRetries: 2 } } })
    assert.equal(retired.res.status, 400)
    assert.match(JSON.stringify(retired.json), /unknown_key/u)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
    delete process.env.WJM_PROFILE_PATCH
    delete process.env.WJM_PANEL_RUNTIME_FILE
  }
})

test('webpanel 运行时开关：停用后页面/业务 API 503，但 /api/plugin/* 仍可写完再开启', async () => {
  const { call, prefix, root } = makePanel()
  try {
    const off = await call(`${prefix}/api/plugin/webpanel`, { method: 'POST', body: { enabled: false } })
    assert.equal(off.res.status, 200, off.res.body)
    assert.equal(off.json.data.webpanel.runtimeEnabled, false)

    const page = await call(`${prefix}/`)
    assert.equal(page.res.status, 503)
    const summary = await call(`${prefix}/api/summary`)
    assert.equal(summary.res.status, 503)
    assert.equal(summary.json.error.code, 'panel_disabled')
    const state = await call(`${prefix}/api/plugin/state?sessionId=sess-1`)
    assert.equal(state.res.status, 200, '客户端通道必须永远可用（否则关了就再也打不开）')

    const on = await call(`${prefix}/api/plugin/webpanel`, { method: 'POST', body: { enabled: true } })
    assert.equal(on.json.data.webpanel.runtimeEnabled, true)
    assert.equal((await call(`${prefix}/`)).res.status, 200)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
    delete process.env.WJM_PROFILE_PATCH
    delete process.env.WJM_PANEL_RUNTIME_FILE
  }
})
test('GET /api/plugin/state：模式跟随沙箱档位（effective 带 modeSource/sandboxMode，徽标文案标明来源）', async () => {
  const { call, prefix, root } = makePanel({ sandboxMode: 'danger-full-access' })
  try {
    const { res, json } = await call(`${prefix}/api/plugin/state?sessionId=sess-sb`)
    assert.equal(res.status, 200)
    const data = json.data
    assert.equal(data.effective.mode, 'unsupervised')
    assert.equal(data.effective.modeSource, 'sandbox')
    assert.equal(data.effective.sandboxMode, 'danger-full-access')
    assert.equal(data.badge.state, 'unsupervised')
    assert.match(data.badge.label, /无人值守/)
    assert.match(data.badge.label, /跟随权限（完全权限）/)
    assert.equal(data.global.mode, 'default', 'global 段必须仍是全局原始值')

    // 会话级只覆盖 enabled/language：写 enabled 后 modeSource 仍来自沙箱档位。
    const posted = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 'sess-sb', patch: { enabled: false } },
    })
    assert.equal(posted.res.status, 200)
    assert.equal(posted.json.data.effective.enabled, false)
    assert.equal(posted.json.data.effective.modeSource, 'sandbox', '没有 mode 覆盖时模式跟随档位')
    assert.equal(posted.json.data.badge.state, 'off')
    assert.match(posted.json.data.badge.label, /审查已关闭/u)

    // v0.9.5：mode 回到会话级可调 —— 写 mode 200，且覆盖优先于档位。
    const modePosted = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 'sess-sb', patch: { mode: 'default' } },
    })
    assert.equal(modePosted.res.status, 200)
    assert.equal(modePosted.json.data.effective.mode, 'default')
    assert.equal(modePosted.json.data.effective.modeSource, 'session')

    // 失败处置/重试次数仍然只能全局按模式配置：写即 400。
    const rejected = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: { sessionId: 'sess-sb', patch: { reviewFailure: 'deny' } },
    })
    assert.equal(rejected.res.status, 400)
    assert.match(JSON.stringify(rejected.json), /不再支持会话级覆盖/u)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('GET /api/plugin/state：read-only 档位 → mode=off 但 enabled=true（off 是模式不是禁用）', async () => {
  const { call, prefix, root } = makePanel({ sandboxMode: 'read-only' })
  try {
    const { json } = await call(`${prefix}/api/plugin/state?sessionId=sess-ro`)
    const data = json.data
    assert.equal(data.effective.mode, 'off')
    assert.equal(data.effective.enabled, true)
    assert.equal(data.badge.state, 'off')
    assert.equal(data.badge.enabled, true)
    assert.match(data.badge.label, /审查已关闭 · 跟随权限（仅可查看）/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('GET /api/plugin/tools：回传环境工具清单与逐工具规则（v0.9.20）', async () => {
  const { call, prefix, root } = makePanel({
    global: { toolRules: { ops_bash: 'allow', 'mcp__demo__*': 'ai' } },
    ctx: {
      get: (name) => name === 'tools'
        ? {
          getAll: () => [
            { name: 'ops_bash', description: '执行命令' },
            { name: 'ops_write_file', description: '写文件' },
            { name: 'bash', description: '官方命令工具' },
          ],
        }
        : undefined,
      tools: {
        getAll: () => [],
      },
    },
  })
  try {
    const { res, json } = await call(`${prefix}/api/plugin/tools`)
    assert.equal(res.status, 200)
    const data = json.data
    assert.deepEqual(data.tools.map((tool) => tool.name), ['bash', 'ops_bash', 'ops_write_file'])
    assert.deepEqual(data.rules, { ops_bash: 'allow', 'mcp__demo__*': 'ai' })
    assert.equal(data.tools.find((tool) => tool.name === 'ops_bash').description, '执行命令')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('GET /api/plugin/tools：合并 agent 作用域内的插件工具（v0.9.31）', async () => {
  const agent = { id: 'sess-a' }
  const agentTools = [
    { name: 'ops_bash', description: '执行命令' },
    { name: 'ops_write_file', description: '写文件' },
  ]
  const { call, prefix, root } = makePanel({
    global: { toolRules: { ops_bash: 'allow' } },
    ctx: {
      get: (name) => {
        if (name === 'tools') {
          return {
            getAll: (scope) => (scope === agent
              ? agentTools
              : [{ name: 'bash', description: '官方命令工具' }]),
          }
        }
        if (name === 'agents') {
          return { list: () => [agent] }
        }
        return undefined
      },
      tools: { getAll: () => [] },
    },
  })
  try {
    const { res, json } = await call(`${prefix}/api/plugin/tools`)
    assert.equal(res.status, 200)
    const names = json.data.tools.map((tool) => tool.name)
    assert.ok(names.includes('bash'))
    assert.ok(names.includes('ops_bash'))
    assert.ok(names.includes('ops_write_file'))
    assert.equal(json.data.tools.find((tool) => tool.name === 'ops_bash').description, '执行命令')
    assert.equal(json.data.tools.find((tool) => tool.name === 'ops_bash').rule, 'allow')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})

test('后台服务 API：全局定义、会话白名单校验、启动记录与关闭（v0.9.28）', async () => {
  const serviceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-client-services-'))
  let alive = true
  const services = createServiceManager({
    file: path.join(serviceRoot, 'services.json'),
    logDir: path.join(serviceRoot, 'logs'),
    platform: 'linux',
    now: () => 1700000000000,
    randomId: () => 'u1',
    spawnFn: () => ({ pid: 9999, once() {}, unref() {} }),
    spawnSyncFn: () => {},
    killFn: () => { alive = false; return true },
    isAliveFn: () => alive,
  })
  const { call, prefix, root } = makePanel({ services })
  try {
    const initial = await call(`${prefix}/api/plugin/services?sessionId=sess-srv`)
    assert.equal(initial.res.status, 200)
    assert.equal(initial.json.data.available, true)
    assert.deepEqual(initial.json.data.definitions, [])
    assert.equal(initial.json.data.allowedServicesEnabled, false)

    const saved = await call(`${prefix}/api/plugin/services`, {
      method: 'POST',
      body: JSON.stringify({ action: 'save-definitions', definitions: [{ id: 'nginx', name: 'Nginx', command: 'nginx' }] }),
    })
    assert.equal(saved.res.status, 200)
    assert.equal(saved.json.data.definitions[0].id, 'nginx')

    // 会话开启白名单但未勾选 nginx → 禁止启动。
    const patch = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'sess-srv', patch: { allowedServicesEnabled: true, allowedServices: ['other'] } }),
    })
    assert.equal(patch.res.status, 200)
    const denied = await call(`${prefix}/api/plugin/services`, {
      method: 'POST',
      body: JSON.stringify({ action: 'start', service: 'nginx', sessionId: 'sess-srv' }),
    })
    assert.equal(denied.res.status, 403)
    assert.equal(denied.json.error.code, 'service_not_allowed')

    const patch2 = await call(`${prefix}/api/plugin/session-settings`, {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'sess-srv', patch: { allowedServicesEnabled: true, allowedServices: ['nginx'] } }),
    })
    assert.equal(patch2.res.status, 200)
    const started = await call(`${prefix}/api/plugin/services`, {
      method: 'POST',
      body: JSON.stringify({ action: 'start', service: 'nginx', sessionId: 'sess-srv' }),
    })
    assert.equal(started.res.status, 200)
    const record = started.json.data.records[0]
    assert.equal(record.status, 'running')
    assert.equal(record.sessionId, 'sess-srv')
    assert.match(record.uid, /^svc-/)

    const stopped = await call(`${prefix}/api/plugin/services`, {
      method: 'POST',
      body: JSON.stringify({ action: 'stop', uid: record.uid, sessionId: 'sess-srv' }),
    })
    assert.equal(stopped.res.status, 200)
    assert.equal(stopped.json.data.records[0].status, 'stopped')
  } finally {
    fs.rmSync(serviceRoot, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
    delete process.env.WJM_REVIEW_SESSION_SETTINGS_FILE
  }
})
