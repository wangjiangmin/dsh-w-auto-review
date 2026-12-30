/**
 * test/reload.test.mjs —— 热重载与既有会话兼容性。
 *
 * 覆盖三件事（用户 m01365 的要求）：
 * 1. 热重载：同一个 ctx 被再次 `apply()` 时，旧实例的监听与命令必须被回收，
 *    不能出现「两个处理器同时审查」「同一条命令注册两次」；
 * 2. 旧会话：插件加载**之前**就已存在的会话，加载后照样被审查；
 * 3. 文本载荷：文档 / 上下文里提到凭据路径或危险命令字样时，不能被规则层硬拒（改交 AI 判别）。
 *
 * 运行：node --test --experimental-test-isolation=none test/reload.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../dist/index.js'
import { DEFAULTS } from '../dist/config/index.js'
import {
  makeAgent,
  makeApproval,
  makeCommands,
  makeCtx,
  makeExec,
  makeLlm,
  makeSession,
  streamChunks,
} from './_fake.mjs'

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-auto-review-reload-'))

let seq = 0
function freshDir() {
  seq += 1
  const dir = path.join(TMP_ROOT, `case-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 完整配置：持久化与日志落临时目录，绝不碰 ~/.dsh。 */
function makeConfig(dir, patch = {}) {
  return { ...structuredClone(DEFAULTS), reviewWorkspaceWrites: true, stateFile: path.join(dir, 'state.json'), logDir: path.join(dir, 'logs'), ...patch }
}

const allowJson = () => streamChunks(JSON.stringify({ decision: 'allow' }))
const denyJson = () => streamChunks(JSON.stringify({ decision: 'deny', reason: '测试拒绝' }))

function makeDefaultSession(overrides = {}) {
  return makeSession({ config: { provider: 'test-provider', model: 'test-model' }, ...overrides })
}

/** 组装实例（不调用 apply，便于先造「旧会话」）。 */
function makeHarness(options = {}) {
  const dir = freshDir()
  const session = options.session ?? makeDefaultSession()
  const llm = options.llm ?? makeLlm(allowJson())
  const approval = options.approval ?? makeApproval()
  const commands = options.commands ?? makeCommands()
  const ctx = makeCtx({ session, approval, llm, commands })
  const config = makeConfig(dir, options.config ?? {})
  return { ctx, config, session, llm, approval, commands, dir }
}

/** 当前注册的 tools/pre-execute 监听器数量。 */
function preExecuteCount(ctx) {
  return ctx.__listeners.filter((entry) => entry.name === 'tools/pre-execute').length
}

// ---------------------------------------------------------------------------
test('热重载：同一 ctx 再次 apply，监听器与命令都只有一份', async () => {
  const harness = makeHarness()
  const { ctx, config, session, llm } = harness

  apply(ctx, config)
  assert.equal(preExecuteCount(ctx), 1)
  const firstCommand = ctx.commands.find('auto-review')
  assert.ok(firstCommand !== undefined, '首次挂载后应注册 /auto-review')

  // 模拟 HMR：同一个 ctx 再挂一次（宿主可能复用 ctx，也可能只是重新 import 后重跑 apply）
  apply(ctx, config)
  assert.equal(preExecuteCount(ctx), 1, '热重载后不能出现两个 pre-execute 处理器')
  assert.equal(ctx.commands.list().filter((d) => d.name === 'auto-review').length, 1)

  // 一次调用只应触发一次审查（若双挂载会变成两次）
  llm.calls.length = 0
  const res = await ctx.emitPreExecute(makeExec({ agent: makeAgent(session), name: 'ops_write_file', arguments: { path: 'a.txt', content: 'hi' } }))
  assert.equal(res.kind, 'allow')
  assert.equal(llm.calls.length, 1)
})

test('热重载：配置未变时会话级状态保留（会话审查路由在重载后仍生效）', async () => {
  const harness = makeHarness()
  const { ctx, config, session, llm } = harness

  apply(ctx, config)
  const model = await ctx.commands.execute(makeAgent(session), 'auto-review model override-provider/override-model')
  assert.equal(model.kind, 'success')

  apply(ctx, config) // 配置文件没变 → 复用 state
  llm.calls.length = 0
  const res = await ctx.emitPreExecute(makeExec({ agent: makeAgent(session), name: 'ops_write_file', arguments: { path: 'a.txt', content: 'hi' } }))
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'override-provider', '重载后会话级路由覆盖必须保留')
  assert.equal(llm.calls[0].model, 'override-model')
})

test('热重载：配置变化时按新配置生效', async () => {
  const harness = makeHarness()
  const { ctx, config, session, llm } = harness

  apply(ctx, config)
  apply(ctx, { ...config, enabled: false }) // 全局关闭
  llm.calls.length = 0
  const res = await ctx.emitPreExecute(makeExec({ agent: makeAgent(session), name: 'ops_write_file', arguments: { path: 'a.txt', content: 'hi' } }))
  assert.equal(res.kind, 'allow')
  assert.equal(llm.calls.length, 0, 'enabled=false 时不应再调用审查模型')
})

test('旧会话：插件加载前创建的会话，加载后照样被审查', async () => {
  const oldSession = makeDefaultSession({ id: 'sess-created-before-load' })
  const harness = makeHarness({ session: oldSession })
  const { ctx, config, llm } = harness

  // 关键：会话对象在 apply 之前就存在（模拟「旧会话」）
  apply(ctx, config)

  const res = await ctx.emitPreExecute(makeExec({
    agent: makeAgent(oldSession),
    name: 'ops_write_file',
    arguments: { path: 'legacy.txt', content: 'x' },
  }))
  assert.equal(res.kind, 'allow')
  assert.equal(llm.calls.length, 1, '旧会话的工具调用应被审查一次')
  assert.equal(llm.calls[0].sessionId, oldSession.id)
})

test('文本载荷不被危险正则误伤：compress 正文提到凭据路径 → 直通，不误拒也不白付审查', async () => {
  const llm = makeLlm(denyJson())
  const harness = makeHarness({ llm })
  const { ctx, config, session } = harness
  apply(ctx, config)

  const res = await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'compress',
    // 正文里出现凭据路径与危险命令字样，这是文档内容，不是要执行的命令
    arguments: { content: '备份说明：把 ~/.ssh/id_rsa 收好；不要执行 rm -rf / 。' },
  }))
  assert.equal(res.kind, 'allow', '纯上下文工具应直通，不能被规则层误拒')
  assert.equal(llm.calls.length, 0)
})

test('文件正文提到危险命令 → 交 AI 审查而非规则层硬拒', async () => {
  const llm = makeLlm(allowJson())
  const harness = makeHarness({ llm })
  const { ctx, config, session } = harness
  apply(ctx, config)

  const res = await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_write_file',
    arguments: { path: 'notes.md', content: '应急处置：必要时 rm -rf /tmp/x，切勿 rm -rf / 。' },
  }))
  assert.equal(res.kind, 'allow', '写入的正文是数据，应由 AI 判断而不是正则硬拒')
  assert.equal(llm.calls.length, 1)
})

test('敏感路径仍然硬拒：读取凭据的 path 参数不受文本豁免影响', async () => {
  const harness = makeHarness()
  const { ctx, config, session } = harness
  apply(ctx, config)

  const res = await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'read',
    arguments: { path: 'C:\\Users\\wjm\\.ssh\\id_rsa' },
  }))
  assert.equal(res.kind, 'deny')
  assert.match(res.reason, /敏感路径/)
})

test('热重载：命令被旧插件占用时不连坐审查功能', async () => {
  const harness = makeHarness()
  const { ctx, config, session, llm } = harness

  // 先塞一个同名命令，模拟旧的 dsh-auto-review 仍占着 /auto-review
  ctx.commands.register({ name: 'auto-review', description: '旧插件', handler: () => ({ kind: 'success' }) })
  apply(ctx, config) // 注册失败只会 warn
  assert.equal(preExecuteCount(ctx), 1, '命令冲突不应影响审查监听器')

  llm.calls.length = 0
  const res = await ctx.emitPreExecute(makeExec({ agent: makeAgent(session), name: 'ops_write_file', arguments: { path: 'a.txt', content: 'hi' } }))
  assert.equal(res.kind, 'allow')
  assert.equal(llm.calls.length, 1)
})