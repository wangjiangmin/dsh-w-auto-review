// test/context-webpanel.test.mjs —— v0.2 上下文窗口在 Web 面板的预览截断与渲染。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createFixture } from './_webpanel.mjs'
import { renderContextText } from '../dist/webpanel/page/model.js'

function withDomShim(run) {
  const makeNode = (tag) => ({
    tagName: tag,
    className: '',
    textContent: '',
    children: [],
    append(...kids) { this.children.push(...kids) },
    setAttribute() {},
  })
  globalThis.document = { createElement: makeNode }
  try {
    return run()
  } finally {
    delete globalThis.document
  }
}

function nodeText(node) {
  if (node === null || node === undefined) return ''
  if (typeof node !== 'object') return String(node)
  const own = typeof node.textContent === 'string' ? node.textContent : ''
  const kids = Array.isArray(node.children) ? node.children.map(nodeText).join('\n') : ''
  return `${own}\n${kids}`
}

test('v0.2 结构化 context 预览：收缩为合法 JSON 且不超预览上限，full 读取原样完整', async () => {
  const payload = {
    tool: 'ops_bash',
    arguments: '{"command":"ls"}',
    recent: Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `第${i}条 ` + 'x'.repeat(120),
    })),
    latestRoundToolCalls: [{ name: 'ops_bash', args: 'ls' }],
  }
  const raw = `<tool-call-data>\n${JSON.stringify(payload)}\n</tool-call-data>`
  const fixture = createFixture({
    bySession: {
      's-struct': [{
        ts: '2026-12-24T01:00:01.000Z', sid: 's-struct', scope: 'main', tool: 'ops_bash',
        decision: 'ask', source: 'ai', args: 'ls', argsSha: 'a'.repeat(16), argsShaFull: 'a'.repeat(64),
        ms: 10, reason: '测试', context: raw, contextOriginalChars: raw.length, contextTruncated: true,
      }],
    },
    webpanel: { contextPreviewChars: 400 },
  })
  const date = fixture.date
  const res = await fixture.call(`/wjm-review/api/entry?date=${date}&sid=s-struct&i=0`)
  assert.equal(res.res.status, 200)
  const dto = res.json.data.entry
  assert.ok(dto.contextPreview.length <= 400, `预览长度 ${dto.contextPreview.length} 应 <= 400`)
  assert.ok(dto.contextPreview.includes('<tool-call-data>'))
  assert.equal(dto.contextTruncated, true)
  assert.equal(dto.contextChars, raw.length)
  assert.equal(dto.contextOriginalChars, raw.length)
  const match = /<tool-call-data>\s*([\s\S]*?)\s*<\/tool-call-data>/u.exec(dto.contextPreview)
  assert.ok(match !== null)
  const parsed = JSON.parse(match[1])
  assert.equal(parsed.tool, 'ops_bash')
  assert.ok(parsed.contextOmitted !== null || parsed.recentOmitted !== null)

  const full = await fixture.call(`/wjm-review/api/entry?date=${date}&sid=s-struct&i=0&context=full`)
  assert.equal(full.json.data.entry.context, raw)
})

test('v0.2 renderContextText：工具摘要、省略摘要、锚点裁剪角标与审计收缩', () => {
  const raw = '<tool-call-data>\n' + JSON.stringify({
    tool: 'ops_bash',
    arguments: '{"command":"ls"}',
    recentOmitted: { messages: 3, chars: 90 },
    recent: [
      { role: 'user', text: '历史问题', omittedChars: 42 },
      { role: 'user', text: '当前问题' },
    ],
    latestRoundToolCallsOmitted: { toolCalls: 2, chars: 30 },
    latestRoundToolCalls: [
      { name: 'ops_bash', args: 'echo hi', failed: true },
    ],
    contextOmitted: {
      recent: { messages: 1, chars: 10 },
      toolCalls: { toolCalls: 1, chars: 8 },
      fields: [{ field: 'riskSummary', originalChars: 100, keptChars: 60 }],
      droppedFields: ['astFacts'],
    },
  }) + '\n</tool-call-data>'
  const out = withDomShim(() => nodeText(renderContextText(raw)))
  assert.ok(out.includes('最近对话（2 轮）'))
  assert.ok(out.includes('已省略历史 3 条 / 90 字符'))
  assert.ok(out.includes('（已省略 42 字符）'))
  assert.ok(out.includes('本轮工具调用（1 条）'))
  assert.ok(out.includes('失败'))
  assert.ok(out.includes('已省略 2 条 / 30 字符'))
  assert.ok(out.includes('审计收缩：省略 1 条对话 / 省略 1 条工具调用 / 省略 2 个字段'))
  assert.ok(out.includes('字段明细（2）'))
  assert.ok(!out.includes('其它字段'), '已识别的新字段不应落入其它字段')
})

test('v0.2 renderContextText：contextUnavailable 显示不可用提示，旧 omittedBefore 不再渲染', () => {
  const raw = '<tool-call-data>\n' + JSON.stringify({
    tool: 'ops_bash',
    contextUnavailable: true,
    recent: [{ role: 'user', text: '旧', omittedBefore: { messages: 6, chars: 1104 } }],
    latestRoundToolCalls: [{ name: 'ops_bash', args: 'ls', omittedBefore: { toolCalls: 3, chars: 72 } }],
  }) + '\n</tool-call-data>'
  const out = withDomShim(() => nodeText(renderContextText(raw)))
  assert.ok(out.includes('上下文不可用（消息派生失败）'))
  assert.ok(!out.includes('已省略历史'))
  assert.ok(!out.includes('已省略 6 条'))
})

test('v0.10 预览收缩保留全部最近对话与本轮工具调用条数', async () => {
  const payload = {
    tool: 'ops_bash',
    arguments: '{"command":"' + 'x'.repeat(2000) + '"}',
    recent: Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `第${i}轮 ` + 'y'.repeat(800),
    })),
    latestRoundToolCalls: Array.from({ length: 10 }, (_, i) => ({
      name: 'ops_bash',
      args: `第${i}条 ` + 'z'.repeat(500),
    })),
    riskSummary: 'r'.repeat(1000),
  }
  const raw = `<tool-call-data>\n${JSON.stringify(payload)}\n</tool-call-data>`
  const fixture = createFixture({
    bySession: {
      's-preview': [{
        ts: '2026-12-24T01:00:01.000Z', sid: 's-preview', scope: 'main', tool: 'ops_bash',
        decision: 'ask', source: 'ai', args: 'ls', argsSha: 'b'.repeat(16), argsShaFull: 'b'.repeat(64),
        ms: 10, reason: '测试', context: raw, contextOriginalChars: raw.length, contextTruncated: true,
      }],
    },
    webpanel: { contextPreviewChars: 4096 },
  })
  const res = await fixture.call(`/wjm-review/api/entry?date=${fixture.date}&sid=s-preview&i=0`)
  assert.equal(res.res.status, 200)
  const dto = res.json.data.entry
  assert.ok(dto.contextPreview.length <= 4096)
  const match = /<tool-call-data>\s*([\s\S]*?)\s*<\/tool-call-data>/u.exec(dto.contextPreview)
  assert.ok(match !== null)
  const parsed = JSON.parse(match[1])
  assert.equal(parsed.recent.length, 10)
  assert.equal(parsed.latestRoundToolCalls.length, 10)
})
