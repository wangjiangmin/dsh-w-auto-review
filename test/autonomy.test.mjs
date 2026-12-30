/**
 * test/autonomy.test.mjs —— 自主模式（lib/autonomy.js + /auto-review auto）
 *
 * 覆盖：goal 创建/暂停桥接、目标推导、stat 渲染、熔断、宿主无 goal 服务时的报错。
 * 运行：node --test --experimental-test-isolation=none test/autonomy.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, Config } from '../dist/index.js'
import { DEFAULTS } from '../dist/config/index.js'
import { makeAgent, makeApproval, makeCommands, makeCtx, makeExec, makeLlm, makeSession, streamChunks } from './_fake.mjs'

const allowJson = () => streamChunks(JSON.stringify({ decision: 'allow' }))
const denyJson = () => streamChunks(JSON.stringify({ decision: 'deny', reason: '测试拒绝' }))

/** 假的 goal 服务：记录调用，模拟 create/resume/pause/get。 */
function makeGoals(initial) {
  const calls = []
  let current = initial
  return {
    calls,
    get: () => current,
    create(agent, request) {
      calls.push(['create', request])
      current = {
        id: 'goal-test',
        revision: 1,
        objective: request.objective,
        phase: 'active',
        activation: 'armed',
        maxGoalRounds: request.maxGoalRounds ?? 256,
        roundsStarted: 0,
      }
      return current
    },
    resume(agent, ref) {
      calls.push(['resume', ref])
      current = { ...current, revision: current.revision + 1, phase: 'active', activation: 'armed' }
      return current
    },
    pause(agent, ref) {
      calls.push(['pause', ref])
      current = { ...current, revision: current.revision + 1, phase: 'paused', activation: 'disarmed' }
      return current
    },
  }
}

/** 组装一次完整挂载，返回命令调用器。 */
function mount({ goals, messages = [], patch = {} } = {}) {
  const session = makeSession({ messages })
  const commands = makeCommands()
  const ctx = makeCtx({
    session,
    commands,
    approval: makeApproval({ policy: 'ask' }),
    llm: makeLlm(allowJson()),
    services: { goals },
  })
  const config = { ...structuredClone(DEFAULTS), ...patch }
  apply(ctx, config)
  const command = commands.list().find((c) => c.name === 'auto-review')
  const run = async (rawInput) => command.handler({ agent: makeAgent(session), session, rawInput, signal: new AbortController().signal })
  return { ctx, session, run, goals }
}

test('Config 带 autonomy 默认护栏值', () => {
  const config = Config({})
  assert.equal(config.autonomy.maxGoalRounds, 40)
  assert.equal(config.autonomy.maxTotalReviews, 2000)
  assert.equal(config.autonomy.maxConsecutiveDenials, 3)
  assert.equal(config.autonomy.maxWallClockMinutes, 120)
})

test('auto on：用最近一条用户消息作为 goal 目标', async () => {
  const goals = makeGoals()
  const { run } = mount({
    goals,
    messages: [
      { role: 'user', content: [{ type: 'text', text: '把插件文档补齐' }] },
      { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
    ],
  })
  const result = await run('/auto-review auto on')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /自主模式已开启/)
  const created = goals.calls.find(([kind]) => kind === 'create')
  assert.ok(created, '必须调用 goals.create')
  assert.equal(created[1].objective, '把插件文档补齐')
  assert.equal(created[1].maxGoalRounds, 40)
})

test('auto on：既无用户消息也无配置目标时明确报错', async () => {
  const goals = makeGoals()
  const { run } = mount({ goals })
  const result = await run('/auto-review auto on')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /需要一个目标/)
})

test('auto on：配置了 autonomy.objective 时优先用它', async () => {
  const goals = makeGoals()
  const { run } = mount({ goals, patch: { autonomy: { ...structuredClone(DEFAULTS.autonomy), objective: '整理审计日志' } } })
  await run('/auto-review auto on')
  const created = goals.calls.find(([kind]) => kind === 'create')
  assert.equal(created[1].objective, '整理审计日志')
})

test('auto off：暂停 goal 并说明可再次开启', async () => {
  const goals = makeGoals()
  const { run } = mount({ goals, messages: [{ role: 'user', content: '继续' }] })
  await run('/auto-review auto on')
  const result = await run('/auto-review auto off')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已暂停/)
  assert.ok(goals.calls.some(([kind]) => kind === 'pause'))
})

test('auto stat：显示开启状态、护栏计数与 goal 轮次', async () => {
  const goals = makeGoals()
  const { run } = mount({ goals, messages: [{ role: 'user', content: '继续' }] })
  await run('/auto-review auto on')
  const result = await run('/auto-review auto stat')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /自主模式：开启/)
  assert.match(result.text, /审查 0\/2000/)
  assert.match(result.text, /宿主 goal：active \/ armed/)
})

test('宿主没有 goal 服务时 auto on 报错而不是假装成功', async () => {
  const { run } = mount({ goals: undefined, messages: [{ role: 'user', content: '继续' }] })
  const result = await run('/auto-review auto on')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /goal 服务/)
})

test('熔断：连续拒绝达到阈值后暂停 goal 并落 breach 审计', async () => {
  const goals = makeGoals()
  const session = makeSession({ messages: [{ role: 'user', content: '继续' }] })
  const commands = makeCommands()
  const ctx = makeCtx({
    session,
    commands,
    approval: makeApproval({ policy: 'ask' }),
    llm: makeLlm(denyJson()),
    services: { goals },
  })
  const config = {
    ...structuredClone(DEFAULTS),
    aiDenyAction: 'deny',
    reviewWorkspaceWrites: true,
  }
  apply(ctx, config)
  const command = commands.list().find((c) => c.name === 'auto-review')
  await command.handler({ agent: makeAgent(session), session, rawInput: '/auto-review auto on', signal: new AbortController().signal })

  for (let i = 0; i < 3; i += 1) {
    await ctx.emitPreExecute(makeExec({ agent: makeAgent(session), name: 'ops_write_file', arguments: { path: `f${i}.txt`, content: 'x' } }))
  }
  assert.ok(goals.calls.some(([kind]) => kind === 'pause'), '达到阈值后必须暂停 goal')
})
