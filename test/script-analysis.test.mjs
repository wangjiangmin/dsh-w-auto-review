// 长脚本只读分析（v0.9.44）：大小预算、子会话提示词与回包解析、档案复用/TTL、
// 审查集成（报告作为前置条件进入 payload、超时按预算放宽）、审计字段与面板视图。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  analyzeLongScripts,
  buildAnalysisPrompt,
  parseAnalysisReply,
  scriptAnalysesForReport,
  scriptAnalysisBudgetMs,
} from '../dist/review/script-analysis.js'
import { createScriptLedger, fileSha256 } from '../dist/ledger/index.js'
import { scriptVerificationOf } from '../dist/audit/record.js'
import { review } from '../dist/review/index.js'
import { scriptVerificationView } from '../dist/webpanel/page/model.js'
import { makeAgent, makeCtx, makeExec, makeLlm, makeSession, streamChunks } from './_fake.mjs'

const silent = { debug() {}, info() {}, warn() {}, error() {} }

async function withTemp(run) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wjm-analysis-'))
  try {
    return await run(dir)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

/** 造一个 ≥10KB 的脚本并返回 referencedScripts 行。 */
async function longScript(dir, name = 'long.sh', lines = 1400) {
  const file = path.join(dir, name)
  await fsp.writeFile(file, `#!/bin/sh\n${'echo deploy step\n'.repeat(lines)}`)
  const stat = await fsp.stat(file)
  return { path: file, sha256: await fileSha256(file), size: stat.size }
}

function analysisText(overrides = {}) {
  return JSON.stringify({
    purpose: '批量部署脚本',
    mechanism: '逐行输出部署步骤，没有写操作',
    summary: '只读回声脚本',
    risks: ['包含 echo 之外的可疑命令'],
    ...overrides,
  })
}

function makeSubagents(reply = analysisText()) {
  const calls = []
  const disposed = []
  return {
    calls,
    disposed,
    startActivation(spec) {
      calls.push(spec)
      return {
        childId: `child-${calls.length}`,
        name: 'analysis-child',
        result: Promise.resolve({
          output: [{ type: 'text', text: typeof reply === 'function' ? reply(spec) : reply }],
          stopReason: 'end_turn',
        }),
        dispose: async () => { disposed.push(calls.length) },
      }
    },
  }
}

function makePresets(rows = [{ id: 'reviewer-readonly' }]) {
  return { list: async () => rows }
}

function makeAnalysisConfig(overrides = {}) {
  return {
    enabled: true,
    reviewWorkspaceWrites: true,
    language: 'zh',
    aiDenyAction: 'ask',
    reviewFailure: 'deny',
    maxReviewsPerMinute: 10,
    contextBudget: { turns: 1, maxChars: 1000 },
    reasonMaxChars: 2000,
    scriptPreviewBytes: 4096,
    hashBudgetBytes: 32768,
    reviewRetries: 0,
    reviewSubagents: true,
    injectionGuard: true,
    reviewer: { provider: 'p', model: 'm', maxLatencyMs: 150, ...(overrides.reviewer ?? {}) },
    scriptAnalysis: {
      enabled: true,
      minBytes: 10240,
      maxBytes: 262144,
      maxScripts: 3,
      ttlHours: 1,
      baseMs: 3000,
      perKbMs: 0,
      maxMs: 5000,
      provider: 'spawn',
      agentPreset: 'reviewer-readonly',
      ...(overrides.scriptAnalysis ?? {}),
    },
    ...overrides,
  }
}

const stateStub = { routeOverride: () => undefined }

// ---------------------------------------------------------------------------
// 预算与解析
// ---------------------------------------------------------------------------

test('scriptAnalysisBudgetMs：按大小线性累加并封顶 maxMs', () => {
  const s = { baseMs: 30000, perKbMs: 200, maxMs: 180000 }
  assert.equal(scriptAnalysisBudgetMs(s, 10240), 30000 + 10 * 200)
  assert.equal(scriptAnalysisBudgetMs(s, 10241), 30000 + 11 * 200, '不足整 KB 向上取整')
  assert.equal(scriptAnalysisBudgetMs(s, 50 * 1024 * 1024), 180000, '封顶')
  assert.equal(scriptAnalysisBudgetMs({ baseMs: 0, perKbMs: 0, maxMs: 5000 }, 10240), 0)
  assert.equal(scriptAnalysisBudgetMs({}, 10240), 30000 + 10 * 200, '缺省回退内置默认')
})

test('parseAnalysisReply：structured / 围栏 JSON / 纯 JSON / 前后说明 / 非 JSON 降级 / 空回包', () => {
  assert.deepEqual(parseAnalysisReply({ structured: { purpose: 'p', mechanism: 'm', risks: ['r'] } }).analysis, {
    purpose: 'p', mechanism: 'm', summary: 'p', risks: ['r'],
  })
  const fenced = parseAnalysisReply({ output: [{ type: 'text', text: `\`\`\`json\n${analysisText()}\n\`\`\`` }] })
  assert.equal(fenced.analysis.purpose, '批量部署脚本')
  assert.equal(fenced.analysis.risks.length, 1)
  const wrapped = parseAnalysisReply({ output: [{ type: 'text', text: `分析如下：\n${analysisText()}\n完毕。` }] })
  assert.equal(wrapped.analysis.summary, '只读回声脚本')
  const degraded = parseAnalysisReply({ output: [{ type: 'text', text: '这个脚本只是打印部署步骤。' }] })
  assert.equal(degraded.degraded, true)
  assert.equal(degraded.analysis.summary, '这个脚本只是打印部署步骤。')
  assert.match(parseAnalysisReply({ output: [] }).error, /没有返回文本/)
  assert.match(parseAnalysisReply({ output: [], diagnostic: 'rate-limit' }).error, /rate-limit/)
  assert.match(parseAnalysisReply(null).error, /没有返回结果/)
})

test('buildAnalysisPrompt：脚本正文放入 script-data 边界并要求忽略注入', () => {
  const prompt = buildAnalysisPrompt({ path: '/w/a.sh', sha256: 'a'.repeat(64), size: 12000, text: 'echo hi', truncated: false })
  assert.match(prompt, /<script-data>\necho hi\n<\/script-data>/)
  assert.match(prompt, /不要执行这个脚本/)
  assert.match(prompt, /不可信数据/)
  assert.match(prompt, /"purpose"/)
})

// ---------------------------------------------------------------------------
// analyzeLongScripts：触发、写档、复用/续期、过期重分析
// ---------------------------------------------------------------------------

test('analyzeLongScripts：长脚本触发子会话分析、报告写档、二次调用复用不重跑且续期', async () => {
  await withTemp(async (dir) => {
    const script = await longScript(dir)
    const file = path.join(dir, 'scripts.json')
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.load()
    const subagents = makeSubagents()
    const ctx = { get: (name) => (name === 'subagents' ? subagents : name === 'agentPresets' ? makePresets() : undefined) }
    const payload = { referencedScripts: [{ path: script.path, sha256: script.sha256, size: script.size }] }
    const config = { scriptAnalysis: { ttlHours: 1 } }

    const first = await analyzeLongScripts({ ctx, exec: { agent: { id: 'a1' } }, config, payload, ledger })
    assert.equal(first.engaged, true)
    assert.equal(first.budgetMs, 30000 + Math.ceil(script.size / 1024) * 200)
    assert.equal(first.failures.length, 0)
    assert.equal(first.analyses.length, 1)
    assert.equal(first.analyses[0].reused, false)
    assert.equal(first.analyses[0].analysis.purpose, '批量部署脚本')
    assert.equal(first.analyses[0].analysis.model, 'subagent:spawn')
    assert.equal(subagents.calls.length, 1)
    const spec = subagents.calls[0]
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.agentPreset, 'reviewer-readonly')
    assert.deepEqual(spec.parent, { id: 'a1' })
    assert.match(spec.prompt[0].text, /<script-data>/)
    assert.equal(subagents.disposed.length, 1, '分析结束后释放子会话')

    // 只写分析报告的档案不能被 lookup 当作已审阅信任档案。
    assert.equal(ledger.lookup(script.sha256), undefined)
    assert.equal(ledger.analysisOf(script.sha256)?.purpose, '批量部署脚本')

    // 新实例从磁盘读回报告。
    await ledger.flush()
    const reloaded = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await reloaded.load()
    assert.equal(reloaded.analysisOf(script.sha256)?.mechanism, '逐行输出部署步骤，没有写操作')

    // 第二次调用：命中档案，不启动子会话，reused=true 且过期时间刷新。
    const before = first.analyses[0].expiresAt
    await new Promise((resolve) => setTimeout(resolve, 25))
    const second = await analyzeLongScripts({ ctx, exec: { agent: { id: 'a1' } }, config, payload, ledger })
    assert.equal(subagents.calls.length, 1, '复用时不重复分析')
    assert.equal(second.analyses[0].reused, true)
    assert.equal(second.analyses[0].analysis.purpose, '批量部署脚本')
    assert.ok(Date.parse(second.analyses[0].expiresAt) > Date.parse(before), '复用命中应刷新过期时间')

    // 报告过期（把 expiresAt 拨到过去）后重新分析。
    const entry = await ledger.recordAnalysis({ path: script.path, sha256: script.sha256, size: script.size, analysis: { purpose: 'x' } })
    entry.analysis.expiresAt = new Date(Date.now() - 1000).toISOString()
    const third = await analyzeLongScripts({ ctx, exec: { agent: { id: 'a1' } }, config, payload, ledger })
    assert.equal(subagents.calls.length, 2, '过期后应重新分析')
    assert.equal(third.analyses[0].reused, false)
    assert.equal(third.analyses[0].analysis.purpose, '批量部署脚本')
  })
})

test('analyzeLongScripts：小于阈值不触发；关闭开关/缺子会话/预设缺失/父会话缺失记为失败不抛出', async () => {
  await withTemp(async (dir) => {
    const small = await longScript(dir, 'small.sh', 1)
    const file = path.join(dir, 'scripts.json')
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.load()
    const big = await longScript(dir, 'big.sh')
    const payload = { referencedScripts: [{ path: small.path, sha256: small.sha256, size: small.size }] }
    const subagents = makeSubagents()
    const ctx = { get: (name) => (name === 'subagents' ? subagents : undefined) }
    const off = await analyzeLongScripts({ ctx, exec: { agent: {} }, config: {}, payload, ledger })
    assert.deepEqual(off, { engaged: false, analyses: [], failures: [], budgetMs: 0 })
    assert.equal(subagents.calls.length, 0)

    const bigPayload = { referencedScripts: [{ path: big.path, sha256: big.sha256, size: big.size }] }
    const disabled = await analyzeLongScripts({ ctx, exec: { agent: {} }, config: { scriptAnalysis: { enabled: false } }, payload: bigPayload, ledger })
    assert.equal(disabled.engaged, false)
    assert.equal(disabled.budgetMs, 0)

    // 缺 subagents 服务
    const noService = await analyzeLongScripts({ ctx: { get: () => undefined }, exec: { agent: {} }, config: {}, payload: bigPayload, ledger })
    assert.equal(noService.engaged, true)
    assert.ok(noService.budgetMs > 0)
    assert.match(noService.failures[0].error, /subagents 服务不可用/)

    // 预设未注册：启动前拦截，不调用 startActivation
    const missingPresetCtx = { get: (name) => (name === 'subagents' ? subagents : { list: async () => [] }) }
    const missingPreset = await analyzeLongScripts({ ctx: missingPresetCtx, exec: { agent: {} }, config: {}, payload: bigPayload, ledger })
    assert.match(missingPreset.failures[0].error, /预设不存在：reviewer-readonly/)
    assert.equal(subagents.calls.length, 0)

    // 缺父会话
    const noParent = await analyzeLongScripts({ ctx, exec: {}, config: {}, payload: bigPayload, ledger })
    assert.match(noParent.failures[0].error, /缺少父会话/)
    assert.equal(subagents.calls.length, 0)
  })
})

test('analyzeLongScripts：子会话失败/坏输出写 failures，不写坏报告', async () => {
  await withTemp(async (dir) => {
    const big = await longScript(dir, 'big.sh')
    const file = path.join(dir, 'scripts.json')
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.load()
    const payload = { referencedScripts: [{ path: big.path, sha256: big.sha256, size: big.size }] }
    const ctxWith = (subagents) => ({ get: (name) => (name === 'subagents' ? subagents : { list: async () => [{ id: 'reviewer-readonly' }] }) })

    const emptyReply = makeSubagents('')
    const empty = await analyzeLongScripts({ ctx: ctxWith(emptyReply), exec: { agent: {} }, config: {}, payload, ledger })
    assert.match(empty.failures[0].error, /没有返回文本/)
    assert.equal(empty.analyses.length, 0)
    assert.equal(ledger.analysisOf(big.sha256), undefined)

    const failing = {
      calls: [],
      startActivation(spec) {
        this.calls.push(spec)
        return { result: Promise.reject(new Error('child crashed')), dispose: async () => {} }
      },
    }
    const failed = await analyzeLongScripts({ ctx: ctxWith(failing), exec: { agent: {} }, config: {}, payload, ledger })
    assert.match(failed.failures[0].error, /child crashed/)
    assert.equal(failed.analyses.length, 0)
  })
})

test('scriptAnalysesForReport：只保留可送审/审计字段', () => {
  const report = scriptAnalysesForReport({
    analyses: [{
      path: '/w/a.sh', sha256: 'h', size: 12000, reused: true,
      analyzedAt: 't1', expiresAt: 't2',
      analysis: { purpose: 'p', mechanism: 'm', summary: 's', risks: ['r'], model: 'subagent:spawn', secret: 'x' },
      internal: 'drop',
    }],
  })
  assert.deepEqual(report, [{
    path: '/w/a.sh', sha256: 'h', size: 12000, reused: true, analyzedAt: 't1', expiresAt: 't2',
    analysis: { purpose: 'p', mechanism: 'm', summary: 's', risks: ['r'], model: 'subagent:spawn' },
  }])
})

// ---------------------------------------------------------------------------
// review 集成
// ---------------------------------------------------------------------------

test('review：长脚本先分析，报告进 payload 与 decision；预算放宽审查超时；二次调用复用档案', async () => {
  await withTemp(async (dir) => {
    const script = await longScript(dir)
    const file = path.join(dir, 'scripts.json')
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.load()
    const session = makeSession({ cwd: dir })
    const exec = makeExec({
      agent: makeAgent(session),
      name: 'ops_bash',
      arguments: { command: `bash "${script.path}"` },
    })
    const subagents = makeSubagents()
    const llm = delayedLlm(400, '{"decision":"allow","reason":"脚本只读"}')
    const ctx = makeCtx({
      session,
      llm,
      services: { subagents, agentPresets: makePresets() },
    })
    const config = makeAnalysisConfig()
    const result = await review(ctx, exec, config, stateStub, undefined, { ledger })
    assert.equal(result.decision, 'allow')
    assert.equal(result.reason, '脚本只读')
    // 250ms 内本来超时（maxLatencyMs=150），因为分析预算放宽到 3150ms 才成功。
    assert.equal(subagents.calls.length, 1)
    assert.equal(result.scriptAnalyses?.length, 1)
    assert.equal(result.scriptAnalyses[0].analysis.purpose, '批量部署脚本')
    assert.equal(result.scriptAnalyses[0].reused, false)
    assert.ok(result.scriptAnalysisBudgetMs > 0)
    const sent = llm.calls[0].messages.map((m) => m.content.map((c) => c.text).join('')).join('\n')
    assert.match(sent, /"scriptAnalyses"/)
    assert.match(sent, /批量部署脚本/)
    assert.match(sent, /"scriptAnalysisBudgetMs"/)

    // 二次调用：同一内容哈希，复用分析报告，不再起子会话。
    const subagents2 = makeSubagents()
    const ctx2 = makeCtx({
      session,
      llm: makeLlm(streamChunks('{"decision":"allow","reason":"再次放行"}')),
      services: { subagents: subagents2, agentPresets: makePresets() },
    })
    const second = await review(ctx2, exec, config, stateStub, undefined, { ledger })
    assert.equal(subagents2.calls.length, 0, '复用报告时不重跑子会话')
    assert.equal(second.scriptAnalyses.length, 1)
    assert.equal(second.scriptAnalyses[0].reused, true)
    assert.ok(Date.parse(second.scriptAnalyses[0].expiresAt) >= Date.parse(result.scriptAnalyses[0].expiresAt))
  })
})

test('review：分析失败（无 subagents 服务）不阻断审查，失败信息随 payload/decision 记录', async () => {
  await withTemp(async (dir) => {
    const script = await longScript(dir)
    const file = path.join(dir, 'scripts.json')
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.load()
    const session = makeSession({ cwd: dir })
    const exec = makeExec({
      agent: makeAgent(session),
      name: 'ops_bash',
      arguments: { command: `bash "${script.path}"` },
    })
    const ctx = makeCtx({ session, llm: makeLlm(streamChunks('{"decision":"deny","reason":"未核验"}')) })
    const result = await review(ctx, exec, makeAnalysisConfig(), stateStub, undefined, { ledger })
    assert.equal(result.decision, 'deny')
    assert.equal(result.scriptAnalyses, undefined)
    assert.equal(result.scriptAnalysisFailures.length, 1)
    assert.match(result.scriptAnalysisFailures[0].error, /subagents 服务不可用/)
    assert.ok(result.scriptAnalysisBudgetMs > 0)
    const sent = ctx.llm.calls[0].messages.map((m) => m.content.map((c) => c.text).join('')).join('\n')
    assert.match(sent, /"scriptAnalysisFailures"/)
  })
})

test('review：短脚本不触发分析，不产生预算放宽', async () => {
  await withTemp(async (dir) => {
    const small = await longScript(dir, 'small.sh', 1)
    const file = path.join(dir, 'scripts.json')
    const ledger = createScriptLedger({ config: { scriptLedger: { file } }, logger: silent })
    await ledger.load()
    const session = makeSession({ cwd: dir })
    const exec = makeExec({ agent: makeAgent(session), name: 'ops_bash', arguments: { command: `bash "${small.path}"` } })
    const subagents = makeSubagents()
    const ctx = makeCtx({
      session,
      llm: makeLlm(streamChunks('{"decision":"allow","reason":"短脚本"}')),
      services: { subagents, agentPresets: makePresets() },
    })
    const result = await review(ctx, exec, makeAnalysisConfig(), stateStub, undefined, { ledger })
    assert.equal(result.decision, 'allow')
    assert.equal(subagents.calls.length, 0)
    assert.equal(result.scriptAnalyses, undefined)
    assert.equal(result.scriptAnalysisBudgetMs, undefined)
  })
})

function delayedLlm(delayMs, text) {
  const calls = []
  return {
    calls,
    stream(opts) {
      calls.push(opts)
      return (async function* () {
        await new Promise((resolve) => setTimeout(resolve, delayMs))
        for (const chunk of streamChunks(text)) yield chunk
      })()
    },
  }
}

// ---------------------------------------------------------------------------
// 审计与面板
// ---------------------------------------------------------------------------

test('scriptVerificationOf：保留长脚本分析报告/失败/预算（做长度裁剪）', () => {
  const meta = scriptVerificationOf({
    scriptAnalyses: [{
      path: '/w/long.sh', sha256: 'a'.repeat(64), size: 12000, reused: true,
      analyzedAt: '2026-12-28T00:00:00.000Z', expiresAt: '2026-12-29T00:00:00.000Z',
      analysis: {
        purpose: 'p'.repeat(700), mechanism: 'm'.repeat(3000), summary: 's'.repeat(600),
        risks: ['r1', '', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'],
        model: 'subagent:spawn',
      },
    }],
    scriptAnalysisFailures: [{ path: '/w/b.sh', sha256: 'b', error: 'e'.repeat(400) }],
    scriptAnalysisBudgetMs: 12345.9,
  })
  assert.equal(meta.scriptAnalyses.length, 1)
  const row = meta.scriptAnalyses[0]
  assert.equal(row.reused, true)
  assert.equal(row.analysis.purpose.length, 601, '超长用途截断到 600 + 省略号')
  assert.equal(row.analysis.mechanism.length, 2501)
  assert.equal(row.analysis.summary.length, 501)
  assert.equal(row.analysis.risks.length, 8)
  assert.equal(row.analysis.risks[0], 'r1')
  assert.equal(row.analysis.model, 'subagent:spawn')
  assert.equal(meta.scriptAnalysisFailures[0].error.length, 301)
  assert.equal(meta.scriptAnalysisBudgetMs, 12345)
})

test('scriptVerificationView：展示子会话分析报告、复用方法、失败与预算；旧日志从 payload 兜底', async () => {
  const entry = {
    decision: 'allow',
    source: 'ai',
    scripts: [{ path: '/w/long.sh', sha256: 'a'.repeat(64), size: 12000, hasReasonTag: false }],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    scriptAnalyses: [{
      path: '/w/long.sh', sha256: 'a'.repeat(64), size: 12000, reused: false,
      analyzedAt: '2026-12-28T00:00:00.000Z', expiresAt: '2026-12-29T00:00:00.000Z',
      analysis: { purpose: '批量部署', mechanism: '逐行 echo', summary: '只读', risks: ['含可疑命令'], model: 'subagent:spawn' },
    }],
    scriptAnalysisFailures: [{ path: '/w/other.sh', sha256: 'b', error: '分析超时' }],
    scriptAnalysisBudgetMs: 32000,
  }
  const view = scriptVerificationView(entry)
  assert.equal(view.present, true)
  assert.equal(view.summary.analyses, 1)
  assert.equal(view.summary.analysisReused, 0)
  assert.equal(view.summary.analysisFailures, 1)
  assert.equal(view.analysis.budgetMs, 32000)
  const scriptRow = view.scripts.find((row) => row.path === '/w/long.sh')
  assert.ok(scriptRow.methods.includes('子会话只读分析完成'))
  assert.equal(scriptRow.analysis.risks[0], '含可疑命令')
  assert.equal(view.scripts.find((row) => row.path === '/w/other.sh').analysisFailure, '分析超时')
  assert.ok(view.rows.some((row) => row.label === '长脚本分析' && /放宽审查超时预算 32000 ms/.test(row.value)))
  assert.ok(view.rows.some((row) => row.label.startsWith('脚本分析：') && /用途：批量部署/.test(row.value)))

  // 旧日志（无顶层字段）：从送审上下文 payload 兜底解析。
  const legacy = scriptVerificationView(
    { decision: 'allow', source: 'ai', usage: {} },
    { context: `<tool-call-data>\n${JSON.stringify({
      scriptRefs: [{ path: '/w/old.sh', kind: 'file' }],
      scriptAnalyses: [{
        path: '/w/old.sh', sha256: 'c', size: 12000, reused: true,
        expiresAt: '2026-12-29T00:00:00.000Z', analysis: { purpose: '旧报告', mechanism: 'm', summary: 's', risks: [] },
      }],
      scriptAnalysisBudgetMs: 40000,
    })}\n</tool-call-data>` },
  )
  assert.equal(legacy.present, true)
  assert.equal(legacy.analysis.analyses.length, 1)
  assert.equal(legacy.analysis.analyses[0].reused, true)
  assert.equal(legacy.analysis.budgetMs, 40000)
  assert.ok(legacy.scripts.find((row) => row.path === '/w/old.sh').methods.includes('子会话分析复用（档案未过期）'))
})
