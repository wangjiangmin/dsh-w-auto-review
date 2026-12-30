/**
 * test/delete-tool.test.mjs —— 插件自带删除工具 wjm_delete（v0.9.35 内化回收站）。
 *
 * 断言：
 *  - 工具名与参数/输出契约（工作区范围、可恢复删除）
 *  - 无工作区、`..` 越界、工作区根目录 一律拒绝且不外发删除
 *  - 工作区外经 AI 审批放行后才允许删除；磁盘根目录/家目录即使批准也拒绝
 *  - 内化 recycle 实现被调用（路径、上限），失败时给出可读原因
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import { DELETE_TOOL_NAME, createDeleteTool } from '../dist/tools/delete.js'

const ROOT = path.join(os.tmpdir(), 'wjm-delete-tool-ws')

function makeTool(overrides = {}) {
  const calls = []
  const tool = createDeleteTool({
    workspaceRootOf: () => ROOT,
    trash: { platform: process.platform === 'win32' ? 'win32' : 'posix', maxBytes: 4096, maxEntries: 10 },
    recycle: async (input) => {
      calls.push(input)
      return { moved: input.paths, refused: [] }
    },
    ...overrides,
  })
  return { tool, calls }
}

test('契约：wjm_delete 参数必填 paths、输出 ok/moved/refused、渲染可读', () => {
  const { tool } = makeTool()
  assert.equal(tool.name, DELETE_TOOL_NAME)
  assert.equal(DELETE_TOOL_NAME, 'wjm_delete')
  assert.deepEqual(tool.parameters.required, ['paths'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.output.schema.required, ['ok', 'moved', 'refused'])
  assert.match(tool.description, /Windows Recycle Bin, Linux Trash, or macOS Trash/)
  assert.match(tool.description, /Use this tool for every deletion/)
  assert.match(tool.description, /Deleting outside the session workspace or a whitelisted directory requires review approval/)
  assert.match(tool.description, /Do not use shell delete commands/)
  assert.match(tool.description, /refused instead of permanently deleted/)
  const rendered = tool.output.render({}, { ok: true, moved: ['a.txt'], refused: [] })
  assert.match(rendered[0].text, /已移入回收站.*a\.txt/)
})

test('正常删除：调用内化 recycle 并传上限', async () => {
  const { tool, calls } = makeTool()
  const target = path.join(ROOT, 'a.txt')
  const result = await tool.execute({ paths: [target], maxBytes: 1024 }, {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.moved, [target])
  assert.deepEqual(result.refused, [])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].paths, [target])
  assert.equal(calls[0].maxBytes, 1024)
  assert.equal(calls[0].maxEntries, 10)
})

test('没有工作区：拒绝全部目标，不执行删除', async () => {
  const { tool, calls } = makeTool({ workspaceRootOf: () => undefined })
  const result = await tool.execute({ paths: ['a.txt'] }, {})
  assert.equal(result.ok, false)
  assert.deepEqual(result.moved, [])
  assert.match(result.refused[0].reason, /没有工作区/)
  assert.equal(calls.length, 0)
})

test('工作区外与 `..` 越界一律拒绝（词法归一化后判断）', async () => {
  const { tool, calls } = makeTool()
  const result = await tool.execute({
    paths: [path.join(ROOT, '..', 'outside.txt'), path.join(os.tmpdir(), 'other-dir', 'x.txt')],
  }, {})
  assert.equal(result.ok, false)
  assert.match(result.refused[0].reason, /工作区外/)
  assert.match(result.refused[1].reason, /工作区外/)
  assert.equal(calls.length, 0)
})

test('工作区外经审批回调放行后允许删除；无审批仍拒绝；根目录/家目录即使批准也拒绝', async () => {
  const approve = makeTool({ consumeOutsideApproval: () => true })
  const outside = path.join(os.tmpdir(), 'approved-outside', 'x.txt')
  const allowed = await approve.tool.execute({ paths: [outside] }, { callId: 'c-1' })
  assert.equal(allowed.ok, true)
  assert.deepEqual(approve.calls[0].paths, [outside])

  const denied = makeTool({ consumeOutsideApproval: () => false })
  const blocked = await denied.tool.execute({ paths: [outside] }, { callId: 'c-2' })
  assert.equal(blocked.ok, false)
  assert.match(blocked.refused[0].reason, /工作区外/)
  assert.equal(denied.calls.length, 0)

  const home = await approve.tool.execute({ paths: [os.homedir()] }, { callId: 'c-3' })
  assert.equal(home.ok, false)
  assert.match(home.refused[0].reason, /根目录|家目录/)
})

test('工作区根目录本身不允许删除', async () => {
  const { tool, calls } = makeTool()
  const result = await tool.execute({ paths: [ROOT] }, {})
  assert.equal(result.ok, false)
  assert.match(result.refused[0].reason, /工作区根目录/)
  assert.equal(calls.length, 0)
})

test('回收站实现抛错：返回 ok=false 与可读原因', async () => {
  const { tool } = makeTool({
    recycle: async () => { throw new Error('disk full') },
  })
  const result = await tool.execute({ paths: [path.join(ROOT, 'gone.txt')] }, {})
  assert.equal(result.ok, false)
  assert.equal(result.moved.length, 0)
  assert.ok(result.refused.length >= 1)
  assert.match(result.refused[0].reason, /回收站删除失败：disk full/)
})

test('回收站拒绝部分目标：ok=false 并保留拒绝原因', async () => {
  const { tool } = makeTool({
    recycle: async ({ paths }) => ({ moved: [], refused: paths.map((p) => ({ path: p, reason: '目标不存在' })) }),
  })
  const target = path.join(ROOT, 'gone.txt')
  const result = await tool.execute({ paths: [target] }, {})
  assert.equal(result.ok, false)
  assert.deepEqual(result.moved, [])
  assert.equal(result.refused[0].reason, '目标不存在')
})

test('批量：重复路径去重、父目录覆盖子项，只提交一次', async () => {
  const parent = path.join(ROOT, 'batch', 'dir')
  const child = path.join(parent, 'child.txt')
  const { tool, calls } = makeTool()
  const result = await tool.execute({ paths: [child, parent, parent, path.join(ROOT, 'batch', 'other.txt')] }, {})
  assert.equal(result.ok, true)
  assert.deepEqual(calls[0].paths, [parent, path.join(ROOT, 'batch', 'other.txt')])
  assert.deepEqual(result.moved, [parent, path.join(ROOT, 'batch', 'other.txt')])
  assert.deepEqual(result.refused, [])
})

test('会话级目录白名单：额外根内允许（进入回收站），额外根自身与根外仍拒绝', async () => {
  const extraRoot = path.join(os.tmpdir(), 'wjm-delete-tool-extra')
  const { tool, calls } = makeTool({ extraRootsOf: async () => [extraRoot] })
  const inside = path.join(extraRoot, 'inside.txt')
  const allowed = await tool.execute({ paths: [inside] }, {})
  assert.equal(allowed.ok, true)
  assert.deepEqual(calls[0].paths, [inside])
  const rootItself = await tool.execute({ paths: [extraRoot] }, {})
  assert.match(rootItself.refused[0].reason, /根目录/)
  const outside = await tool.execute({ paths: [path.join(os.tmpdir(), 'still-outside', 'x.txt')] }, {})
  assert.match(outside.refused[0].reason, /工作区外/)
})
