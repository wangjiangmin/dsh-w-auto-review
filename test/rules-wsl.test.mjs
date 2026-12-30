// test/rules-wsl.test.mjs —— WSL（UNC 工作区根）下的受控文件操作判定
// 运行：node --test test/rules-wsl.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'

import { isScopedFileOp } from '../dist/rules/index.js'

const WSL_ROOT = '\\\\wsl.localhost\\arch\\home\\wjm\\workspace\\vscode-workspace\\web-workspace'

test('WSL 会话：cd + trash-put 相对路径 + echo 判为受控文件操作', () => {
  const command =
    'cd /home/wjm/workspace/vscode-workspace/web-workspace/dji-debug/dji-sk2-demo && ls -A docs; trash-put web/src/api web/src/store web/src/styles; echo cleaned'
  assert.equal(isScopedFileOp(command, { workspaceRoot: WSL_ROOT }), true)
})

test('WSL 会话：trash-put 指向工作区外仍不直通', () => {
  assert.equal(isScopedFileOp('trash-put /opt/outside/data.txt', { workspaceRoot: WSL_ROOT }), false)
})

test('WSL 会话：工作区内绝对路径的 trash-put 直通', () => {
  assert.equal(
    isScopedFileOp('trash-put /home/wjm/workspace/vscode-workspace/web-workspace/dji-debug/tmp/a.txt', { workspaceRoot: WSL_ROOT }),
    true,
  )
})