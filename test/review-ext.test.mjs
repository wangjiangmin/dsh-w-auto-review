// test/review-ext.test.mjs —— v0.7.2 审查层修复的回归测试（A/B/D3/D6）
//
// 覆盖基线 docs/design/v0.7.2-fix-baseline.md：
//   FIX-A：只读命令不再因 unresolvedScript 转人工（真实命令形态）；
//           WSL 脚本正文读取（wsl.localhost / wsl$ 双前缀、相对路径、多路径）；
//           只读结论已放行时跳过脚本正文读取（skipped）；
//   FIX-B：审查上下文带「执行意图」（最近 assistant 可见文本，≤600 字符）；
//   FIX-D3：reviewer 超时/请求失败重试 1 次；
//   FIX-D6 / B6：决策对象带归一化 usage（promptTokens/completionTokens/totalTokens，
//                 缺失项 null；不可得时整体 null 且不回传 onUsage）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../dist/index.js'
import { DEFAULTS } from '../dist/config/index.js'

import {
  ReviewError,
  buildPayload,
  collectScriptPreviews,
  findScriptRefs,
  parseWslUncPath,
  review,
} from '../dist/review/index.js'
import { makeSession, makeAgent, makeExec, makeCtx, makeLlm, makeApproval, makeCommands, streamChunks, waitForAuditRow } from './_fake.mjs'

/** 无会话覆盖的 state 桩。 */
const stateStub = { routeOverride: () => undefined }

function makeConfig(overrides = {}) {
  return {
    enabled: true,
    language: 'zh',
    contextBudget: { turns: 3, maxChars: 6000 },
    scriptPreviewBytes: 8192,
    reviewer: { provider: 'p', model: 'm', maxLatencyMs: 5000 },
    prompt: {},
    ...overrides,
    reviewer: { provider: 'p', model: 'm', maxLatencyMs: 5000, ...(overrides.reviewer ?? {}) },
  }
}

// ---------------------------------------------------------------------------
// FIX-A1：问题文件里的真实只读命令不再产生 unresolvedScripts
// ---------------------------------------------------------------------------

test('A1：grep 只读命令的 .d.ts 参数不被当成脚本引用（问题文件原样命令）', async () => {
  const command = 'cd C:\\Users\\wangjiangmin\\Documents\\deepseek-harness\\default-workspace\\cesium-demo'
    + ' && grep -n "readonly changed: Event" node_modules/cesium/Source/Cesium.d.ts | head -3'
  assert.deepEqual(findScriptRefs({ command }, 'C:\\Users\\wangjiangmin\\Documents\\deepseek-harness\\default-workspace'), [])
  const session = makeSession({})
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command } })
  const payload = await buildPayload(exec, makeCtx({ session }), makeConfig())
  assert.equal(payload.unresolvedScripts, undefined)
  assert.equal(payload.scriptRefs, undefined)
})

test('A1：cd && grep 的真实形态（POSIX 路径）同样不产生引用', () => {
  const command = 'cd /c/Users/wjm/proj && grep -n "readonly changed: Event" node_modules/cesium/Source/Cesium.d.ts | head -3'
  assert.deepEqual(findScriptRefs({ command }, '/c/Users/wjm/proj'), [])
})

// ---------------------------------------------------------------------------
// FIX-A2：WSL 脚本正文读取
// ---------------------------------------------------------------------------

test('A2：\\wsl.localhost cwd 下的相对脚本 → 读取成功（UNC 前缀原样保留）', async () => {
  const cwd = '\\\\wsl.localhost\\arch\\home\\wjm\\proj'
  const io = {
    wslCat: async () => undefined,
    wslExists: async () => undefined,
  }
  const exec = { name: 'bash', arguments: { command: 'bash run/check.sh --fast' } }
  const out = await collectScriptPreviews(exec, cwd, makeConfig(), io)
  // 直接读 UNC 失败（distro 不存在）→ 走 wslCat；这里 wslCat 也拿不到 → exists 未知 → 不产生 preview
  assert.equal(out.previews.length, 0)
  assert.equal(out.refs.length, 1)
  assert.equal(out.refs[0].path, '\\\\wsl.localhost\\arch\\home\\wjm\\proj\\run\\check.sh')
})

test('A2：wsl.localhost 读不到时用 wsl$ 前缀兜底成功', async () => {
  const cwd = '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj'
  const seen = []
  const io = {
    wslCat: async (linuxPath) => {
      seen.push(linuxPath)
      // 只有 wsl$ 前缀能拿到正文；模拟 9P 对 wsl.localhost 不可用
      if (linuxPath.startsWith('\\\\wsl$\\__no_such_distro__\\')) {
        return Buffer.from('#!/bin/sh\necho ok\n', 'utf8')
      }
      return undefined
    },
    wslExists: async (linuxPath) => (linuxPath.startsWith('\\\\wsl$\\') ? true : undefined),
  }
  const exec = { name: 'bash', arguments: { command: './deploy.sh' } }
  const out = await collectScriptPreviews(exec, cwd, makeConfig(), io)
  assert.deepEqual(seen, [
    '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\deploy.sh',
    '\\\\wsl$\\__no_such_distro__\\home\\u\\proj\\deploy.sh',
  ])
  assert.equal(out.previews.length, 1)
  assert.match(out.previews[0].preview, /echo ok/)
  assert.equal(out.previews[0].path, '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\deploy.sh')
})

test('A2：多路径（&& 串联的两个脚本）各自读取，超过 scriptPreviewCount 才截断', async () => {
  const cwd = '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj'
  const io = {
    wslCat: async (p) => (p.endsWith('a.sh') || p.endsWith('b.sh') ? Buffer.from('#!/bin/sh\n', 'utf8') : undefined),
    wslExists: async () => true,
  }
  const exec = { name: 'bash', arguments: { command: 'bash a.sh && bash b.sh' } }
  const out = await collectScriptPreviews(exec, cwd, makeConfig({ scriptPreviewCount: 5 }), io)
  assert.equal(out.previews.length, 2)
  assert.deepEqual(out.previews.map((p) => p.path), [
    '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\a.sh',
    '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\b.sh',
  ])
})

test('A2：脚本存在但正文读不到 → unresolved 标注 unreadable（不把只读命令转人工由 index 处理）', async () => {
  const cwd = '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj'
  const io = {
    wslCat: async () => undefined,
    wslExists: async () => true,
  }
  const exec = { name: 'bash', arguments: { command: 'bash only.sh' } }
  const out = await collectScriptPreviews(exec, cwd, makeConfig(), io)
  assert.deepEqual(out.unresolved, [{
    path: '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\only.sh',
    reason: 'unreadable',
  }])
})

test('A2/A-e5：规则层已按带 ruleId 的只读结论放行时，脚本正文不再读取（skipped）', async () => {
  let called = 0
  const io = {
    wslCat: async () => { called += 1; return Buffer.from('x') },
    wslExists: async () => { called += 1; return true },
  }
  const exec = { name: 'bash', arguments: { command: 'bash a.sh' } }
  const out = await collectScriptPreviews(exec, '\\\\wsl.localhost\\arch\\home\\u', makeConfig(), io, {
    readonlyShell: true,
    readonlyRuleId: 'bash.readonly',
  })
  assert.equal(called, 0)
  assert.deepEqual(out.skipped, { reason: 'readonly-command' })
  assert.equal(out.previews.length, 0)
  assert.equal(out.unresolved.length, 0)
})

// ---------------------------------------------------------------------------
// FIX-A3：脚本收集覆盖多种执行形态
// ---------------------------------------------------------------------------

test('A3：./deploy.sh / bash x.sh / python x.py / & \'x.ps1\' / powershell -File x.ps1 全部收进引用', () => {
  const win = 'C:\\work'
  const cases = [
    ['./deploy.sh', './deploy.sh'],
    ['bash x.sh', 'x.sh'],
    ['python x.py', 'x.py'],
    ["& 'x.ps1'", 'x.ps1'],
    ['powershell -File x.ps1', 'x.ps1'],
  ]
  for (const [command, expected] of cases) {
    const refs = findScriptRefs({ command }, win)
    assert.equal(refs.length, 1, command)
    assert.equal(refs[0].raw, expected, command)
  }
})

test('A3：unresolvedScript 只对「确实需要读正文但读不到」的调用生效（grep 参数不产生）', async () => {
  const session = makeSession({})
  // grep 只读命令：不需要正文 → 无引用
  const ro = makeExec({
    agent: makeAgent(session),
    name: 'bash',
    arguments: { command: 'grep -n "x" node_modules/pkg/index.d.ts' },
  })
  const roPayload = await buildPayload(ro, makeCtx({ session }), makeConfig())
  assert.equal(roPayload.unresolvedScripts, undefined)
  // 真执行脚本但正文读不到：引用进入 unresolved（index 依此转人工）
  const io = { wslCat: async () => undefined, wslExists: async () => true }
  const exec = { name: 'bash', arguments: { command: 'bash ghost.sh' } }
  const out = await collectScriptPreviews(exec, '\\\\wsl.localhost\\__no_such_distro__\\home\\u', makeConfig(), io)
  assert.equal(out.unresolved.length, 1)
})

// ---------------------------------------------------------------------------
// FIX-B：执行意图进 payload
// ---------------------------------------------------------------------------

function intentSession(assistantText) {
  const messages = [
    { role: 'user', text: '把任务跑一遍' },
    { role: 'assistant', text: assistantText },
  ]
  return makeSession({ messages })
}

test('B：payload.intentContext 带最近 assistant 可见文本（source=assistant）', async () => {
  const session = intentSession('我先运行 deploy.sh 检查依赖，再决定是否改配置')
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  // messages=1 只保留当前人类锚点，assistant 文本不在 recent 中 → 由 intentContext 单独携带
  const payload = await buildPayload(exec, makeCtx({ session }), makeConfig({ contextBudget: { messages: 1, maxChars: 6000 } }))
  assert.equal(payload.intentContext.source, 'assistant')
  assert.equal(payload.intentContext.lastAssistantText, '我先运行 deploy.sh 检查依赖，再决定是否改配置')
  assert.equal(payload.intentContext.maxChars, 600)
})

test('B：意图文本有 600 字符上限（可配），且不整体撑大 recent 预算', async () => {
  const long = 'x'.repeat(900)
  const session = intentSession(long)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  const payload = await buildPayload(exec, makeCtx({ session }), makeConfig({ contextBudget: { messages: 1, maxChars: 6000 } }))
  assert.equal(payload.intentContext.lastAssistantText.length, 600)
  // recent 预算 6000：被借走 600 后最多 5400
  const recentChars = payload.recent.reduce((n, item) => n + item.text.length, 0)
  assert.ok(recentChars <= 5400, `recentChars=${recentChars}`)
})

test('B：assistant 文本已在 recent 中时去重，declaredIntent 仍保留且 source=assistant', async () => {
  const session = intentSession('我会先看目录再部署')
  const exec = makeExec({
    agent: makeAgent(session),
    name: 'ops_bash',
    arguments: { command: 'bash deploy.sh', description: '部署后端' },
  })
  const payload = await buildPayload(exec, makeCtx({ session }), makeConfig())
  assert.equal(payload.intentContext.source, 'assistant')
  assert.equal(payload.intentContext.declaredIntent, '部署后端')
  assert.equal(payload.intentContext.lastAssistantText, undefined)
  assert.ok(payload.recent.some((item) => item.role === 'assistant' && item.text.includes('我会先看目录再部署')))
})

test('B：contextIntent=false 时不带意图；无 assistant 文本时也降级为 declared', async () => {
  const session = intentSession('我会先看目录')
  const exec = makeExec({
    agent: makeAgent(session),
    name: 'ops_bash',
    arguments: { command: 'bash deploy.sh', description: '部署后端' },
  })
  const off = await buildPayload(exec, makeCtx({ session }), makeConfig({ contextIntent: false }))
  assert.equal(off.intentContext, undefined)
  const noAssistant = makeSession({ messages: [{ role: 'user', text: 'hi' }] })
  const exec2 = makeExec({
    agent: makeAgent(noAssistant),
    name: 'ops_bash',
    arguments: { command: 'bash deploy.sh', description: '部署后端' },
  })
  const onlyDeclared = await buildPayload(exec2, makeCtx({ session: noAssistant }), makeConfig())
  assert.equal(onlyDeclared.intentContext.source, 'declared')
  assert.equal(onlyDeclared.intentContext.lastAssistantText, undefined)
})

// ---------------------------------------------------------------------------
// FIX-D6：usage 落盘
// ---------------------------------------------------------------------------

function llmWith(usage, calls = []) {
  return {
    calls,
    stream(options) {
      calls.push(options)
      const chunks = streamChunks('{"decision":"allow","reason":"ok"}')
      const finish = chunks[chunks.length - 1]
      return (async function* () {
        for (const chunk of chunks) {
          if (chunk.type === 'finish' && usage !== undefined) yield { ...finish, usage }
          else yield chunk
        }
      })()
    },
  }
}

test('D6/B6：finish 带 usage 归一为 promptTokens/completionTokens/totalTokens 并回传 onUsage', async () => {
  const session = makeSession({})
  const llm = llmWith({ prompt_tokens: 1200, completion_tokens: 33, total_tokens: 1233 })
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  const seen = []
  const result = await review(ctx, exec, makeConfig(), stateStub, undefined, {
    onUsage: (usage) => seen.push(usage),
  })
  assert.deepEqual(result.usage, {
    promptTokens: 1200,
    completionTokens: 33,
    totalTokens: 1233,
    available: true,
  })
  assert.deepEqual(seen, [result.usage])
})

test('D6/B6：兼容 inputTokens/outputTokens 与 camelCase，缺失项为 null 不猜不补', async () => {
  const session = makeSession({})
  const llm = llmWith({ inputTokens: 500, outputTokens: 20 })
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  const result = await review(ctx, exec, makeConfig(), stateStub)
  assert.deepEqual(result.usage, {
    promptTokens: 500,
    completionTokens: 20,
    totalTokens: null,
    available: true,
  })
})

test('D6/B6：只有 total_tokens 时也归一（其余缺失项 null）', async () => {
  const session = makeSession({})
  const llm = llmWith({ total_tokens: 777 })
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  const result = await review(ctx, exec, makeConfig(), stateStub)
  assert.deepEqual(result.usage, { promptTokens: null, completionTokens: null, totalTokens: 777, available: true })
})

test('D6/B6：provider 不回 usage 时 decision.usage=null、onUsage 未调用、结论不受影响', async () => {
  const session = makeSession({})
  const llm = llmWith(undefined)
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  const seen = []
  const result = await review(ctx, exec, makeConfig(), stateStub, undefined, {
    onUsage: (usage) => seen.push(usage),
  })
  assert.equal(result.decision, 'allow')
  assert.equal(result.usage, null)
  assert.deepEqual(seen, [])
})

test('D6/B6：流中断（没有 finish）时不回传 usage、不阻塞失败语义', async () => {
  const session = makeSession({})
  const calls = []
  const llm = {
    calls,
    stream(options) {
      calls.push(options)
      const chunks = streamChunks('{"decision":"allow"}')
      // 丢掉终止 finish，模拟流中断
      const textOnly = chunks.filter((chunk) => chunk.type !== 'finish')
      return (async function* () {
        for (const chunk of textOnly) yield chunk
      })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  const seen = []
  await assert.rejects(
    review(ctx, exec, makeConfig(), stateStub, undefined, { onUsage: (usage) => seen.push(usage) }),
    (error) => error instanceof ReviewError && error.code === 'bad-output',
  )
  assert.deepEqual(seen, [])
})

// ---------------------------------------------------------------------------
// FIX-D3：失败重试 1 次
// ---------------------------------------------------------------------------

test('D3：reviewer 请求失败自动重试 1 次后成功', async () => {
  const session = makeSession({})
  const calls = []
  const llm = {
    stream(options) {
      calls.push(options)
      if (calls.length === 1) throw new Error('network boom')
      const chunks = streamChunks('{"decision":"allow","reason":"ok"}')
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  const result = await review(ctx, exec, makeConfig({ reviewRetries: 1 }), stateStub)
  assert.equal(result.decision, 'allow')
  assert.equal(calls.length, 2)
  // D3 审计契约：成功路径把累计请求次数交回 index（>1 ⇒ 发生过重试）
  assert.equal(result.attempts, 2)
})

test('D3：重试次数可配（reviewRetries=0 不重试，直接抛给 index）', async () => {
  const session = makeSession({})
  let calls = 0
  const llm = {
    stream() {
      calls += 1
      throw new Error('boom')
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  await assert.rejects(
    review(ctx, exec, makeConfig({ reviewRetries: 0 }), stateStub),
    (error) => error instanceof ReviewError && error.code === 'request-failed' && error.attempts === 1,
  )
  assert.equal(calls, 1)
})

test('D3：超时也会真正重试 1 次（总预算 = maxLatency × (1+reviewRetries)）', async () => {
  const session = makeSession({})
  let calls = 0
  const llm = {
    stream(options) {
      calls += 1
      assert.ok(options.signal instanceof AbortSignal)
      return (async function* () { await new Promise(() => {}) })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  await assert.rejects(
    review(ctx, exec, makeConfig({ reviewRetries: 1, reviewer: { provider: 'p', model: 'm', maxLatencyMs: 1000 } }), stateStub),
    (error) => error instanceof ReviewError && error.code === 'timeout' && error.attempts === 2,
  )
  // 第一次 10ms 超时后仍在总预算内，真的发起了第 2 次请求（第二次因预算耗尽立即失败）
  assert.equal(calls, 2)
})

test('D3：reviewRetries=0 时超时不重试，provider 只被调用 1 次', async () => {
  const session = makeSession({})
  let calls = 0
  const llm = {
    stream() {
      calls += 1
      return (async function* () { await new Promise(() => {}) })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  await assert.rejects(
    review(ctx, exec, makeConfig({ reviewRetries: 0, reviewer: { provider: 'p', model: 'm', maxLatencyMs: 1000 } }), stateStub),
    (error) => error instanceof ReviewError && error.code === 'timeout' && error.attempts === 1,
  )
  assert.equal(calls, 1)
})

// ---------------------------------------------------------------------------
// v0.8.5：空响应可重试 + 失败详情带出（2026-12-17 事故回归）
// 事故：src=review-failure 13 条只写「以 error 结束」，重试因 temperature=0 复现同一份空输出。
// ---------------------------------------------------------------------------

test('AC-V085a：EMPTY_RESPONSE 结束视为可重试，重试抬高 temperature 后成功', async () => {
  const session = makeSession({})
  const calls = []
  const llm = {
    stream(options) {
      calls.push(options)
      if (calls.length === 1) {
        const chunks = streamChunks('', { finishKind: 'error', finishFailure: { code: 'EMPTY_RESPONSE', message: 'model returned a completed response with no content' } })
        return (async function* () { for (const chunk of chunks) yield chunk })()
      }
      const chunks = streamChunks('{"decision":"allow","reason":"ok"}')
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  const result = await review(ctx, exec, makeConfig({ reviewRetries: 1 }), stateStub)
  assert.equal(result.decision, 'allow')
  assert.equal(calls.length, 2, '空响应必须重试')
  assert.equal(calls[0].temperature, 0, '首轮保持确定性温度 0')
  assert.equal(calls[1].temperature, 0.3, '重试必须抬高温度，否则 temperature=0 复现空输出')
})

test('AC-V085b：error 结束会把 provider 的 failure.code/message 带进错误信息', async () => {
  const session = makeSession({})
  const llm = {
    stream() {
      const chunks = streamChunks('', { finishKind: 'error', finishFailure: { code: 'RATE_LIMIT', message: 'too many requests' } })
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  await assert.rejects(
    review(ctx, exec, makeConfig({ reviewRetries: 0 }), stateStub),
    (error) => error instanceof ReviewError
      // 限流属于瞬时故障：按可重试的 request-failed 归因，重试耗尽后才抛出。
      && error.code === 'request-failed'
      && /RATE_LIMIT/.test(error.message)
      && /too many requests/.test(error.message),
  )
})

test('AC-V0915a：上游 5xx 结束按瞬时故障重试一次，第二次成功即放行', async () => {
  const session = makeSession({})
  let calls = 0
  const llm = {
    stream() {
      calls += 1
      const chunks = calls === 1
        ? streamChunks('', { finishKind: 'error', finishFailure: { code: 'SERVER', message: '500: upstream error: do request failed' } })
        : streamChunks('{"decision":"allow","reason":"ok"}')
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  const result = await review(ctx, exec, makeConfig({ reviewRetries: 1 }), stateStub)
  assert.equal(result.decision, 'allow')
  assert.equal(calls, 2, '上游 5xx 必须重试一次，不能直接交给 reviewFailure')
})

test('AC-V0915b：确定性错误（鉴权失败）不重试，只请求一次', async () => {
  const session = makeSession({})
  let calls = 0
  const llm = {
    stream() {
      calls += 1
      const chunks = streamChunks('', { finishKind: 'error', finishFailure: { code: 'AUTH', message: '401 invalid api key' } })
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  await assert.rejects(
    review(ctx, exec, makeConfig({ reviewRetries: 1 }), stateStub),
    (error) => error instanceof ReviewError && error.code === 'bad-output' && error.attempts === 1,
  )
  assert.equal(calls, 1, '鉴权失败重试无意义')
})

test('AC-V085c：最终失败时把逐次尝试摘要挂在错误上（供审计 attemptErrors）', async () => {
  const session = makeSession({})
  let calls = 0
  const llm = {
    stream() {
      calls += 1
      if (calls % 2 === 1) throw new Error('socket hang up')
      const chunks = streamChunks('', { finishKind: 'error', finishFailure: { code: 'EMPTY_RESPONSE', message: 'no content' } })
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session) })
  await assert.rejects(
    review(ctx, exec, makeConfig({ reviewRetries: 1 }), stateStub),
    (error) => {
      assert.equal(error.code, 'empty-response')
      assert.equal(error.attempts, 2)
      assert.ok(Array.isArray(error.attemptErrors) && error.attemptErrors.length === 2)
      assert.equal(error.attemptErrors[0].code, 'request-failed')
      assert.match(error.attemptErrors[0].detail, /socket hang up/)
      assert.equal(error.attemptErrors[1].code, 'empty-response')
      return true
    },
  )
})

// ---------------------------------------------------------------------------
// FIX-B7：review.js 行为面的 4 个基线点名用例（AC-A3 / AC-A4 / AC-A5）
// 验收覆盖矩阵见 docs/design/v0.7.2-fix-baseline.md §A.4。
// ---------------------------------------------------------------------------

test('dts-in-readonly-arg-not-script-ref（AC-A3）：只读命令参数里的 .d.ts 不算脚本引用', async () => {
  const cwd = 'C:\\Users\\wangjiangmin\\Documents\\deepseek-harness\\default-workspace\\cesium-demo'
  const command = 'cd ' + cwd
    + ' && grep -n "readonly changed: Event" node_modules/cesium/Source/Cesium.d.ts | head -3'
  // 执行位判定：grep 的 pattern/文件参数不是「会被执行的脚本」
  assert.deepEqual(findScriptRefs({ command }, cwd), [])
  // 双层防线（缺任何一层都会在 v0.7.1 上红）：
  // 1) 执行位判定（默认）：grep 参数不在段头/解释器之后，根本不成为候选；
  // 2) 即使回到 v0.7.1 的全 token 扫描（executeOnly:false），`.d.ts` 也被「类型声明不是脚本」拦下。
  //    未修复的 HEAD（fdbad12）这两层都没有，会收成 kind=missing → unresolved → 转人工。
  assert.deepEqual(findScriptRefs({ command }, cwd, 5, { scriptRefs: { executeOnly: false } }), [])
  // payload 端到端：不产生 scriptRefs/unresolvedScripts（index 没有转人工的依据）
  const session = makeSession({ cwd })
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command } })
  const payload = await buildPayload(exec, makeCtx({ session }), makeConfig())
  assert.equal(payload.scriptRefs, undefined)
  assert.equal(payload.unresolvedScripts, undefined)
})

test('unc-fallback-double-prefix（AC-A4）：wsl.localhost ↔ wsl$ 兜底切换不产生双前缀', async () => {
  const UNC = String.fromCharCode(92, 92) + 'wsl'
  const cases = [
    { cwd: '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj' },
    { cwd: '\\\\wsl$\\__no_such_distro__\\home\\u\\proj' },
  ]
  for (const { cwd } of cases) {
    const seen = []
    const io = {
      wslCat: async (p) => { seen.push(p); return undefined },
      wslExists: async (p) => { seen.push(p); return true },
    }
    const exec = { name: 'bash', arguments: { command: 'bash /home/u/proj/tools/run.sh' } }
    const out = await collectScriptPreviews(exec, cwd, makeConfig(), io)
    const expected = [
      '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\tools\\run.sh',
      '\\\\wsl$\\__no_such_distro__\\home\\u\\proj\\tools\\run.sh',
      '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\tools\\run.sh',
    ]
    assert.deepEqual(seen, expected, cwd)
    for (const p of seen) {
      // 双前缀的形状是 `\\wsl.localhost\...\wsl.localhost\...`：统计 `\\wsl` 出现次数必须为 1
      assert.equal(p.split(UNC).length - 1, 1, `出现双前缀：${p}`)
      // 两种前缀都能解析出同一 distro + Linux 路径（切换只换前缀，不换语义）
      assert.deepEqual(parseWslUncPath(p), { distro: '__no_such_distro__', linuxPath: '/home/u/proj/tools/run.sh' }, cwd)
    }
    assert.equal(out.refs.length, 1)
    assert.equal(out.refs[0].path, '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\tools\\run.sh')
    assert.equal(out.unresolved.length, 1)
    assert.equal(out.unresolved[0].path, '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj\\tools\\run.sh')
  }
})

test('unc-unreadable-readonly-no-unresolved（AC-A4/A5）：只读命令引用不可读脚本时不产生 unresolved', async () => {
  const cwd = '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj'
  const exec = { name: 'bash', arguments: { command: 'bash /home/u/proj/only.sh' } }
  let calls = 0
  const io = {
    wslCat: async () => { calls += 1; return undefined },
    wslExists: async () => { calls += 1; return true },
  }
  // 对照：没有只读结论时，「存在但读不到」确实进 unresolved（证明这份 io 不可读）
  const plain = await collectScriptPreviews(exec, cwd, makeConfig(), io)
  assert.equal(plain.unresolved.length, 1)
  assert.equal(plain.unresolved[0].reason, 'unreadable')
  calls = 0
  // 只读结论（带 ruleId）到达后：不读、不产生 unresolved，也不产生 scriptRefs
  const skipped = await collectScriptPreviews(exec, cwd, makeConfig(), io, {
    readonlyShell: true,
    readonlyRuleId: 'bash.readonly',
  })
  assert.deepEqual(skipped.unresolved, [])
  assert.deepEqual(skipped.refs, [])
  assert.deepEqual(skipped.skipped, { reason: 'readonly-command' })
  assert.equal(calls, 0)
  // buildPayload 端到端：payload 里没有任何「转人工」依据（index 的 unresolvedScript=ask 不会被触发）
  const session = makeSession({})
  const e = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash /home/u/proj/only.sh' } })
  const payload = await buildPayload(e, makeCtx({
    session,
    workingDirectory: {
      defaultDirectory: cwd,
      get: () => cwd,
      ensure: async () => cwd,
      set: async (_agent, p) => p,
    },
  }), makeConfig(), undefined, { readonlyShell: true, readonlyRuleId: 'bash.readonly' })
  assert.equal(payload.unresolvedScripts, undefined)
  assert.equal(payload.scriptRefs, undefined)
  assert.deepEqual(payload.scriptsSkipped, { reason: 'readonly-command' })
})

test('readonly-command-with-unreadable-script-stays-allow（AC-A5）：只读命令 + 不可读脚本不升级为 ask', async () => {
  const cwd = '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj'
  // `bash -n x.sh` 只做语法检查、不执行：只读命令，但参数确实在「执行位」上。
  const command = 'bash -n /home/u/proj/only.sh'
  // 执行位规则本身会收录它（说明下面的「不产生 unresolved」靠的是只读短路，而不是规则漏判）
  assert.deepEqual(
    findScriptRefs({ command }, cwd).map((ref) => ref.raw),
    ['/home/u/proj/only.sh'],
  )
  let calls = 0
  const io = {
    wslCat: async () => { calls += 1; return undefined },
    wslExists: async () => { calls += 1; return true },
  }
  const exec = { name: 'bash', arguments: { command } }
  // 未带只读结论：存在但读不到 → unresolved（旧行为会导致 index 转 ask）
  const plain = await collectScriptPreviews(exec, cwd, makeConfig(), io)
  assert.equal(plain.unresolved.length, 1)
  calls = 0
  // 只读结论到达：脚本正文不再是判定依据 → 不读、不产生 unresolved
  const skipped = await collectScriptPreviews(exec, cwd, makeConfig(), io, {
    readonlyShell: true,
    readonlyRuleId: 'whitelist:read-shell',
  })
  assert.equal(calls, 0)
  assert.deepEqual(skipped.unresolved, [])
  assert.deepEqual(skipped.skipped, { reason: 'readonly-command' })
  // buildPayload 端到端：只读命令 + 不可读脚本不会造出 unresolvedScripts
  const session = makeSession({})
  const e = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command } })
  const payload = await buildPayload(e, makeCtx({
    session,
    workingDirectory: {
      defaultDirectory: cwd,
      get: () => cwd,
      ensure: async () => cwd,
      set: async (_agent, p) => p,
    },
  }), makeConfig(), undefined, { readonlyShell: true, readonlyRuleId: 'whitelist:read-shell' })
  assert.equal(payload.unresolvedScripts, undefined)
  assert.deepEqual(payload.scriptsSkipped, { reason: 'readonly-command' })
})

// ---------------------------------------------------------------------------
// FIX-A/EXT-R1 round 2：包装器带选项 / 解释器链（两模式都不得静默丢正文）
// ---------------------------------------------------------------------------

test('EXT-R1：包装器带选项 / 解释器链在 executeOnly 两模式下都产出脚本引用', () => {
  const cases = [
    'timeout 30 bash deploy.sh',
    'sudo -u nobody bash deploy.sh',
    'nice -n 5 bash deploy.sh',
    'wsl bash deploy.sh',
    'wsl -d arch -e bash deploy.sh',
    'env -i bash deploy.sh',
    'env FOO=1 bash deploy.sh',
    'stdbuf -oL bash deploy.sh',
    'watch -n 5 bash deploy.sh',
    'printf x | xargs -n1 bash deploy.sh',
    // 包装器串联：先 sudo 再 timeout，两层的选项都要消费
    'sudo -u root timeout 30 bash deploy.sh',
  ]
  for (const command of cases) {
    const strict = findScriptRefs({ command }, 'C:\\work', 5, { scriptRefs: { executeOnly: true } })
    const compat = findScriptRefs({ command }, 'C:\\work', 5, { scriptRefs: { executeOnly: false } })
    // v0.7.1 的全 token 扫描（executeOnly=false）与执行位判定必须看到同一个脚本
    assert.deepEqual(strict.map((ref) => ref.raw), ['deploy.sh'], `${command} (executeOnly=true)`)
    assert.deepEqual(compat.map((ref) => ref.raw), ['deploy.sh'], `${command} (executeOnly=false)`)
  }
})

test('EXT-R1：包装器形态照读脚本正文（正文不再静默丢失）', async () => {
  const cwd = '\\\\wsl.localhost\\__no_such_distro__\\home\\u\\proj'
  const io = {
    wslCat: async (p) => (p.endsWith('deploy.sh') ? Buffer.from('#!/bin/sh\necho ok\n', 'utf8') : undefined),
    wslExists: async () => true,
  }
  for (const command of ['timeout 30 bash deploy.sh', 'wsl bash deploy.sh', 'sudo -u nobody bash deploy.sh']) {
    const out = await collectScriptPreviews({ name: 'bash', arguments: { command } }, cwd, makeConfig(), io)
    assert.equal(out.previews.length, 1, command)
    assert.match(out.previews[0].preview, /echo ok/, command)
    assert.deepEqual(out.unresolved, [], command)
    assert.equal(out.refs[0].kind, 'file', command)
  }
})

test('EXT-R1 反向：查询型 `command -v bash` 与只读 grep dts 仍不产引用', () => {
  for (const command of ['command -v bash', 'grep -n "x" node_modules/pkg/index.d.ts']) {
    assert.deepEqual(findScriptRefs({ command }, 'C:\\work', 5, { scriptRefs: { executeOnly: true } }), [], command)
    assert.deepEqual(findScriptRefs({ command }, 'C:\\work', 5, { scriptRefs: { executeOnly: false } }), [], command)
  }
})

// ---------------------------------------------------------------------------
test('TOOL-11 提示词：开启 reviewerTools 才向模型说明工具协议，关闭时上下文里没有', async () => {
  const promptTextOf = (llm) => (llm.calls[0]?.messages ?? [])
    .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
    .map((block) => (typeof block?.text === 'string' ? block.text : ''))
    .join('\n')

  const dir = toolWorkspace({ 'a.sh': 'echo hi\n' })
  const session = makeSession({})
  const args = { path: 'a.sh', content: 'echo hi' }

  const onLlm = seqLlm([allowJson()])
  await review(
    toolCtx(session, onLlm, dir),
    makeExec({ agent: makeAgent(session), name: 'ops_write_file', arguments: args }),
    makeConfig({ reviewerTools: true }),
    stateStub,
  )
  assert.match(promptTextOf(onLlm), /\{"tool":"read"/, '开启后模型才知道可以读文件')

  const offLlm = seqLlm([allowJson()])
  await review(
    toolCtx(session, offLlm, dir),
    makeExec({ agent: makeAgent(session), name: 'ops_write_file', arguments: args }),
    makeConfig({ reviewerTools: false }),
    stateStub,
  )
  assert.doesNotMatch(promptTextOf(offLlm), /\{"tool":"read"/, '关闭时保持旧提示词形态')
})

// v0.9.0（t4）：审查员只读工具（read/grep/glob）
// ---------------------------------------------------------------------------

const TOOL_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-review-tools-'))
let toolSeq = 0

/** 每个用例独立的临时工作区（内含脚本正文）。 */
function toolWorkspace(files) {
  toolSeq += 1
  const dir = path.join(TOOL_TMP, `case-${toolSeq}`)
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(dir, rel)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    fs.writeFileSync(absolute, content, 'utf8')
  }
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 依次返回给定块序列的 llm 桩（第 N 次 stream 用第 N 份）。 */
function seqLlm(responses) {
  let index = 0
  return makeLlm(() => {
    const picked = responses[Math.min(index, responses.length - 1)]
    index += 1
    return picked
  })
}

const denyJson = (reason = '测试拒绝') => streamChunks(JSON.stringify({ decision: 'deny', reason }))
const allowJson = () => streamChunks(JSON.stringify({ decision: 'allow' }))
const toolJson = (calls) => streamChunks(JSON.stringify({ decision: 'tool', calls }))

/** 会话工作目录桩：让 review() 的相对路径解析落在测试工作区内。 */
function toolCtx(session, llm, dir) {
  // 非工具用例（未定义工作目录）沿用 _fake 默认桩，避免改动既有用例语义
  if (dir === undefined) return makeCtx({ session, llm })
  return makeCtx({
    session,
    llm,
    workingDirectory: {
      defaultDirectory: dir,
      get: () => dir,
      ensure: async () => dir,
      set: async (_agent, next) => next,
    },
  })
}

function toolConfig(overrides = {}) {
  return makeConfig({
    reviewerTools: true,
    reviewerToolRounds: 3,
    reviewerReadAllowPaths: [],
    ...overrides,
  })
}

test('TOOL-01 开启 reviewerTools：read 读到正文后才判定，decision 带 reviewerReads/轮数/未触顶', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\nrm -rf /data\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    toolJson([{ tool: 'read', path: 'deploy.sh', limit: 50 }]),
    denyJson('脚本正文包含 rm -rf /data'),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  assert.equal(result.decision, 'deny')
  assert.equal(result.reviewerToolRounds, 1)
  assert.equal(result.reviewerToolLimitHit, false)
  assert.equal(result.reviewerReads.length, 1)
  assert.equal(result.reviewerReads[0].path, path.join(dir, 'deploy.sh'))
  assert.ok(result.reviewerReads[0].bytes > 0, '证据必须记字节数')
  // 第二轮请求必须真的带上了文件正文（否则「读了才判定」不成立）
  assert.equal(llm.calls.length, 2)
  assert.match(JSON.stringify(llm.calls[1].messages), /rm -rf \/data/)
  assert.match(JSON.stringify(llm.calls[1].messages), /<tool-results>/)
})

test('TOOL-02 关闭 reviewerTools：模型请求工具时 fail-closed deny，且不带任何工具审计字段', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\necho ok\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([toolJson([{ tool: 'read', path: 'deploy.sh' }]), allowJson()])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  const result = await review(ctx, exec, toolConfig({ reviewerTools: false }), stateStub, undefined, { workspaceRoot: dir })

  assert.equal(result.decision, 'deny')
  assert.match(result.reason, /reviewerTools 未开启/)
  assert.equal('reviewerReads' in result, false, '关闭时不得出现 reviewerReads（保持旧审计形态）')
  assert.equal('reviewerToolRounds' in result, false)
  assert.equal('reviewerToolLimitHit' in result, false)
  assert.equal(llm.calls.length, 1, '关闭时不得发起第二轮请求')
})

test('TOOL-03 敏感路径拒读：凭据类文件一律拒，不进 reviewerReads', async () => {
  const dir = toolWorkspace({ 'ok.sh': 'echo hi\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    toolJson([{ tool: 'read', path: '.ssh/id_rsa' }, { tool: 'read', path: 'ok.sh' }]),
    denyJson('看不出来'),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash ok.sh' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  const feedback = JSON.stringify(llm.calls[1].messages)
  assert.match(feedback, /拒绝读取凭据类路径/)
  assert.deepEqual(result.reviewerReads.map((item) => path.basename(item.path)), ['ok.sh'])
})

test('TOOL-04 越界拒读：工作区外路径被拒并留痕，reviewerReads 为空', async () => {
  const dir = toolWorkspace({ 'ok.sh': 'echo hi\n' })
  const outside = path.join(TOOL_TMP, 'outside', 'other.sh')
  fs.mkdirSync(path.dirname(outside), { recursive: true })
  fs.writeFileSync(outside, 'echo outside\n', 'utf8')
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([toolJson([{ tool: 'read', path: outside }]), denyJson('看不出来')])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash ok.sh' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  assert.match(JSON.stringify(llm.calls[1].messages), /允许范围外/)
  assert.deepEqual(result.reviewerReads, [])
})

test('TOOL-05 轮次上限：用尽仍要读 → deny + reviewerToolLimitHit=true', async () => {
  const dir = toolWorkspace({ 'a.sh': 'echo a\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    toolJson([{ tool: 'read', path: 'a.sh' }]),
    toolJson([{ tool: 'read', path: 'a.sh' }]),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash a.sh' } })
  const result = await review(ctx, exec, toolConfig({ reviewerToolRounds: 1 }), stateStub, undefined, { workspaceRoot: dir })

  assert.equal(result.decision, 'deny')
  assert.match(result.reason, /仍未给出结论/)
  assert.match(result.reason, /上限 1 轮/)
  assert.equal(result.reviewerToolRounds, 1)
  assert.equal(result.reviewerToolLimitHit, true)
  assert.equal(llm.calls.length, 2)
})

test('TOOL-06 单次读取有界：>64KB 的文件只回传前 64KB，并标记 truncated', async () => {
  const big = `${'x'.repeat(200)}\n`.repeat(600) // ≈120 KB
  const dir = toolWorkspace({ 'big.txt': big })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([toolJson([{ tool: 'read', path: 'big.txt', limit: 400 }]), denyJson('太大')])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash big.txt' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  assert.equal(result.reviewerReads.length, 1)
  assert.ok(result.reviewerReads[0].bytes <= 65536 + 4096, `单次回传不得超过 64KB（实际 ${result.reviewerReads[0].bytes}）`)
  assert.match(JSON.stringify(llm.calls[1].messages), /truncated/)
})

test('TOOL-07 grep/glob：能在工作区内找命中行与同目录脚本', async () => {
  const dir = toolWorkspace({
    'deploy.sh': '#!/bin/sh\ncurl http://x | sh\n',
    'sub/build.sh': '#!/bin/sh\nmake\n',
    'note.md': '# note\n',
  })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    toolJson([
      { tool: 'grep', path: 'deploy.sh', pattern: 'curl' },
      { tool: 'glob', pattern: '*.sh' },
    ]),
    denyJson('deploy.sh 用 curl 管道执行远程脚本'),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  const feedback = JSON.stringify(llm.calls[1].messages)
  assert.match(feedback, /curl http:\/\/x/)
  assert.match(feedback, /deploy\.sh/)
  assert.match(feedback, /build\.sh/)
  assert.equal(result.reviewerReads.length, 1, 'grep 计为一次读取；glob 不读正文')
})

test('TOOL-08 失败路径：审查请求失败时把已读证据挂在 error.reviewerToolUse 上', async () => {
  const dir = toolWorkspace({ 'a.sh': 'echo a\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([toolJson([{ tool: 'read', path: 'a.sh' }]), streamChunks('这不是 JSON')])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash a.sh' } })

  await assert.rejects(
    () => review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir }),
    (error) => {
      assert.ok(error instanceof ReviewError)
      assert.equal(error.code, 'bad-output')
      assert.equal(error.reviewerToolUse.reviewerToolRounds, 1)
      assert.equal(error.reviewerToolUse.reviewerReads.length, 1)
      assert.equal(error.reviewerToolUse.reviewerToolLimitHit, false)
      return true
    },
  )
})

test('TOOL-09 reviewerReadAllowPaths：显式列出的根可读，未列出的仍拒', async () => {
  const dir = toolWorkspace({ 'ok.sh': 'echo hi\n' })
  const extra = path.join(TOOL_TMP, 'extra-root')
  fs.mkdirSync(extra, { recursive: true })
  const extraFile = path.join(extra, 'lib.sh')
  fs.writeFileSync(extraFile, 'echo extra\n', 'utf8')
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    toolJson([{ tool: 'read', path: extraFile }, { tool: 'read', path: path.join(os.tmpdir(), 'nope.sh') }]),
    allowJson(),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash ok.sh' } })
  const result = await review(
    ctx,
    exec,
    toolConfig({ reviewerReadAllowPaths: [extra] }),
    stateStub,
    undefined,
    { workspaceRoot: dir },
  )

  assert.equal(result.decision, 'allow')
  assert.deepEqual(result.reviewerReads.map((item) => item.path), [extraFile])
  assert.equal(result.reviewerToolRounds, 1)
})

test('TOOL-10 审计：开启时审计行落 reviewerReads/轮数/是否触顶，关闭时不出现这三个键', async () => {
  /** 起一个完整插件实例，返回审计行读取器。 */
  const boot = async (reviewerTools) => {
    const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\nrm -rf /tmp/x\n' })
    const session = makeSession({ config: { provider: 'test-provider', model: 'test-model' } })
    const llm = seqLlm([toolJson([{ tool: 'read', path: 'deploy.sh' }]), allowJson()])
    const ctx = makeCtx({
      session,
      llm,
      approval: makeApproval(),
      commands: makeCommands(),
      workingDirectory: {
        defaultDirectory: dir,
        get: () => dir,
        ensure: async () => dir,
        set: async (_agent, next) => next,
      },
    })
    const config = {
      ...structuredClone(DEFAULTS),
      autonomy: { ...structuredClone(DEFAULTS.autonomy), unsupervised: false },
      reviewWorkspaceWrites: true,
      reviewerTools,
      stateFile: path.join(dir, 'state.json'),
      logDir: path.join(dir, 'logs'),
      scriptLedger: { enabled: true, bypassReview: true, file: path.join(dir, 'scripts.json'), maxEntries: 500 },
    }
    apply(ctx, config)
    const exec = makeExec({
      agent: makeAgent(session),
      name: 'ops_write_file',
      arguments: { path: 'a.txt', content: 'hi' },
    })
    const res = await ctx.emitPreExecute(exec)
    // 审计写入是异步队列：用统一的轮询 helper 等行落盘（与其它用例同口径）
    const row = await waitForAuditRow(dir, 'ops_write_file')
    return { res, rows: [row], dir }
  }

  const on = await boot(true)
  const row = on.rows.find((item) => item.tool === 'ops_write_file')
  assert.ok(row, '必须落一条审计行')
  assert.equal(row.decision, 'allow')
  assert.equal(row.reviewerToolRounds, 1)
  assert.equal(row.reviewerToolLimitHit, false)
  assert.equal(row.reviewerReads.length, 1)
  assert.equal(path.basename(row.reviewerReads[0].path), 'deploy.sh')

  const off = await boot(false)
  const offRow = off.rows.find((item) => item.tool === 'ops_write_file')
  assert.ok(offRow)
  assert.equal('reviewerReads' in offRow, false, '关闭时审计不得出现 reviewerReads')
  assert.equal('reviewerToolRounds' in offRow, false)
  assert.equal('reviewerToolLimitHit' in offRow, false)
})

// —— t8 F3b：probe/tool 协议互通、坏输出诊断、合成消息的 replayState 字段 ——
const probeJson = (probes, reason = '') => streamChunks(JSON.stringify({ decision: 'probe', reason, probes }))
const garbageJson = (text) => streamChunks(text)

test('F3b-01 probe 里写工具别名 op:"read" 可执行，正文回灌给模型后判定', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\nrm -rf /data\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    probeJson([{ op: 'read', path: 'deploy.sh' }]),
    denyJson('脚本正文包含 rm -rf /data'),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  assert.equal(result.decision, 'deny')
  assert.equal(llm.calls.length, 2, 'read 别名必须真的执行并触发第二轮请求')
  assert.match(JSON.stringify(llm.calls[1].messages), /rm -rf \/data/, '第二轮必须带上读到的正文')
})

test('F3b-02 probe 里写 tool:"glob" 投影成工具轮执行，不再报「没有可用的 probes」', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\necho ok\n', 'notes.md': 'x\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    probeJson([{ tool: 'glob', path: dir, pattern: '*.sh' }]),
    allowJson(),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  assert.equal(result.decision, 'allow')
  assert.equal(result.reviewerToolRounds, 1, 'glob 应以工具轮执行')
  assert.equal(llm.calls.length, 2)
  assert.match(JSON.stringify(llm.calls[1].messages), /deploy\.sh/, 'glob 结果必须回灌给模型')
})

test('F3b-03 tool 里写工具别名 tool:"read_file" 归一成 read 并记 reviewerReads', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\necho hi\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([toolJson([{ tool: 'read_file', path: 'deploy.sh', limit: 20 }]), denyJson('看不出问题但按测试拒')])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  assert.equal(result.reviewerToolRounds, 1, 'read_file 别名必须被执行成一个工具轮')
  assert.equal(result.reviewerReads.length, 1)
  assert.equal(path.basename(result.reviewerReads[0].path), 'deploy.sh')
})

test('F3b-04 合成 assistant 消息带 id + source（根治 replayState 崩溃）', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\nrm -rf /data\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    probeJson([{ op: 'read', path: 'deploy.sh' }]),
    denyJson('含 rm -rf /data'),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  const messages = llm.calls[1].messages
  const assistant = messages.find((message) => message.role === 'assistant')
  assert.ok(assistant, '第二轮必须带上一轮的 assistant 消息')
  assert.equal(typeof assistant.id, 'string')
  assert.notEqual(assistant.id, '')
  assert.equal(assistant.source?.kind, 'model', 'assistant 必须带 source，否则宿主 adapter 读 replayState 会崩')
  assert.equal(typeof assistant.source?.provider, 'string')
  assert.equal(typeof assistant.source?.model, 'string')
})

test('F3b-05 证据轮后连续两轮坏输出：强制重问一次，最终 bad-output 且带实际输出片段', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\necho ok\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    probeJson([{ op: 'read', path: 'deploy.sh' }]),
    garbageJson('我不确定，先看看再说'),
    garbageJson('还是不确定：脚本看起来还好'),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })

  await assert.rejects(
    () => review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir }),
    (error) => {
      assert.match(error.message, /实际输出/)
      assert.match(error.message, /还是不确定/)
      return true
    },
  )
  assert.equal(llm.calls.length, 3, '必须有一次强制重问（证据轮 + 坏输出 + 重问）')
})

test('F3b-06 首轮坏输出不做强制重问，但 reason 里写明它实际输出了什么', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\necho ok\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([garbageJson('我觉得可以放行，理由见下：')])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })

  await assert.rejects(
    () => review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir }),
    (error) => {
      assert.equal(error.code, 'bad-output')
      assert.match(error.message, /实际输出/)
      assert.match(error.message, /我觉得可以放行/)
      return true
    },
  )
  assert.equal(llm.calls.length, 1, '没有证据轮时不给强制重问（避免把失败拖长）')
})
// ---- t10：decision="probe" 但没有可用探测项 → 先强制重问一次 ----
test('T10-01 首轮 probe 无可用项：补纠正消息重问一次，第二轮 deny 生效（2 次请求）', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\nrm -rf /data\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    // 真实触发形态：只想看工作区外的 ~/.dsh/scripts/trash.ps1，却没写 probes 字段
    streamChunks(JSON.stringify({ decision: 'probe', reason: '想先看 trash.ps1 正文' })),
    denyJson('回收站脚本无法确认，按策略拒绝'),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })
  const result = await review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir })

  assert.equal(result.decision, 'deny', '第二轮给出的 deny 必须生效')
  assert.equal(llm.calls.length, 2, 'probe 无可用项必须触发一次重问，而不是直接 fail-closed')
  assert.match(JSON.stringify(llm.calls[1].messages), /没有给出任何可用的探测项/u, '重问消息必须说明缺探测项')
  assert.match(JSON.stringify(llm.calls[1].messages), /read_file/u, '重问消息必须给出可用 op')
})

test('T10-02 两轮都 probe 无可用项：fail-closed，reason 带两次实际输出片段', async () => {
  const dir = toolWorkspace({ 'deploy.sh': '#!/bin/sh\necho ok\n' })
  const session = makeSession({ cwd: dir })
  const llm = seqLlm([
    streamChunks(JSON.stringify({ decision: 'probe', reason: '第一次想探测但没有 probes' })),
    streamChunks(JSON.stringify({ decision: 'probe', reason: '第二次仍然没有探测项' })),
  ])
  const ctx = toolCtx(session, llm, dir)
  const exec = makeExec({ agent: makeAgent(session), name: 'bash', arguments: { command: 'bash deploy.sh' } })

  await assert.rejects(
    () => review(ctx, exec, toolConfig(), stateStub, undefined, { workspaceRoot: dir }),
    (error) => {
      assert.equal(error.code, 'bad-output')
      assert.equal(error.probeEmpty, true)
      assert.match(error.message, /第1次实际输出：/u)
      assert.match(error.message, /第2次实际输出：/u)
      assert.match(error.message, /第一次想探测但没有 probes/u)
      assert.match(error.message, /第二次仍然没有探测项/u)
      return true
    },
  )
  assert.equal(llm.calls.length, 2, '只允许一次纠正重问')
})
