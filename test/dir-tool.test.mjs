/**
 * test/dir-tool.test.mjs —— 会话目录授权工具 wjm_request_dir（v0.9.41）。
 *
 * 断言：
 *  - 工具契约与输出渲染可读
 *  - 工作区内/已生效目录直接返回，不打扰用户
 *  - 非法路径、非目录、插件关闭、无会话/子代理/无工作区、超上限一律不写入
 *  - 用户明确「允许」后才写入本会话覆盖并同步沙箱；拒绝/取消/服务缺失/抛错不写入
 *  - 已列入但未启用的目录，允许后启用且不重复追加
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DIR_TOOL_NAME, createDirTool } from '../dist/tools/dir.js'
import { MAX_ALLOWED_DIRS } from '../dist/client/session-settings.js'

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-dir-tool-'))
let seq = 0

function freshDir(label = 'dir') {
  seq += 1
  const dir = path.join(TMP_ROOT, `case-${seq}-${label}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function real(p) {
  return fs.realpathSync.native(p)
}

function makeTool(overrides = {}) {
  const state = {
    sessionId: 'sess-1',
    workspace: overrides.workspace ?? freshDir('ws'),
    outside: overrides.outside ?? freshDir('outside'),
    cfg: overrides.cfg ?? { enabled: true, allowedDirsEnabled: false, allowedDirs: [] },
    askCalls: [],
    setCalls: [],
    syncCalls: [],
    warnings: [],
    infos: [],
  }
  const session = overrides.session ?? { id: 'sess-1', header: {} }
  const tool = createDirTool({
    workspaceRootOf: () => state.workspace,
    effectiveConfigOf: async () => state.cfg,
    sessionIdOf: () => state.sessionId,
    setOverride: (sessionId, patch) => {
      state.setCalls.push({ sessionId, patch })
      return { ok: true }
    },
    syncAllowedDirs: async (sessionId) => {
      state.syncCalls.push(sessionId)
    },
    askUser: async (request) => {
      state.askCalls.push(request)
      return { answers: [{ id: 'wjm-request-dir', selected: ['允许'] }] }
    },
    logger: {
      warn: (message, error) => state.warnings.push([message, error]),
      info: (message) => state.infos.push(message),
    },
    ...overrides.deps,
  })
  const exec = { agent: { session }, signal: new AbortController().signal }
  return { tool, state, exec, session }
}

test('契约：wjm_request_dir 参数必填 path、输出 ok/message、渲染可读', () => {
  const { tool } = makeTool()
  assert.equal(tool.name, DIR_TOOL_NAME)
  assert.equal(DIR_TOOL_NAME, 'wjm_request_dir')
  assert.deepEqual(tool.parameters.required, ['path'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.output.schema.required, ['ok', 'message'])
  assert.equal(tool.output.schema.additionalProperties, false)
  assert.match(tool.description, /outside-workspace directory/)
  assert.match(tool.description, /explicitly approve/)
  assert.match(tool.description, /Never assume approval/)
  const rendered = tool.output.render({}, { ok: true, message: '已加入本会话目录白名单并启用：/x' })
  assert.match(rendered[0].text, /已加入本会话目录白名单并启用/)
})

test('工作区内目录直接返回，不询问用户也不写入', async () => {
  const { tool, state, exec } = makeTool()
  const inside = freshDir('inside')
  state.workspace = path.dirname(inside)
  const result = await tool.execute({ path: inside }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'inside-workspace')
  assert.equal(state.askCalls.length, 0)
  assert.equal(state.setCalls.length, 0)
  assert.equal(state.syncCalls.length, 0)
})

test('非法路径、非目录：拒绝且不询问、不写入', async () => {
  const { tool, state, exec } = makeTool()
  const bad = freshDir('bad')
  const cases = [
    [{}, /path 不能为空/],
    [{ path: 'relative/dir' }, /绝对路径/],
    [{ path: 'a\u0000b' }, /控制字符/],
    [{ path: path.join(bad, 'x'.repeat(520)) }, /过长/],
    [{ path: path.join(bad, 'missing') }, /不存在或无法访问/],
  ]
  for (const [args, pattern] of cases) {
    const result = await tool.execute(args, exec)
    assert.equal(result.ok, false)
    assert.match(result.message, pattern)
  }
  const file = path.join(bad, 'file.txt')
  fs.writeFileSync(file, 'x')
  const notDir = await tool.execute({ path: file }, exec)
  assert.equal(notDir.ok, false)
  assert.equal(notDir.status, 'not-directory')
  assert.equal(state.askCalls.length, 0)
  assert.equal(state.setCalls.length, 0)
})

test('允许流程：征得用户允许后写入本会话覆盖、启用白名单并同步沙箱', async () => {
  const { tool, state, exec, session } = makeTool()
  const target = real(state.outside)
  const result = await tool.execute({ path: state.outside, reason: '需要读取外部数据集' }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'allowed')
  assert.equal(result.path, target)
  assert.equal(state.askCalls.length, 1)
  const request = state.askCalls[0]
  assert.equal(request.agent, exec.agent)
  assert.equal(request.signal, exec.signal)
  assert.equal(request.questions.length, 1)
  const question = request.questions[0]
  assert.equal(question.id, 'wjm-request-dir')
  assert.match(question.question, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(question.detail, /申请原因：需要读取外部数据集/)
  assert.deepEqual(question.options.map((item) => item.label), ['允许', '拒绝'])
  assert.equal(question.multiSelect, false)
  assert.deepEqual(state.setCalls, [{
    sessionId: 'sess-1',
    patch: { allowedDirsEnabled: true, allowedDirs: [target] },
  }])
  assert.deepEqual(state.syncCalls, ['sess-1'])
  assert.equal(state.infos.length, 1)
  assert.equal(session.id, 'sess-1')
})

test('已列入且生效：直接返回 already-allowed，不重复询问', async () => {
  const { tool, state, exec } = makeTool()
  const target = real(state.outside)
  state.cfg = { enabled: true, allowedDirsEnabled: true, allowedDirs: [target] }
  const result = await tool.execute({ path: state.outside }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'already-allowed')
  assert.equal(state.askCalls.length, 0)
  assert.equal(state.setCalls.length, 0)
})

test('已列入但白名单未启用：询问后开启并保留原列表、不重复追加', async () => {
  const { tool, state, exec } = makeTool()
  const target = real(state.outside)
  const other = path.join(TMP_ROOT, 'other-existing')
  state.cfg = { enabled: true, allowedDirsEnabled: false, allowedDirs: [other, target] }
  const result = await tool.execute({ path: state.outside }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'allowed')
  assert.deepEqual(state.setCalls, [{
    sessionId: 'sess-1',
    patch: { allowedDirsEnabled: true, allowedDirs: [other, target] },
  }])
})

test('用户拒绝：返回 denied，不写入、不同步', async () => {
  const { tool, state, exec } = makeTool({
    deps: {
      askUser: async () => ({ answers: [{ id: 'wjm-request-dir', selected: ['拒绝'] }] }),
    },
  })
  const result = await tool.execute({ path: state.outside }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.status, 'denied')
  assert.equal(state.setCalls.length, 0)
  assert.equal(state.syncCalls.length, 0)
})

test('取消/空答案：返回 cancelled，不写入', async () => {
  const empty = makeTool({
    deps: { askUser: async () => ({ answers: [] }) },
  })
  const result = await empty.tool.execute({ path: empty.state.outside }, empty.exec)
  assert.equal(result.ok, false)
  assert.equal(result.status, 'cancelled')
  assert.equal(empty.state.setCalls.length, 0)

  const aborted = new AbortController()
  aborted.abort()
  const { tool, state } = makeTool({
    deps: {
      askUser: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error },
    },
  })
  const cancelled = await tool.execute({ path: state.outside }, { agent: { session: { id: 'sess-1', header: {} } }, signal: aborted.signal })
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(state.setCalls.length, 0)
})

test('没有用户问答服务（NO_PROVIDER）：返回 unavailable，不写入', async () => {
  const { tool, state, exec } = makeTool({
    deps: {
      askUser: async () => { const error = new Error('no provider'); error.code = 'NO_PROVIDER'; throw error },
    },
  })
  const result = await tool.execute({ path: state.outside }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.status, 'unavailable')
  assert.match(result.message, /没有可用的用户问答服务/)
  assert.equal(state.setCalls.length, 0)
})

test('询问过程抛未知错误：返回 failed，附原因且不写入', async () => {
  const { tool, state, exec } = makeTool({
    deps: { askUser: async () => { throw new Error('UI 崩了') } },
  })
  const result = await tool.execute({ path: state.outside }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.match(result.message, /请求用户授权失败：UI 崩了/)
  assert.equal(state.setCalls.length, 0)
  assert.equal(state.warnings.length, 1)
})

test('插件已关闭、无会话、子代理、无工作区：均拒绝且不询问', async () => {
  const disabled = makeTool()
  disabled.state.cfg = { enabled: false, allowedDirsEnabled: false, allowedDirs: [] }
  const r1 = await disabled.tool.execute({ path: disabled.state.outside }, disabled.exec)
  assert.equal(r1.ok, false)
  assert.equal(r1.status, 'disabled')
  assert.equal(disabled.state.askCalls.length, 0)

  const noSession = makeTool({ deps: { sessionIdOf: () => undefined } })
  const r2 = await noSession.tool.execute({ path: noSession.state.outside }, noSession.exec)
  assert.equal(r2.ok, false)
  assert.match(r2.message, /无法识别当前会话/)

  const subagent = makeTool({ session: { id: 'sub-1', header: { origin: 'subagent' } } })
  const r3 = await subagent.tool.execute({ path: subagent.state.outside }, subagent.exec)
  assert.equal(r3.ok, false)
  assert.match(r3.message, /子代理会话不能申请/)

  const noWorkspace = makeTool({ deps: { workspaceRootOf: () => undefined } })
  const r4 = await noWorkspace.tool.execute({ path: noWorkspace.state.outside }, noWorkspace.exec)
  assert.equal(r4.ok, false)
  assert.match(r4.message, /无法确定当前会话工作区/)
  for (const item of [disabled, noSession, subagent, noWorkspace]) {
    assert.equal(item.state.setCalls.length, 0)
  }
})

test('白名单达到上限：拒绝申请，不询问', async () => {
  const { tool, state, exec } = makeTool()
  state.cfg = {
    enabled: true,
    allowedDirsEnabled: true,
    allowedDirs: Array.from({ length: MAX_ALLOWED_DIRS }, (_, i) => path.join(TMP_ROOT, `limit-${i}`)),
  }
  const result = await tool.execute({ path: state.outside }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.status, 'limit')
  assert.match(result.message, new RegExp(`上限（${MAX_ALLOWED_DIRS} 个）`))
  assert.equal(state.askCalls.length, 0)
  assert.equal(state.setCalls.length, 0)
})

test('写入失败或抛错：返回 write-failed，不调用 sync', async () => {
  const rejected = makeTool({
    deps: { setOverride: () => ({ ok: false, errors: [{ key: 'allowedDirs', message: '磁盘满' }] }) },
  })
  const r1 = await rejected.tool.execute({ path: rejected.state.outside }, rejected.exec)
  assert.equal(r1.ok, false)
  assert.equal(r1.status, 'write-failed')
  assert.match(r1.message, /磁盘满/)
  assert.equal(rejected.state.syncCalls.length, 0)

  const thrown = makeTool({
    deps: { setOverride: () => { throw new Error('EACCES') } },
  })
  const r2 = await thrown.tool.execute({ path: thrown.state.outside }, thrown.exec)
  assert.equal(r2.ok, false)
  assert.equal(r2.status, 'write-failed')
  assert.match(r2.message, /EACCES/)
  assert.equal(thrown.state.syncCalls.length, 0)
})

test('同步沙箱失败不影响已写入的授权结果', async () => {
  const { tool, state, exec } = makeTool({
    deps: {
      syncAllowedDirs: async () => { throw new Error('sandbox unavailable') },
    },
  })
  const result = await tool.execute({ path: state.outside }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'allowed')
  assert.equal(state.setCalls.length, 1)
  assert.equal(state.warnings.length, 1)
})

test('路径经真实路径归一：带 .. 的输入写入规范目录；重复目录不重复追加', async () => {
  const { tool, state, exec } = makeTool()
  const target = real(state.outside)
  const messy = path.join(state.outside, '.', '..', path.basename(state.outside))
  const result = await tool.execute({ path: messy }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.path, target)
  assert.deepEqual(state.setCalls[0].patch.allowedDirs, [target])
})
