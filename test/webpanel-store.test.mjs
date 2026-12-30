/**
 * test/webpanel-store.test.mjs —— 面板动作账本单测（WP-A7 / WP-A8）。
 *
 * 覆盖：追加/读取/派生（信任、误判）、动作白名单、note 截断、target 白名单、
 * 坏行跳过、行数上限、路径展开，以及 2 万行规模下 summary 的冷/热耗时。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  ACTIONS,
  MAX_NOTE_CHARS,
  createPanelStore,
  markKey,
  trustKey,
} from '../dist/webpanel/store.js'
import { benchSummary, makeLogger } from './_webpanel.mjs'

const SHA = 'a'.repeat(64)

/** 新建独立账本（不碰用户目录）。 */
function newStore(extra = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wjm-panel-store-'))
  const file = path.join(root, 'panel.jsonl')
  const logger = makeLogger()
  const store = createPanelStore({
    config: { webpanel: { actionLog: file } },
    logger,
    file,
    now: () => new Date('2026-12-15T10:00:00.000Z'),
    ...extra,
  })
  return { root, file, logger, store }
}

test('WP-A7 追加/读取：动作按行落盘，readAll 行数与 snapshot 计数同步', async () => {
  const { file, store } = newStore()
  const first = await store.append({
    action: 'approve',
    target: { path: 'C:/repo/a.mjs', sha256: SHA },
    note: '人工确认',
  })
  assert.equal(first.ok, true)
  assert.equal(first.lines, 1)
  assert.equal(first.row.v, 1)
  assert.equal(first.row.actor, 'panel')
  assert.equal(first.row.ts, '2026-12-15T10:00:00.000Z')

  const second = await store.append({ action: 'mark', target: { date: '2026-12-15', sid: 's1', i: 2 } })
  assert.equal(second.ok, true)

  const read = await store.readAll()
  assert.equal(read.lines, 2)
  assert.equal(read.rows.length, 2)
  const snap = await store.snapshot()
  assert.deepEqual(snap.counts, { actions: 2, trust: 0, marks: 1 })
  assert.ok(file.length > 0)
})

test('WP-A7 写侧白名单：未知动作拒绝且不落盘', async () => {
  const { store } = newStore()
  const bad = await store.append({ action: 'delete-everything' })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'invalid')
  assert.equal((await store.readAll()).lines, 0)
  assert.deepEqual(ACTIONS, ['approve', 'revoke', 'trust', 'trust-clear', 'mark', 'mark-clear'])
})

test('WP-A7 note 截断到 300 字符，target 仅保留白名单字段', async () => {
  const { store } = newStore()
  const appended = await store.append({
    action: 'approve',
    note: 'x'.repeat(MAX_NOTE_CHARS + 80),
    target: {
      path: 'C:/repo/a.mjs',
      sha256: SHA,
      tool: 'bash',
      evil: 'DROP TABLE',
      i: 3.5,
      long: 'y'.repeat(2000),
    },
  })
  assert.equal(appended.ok, true)
  assert.equal(appended.row.note.length, MAX_NOTE_CHARS)
  assert.deepEqual(Object.keys(appended.row.target).sort(), ['path', 'sha256', 'tool'])
  assert.equal(appended.row.target.path.length <= 1024, true)
})

test('WP-A7 信任派生：trust 生效，trust-clear 撤销；缺 tool/sha 的行忽略', async () => {
  const { store } = newStore()
  await store.append({ action: 'trust', target: { tool: 'bash', argsSha: SHA }, note: '固定命令' })
  let snap = await store.snapshot()
  assert.equal(snap.trust.size, 1)
  assert.equal(snap.trust.get(trustKey('bash', SHA)).note, '固定命令')

  await store.append({ action: 'trust-clear', target: { tool: 'bash', argsSha: SHA } })
  snap = await store.snapshot()
  assert.equal(snap.trust.size, 0)

  await store.append({ action: 'trust', target: { tool: 'bash' } })
  await store.append({ action: 'trust', target: { argsSha: SHA } })
  snap = await store.snapshot()
  assert.equal(snap.trust.size, 0)
})

test('WP-A7 误判标记派生：mark 生效，mark-clear 取消，非法 i 忽略', async () => {
  const { store } = newStore()
  await store.append({ action: 'mark', target: { date: '2026-12-15', sid: 's1', i: 0 }, note: '误判' })
  await store.append({ action: 'mark-clear', target: { date: '2026-12-15', sid: 's1', i: 1 } })
  await store.append({ action: 'mark', target: { date: '2026-12-15', sid: 's1', i: -1 } })
  await store.append({ action: 'mark', target: { date: '', sid: 's1', i: 0 } })
  const snap = await store.snapshot()
  assert.equal(snap.marks.size, 1)
  assert.equal(snap.marks.has(markKey('2026-12-15', 's1', 0)), true)
})

test('WP-A7 坏行/半行跳过，其余行照常生效；行数计入非空物理行', async () => {
  const { root, store } = newStore()
  const file = path.join(root, 'panel.jsonl')
  writeFileSync(
    file,
    [
      JSON.stringify({ v: 1, action: 'trust', target: { tool: 'bash', argsSha: SHA } }),
      '{"v":1,"action":"trust"',
      JSON.stringify({ v: 1, action: 'unknown-action' }),
      '',
    ].join('\n'),
    'utf8',
  )
  const read = await store.readAll()
  assert.equal(read.rows.length, 1)
  assert.equal(read.lines, 3)
  assert.equal((await store.snapshot()).trust.size, 1)
})

test('WP-A7 行数上限：超过 maxLines 返回 limit 且不再追加', async () => {
  const { store } = newStore({ maxLines: 2 })
  assert.equal((await store.append({ action: 'approve', target: { path: 'a' } })).ok, true)
  assert.equal((await store.append({ action: 'approve', target: { path: 'b' } })).ok, true)
  const third = await store.append({ action: 'approve', target: { path: 'c' } })
  assert.equal(third.ok, false)
  assert.equal(third.reason, 'limit')
  assert.equal((await store.readAll()).lines, 2)
})

test('WP-A7 默认路径来自 webpanel.actionLog 并展开 ~', () => {
  const store = createPanelStore({ config: { webpanel: { actionLog: '~/wjm-panel-test.jsonl' } } })
  assert.equal(store.file.includes('~'), false)
  assert.match(store.file, /wjm-panel-test\.jsonl$/u)
})

test('WP-A8 性能：2 万行 summary 冷统计 < 300ms，热统计 < 60ms', async () => {
  const result = await benchSummary({ rows: 20000, sessions: 20 })
  assert.equal(result.total, 20000)
  assert.ok(result.coldMs < 300, `冷统计 ${result.coldMs.toFixed(1)}ms 应 < 300ms`)
  assert.ok(result.hotMs < 60, `热统计 ${result.hotMs.toFixed(1)}ms 应 < 60ms`)
  console.log(`[perf] 2 万行 summary：冷 ${result.coldMs.toFixed(1)}ms / 热 ${result.hotMs.toFixed(1)}ms`)
})
