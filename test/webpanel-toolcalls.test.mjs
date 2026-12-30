/**
 * test/webpanel-toolcalls.test.mjs —— M5「显示工具调用」勾选与插件工具调用日志合并。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { createFixture } from './_webpanel.mjs'
import { createToolCallLog } from '../dist/webpanel/tool-calls.js'
import { buildEntriesPath, normalizeFilters, toRowVM } from '../dist/webpanel/page/model.js'

const DATE = '2026-12-15'
const SID = 's-alpha'

/** 本地时间（保证 localDateOf 落在 DATE 当天）。 */
function localTime(hour, minute, second, day = 15) {
  return new Date(2026, 11, day, hour, minute, second).getTime()
}

function auditEntries() {
  return {
    [SID]: [
      {
        ts: new Date(localTime(9, 0, 0)).toISOString(), sid: SID, scope: 'main', tool: 'bash',
        decision: 'allow', source: 'rules', args: 'echo one', argsSha: 'a'.repeat(16), ms: 2,
      },
      {
        ts: new Date(localTime(9, 0, 2)).toISOString(), sid: SID, scope: 'main', tool: 'wjm_delete',
        decision: 'allow', source: 'rules', args: '{"paths":["/tmp/a"]}', argsSha: 'b'.repeat(16), ms: 2,
      },
    ],
  }
}

function writeSession(sessionsDir, sid, events, { compress = true } = {}) {
  const dir = path.join(sessionsDir, 'ws-1', sid)
  fs.mkdirSync(dir, { recursive: true })
  const body = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
  if (compress) {
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(body, 'utf8')))
  } else {
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), body, 'utf8')
  }
}

function sessionEvents() {
  return [
    {
      type: 'tool/call', seq: 5, time: localTime(9, 0, 1),
      data: { turn: 1, step: 1, callId: 'call-del', name: 'wjm_delete', arguments: JSON.stringify({ paths: ['/tmp/a'] }) },
    },
    {
      type: 'tool/result', seq: 6, time: localTime(9, 0, 1) + 10,
      data: { message: { role: 'tool', source: { kind: 'tool', callId: 'call-del' }, toolCallId: 'call-del', content: [{ type: 'text', text: '已移入回收站' }], isError: false } },
    },
    {
      type: 'tool/call', seq: 7, time: localTime(9, 0, 4),
      data: { turn: 1, step: 2, callId: 'call-bash', name: 'bash', arguments: JSON.stringify({ command: 'ls' }) },
    },
    {
      type: 'tool/call', seq: 8, time: localTime(9, 0, 3),
      data: { turn: 1, step: 3, callId: 'call-svc', name: 'wjm_service', arguments: JSON.stringify({ service: 'web' }) },
    },
    {
      type: 'tool/result', seq: 9, time: localTime(9, 0, 3) + 10,
      data: { message: { role: 'tool', toolCallId: 'call-svc', content: [{ type: 'text', text: 'started' }], isError: false } },
    },
    {
      type: 'tool/call', seq: 10, time: localTime(9, 0, 5),
      data: { turn: 1, step: 4, callId: 'call-dir', name: 'wjm_request_dir', arguments: JSON.stringify({ path: '/outside' }) },
    },
    {
      type: 'tool/result', seq: 11, time: localTime(9, 0, 5) + 10,
      data: { message: { role: 'tool', toolCallId: 'call-dir', content: [{ type: 'text', text: '用户拒绝' }], isError: true } },
    },
    {
      type: 'tool/call', seq: 12, time: localTime(9, 0, 6, 14),
      data: { turn: 1, step: 5, callId: 'call-old', name: 'wjm_delete', arguments: JSON.stringify({ paths: ['/tmp/old'] }) },
    },
  ]
}

function setup() {
  const sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-sessions-'))
  writeSession(sessionsRoot, SID, sessionEvents())
  const fixture = createFixture({ date: DATE, bySession: auditEntries(), toolCallsDir: sessionsRoot })
  return { sessionsRoot, fixture }
}

test('默认不显示工具调用；勾选后按时间并入列表并带出结果', async () => {
  const { fixture } = setup()
  const plain = await fixture.call(`/wjm-review/api/entries?date=${DATE}`)
  assert.equal(plain.res.status, 200)
  assert.equal(plain.json.data.entries.length, 2)
  assert.equal(plain.json.data.entries.some((entry) => entry.kind === 'tool-call'), false)

  const merged = await fixture.call(`/wjm-review/api/entries?date=${DATE}&includeToolCalls=1`)
  assert.equal(merged.res.status, 200)
  const entries = merged.json.data.entries
  assert.equal(entries.length, 5)
  assert.deepEqual(entries.map((entry) => entry.kind === 'tool-call' ? `tc:${entry.seq}` : `audit:${entry.tool}`), [
    'tc:10', 'tc:8', 'audit:wjm_delete', 'tc:5', 'audit:bash',
  ])
  const del = entries.find((entry) => entry.kind === 'tool-call' && entry.seq === 5)
  assert.equal(del.source, 'tool-call')
  assert.equal(del.decision, undefined)
  assert.equal(del.i, -6)
  assert.equal(del.result, '已移入回收站')
  assert.match(del.args, /\/tmp\/a/u)
  assert.match(del.params, /"paths"/u)
  const dir = entries.find((entry) => entry.kind === 'tool-call' && entry.seq === 10)
  assert.equal(dir.isError, true)
  assert.equal(dir.result, '用户拒绝')
})

test('混合分页无重复无漏行，过滤与导出跟随勾选', async () => {
  const { fixture } = setup()
  const seen = []
  let cursor = ''
  for (let guard = 0; guard < 10; guard += 1) {
    const suffix = cursor === '' ? '' : `&cursor=${encodeURIComponent(cursor)}`
    const { json } = await fixture.call(`/wjm-review/api/entries?date=${DATE}&includeToolCalls=1&limit=2${suffix}`)
    assert.equal(json.ok, true)
    for (const entry of json.data.entries) seen.push(entry.id)
    if (json.page.hasMore !== true) break
    cursor = json.page.nextCursor
  }
  assert.equal(seen.length, 5)
  assert.equal(new Set(seen).size, 5)

  const byTool = await fixture.call(`/wjm-review/api/entries?date=${DATE}&includeToolCalls=1&tool=wjm_delete`)
  assert.equal(byTool.json.data.entries.length, 2)
  const byDecision = await fixture.call(`/wjm-review/api/entries?date=${DATE}&includeToolCalls=1&decision=allow`)
  assert.equal(byDecision.json.data.entries.every((entry) => entry.kind !== 'tool-call'), true)
  const bySource = await fixture.call(`/wjm-review/api/entries?date=${DATE}&includeToolCalls=1&source=tool-call`)
  assert.equal(bySource.json.data.entries.length, 3)
  const byQ = await fixture.call(`/wjm-review/api/entries?date=${DATE}&includeToolCalls=1&q=${encodeURIComponent('回收站')}`)
  assert.equal(byQ.json.data.entries.length, 1)
  assert.equal(byQ.json.data.entries[0].seq, 5)

  const exported = await fixture.call(`/wjm-review/api/export?date=${DATE}&includeToolCalls=1&format=json`)
  assert.equal(exported.json.data.count, 5)

  const bad = await fixture.call(`/wjm-review/api/entries?date=${DATE}&includeToolCalls=yes`)
  assert.equal(bad.res.status, 400)
})

test('会话日志读取支持明文/压缩并忽略非插件工具、缺结果与跨日调用', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-toolcalls-'))
  writeSession(root, 'sid-plain', sessionEvents(), { compress: false })
  writeSession(root, 'sid-no-result', [
    {
      type: 'tool/call', seq: 1, time: localTime(10, 0, 0),
      data: { callId: 'call-nr', name: 'wjm_service', arguments: JSON.stringify({ service: 'web' }) },
    },
  ])
  const log = createToolCallLog({ dir: root })
  const calls = await log.callsForDate({ date: DATE, sids: ['sid-plain', 'sid-missing', 'sid-plain'] })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map((call) => call.entry.seq).sort((a, b) => a - b), [5, 8, 10])
  const noResult = await log.callsForDate({ date: DATE, sids: ['sid-no-result'] })
  assert.equal(noResult.length, 1)
  assert.equal(noResult[0].entry.result, '')
  const noResultCall = await log.callsForDate({ date: '2026-12-14', sids: ['sid-plain'] })
  assert.equal(noResultCall.length, 1)
  assert.equal(noResultCall[0].entry.seq, 12)
})

test('M5 页面有工具调用勾选框，前端路径与行视图模型正确', async () => {
  const { fixture } = setup()
  const page = await fixture.call('/wjm-review/')
  const html = String(page.res.body)
  assert.match(html, /id="toggle-tool-calls"/u)
  assert.match(html, /显示工具调用/u)

  assert.equal(normalizeFilters({ date: DATE, includeToolCalls: true }).includeToolCalls, '1')
  assert.equal(normalizeFilters({ date: DATE, includeToolCalls: false }).includeToolCalls, undefined)
  assert.match(buildEntriesPath({ date: DATE, includeToolCalls: true }), /includeToolCalls=1/u)

  const vm = toRowVM({
    kind: 'tool-call', date: DATE, sid: SID, i: -6, seq: 5, tool: 'wjm_delete',
    ts: new Date(localTime(9, 0, 1)).toISOString(), args: '{"paths":["/tmp/a"]}',
    params: '{\n  "paths": ["/tmp/a"]\n}', result: '已移入回收站', source: 'tool-call',
    callId: 'call-del', isError: false, sessionTitle: '测试会话',
  })
  assert.equal(vm.kind, 'tool-call')
  assert.equal(vm.idText, 'S5')
  assert.equal(vm.decisionLabel, '调用')
  assert.equal(vm.sourceLabel, '工具调用')
  assert.equal(vm.locator, '')
  assert.match(vm.summary, /→ 已移入回收站/u)
  assert.equal(vm.toolCall.result, '已移入回收站')
  assert.equal(vm.pinned, false)
})
