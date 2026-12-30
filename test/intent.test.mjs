/**
 * test/intent.test.mjs —— 执行方自述意图的处理（0.6.0 契约）
 *
 * 0.5.5 曾用一条正则卡片判断「说明是否过短」，命中就直接 deny/置顶提示。
 * 用户 2026-12-08 明确要求：**意图判断交给 AI，不能靠正则。**
 * 所以现在只做客观描述（intentHint + intent.vague 信号），不参与任何放行/拒绝决定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../dist/index.js'
import { DEFAULTS } from '../dist/config/index.js'
import { intentHintOf, buildPayload } from '../dist/review/index.js'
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

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-auto-review-intent-'))
let seq = 0
function freshDir() {
  seq += 1
  const dir = path.join(TMP_ROOT, `case-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const denyJson = (reason = '风险较高') => streamChunks(JSON.stringify({ decision: 'deny', reason }))

function setup(configPatch = {}) {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const llm = makeLlm(denyJson())
  const ctx = makeCtx({ session, approval: makeApproval(), llm, commands: makeCommands() })
  const config = {
    ...structuredClone(DEFAULTS),
    stateFile: path.join(dir, 'state.json'),
    reviewWorkspaceWrites: true,
    logDir: path.join(dir, 'logs'),
    scriptLedger: { ...DEFAULTS.scriptLedger, file: path.join(dir, 'scripts.json') },
    ...configPatch,
  }
  apply(ctx, config)
  const call = (args) => ctx.emitPreExecute(makeExec({ agent: makeAgent(session), name: 'ops_write_file', arguments: args }))
  return { call, llm }
}

test('intentHintOf：只转述原文与字数，不做任何「够不够」的正则判定', () => {
  const hint = intentHintOf('尝试连接 SRS 所在主机')
  assert.ok(hint !== undefined)
  assert.equal(hint.chars, '尝试连接 SRS 所在主机'.length)
  assert.match(hint.hint, /尝试连接 SRS 所在主机/, '原文必须原样带上')
  assert.doesNotMatch(hint.hint, /没点名|没说明|不足|空洞/, '不许出现插件自己的评价')
  assert.equal(hint.namesTarget, undefined, '0.6.0 不再输出正则判定字段')
})

test('intentHintOf：写得再全也只是原文（不产生"通过"标记）', () => {
  const hint = intentHintOf('部署 backend 到 10.0.0.12，因为测试环境需要更新')
  assert.match(hint.hint, /部署 backend 到 10\.0\.0\.12/)
  assert.equal(hint.statesPurpose, undefined)
})

test('intentHintOf：description 为空 → undefined（不评估，不惩罚）', () => {
  assert.equal(intentHintOf(''), undefined)
  assert.equal(intentHintOf(undefined), undefined)
})

test('payload 带原文 intentHint，不再带 intentNote，也不再有 intent.vague 判定信号', async () => {
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  const exec = makeExec({
    agent: makeAgent(session),
    name: 'ops_write_file',
    arguments: { path: 'a.txt', content: 'x', description: '执行命令' },
  })
  const payload = await buildPayload(exec, ctx, { reviewWorkspaceWrites: true })
  assert.equal('intentNote' in payload, false, '旧的 intentNote 硬门字段已移除')
  assert.ok(payload.intentHint !== undefined)
  assert.match(payload.intentHint.hint, /执行命令/, '原文必须原样交给 AI')
  const codes = (payload.signals ?? []).map((item) => item.code)
  assert.equal(codes.includes('intent.vague'), false, '0.6.0 起不再用正则给意图贴标签')
})

test('无人监管：说明空洞不再被正则打回（deny 由 AI 决定）', async () => {
  const { call } = setup({ mode: 'unsupervised' })
  const res = await call({ path: 'a.txt', content: 'hi', description: '尝试连接 SRS 所在主机' })
  assert.equal(res.kind, 'deny')
  assert.doesNotMatch(res.reason, /说明不足|说明过短/, '0.6.0 不再有基于正则的说明门')
  assert.match(res.reason, /风险较高/, 'deny 的理由来自 AI 判定')
})

test('人工模式：说明空洞且 AI 无法确认时照常 ask，审批说明不被置顶模板改写', async () => {
  const { call } = setup({ aiDenyAction: 'ask' })
  const res = await call({ path: 'a.txt', content: 'hi', description: '尝试连接 SRS 所在主机' })
  assert.equal(res.kind, 'ask')
  assert.doesNotMatch(res.displayReason, /^【执行方说明过短】/)
  assert.match(res.displayReason, /风险较高/)
})
