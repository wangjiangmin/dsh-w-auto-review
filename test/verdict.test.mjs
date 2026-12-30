/**
 * test/verdict.test.mjs —— 判定解析与「探测 → 再判」链路（0.6.0）
 *
 * 三件事必须成立：
 *   1. allow/deny 的严格键集不变（旧契约），probe 是**新增**的一种决定；
 *   2. probe 没有可用探测 → bad-output（fail-closed），绝不静默放行；
 *   3. review() 真的会把探测结果回灌给模型，并用第二轮的结论作为最终判定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { parseDecision, parseVerdict, review } from '../dist/review/index.js'
import { makeAgent, makeCtx, makeExec, makeLlm, makeSession, streamChunks } from './_fake.mjs'

const json = (obj) => streamChunks(JSON.stringify(obj))

test('parseDecision：allow / deny 行为不变', () => {
  assert.deepEqual(parseDecision('{"decision":"allow","reason":"只读"}'), { decision: 'allow', reason: '只读' })
  assert.deepEqual(parseDecision('```json\n{"decision":"deny","reason":"删库"}\n```'), { decision: 'deny', reason: '删库' })
  assert.throws(() => parseDecision('{"decision":"probe","probes":[]}'), /decision/)
})

test('parseVerdict：probe 带合法 probes 时原样返回', () => {
  const verdict = parseVerdict(JSON.stringify({
    decision: 'probe',
    reason: '要看脚本正文',
    probes: [{ op: 'read_file', path: 'deploy.sh' }, { op: 'grep', path: '.', pattern: 'rm -rf' }],
  }))
  assert.equal(verdict.decision, 'probe')
  assert.equal(verdict.probes.length, 2)
  assert.equal(verdict.probes[0].op, 'read_file')
})

test('parseVerdict：probe 但只给了未知 op → bad-output（不会静默降级成放行）', () => {
  assert.throws(
    () => parseVerdict(JSON.stringify({ decision: 'probe', probes: [{ op: 'write_file', path: 'a' }] })),
    /可用的 probes/,
  )
  assert.throws(() => parseVerdict(JSON.stringify({ decision: 'probe' })), /可用的 probes/)
})

test('parseVerdict：未知 op 混在合法 op 里时只丢那一条', () => {
  const verdict = parseVerdict(JSON.stringify({
    decision: 'probe',
    probes: [{ op: 'write_file' }, { op: 'stat', path: 'a' }],
  }))
  assert.equal(verdict.probes.length, 1)
  assert.equal(verdict.probes[0].op, 'stat')
})

test('review()：第一轮要探测 → 回灌证据 → 第二轮才下结论', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wjm-verdict-'))
  try {
    await fsp.writeFile(path.join(dir, 'deploy.sh'), '#!/bin/sh\nrm -rf /var/backups\n', 'utf8')
    const session = makeSession({ config: { provider: 'p', model: 'm' } })
    const llm = makeLlm((options) => {
      if (options.messages.length === 1) {
        return json({ decision: 'probe', reason: '要看脚本正文', probes: [{ op: 'read_file', path: 'deploy.sh' }] })
      }
      return json({ decision: 'deny', reason: '脚本里有 rm -rf' })
    })
    const ctx = makeCtx({
      session,
      llm,
      workingDirectory: {
        defaultDirectory: dir,
        get: () => dir,
        ensure: async () => dir,
        set: async (_agent, p) => p,
      },
    })
    const exec = makeExec({
      agent: makeAgent(session),
      name: 'ops_bash',
      arguments: { command: 'bash deploy.sh', description: '部署到测试服，因为要验证脚本' },
    })
    const config = {
      reviewWorkspaceWrites: true,
      language: 'zh',
      reasonMaxChars: 4000,
      contextBudget: { turns: 3, maxChars: 6000 },
      scriptPreviewBytes: 8000,
      scriptPreviewCount: 3,
      reviewer: { provider: '', model: '', maxLatencyMs: 20000, probe: { enabled: true, maxRounds: 2, maxPerRound: 4 } },
    }
    /** @type {string[]} */
    const contexts = []
    const decision = await review(ctx, exec, config, undefined, undefined, {
      onContext: (text) => contexts.push(text),
    })
    assert.equal(llm.calls.length, 2, '两轮请求')
    assert.equal(decision.decision, 'deny')
    assert.match(decision.reason, /rm -rf/)
    assert.equal(decision.probeRounds, 1)
    // 第二轮请求里必须真的带着探测结果
    const second = llm.calls[1].messages
    assert.equal(second.length, 3)
    assert.match(JSON.stringify(second), /rm -rf \/var\/backups/)
    // 审计上下文里也要能看到探测请求与结果
    assert.ok(contexts.some((text) => text.includes('探测结果')))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('review()：轮次用尽仍在 probe → 判 deny（fail-closed）', async () => {
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const llm = makeLlm(json({ decision: 'probe', probes: [{ op: 'stat', path: '.' }] }))
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session), name: 'ops_bash', arguments: { command: 'bash x.sh' } })
  const config = {
    language: 'zh',
    reasonMaxChars: 4000,
    contextBudget: { turns: 3, maxChars: 6000 },
    reviewer: { provider: '', model: '', maxLatencyMs: 20000, probe: { enabled: true, maxRounds: 1, maxPerRound: 2 } },
  }
  const decision = await review(ctx, exec, config, undefined, undefined, undefined)
  assert.equal(decision.decision, 'deny')
  assert.match(decision.reason, /仍未给出结论/)
})

test('review()：probe.enabled=false 时不再发起第二轮', async () => {
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const llm = makeLlm(json({ decision: 'probe', probes: [{ op: 'stat', path: '.' }] }))
  const ctx = makeCtx({ session, llm })
  const exec = makeExec({ agent: makeAgent(session), name: 'ops_bash', arguments: { command: 'bash x.sh' } })
  const config = {
    language: 'zh',
    reasonMaxChars: 4000,
    contextBudget: { turns: 3, maxChars: 6000 },
    reviewer: { provider: '', model: '', maxLatencyMs: 20000, probe: { enabled: false, maxRounds: 3 } },
  }
  const decision = await review(ctx, exec, config, undefined, undefined, undefined)
  assert.equal(llm.calls.length, 1)
  assert.equal(decision.decision, 'deny')
})

test('review()【F2】：并发两会话各按自己的 workspaceRoot 探测，根互不污染', async () => {
  const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), 'wjm-probe-a-'))
  const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), 'wjm-probe-b-'))
  try {
    await fsp.writeFile(path.join(dirA, 'deploy.sh'), '#!/bin/sh\necho A-ONLY\n', 'utf8')
    await fsp.writeFile(path.join(dirB, 'deploy.sh'), '#!/bin/sh\necho B-ONLY\n', 'utf8')
    const makeCase = (dir, other) => {
      const session = makeSession({ config: { provider: 'p', model: 'm' } })
      const llm = makeLlm((options) => {
        if (options.messages.length === 1) {
          return json({
            decision: 'probe',
            reason: '读脚本并试探范围外的根',
            probes: [
              { op: 'read_file', path: 'deploy.sh' },
              { op: 'stat', path: other },
            ],
          })
        }
        return json({ decision: 'allow', reason: '证据已够' })
      })
      const ctx = makeCtx({
        session,
        llm,
        workingDirectory: {
          defaultDirectory: dir,
          get: () => dir,
          ensure: async () => dir,
          set: async (_agent, p) => p,
        },
      })
      const exec = makeExec({ agent: makeAgent(session), name: 'ops_bash', arguments: { command: 'bash deploy.sh', description: '运维脚本' } })
      return { ctx, llm, exec }
    }
    const a = makeCase(dirA, dirB)
    const b = makeCase(dirB, dirA)
    const makeConfig = () => ({
      language: 'zh',
      reasonMaxChars: 4000,
      contextBudget: { turns: 3, maxChars: 6000 },
      reviewer: { provider: '', model: '', maxLatencyMs: 20000, probe: { enabled: true, maxRounds: 2, maxPerRound: 4 } },
    })
    const [da, db] = await Promise.all([
      review(a.ctx, a.exec, makeConfig(), undefined, undefined, { workspaceRoot: dirA }),
      review(b.ctx, b.exec, makeConfig(), undefined, undefined, { workspaceRoot: dirB }),
    ])
    assert.equal(da.decision, 'allow')
    assert.equal(db.decision, 'allow')
    // 第二轮请求（含探测回灌）：各自只能看到自己的脚本正文
    const textA = JSON.stringify(a.llm.calls[1].messages)
    const textB = JSON.stringify(b.llm.calls[1].messages)
    assert.match(textA, /A-ONLY/u)
    assert.match(textB, /B-ONLY/u)
    assert.doesNotMatch(textA, /B-ONLY/u)
    assert.doesNotMatch(textB, /A-ONLY/u)
  } finally {
    await fsp.rm(dirA, { recursive: true, force: true })
    await fsp.rm(dirB, { recursive: true, force: true })
  }
})