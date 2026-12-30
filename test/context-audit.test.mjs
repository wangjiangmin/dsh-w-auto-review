// test/context-audit.test.mjs —— v0.2 审计结构化（方案 §9.1）：序列化、收缩、落盘。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  parseAuditContext,
  wrapAuditPayload,
  serializeAuditContext,
} from '../dist/audit/context.js'
import { createAuditRecorder } from '../dist/audit/record.js'
import { DEFAULTS } from '../dist/config/index.js'
import { makeAgent, makeCtx, makeExec, makeSession } from './_fake.mjs'

const AT = 1024

function payloadOf(overrides = {}) {
  return {
    tool: 'ops_bash',
    arguments: '{"command":"ls"}',
    recent: [
      { role: 'user', text: '问题一' },
      { role: 'assistant', text: '回答一' },
      { role: 'user', text: '当前问题' },
    ],
    latestRoundToolCalls: [
      { name: 'ops_bash', args: 'ls' },
      { name: 'ops_bash', args: 'echo hi' },
    ],
    ...overrides,
  }
}

test('parseAuditContext/wrapAuditPayload：往返一致，坏输入返回 null', () => {
  const payload = payloadOf()
  const text = wrapAuditPayload(payload)
  assert.ok(text.startsWith('\n<tool-call-data>'))
  assert.ok(text.endsWith('</tool-call-data>\n'))
  assert.deepEqual(parseAuditContext(text), payload)
  assert.equal(parseAuditContext('没有 JSON'), null)
  assert.equal(parseAuditContext('<tool-call-data>{"a":</tool-call-data>'), null)
  assert.equal(parseAuditContext('<tool-call-data>[1,2]</tool-call-data>'), null)
  assert.equal(parseAuditContext(undefined), null)
})

test('serializeAuditContext：未超限原样输出紧凑 JSON 与包装', () => {
  const payload = payloadOf()
  const res = serializeAuditContext(payload, 10000)
  assert.equal(res.truncated, false)
  assert.equal(res.text, wrapAuditPayload(payload))
  assert.deepEqual(parseAuditContext(res.text), payload)
})

test('serializeAuditContext：超限时先丢非锚点对话、记 recentOmitted 与 contextOmitted，仍为合法 JSON', () => {
  const recent = []
  for (let i = 1; i <= 20; i += 1) {
    recent.push({ role: i % 2 === 1 ? 'user' : 'assistant', text: `第${i}条 ` + 'x'.repeat(150) })
  }
  const payload = payloadOf({
    recent,
    latestRoundToolCalls: [
      { name: 'ops_bash', args: 'a'.repeat(120) },
      { name: 'ops_bash', args: 'b'.repeat(120) },
      { name: 'ops_bash', args: 'c'.repeat(120) },
    ],
  })
  const res = serializeAuditContext(payload, 900)
  assert.equal(res.truncated, true)
  assert.ok(res.text.length <= 900, `长度 ${res.text.length} 应 <= 900`)
  const parsed = parseAuditContext(res.text)
  assert.ok(parsed !== null)
  assert.equal(parsed.tool, 'ops_bash')
  assert.ok(parsed.contextOmitted && typeof parsed.contextOmitted === 'object')
  const dropped = parsed.recentOmitted?.messages ?? 0
  assert.equal(dropped + parsed.recent.length, recent.length)
  assert.ok(dropped > 0)
  // 锚点（最后一条 user）不被整条丢弃
  assert.ok(parsed.recent.some((m) => m.role === 'user' && m.text.includes('第19条')))
})

test('serializeAuditContext：预览收缩保留用户锚点对话，先丢旧工具调用并裁剪剩余参数', () => {
  const userText = '继续开发 mapFight , 解决移动卡顿问题. \nchrome 开启了 dev-tools 端口在 19222.'
  const calls = Array.from({ length: 33 }, (_, i) => ({
    name: 'ops_bash',
    args: i === 32 ? `{"command":"${'x'.repeat(3600)}"}` : `{"command":"${'y'.repeat(100)}"}`,
  }))
  const payload = payloadOf({
    recent: [{ role: 'user', text: userText }],
    latestRoundToolCalls: calls,
  })
  const res = serializeAuditContext(payload, 4096)
  assert.equal(res.truncated, true)
  assert.ok(res.text.length <= 4096, `长度 ${res.text.length} 应 <= 4096`)
  const parsed = parseAuditContext(res.text)
  assert.equal(parsed.recent.length, 1)
  assert.equal(parsed.recent[0].text, userText)
  assert.equal(parsed.recent[0].omittedChars, undefined)
  assert.ok(parsed.recentOmitted === undefined || parsed.recentOmitted.messages === 0)
  assert.ok(parsed.latestRoundToolCallsOmitted?.toolCalls > 0)
})

test('serializeAuditContext：锚点超长时头尾裁剪并累计 omittedChars；上限再小仍不超限', () => {
  const payload = payloadOf({
    recent: [{ role: 'user', text: '锚点' + 'y'.repeat(2000) }],
    latestRoundToolCalls: [],
  })
  const res = serializeAuditContext(payload, 500)
  assert.equal(res.truncated, true)
  assert.ok(res.text.length <= 500)
  const parsed = parseAuditContext(res.text)
  assert.equal(parsed.recent.length, 1)
  assert.ok(parsed.recent[0].text.length < 2002)
  assert.ok(parsed.recent[0].omittedChars > 0)
  assert.equal(parsed.recent[0].text.length + parsed.recent[0].omittedChars, 2002)

  const tiny = serializeAuditContext(payload, 10)
  assert.equal(tiny.text, undefined)
  assert.equal(tiny.truncated, true)
})

test('serializeAuditContext：非核心字段按优先级删减并记录 droppedFields', () => {
  const payload = payloadOf({
    // 非字符串结构不会被长字符串裁剪吸收 → 触发整字段丢弃
    astFacts: { list: Array.from({ length: 200 }, (_, i) => i) },
    recent: [{ role: 'user', text: '短问题' }],
    latestRoundToolCalls: [],
  })
  const res = serializeAuditContext(payload, 400)
  assert.equal(res.truncated, true)
  assert.ok(res.text.length <= 400)
  const parsed = parseAuditContext(res.text)
  assert.ok(parsed !== null)
  const droppedFields = parsed.contextOmitted?.droppedFields ?? []
  assert.ok(droppedFields.includes('astFacts'), `应最先删 astFacts：${droppedFields.join(',')}`)
  assert.equal('astFacts' in parsed, false)
})

function recordContext(entry, configPatch = {}) {
  const session = makeSession({ id: 'sess-audit', messages: [] })
  const ctx = makeCtx({ session })
  const config = {
    ...structuredClone(DEFAULTS),
    auditContext: true,
    auditContextMaxChars: 300,
    ...configPatch,
  }
  let captured
  const recorder = createAuditRecorder({
    ctx,
    config,
    logger: { warn() {} },
    log: { record: (record) => { captured = record } },
    promptHash: 'h',
    modeOf: () => 'default',
    modeSourceOf: () => 'global',
    resolveSandboxMode: () => 'workspace-write',
  })
  recorder.audit(
    makeExec({ name: 'ops_bash', arguments: { command: 'git status' } }),
    session,
    { ...entry, decision: 'allow', source: 'rules' },
  )
  return captured
}

test('auditRecord：结构化收缩落盘，写 contextOriginalChars/contextTruncated，不写 contextPayload/contextChars', () => {
  const payload = payloadOf({
    recent: Array.from({ length: 10 }, (_, i) => ({ role: 'user', text: `第${i}条 ` + 'x'.repeat(120) })),
  })
  const raw = wrapAuditPayload(payload)
  const record = recordContext({ context: raw, contextPayload: payload })
  assert.equal(record.contextPayload, undefined)
  assert.equal(record.contextChars, undefined)
  assert.equal(record.contextTruncated, true)
  assert.equal(record.contextOriginalChars, raw.length)
  assert.ok(record.context.length <= 300)
  const parsed = parseAuditContext(record.context)
  assert.ok(parsed !== null)
  assert.ok(parsed.contextOmitted !== null)
  assert.equal(parsed.tool, 'ops_bash')
})

test('auditRecord：未超限不标 truncated；关闭开关/极小上限不写 context', () => {
  const raw = wrapAuditPayload(payloadOf())
  const ok = recordContext({ context: raw, contextPayload: payloadOf() }, { auditContextMaxChars: 10000 })
  assert.equal(ok.contextTruncated, undefined)
  assert.equal(ok.contextOriginalChars, raw.length)
  assert.ok(ok.context.length <= 10000)

  const off = recordContext({ context: raw }, { auditContext: false })
  assert.equal(off.context, undefined)

  const tiny = recordContext({ context: raw, contextPayload: payloadOf() }, { auditContextMaxChars: 10 })
  assert.equal(tiny.context, undefined)
  assert.equal(tiny.contextTruncated, true)
})

test('auditRecord：非结构化旧文本退回字符串截断', () => {
  const legacy = 'x'.repeat(600)
  const record = recordContext({ context: legacy })
  assert.equal(record.context.length, 300)
  assert.equal(record.contextTruncated, true)
  assert.equal(record.contextOriginalChars, undefined)

  const short = recordContext({ context: '短文本' })
  assert.equal(short.context, '短文本')
  assert.equal(short.contextTruncated, undefined)
})
