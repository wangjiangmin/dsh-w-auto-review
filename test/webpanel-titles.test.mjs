import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSessionTitles } from '../dist/webpanel/titles.js'

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'wjm-titles-'))
}

function writeSession(dir, sid, title) {
  writeFileSync(join(dir, `${sid}.json`), JSON.stringify({ version: 1, record: { identity: { id: sid }, rows: { title: { ver: 1, seq: 1, val: title } } } }), 'utf8')
}

test('会话标题：命中 projcache 时返回标题，缺失/坏文件返回 null', () => {
  const dir = freshDir()
  writeSession(dir, 'session-aaa', '自动审查插件开发')
  writeFileSync(join(dir, 'session-bad.json'), '{oops', 'utf8')
  const titles = createSessionTitles({ dir })
  assert.equal(titles.titleOf('session-aaa'), '自动审查插件开发')
  assert.equal(titles.titleOf('session-bad'), null)
  assert.equal(titles.titleOf('session-missing'), null)
  assert.equal(titles.titleOf(''), null)
  assert.equal(titles.titleOf(undefined), null)
})

test('会话标题：空标题视为缺失，30s 内走缓存（文件改动不重读）', () => {
  const dir = freshDir()
  writeSession(dir, 'session-bbb', '   ')
  let clock = 1_000
  const titles = createSessionTitles({ dir, now: () => clock })
  assert.equal(titles.titleOf('session-bbb'), null)
  writeSession(dir, 'session-bbb', '后来的标题')
  assert.equal(titles.titleOf('session-bbb'), null, '未过期必须用缓存')
  clock += 30_001
  assert.equal(titles.titleOf('session-bbb'), '后来的标题', '过期后重读')
})
