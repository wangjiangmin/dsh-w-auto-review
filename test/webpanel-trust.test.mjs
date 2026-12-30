/**
 * test/webpanel-trust.test.mjs —— 信任规则匹配单测（WP-A6）。
 *
 * 依据 CHG-WP-001：匹配键必须是 64 位完整参数哈希（argsShaFull），
 * 16 位 argsSha 与人读摘要不得参与匹配；trust.enabled 默认关闭（fail-closed）。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { isFullArgsSha, createTrustRules } from '../dist/webpanel/trust.js'
import { trustKey } from '../dist/webpanel/store.js'
import { makeLogger } from './_webpanel.mjs'

const SHA = 'b'.repeat(64)

/** 构造 readSnapshot 桩：返回固定 trust 表 + 指纹。 */
function snapshotOf(pairs, fingerprint = '1:1') {
  const trust = new Map()
  for (const [tool, sha, note] of pairs) {
    trust.set(trustKey(tool, sha), { tool, argsShaFull: sha, ...(note === undefined ? {} : { note }) })
  }
  return { trust, marks: new Map(), counts: { actions: pairs.length, trust: trust.size, marks: 0 }, fingerprint }
}

test('WP-A6 isFullArgsSha 只接受 64 位小写 hex', () => {
  assert.equal(isFullArgsSha(SHA), true)
  assert.equal(isFullArgsSha('a'.repeat(16)), false)
  assert.equal(isFullArgsSha('A'.repeat(64)), false)
  assert.equal(isFullArgsSha('g'.repeat(64)), false)
  assert.equal(isFullArgsSha(undefined), false)
  assert.equal(isFullArgsSha(123), false)
})

test('WP-A6 trust.enabled=false（默认）：不读账本、不匹配', async () => {
  let reads = 0
  const rules = createTrustRules({
    enabled: false,
    readSnapshot: async () => {
      reads += 1
      return snapshotOf([['bash', SHA]])
    },
    logger: makeLogger(),
  })
  assert.equal(rules.enabled, false)
  assert.equal(await rules.match('bash', SHA), undefined)
  assert.equal(await rules.count(), 0)
  assert.equal(reads, 0)
})

test('WP-A6 命中要求 tool 相等 + 64 位 argsShaFull 相等', async () => {
  const rules = createTrustRules({
    enabled: true,
    readSnapshot: async () => snapshotOf([['bash', SHA, '固定脚本']]),
    logger: makeLogger(),
  })
  assert.equal(rules.enabled, true)
  const hit = await rules.match('bash', SHA)
  assert.equal(hit?.note, '固定脚本')
  assert.equal(await rules.match('pwsh', SHA), undefined, '工具名不同不得命中')
  assert.equal(await rules.match('bash', 'c'.repeat(64)), undefined, '哈希不同不得命中')
  assert.equal(await rules.match('bash', SHA.slice(0, 16)), undefined, '16 位摘要不得用于匹配')
  assert.equal(await rules.match(undefined, SHA), undefined)
  assert.equal(await rules.count(), 1)
})

test('WP-A6 旧审计行没有 argsShaFull：拒绝加入信任（不允许匹配 undefined）', async () => {
  const rules = createTrustRules({
    enabled: true,
    readSnapshot: async () => snapshotOf([['bash', SHA]]),
    logger: makeLogger(),
  })
  assert.equal(await rules.match('bash', undefined), undefined)
  assert.equal(await rules.match('bash', ''), undefined)
})

test('WP-A6 账本指纹变化才重建缓存，invalidate 可强制丢弃', async () => {
  let reads = 0
  let fingerprint = '1:1'
  let note = 'old'
  const rules = createTrustRules({
    enabled: true,
    readSnapshot: async () => {
      reads += 1
      return snapshotOf([['bash', SHA, note]], fingerprint)
    },
    logger: makeLogger(),
  })
  assert.equal((await rules.match('bash', SHA))?.note, 'old')
  const readsAfterFirst = reads
  assert.equal((await rules.match('bash', SHA))?.note, 'old')
  assert.equal(reads, readsAfterFirst + 1, '每次 match 都要读指纹（缓存的是解析结果，不是文件）')

  // 指纹不变：复用已解析的 Map，即便 readSnapshot 返回了新对象也仍返回旧缓存内容
  note = 'new'
  assert.equal((await rules.match('bash', SHA))?.note, 'old', '同指纹应复用缓存')

  // 指纹变化：重建
  fingerprint = '2:2'
  assert.equal((await rules.match('bash', SHA))?.note, 'new', '指纹变化应重建')

  // 手动 invalidate：即便指纹相同也重建
  note = 'fresh'
  fingerprint = '2:2'
  rules.invalidate()
  assert.equal((await rules.match('bash', SHA))?.note, 'fresh')
})

test('WP-A6 账本读取失败：按无规则处理（fail-closed）并限频 warn', async () => {
  const logger = makeLogger()
  const rules = createTrustRules({
    enabled: true,
    readSnapshot: async () => {
      throw new Error('EACCES')
    },
    logger,
  })
  assert.equal(await rules.match('bash', SHA), undefined)
  assert.equal(await rules.count(), 0)
  assert.equal(logger.logs.filter((item) => item.level === 'warn').length, 1)
  assert.match(logger.logs[0].text, /EACCES/u)
})
