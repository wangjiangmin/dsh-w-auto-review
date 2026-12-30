// test/store.test.mjs —— store.js 单测（A3：备份 → 写 → 回读校验 → 失败回滚）
// 只跑本文件：node --test test/store.test.mjs
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { loadSaved, saveSaved } from '../dist/state/store.js'

/**
 * 造独立临时目录；用例结束自动清理。
 * @param {import('node:test').TestContext} t
 * @returns {Promise<string>}
 */
async function tmpDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wjm-auto-review-store-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

/**
 * 列出某个状态文件的备份。
 * @param {string} dir
 * @param {string} base
 * @returns {Promise<string[]>}
 */
async function backupsOf(dir, base) {
  const entries = await readdir(dir)
  return entries.filter((name) => name.startsWith(`${base}.bak.`)).sort()
}

test('saveSaved → loadSaved 往返：内容一致、首字符为 {、尾随换行', async (t) => {
  const dir = await tmpDir(t)
  const file = path.join(dir, 'state.json')
  const data = {
    schemaVersion: 1,
    enabled: { global: false },
    routeOverrides: { global: { provider: 'deepseek', model: 'deepseek-v4' }, sessions: {} },
    exempt: ['sess-1'],
  }

  await saveSaved(file, data)

  assert.deepEqual(await loadSaved(file), data)
  const raw = await readFile(file, 'utf8')
  assert.equal(raw[0], '{')
  assert.ok(raw.endsWith('\n'), '文件应以换行结尾')
  assert.equal(JSON.parse(raw).schemaVersion, 1)
})

test('loadSaved：文件不存在 / 坏 JSON / 非对象 → null（不抛错）', async (t) => {
  const dir = await tmpDir(t)
  assert.equal(await loadSaved(path.join(dir, 'missing.json')), null)

  const broken = path.join(dir, 'broken.json')
  await writeFile(broken, '{ "enabled": true, ', 'utf8')
  assert.equal(await loadSaved(broken), null)

  const arrayFile = path.join(dir, 'array.json')
  await writeFile(arrayFile, '[1, 2, 3]', 'utf8')
  assert.equal(await loadSaved(arrayFile), null)

  const scalar = path.join(dir, 'scalar.json')
  await writeFile(scalar, '42', 'utf8')
  assert.equal(await loadSaved(scalar), null)
})

test('loadSaved：~ 展开后指向不存在文件也只是 null', async () => {
  assert.equal(await loadSaved('~/wjm-auto-review-definitely-missing.json'), null)
})

test('覆盖写：生成 <file>.bak.<yyyyMMdd-HHmmss>，备份内容是旧数据', async (t) => {
  const dir = await tmpDir(t)
  const file = path.join(dir, 'state.json')

  await saveSaved(file, { schemaVersion: 1, enabled: { global: true } })
  await saveSaved(file, { schemaVersion: 1, enabled: { global: false } })

  const backups = await backupsOf(dir, 'state.json')
  assert.equal(backups.length, 1, `应恰好一个备份，实际 ${backups.join(',')}`)
  assert.match(backups[0], /^state\.json\.bak\.\d{8}-\d{6}(-\d+)?$/)

  const backupData = JSON.parse(await readFile(path.join(dir, backups[0]), 'utf8'))
  assert.equal(backupData.enabled.global, true, '备份里应是覆盖前的旧值')
  assert.equal((await loadSaved(file))?.enabled?.global, false)
})

test('同一秒连续覆盖：备份名不互相覆盖', async (t) => {
  const dir = await tmpDir(t)
  const file = path.join(dir, 'state.json')
  for (let i = 0; i < 4; i += 1) await saveSaved(file, { schemaVersion: 1, index: i })

  // 首写没有旧文件，故 4 次写入只产生 3 个备份。
  const backups = await backupsOf(dir, 'state.json')
  assert.equal(backups.length, 3)
  assert.equal(new Set(backups).size, 3, '备份文件名必须唯一')
})

test('回读校验失败 → 抛错、原文件字节不变、备份保留、.tmp 清理', async (t) => {
  const dir = await tmpDir(t)
  const file = path.join(dir, 'state.json')
  const oldText = '{"schemaVersion":1,"enabled":{"global":true}}\n'
  await writeFile(file, oldText, 'utf8')
  const oldBytes = (await stat(file)).size

  await assert.rejects(
    saveSaved(file, { schemaVersion: 1, enabled: { global: false } }, { verify: () => false }),
    /回读校验失败/,
  )

  assert.equal(await readFile(file, 'utf8'), oldText, '失败后原文件必须保持旧内容')
  assert.equal((await stat(file)).size, oldBytes)
  assert.equal((await loadSaved(file))?.enabled?.global, true)

  const backups = await backupsOf(dir, 'state.json')
  assert.equal(backups.length, 1, '回滚后备份文件应保留')
  assert.equal(await readFile(path.join(dir, backups[0]), 'utf8'), oldText)

  const leftovers = (await readdir(dir)).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], '.tmp 必须被清理')
})

test('首写校验失败（无旧文件）→ 抛错且不留半成品文件', async (t) => {
  const dir = await tmpDir(t)
  const file = path.join(dir, 'fresh.json')

  await assert.rejects(
    saveSaved(file, { schemaVersion: 1 }, { verify: async () => false }),
    /回读校验失败/,
  )

  assert.equal(await stat(file).then(() => true, () => false), false, '首写失败不应留下目标文件')
  assert.deepEqual(await backupsOf(dir, 'fresh.json'), [])
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [])
})

test('父目录不存在 → 抛错且不创建目录/文件（也不做 mkdir）', async (t) => {
  const dir = await tmpDir(t)
  const file = path.join(dir, 'no-such-dir', 'nested', 'state.json')

  await assert.rejects(saveSaved(file, { schemaVersion: 1 }))
  assert.equal(await stat(path.dirname(file)).then(() => true, () => false), false)
  assert.equal(await stat(file).then(() => true, () => false), false)
})

test('参数校验：非对象数据 → TypeError，且不产生任何文件', async (t) => {
  const dir = await tmpDir(t)
  const file = path.join(dir, 'state.json')
  await assert.rejects(saveSaved(file, /** @type {any} */ (null)), TypeError)
  await assert.rejects(saveSaved(file, /** @type {any} */ ([1, 2])), TypeError)
  assert.deepEqual(await readdir(dir), [])
})

test('相对路径按 cwd 解析；写入后可被 loadSaved 读回', async (t) => {
  const dir = await tmpDir(t)
  const previous = process.cwd()
  try {
    process.chdir(dir)
    await saveSaved('relative-state.json', { schemaVersion: 1, enabled: { global: true } })
    assert.ok((await stat(path.join(dir, 'relative-state.json'))).isFile())
    assert.deepEqual(await loadSaved('relative-state.json'), {
      schemaVersion: 1,
      enabled: { global: true },
    })
  } finally {
    process.chdir(previous)
  }
})