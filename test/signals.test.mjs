/**
 * test/signals.test.mjs —— 告警器的数据结构（0.6.0）
 *
 * 设计约束（用户 2026-12-08）：层只负责「识别并告知」，不负责过滤。
 * 因此 signals 只带 level（info/warn/high）作为排序提示，任何地方都不得拿它直接放行/拒绝。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { LEVELS, createSignal, addSignals, orderSignals, renderSignals } from '../dist/shared/signals.js'

test('createSignal：字段齐全，meta 为空时不带 meta 键', () => {
  const signal = createSignal('ast', 'ast.readonly', 'info', '只读')
  assert.deepEqual(signal, { source: 'ast', code: 'ast.readonly', level: 'info', message: '只读' })
  const withMeta = createSignal('probe', 'probe.failed', 'info', '失败', { op: 'stat' })
  assert.deepEqual(withMeta.meta, { op: 'stat' })
})

test('createSignal：未知 level 收敛为 info，空 code 兜底成 unspecified', () => {
  const signal = createSignal('x', undefined, 'critical', '?')
  assert.equal(signal.level, 'info')
  assert.equal(signal.code, 'unspecified')
  assert.ok(LEVELS.includes(signal.level))
})

test('addSignals：就地追加并返回同一数组', () => {
  const into = []
  const out = addSignals(into, createSignal('a', 'a', 'info', '1'), createSignal('b', 'b', 'warn', '2'))
  assert.equal(out, into)
  assert.equal(into.length, 2)
})

test('orderSignals：high → warn → info 稳定排序，并按 source/code/message 去重', () => {
  const list = [
    createSignal('ast', 'low', 'info', 'i1'),
    createSignal('ast', 'top', 'high', 'h1'),
    createSignal('ast', 'mid', 'warn', 'w1'),
    createSignal('ast', 'top', 'high', 'h1'),
  ]
  const ordered = orderSignals(list)
  assert.deepEqual(ordered.map((item) => item.code), ['top', 'mid', 'low'])
  assert.equal(ordered.length, 3)
})

test('orderSignals：非数组/空 → 空数组（不抛）', () => {
  assert.deepEqual(orderSignals(undefined), [])
  assert.deepEqual(orderSignals([]), [])
})

test('renderSignals：带层与等级，超量省略', () => {
  const text = renderSignals([
    createSignal('ast', 'ast.x', 'high', '高危'),
    createSignal('intent', 'intent.vague', 'info', '说明空洞'),
    createSignal('probe', 'p1', 'info', 'a'),
    createSignal('probe', 'p2', 'info', 'b'),
    createSignal('probe', 'p3', 'info', 'c'),
  ], 4)
  const lines = text.split('\n')
  assert.equal(lines.length, 5, '4 条 + 一行省略提示')
  assert.match(lines[0], /\[ast\/high\] ast\.x：高危/)
  assert.match(lines[4], /另有 1 条/)
})