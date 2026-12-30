import assert from 'node:assert/strict'
import test from 'node:test'

import { collectScriptPreviews, parseWslUncPath } from '../dist/review/index.js'

test('parseWslUncPath 把 \\\\wsl.localhost 拆成发行版 + Linux 路径', () => {
  assert.deepEqual(
    parseWslUncPath('\\\\wsl.localhost\\arch\\home\\wjm\\proj\\deploy.sh'),
    { distro: 'arch', linuxPath: '/home/wjm/proj/deploy.sh' },
  )
  assert.deepEqual(
    parseWslUncPath('\\\\wsl$\\Ubuntu\\mnt\\c\\a.sh'),
    { distro: 'Ubuntu', linuxPath: '/mnt/c/a.sh' },
  )
  assert.deepEqual(parseWslUncPath('\\\\wsl.localhost\\arch'), { distro: 'arch', linuxPath: '/' })
  assert.equal(parseWslUncPath('C:\\tmp\\a.sh'), undefined)
  assert.equal(parseWslUncPath(''), undefined)
})

test('collectScriptPreviews：UNC 直读失败时用 wsl.exe 兜底读正文并算哈希', async () => {
  const exec = {
    arguments: { command: 'cd /__wjm_probe__ && ./deploy.sh backend' },
  }
  const cwd = '\\\\wsl.localhost\\arch\\__wjm_probe__'
  const body = Buffer.from('#!/bin/sh\n# REASON: 部署到测试服\nssh deploy@test "systemctl restart api"\n', 'utf8')
  const { previews, unresolved } = await collectScriptPreviews(exec, cwd, {}, {
    wslCat: async () => body,
    wslExists: async () => true,
  })
  assert.equal(previews.length, 1)
  assert.equal(previews[0].path, '\\\\wsl.localhost\\arch\\__wjm_probe__\\deploy.sh')
  assert.match(previews[0].preview, /REASON/u)
  assert.equal(previews[0].sha256.length, 64)
  assert.equal(previews[0].size, body.length)
  assert.deepEqual(unresolved, [])
})

test('collectScriptPreviews：两种读法都失败但文件确实存在 → unresolved unreadable', async () => {
  const exec = {
    arguments: { command: 'cd /__wjm_probe__ && ./deploy.sh' },
  }
  const cwd = '\\\\wsl.localhost\\arch\\__wjm_probe__'
  const { previews, unresolved } = await collectScriptPreviews(exec, cwd, {}, {
    wslCat: async () => undefined,
    wslExists: async () => true,
  })
  assert.deepEqual(previews, [])
  assert.equal(unresolved.length, 1)
  assert.equal(unresolved[0].path, '\\\\wsl.localhost\\arch\\__wjm_probe__\\deploy.sh')
  assert.equal(unresolved[0].reason, 'unreadable')
})

test('collectScriptPreviews：文件不存在时静默跳过（不误报盲审）', async () => {
  const exec = {
    arguments: { command: 'cd /__wjm_probe__ && ./missing.sh' },
  }
  const cwd = '\\\\wsl.localhost\\arch\\__wjm_probe__'
  const { previews, unresolved } = await collectScriptPreviews(exec, cwd, {}, {
    wslCat: async () => undefined,
    wslExists: async () => false,
  })
  assert.deepEqual(previews, [])
  assert.deepEqual(unresolved, [])
})