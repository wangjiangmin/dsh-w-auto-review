// test/context-golden.test.mjs —— 方案 §11.3：golden example 与 buildPayload 输出一致。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { goldenPayload } from './_context-golden.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN = path.join(here, '..', 'docs', 'design', 'context-window-example-v0.2.json')

test('golden example：文件与 buildPayload 输出逐字段一致，并覆盖约定特性', async () => {
  const expected = JSON.parse(await fs.readFile(GOLDEN, 'utf8'))
  const actual = await goldenPayload()
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))

  const dumped = JSON.stringify(actual)
  // 注入消息/注入 source 与工具输出正文不进入 payload
  assert.ok(!dumped.includes('runtime snapshot'))
  assert.ok(!dumped.includes('历史工具输出'))
  assert.ok(!dumped.includes('测试失败输出不应进入上下文'))
  // 锚点预算裁剪 + 代码块折叠（仅 assistant 锚点）
  assert.equal(actual.recent.length, 1)
  assert.equal(actual.recent[0].role, 'assistant')
  assert.ok(actual.recent[0].text.includes('[code block · js · 25 行，已省略]'))
  assert.ok(actual.recent[0].omittedChars > 0)
  assert.equal(actual.recent[0].text.length + actual.recent[0].omittedChars > actual.recent[0].text.length, true)
  // 省略计数
  assert.deepEqual(actual.recentOmitted, { messages: 3, chars: 15 })
  // 工具摘要：当前调用排除、failed 只来自 isError
  assert.deepEqual(actual.latestRoundToolCalls, [
    { name: 'ops_bash', args: 'npm test', failed: true },
    { name: 'ops_bash', args: 'node build.mjs' },
  ])
  // intent 去重：assistant 候选与 declaredIntent 重复时不再重复发送
  assert.deepEqual(actual.intentContext, {
    source: 'declared',
    maxChars: 600,
    declaredIntent: '检查构建输出',
  })
})
