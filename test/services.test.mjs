/**
 * test/services.test.mjs —— 后台服务管理器（v0.9.28）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createServiceManager,
  normalizeServiceDefinitions,
  serviceAllowedFor,
} from '../dist/tools/services.js'

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wjm-services-${name}-`))
}

test('服务定义归一化：id 小写、默认 name、拒绝非法 id/命令/cwd/重复', () => {
  const ok = normalizeServiceDefinitions([
    { id: ' Nginx ', command: ' nginx -g "daemon off;" ', cwd: '~/proj' },
    { id: 'comfy-ui', name: 'ComfyUI', command: 'python main.py', stopCommand: 'echo stop', description: 'demo' },
  ])
  assert.deepEqual(ok.errors, [])
  assert.equal(ok.definitions.length, 2)
  assert.equal(ok.definitions[0].id, 'nginx')
  assert.equal(ok.definitions[0].name, 'nginx')
  assert.ok(ok.definitions[0].cwd.startsWith(os.homedir()))
  assert.equal(ok.definitions[1].cwd, '')

  assert.equal(normalizeServiceDefinitions([{ id: 'Bad Id', command: 'x' }]).errors.length, 1)
  assert.equal(normalizeServiceDefinitions([{ id: 'ok', command: '' }]).errors.length, 1)
  assert.equal(normalizeServiceDefinitions([{ id: 'ok', command: 'x', cwd: 'relative/dir' }]).errors.length, 1)
  assert.equal(normalizeServiceDefinitions([
    { id: 'dup', command: 'a' },
    { id: 'DUP', command: 'b' },
  ]).errors.length, 1)
})

test('会话服务白名单：未开启全部允许；开启后只允许列出的 id', () => {
  assert.equal(serviceAllowedFor({}, 'nginx'), true)
  assert.equal(serviceAllowedFor({ allowedServicesEnabled: false, allowedServices: [] }, 'nginx'), true)
  const cfg = { allowedServicesEnabled: true, allowedServices: [' Nginx ', 'comfy'] }
  assert.equal(serviceAllowedFor(cfg, 'nginx'), true)
  assert.equal(serviceAllowedFor(cfg, 'comfy'), true)
  assert.equal(serviceAllowedFor(cfg, 'other'), false)
})

test('服务管理器：保存定义、启动记录 uid/状态、关闭更新状态', () => {
  const root = tempDir('manage')
  const file = path.join(root, 'services.json')
  let alive = true
  const manager = createServiceManager({
    file,
    logDir: path.join(root, 'logs'),
    platform: 'linux',
    now: () => 1700000000000,
    randomId: () => 'abc123',
    spawnFn: () => ({ pid: 4321, once() {}, unref() {} }),
    spawnSyncFn: () => {},
    killFn: () => { alive = false; return true },
    isAliveFn: () => alive,
  })
  try {
    const saved = manager.saveDefinitions([{ id: 'nginx', name: 'Nginx', command: 'nginx' }])
    assert.equal(saved.ok, true)
    assert.equal(manager.definitions()[0].id, 'nginx')

    const started = manager.start(manager.definitions()[0], { sessionId: 'sess-1' })
    assert.equal(started.ok, true)
    assert.match(started.record.uid, /^svc-/)
    assert.equal(started.record.status, 'running')
    assert.equal(started.record.pid, 4321)
    assert.equal(started.record.sessionId, 'sess-1')
    assert.equal(started.record.command, undefined, '公开记录不暴露命令原文')

    assert.equal(manager.listRecords().length, 1)
    const found = manager.getRecord(started.record.uid)
    assert.equal(found.status, 'running')

    const stopped = manager.stop(started.record.uid)
    assert.equal(stopped.ok, true)
    assert.equal(stopped.record.status, 'stopped')
    assert.equal(manager.listRecords()[0].status, 'stopped')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
