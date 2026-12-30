// 脚本档案：按内容哈希记住已审阅脚本，内容未变则不再重复送审全文。
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createScriptLedger, fileSha256 } from '../dist/ledger/index.js'

async function withLedger(run) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wjm-ledger-'))
  try {
    return await run(dir, path.join(dir, 'scripts.json'))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

const silent = { debug() {}, info() {}, warn() {}, error() {} }

test('建档后按内容哈希命中，hits 累加并落盘', async () => {
  await withLedger(async (dir, file) => {
    const script = path.join(dir, 'deploy.sh')
    await fsp.writeFile(script, '#!/bin/sh\necho deploy\n')
    const sha = await fileSha256(script)
    assert.equal(typeof sha, 'string')

    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.load()
    assert.equal(ledger.lookup(sha), undefined, '未建档前不命中')

    await ledger.record({ path: script, sha256: sha, size: 20, decision: 'allow', source: 'ai', reason: '常规部署' })
    const hit = ledger.lookup(sha)
    assert.equal(hit.decision, 'allow')
    assert.equal(hit.hits, 1)
    await ledger.flush()

    const again = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await again.load()
    assert.equal(again.lookup(sha)?.reason, '常规部署', '重启后仍从磁盘读回')

    const backup = await fsp.readFile(`${file}.bak`, 'utf8').catch(() => '')
    assert.ok(backup === '' || backup.includes('"version"'), '重写前留 .bak')
  })
})

test('deny 结论不建可用档案；内容改动后哈希变化导致不复用', async () => {
  await withLedger(async (dir, file) => {
    const script = path.join(dir, 'x.sh')
    await fsp.writeFile(script, 'echo a\n')
    const sha1 = await fileSha256(script)
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.record({ path: script, sha256: sha1, decision: 'deny', source: 'ai', reason: '含删除' })
    assert.equal(ledger.lookup(sha1), undefined, 'deny 不算命中')

    await ledger.record({ path: script, sha256: sha1, decision: 'allow', source: 'ai', reason: '用户确认安全' })
    assert.equal(ledger.lookup(sha1)?.decision, 'allow')

    await fsp.writeFile(script, 'echo b\n')
    const sha2 = await fileSha256(script)
    assert.notEqual(sha1, sha2)
    assert.equal(ledger.lookup(sha2), undefined, '内容变了必须重审')
  })
})

test('撤销：按路径与按哈希；用户签发来源优先保留', async () => {
  await withLedger(async (dir, file) => {
    const script = path.join(dir, 'y.sh')
    await fsp.writeFile(script, 'echo y\n')
    const sha = await fileSha256(script)
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.record({ path: script, sha256: sha, decision: 'allow', source: 'user', reason: '人工签发' })
    assert.equal(ledger.lookup(sha)?.source, 'user')

    // AI 再次记录不覆盖 user 来源
    await ledger.record({ path: script, sha256: sha, decision: 'allow', source: 'ai', reason: 'AI 也同意' })
    assert.equal(ledger.lookup(sha)?.source, 'user')

    assert.equal(await ledger.revoke({ path: script }), 1)
    assert.equal(ledger.lookup(sha), undefined)

    await ledger.record({ path: script, sha256: sha, decision: 'allow', source: 'ai', reason: 'r' })
    assert.equal(await ledger.revoke({ sha256: sha }), 1)
  })
})

test('超过 maxEntries 时按最近使用裁剪', async () => {
  await withLedger(async (dir, file) => {
    const ledger = createScriptLedger({ config: { scriptLedger: { file, maxEntries: 2 } }, logger: silent })
    for (const name of ['a', 'b', 'c']) {
      const script = path.join(dir, `${name}.sh`)
      await fsp.writeFile(script, `echo ${name}\n`)
      const sha = await fileSha256(script)
      await ledger.record({ path: script, sha256: sha, decision: 'allow', source: 'ai', reason: name })
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(ledger.count(), 3, '内存里保留全部')
    await ledger.flush()
    const reloaded = createScriptLedger({ config: { scriptLedger: { file, maxEntries: 2 } }, logger: silent })
    await reloaded.load()
    assert.equal(reloaded.count(), 2, '落盘时裁剪到上限')
  })
})

test('enabled=false 时不读不写', async () => {
  await withLedger(async (dir, file) => {
    const script = path.join(dir, 'z.sh')
    await fsp.writeFile(script, 'echo z\n')
    const sha = await fileSha256(script)
    const ledger = createScriptLedger({ config: { scriptLedger: { enabled: false, file } }, logger: silent })
    await ledger.record({ path: script, sha256: sha, decision: 'allow', source: 'ai', reason: '' })
    assert.equal(ledger.lookup(sha), undefined)
    await ledger.flush()
    await assert.rejects(fsp.stat(file), '不落盘')
  })
})

test('档案记录脚本功能总结，lookup 一并返回（不再记录当时目标）', async () => {
  await withLedger(async (dir, file) => {
    const script = path.join(dir, 'deploy.sh')
    await fsp.writeFile(script, '#!/bin/sh\necho deploy\n')
    const sha = await fileSha256(script)
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.load()
    await ledger.record({
      path: script,
      sha256: sha,
      decision: 'allow',
      source: 'ai',
      reason: '把 frontend 部署到 A 服务器',
      summary: '把 frontend 部署到 A 服务器',
    })
    const hit = ledger.lookup(sha)
    assert.equal(hit.summary, '把 frontend 部署到 A 服务器')
    assert.equal(hit.originObjective, undefined)
  })
})
