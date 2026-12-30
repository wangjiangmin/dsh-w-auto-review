/**
 * test/audit.test.mjs —— 审计日志的可复盘性。
 *
 * 用户反馈：「这日志没用，调什么命令、为什么调，你能看出什么结果」。
 * 所以审计记录必须带**可读摘要**（命令行 / 路径 / 关键词）与**审查理由**，
 * 同时对凭证类内容脱敏。
 *
 * 运行：node --test --experimental-test-isolation=none test/audit.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../dist/index.js'
import { DEFAULTS } from '../dist/config/index.js'
import { describeCall } from '../dist/rules/index.js'
import { makeAgent, makeCtx, makeExec, makeLlm, makeSession, streamChunks, waitForAuditRow } from './_fake.mjs'

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-auto-review-audit-'))
let seq = 0

function freshDir() {
  seq += 1
  const dir = path.join(TMP_ROOT, `case-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const allowJson = () => streamChunks(JSON.stringify({ decision: 'allow' }))
const denyJson = () => streamChunks(JSON.stringify({ decision: 'deny', reason: '测试拒绝' }))

function makeHarness(options = {}) {
  const dir = freshDir()
  const session = options.session ?? makeSession({ config: { provider: 'test-provider', model: 'test-model' } })
  const llm = options.llm ?? makeLlm(allowJson())
  const ctx = makeCtx({ session, llm, services: options.services })
  const config = {
    ...structuredClone(DEFAULTS),
    autonomy: { ...structuredClone(DEFAULTS.autonomy), unsupervised: false },
    reviewWorkspaceWrites: true,
    stateFile: path.join(dir, 'state.json'),
    logDir: path.join(dir, 'logs'),
    scriptLedger: { ...structuredClone(DEFAULTS.scriptLedger), file: path.join(dir, 'scripts.json') },
    ...(options.config ?? {}),
  }
  return { ctx, config, session, llm, dir }
}

test('describeCall：shell 取命令行、写入取路径+长度、搜索取模式', () => {
  assert.equal(describeCall('ops_bash', { command: 'git status --short' }), 'git status --short')
  assert.equal(describeCall('ops_bash', { script_path: 'x.sh' }), 'script: x.sh')
  assert.equal(describeCall('ops_write_file', { path: 'docs/a.md', content: 'hello' }), 'docs/a.md (+5 chars)')
  assert.equal(describeCall('ops_grep', { pattern: 'TODO', path: 'src' }), '/TODO/ @ src')
  assert.equal(describeCall('ops_stat', { path: 'README.md' }), 'README.md')
  assert.equal(describeCall('ops_bash', { command: 'x'.repeat(500) }).length, 241)
  assert.equal(describeCall('ops_bash', { command: 'a b' }, 0), '')
})

test('describeCall：凭证脱敏', () => {
  const masked = describeCall('ops_bash', { command: 'curl -H "Authorization: Bearer sk-abcdef1234567890" https://api.test' })
  assert.ok(!masked.includes('sk-abcdef1234567890'))
  assert.match(masked, /Bearer \*\*\*/)
  assert.match(describeCall('ops_bash', { command: 'export API_KEY=abc123' }), /API_KEY=\*\*\*/)
})

test('审计日志：看得出跑的是什么命令、以及为什么被拒', async () => {
  const harness = makeHarness({ llm: makeLlm(denyJson()) })
  const { ctx, config, session, dir } = harness
  apply(ctx, config)

  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_bash',
    arguments: { command: 'git push --force origin main' },
  }))
  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_write_file',
    arguments: { path: 'docs/a.md', content: 'hello' },
  }))

  const bash = await waitForAuditRow(dir, 'ops_bash')
  assert.ok(bash, '应有一条 ops_bash 记录')
  assert.match(bash.args, /git push --force origin main/, '日志要能看出跑的是什么命令')
  assert.ok(['ask', 'deny'].includes(bash.decision), `AI 拒绝应转成 ask 或 deny，实际 ${bash.decision}`)
  // 0.6.0：AST 层认定 warn/deny 级命中就直接打回，理由必须是「打回说明」：
  // 命中哪条规则 + 命令原文 + 结构事实，缺一不可。
  assert.match(bash.reason, /AST 打回/, '日志要带打回说明')
  assert.match(bash.reason, /ast\.bash\.git-force-push/, '打回说明要写清命中的规则')
  assert.match(bash.reason, /证据：git push --force origin main/, '打回说明要带命令原文')
  assert.ok(bash.ast?.facts !== undefined, '审计要留下结构事实')

  const write = await waitForAuditRow(dir, 'ops_write_file')
  assert.match(write.args, /docs\/a\.md/)
  assert.match(write.args, /\+5 chars/, '写文件要能看出写了多少内容')
})

test('审计日志：logArgsMaxChars=0 时只留哈希不留摘要', async () => {
  const harness = makeHarness({ config: { logArgsMaxChars: 0 } })
  const { ctx, config, session, dir } = harness
  apply(ctx, config)

  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_bash',
    arguments: { command: 'git log -1' },
  }))
  const row = await waitForAuditRow(dir, 'ops_bash')
  assert.equal(row.args, '')
  assert.match(row.argsSha, /^[0-9a-f]{16}$/)
})
test('审计日志：默认落完整送审上下文（能看出审查看到了什么）', async () => {
  const harness = makeHarness({ llm: makeLlm(allowJson()) })
  const { ctx, config, session, dir } = harness
  apply(ctx, config)

  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_write_file',
    arguments: { path: 'docs/ctx.md', content: '上下文样例正文' },
  }))
  const row = await waitForAuditRow(dir, 'ops_write_file')
  assert.ok(row, '应有一条 ops_write_file 记录')
  assert.equal(typeof row.context, 'string', '必须带 context 字段')
  assert.ok(row.context.length > 0, 'context 不能为空')
  assert.match(row.context, /docs\/ctx\.md/, '上下文里要能看到工具参数')
  assert.match(row.context, /ops_write_file|tool/i, '上下文里要能看到工具名')
  assert.notEqual(row.contextTruncated, true, '短上下文不应被截断')
})

test('审计日志：auditContext=false 时不落上下文', async () => {
  const harness = makeHarness({ config: { auditContext: false } })
  const { ctx, config, session, dir } = harness
  apply(ctx, config)

  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_bash',
    arguments: { command: 'git status' },
  }))
  const row = await waitForAuditRow(dir, 'ops_bash')
  assert.equal(row.context, undefined, '关闭后不应写 context')
})

test('审计日志：auditContextMaxChars 超长截断并标记', async () => {
  const harness = makeHarness({ config: { auditContextMaxChars: 80 } })
  const { ctx, config, session, dir } = harness
  apply(ctx, config)

  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_write_file',
    arguments: { path: 'docs/big.md', content: 'y'.repeat(4000) },
  }))
  const row = await waitForAuditRow(dir, 'ops_write_file')
  assert.ok(typeof row.context === 'string')
  assert.ok(row.context.length <= 80, `context 必须被截断到 80 字符内，实际 ${row.context.length}`)
  assert.equal(row.contextTruncated, true)
})
test('审计日志：AC-D6c auditUsage=false / auditBounce=false → usage 与 bounce 字段都不出现', async () => {
  const harness = makeHarness({ config: { auditUsage: false, auditBounce: false } })
  const { ctx, config, session, dir } = harness
  apply(ctx, config)
  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_bash',
    arguments: { command: 'npm test' },
  }))
  const row = await waitForAuditRow(dir, 'ops_bash')
  assert.ok(row, '应有审计行')
  assert.equal('usage' in row, false, 'auditUsage=false 时不得写 usage')
  assert.equal('bounce' in row, false, 'auditBounce=false 时不得写 bounce')
  assert.equal('bounceKind' in row, false, 'auditBounce=false 时不得写 bounceKind')
})

test('审计日志：规则层 allow 也写 bounce:false，与 AI allow 同形（t13 F-05）', async () => {
  const harness = makeHarness()
  const { ctx, config, session, dir } = harness
  apply(ctx, config)
  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_read_files',
    arguments: { path: 'a.txt' },
  }))
  const row = await waitForAuditRow(dir, 'ops_read_files')
  assert.ok(row, '应有审计行')
  assert.equal(row.source, 'rules')
  assert.equal(row.bounce, false, '规则 allow 也要有 bounce:false')
  assert.equal('bounceKind' in row, false, '未打回时不写 bounceKind')
  assert.equal('usage' in row, false, '规则层不调用模型，不写 usage')
})

test('审计日志：FIX-D6 决策带 usage 与 bounce 字段（AI 审查路径）', async () => {
  const harness = makeHarness({ llm: makeLlm(allowJson()) })
  const { ctx, config, session, dir } = harness
  apply(ctx, config)
  await ctx.emitPreExecute(makeExec({
    agent: makeAgent(session),
    name: 'ops_bash',
    arguments: { command: 'npm test' },
  }))
  const row = await waitForAuditRow(dir, 'ops_bash')
  assert.ok(row, '应有审计行')
  assert.equal(typeof row.usage, 'object')
  assert.ok(row.usage !== null, 'usage 不得缺省；取不到时也要有对象（值为 null）')
  for (const key of ['promptTokens', 'completionTokens', 'totalTokens']) {
    assert.ok(key in row.usage, `usage 缺 ${key}`)
  }
  assert.equal(typeof row.bounce, 'boolean')
})

// —— 2026-12-16 权限对齐：审计必须留下 sandboxMode ——

/** sandboxPolicy 服务桩（形状对齐宿主 Service 契约）。 */
function makeSandboxPolicy(mode) {
  return {
    defaultMode: mode,
    workspaceRoot: undefined,
    additionalWritableRoots: undefined,
    resolve: () => ({ mode }),
    overrideOf: () => undefined,
  }
}

test('审计行：有 sandboxPolicy 服务 → 写 sandboxMode；缺省（服务不存在）→ null', async () => {
  const withService = makeHarness({
    llm: makeLlm(allowJson()),
    services: { sandboxPolicy: makeSandboxPolicy('workspace-write') },
  })
  apply(withService.ctx, withService.config)
  await withService.ctx.emitPreExecute(makeExec({
    agent: makeAgent(withService.session),
    name: 'ops_bash',
    arguments: { command: 'git status --short' },
  }))
  const row = await waitForAuditRow(withService.dir, 'ops_bash')
  assert.ok(row, '应有审计行')
  assert.equal(row.sandboxMode, 'workspace-write', '审计要能证明按哪一档判的')

  const withoutService = makeHarness({ llm: makeLlm(allowJson()) })
  apply(withoutService.ctx, withoutService.config)
  await withoutService.ctx.emitPreExecute(makeExec({
    agent: makeAgent(withoutService.session),
    name: 'ops_bash',
    arguments: { command: 'git status --short' },
  }))
  const legacy = await waitForAuditRow(withoutService.dir, 'ops_bash')
  assert.equal(legacy.sandboxMode, null, '读不到档位时字段仍在、值为 null')
})

test('审计行：read-only 下写类放行被降级 → decision=deny、source=sandbox、reason 写明「执行必被拒」', async () => {
  const harness = makeHarness({
    llm: makeLlm(allowJson()),
    config: { reviewWorkspaceWrites: false },
    services: { sandboxPolicy: makeSandboxPolicy('read-only') },
  })
  apply(harness.ctx, harness.config)
  await harness.ctx.emitPreExecute(makeExec({
    agent: makeAgent(harness.session),
    name: 'ops_write_file',
    arguments: { path: 'a.txt', content: 'hi' },
  }))
  const row = await waitForAuditRow(harness.dir, 'ops_write_file')
  assert.ok(row, '应有审计行')
  assert.equal(row.decision, 'deny')
  assert.equal(row.source, 'sandbox')
  assert.equal(row.sandboxMode, 'read-only')
  assert.equal(row.sandbox?.wouldReject, 'read-only')
  assert.match(row.reason, /执行必被拒/)
})

// —— v0.9.8 需求①：审计必须留下「插件当时所处的模式」 ——

test('审计行：mode 记录会话生效模式（跟随沙箱档位 danger-full-access → unsupervised）', async () => {
  const harness = makeHarness({
    llm: makeLlm(allowJson()),
    services: { sandboxPolicy: makeSandboxPolicy('danger-full-access') },
  })
  apply(harness.ctx, harness.config)
  await harness.ctx.emitPreExecute(makeExec({
    agent: makeAgent(harness.session),
    name: 'ops_bash',
    arguments: { command: 'git status --short' },
  }))
  const row = await waitForAuditRow(harness.dir, 'ops_bash')
  assert.ok(row, '应有审计行')
  assert.equal(row.mode, 'unsupervised', '模式跟随沙箱档位：完全权限档 = 无人值守')
  assert.equal(row.modeSource, 'sandbox')
  assert.equal(row.sandboxMode, 'danger-full-access')
})

// —— v0.9.8 需求②：审计必须留下「审查时识别到的脚本路径」 ——

test('审计行：审查识别到的脚本路径写入 scriptRefs（可复查读到的位置）', async () => {
  const harness = makeHarness({ llm: makeLlm(allowJson()) })
  const script = path.join(harness.dir, 'deploy.sh')
  fs.writeFileSync(script, '#!/bin/sh\necho hi\n')
  apply(harness.ctx, harness.config)
  await harness.ctx.emitPreExecute(makeExec({
    agent: makeAgent(harness.session),
    name: 'ops_bash',
    arguments: { command: `sh ${script}` },
  }))
  const row = await waitForAuditRow(harness.dir, 'ops_bash')
  assert.ok(row, '应有审计行')
  assert.ok(Array.isArray(row.scriptRefs), `审计应带 scriptRefs：${JSON.stringify(row.scriptRefs)}`)
  const hit = row.scriptRefs.find((ref) => ref.absolute === script || ref.raw === script)
  assert.ok(hit !== undefined, `scriptRefs 应包含 ${script}：${JSON.stringify(row.scriptRefs)}`)
  assert.equal(hit.kind, 'file', '存在的脚本应为 kind=file')
})

// —— v0.9.43 需求：审计留下「审查对脚本的核验结论」 ——

test('审计行：AI 放行的脚本核验结论（scripts/哈希/大小/标记）随 allow 路径落盘', async () => {
  const harness = makeHarness({ llm: makeLlm(allowJson()) })
  const script = path.join(harness.dir, 'deploy.sh')
  fs.writeFileSync(script, '#!/bin/sh\necho hi\n')
  apply(harness.ctx, harness.config)
  await harness.ctx.emitPreExecute(makeExec({
    agent: makeAgent(harness.session),
    name: 'ops_bash',
    arguments: { command: `sh ${script}` },
  }))
  const row = await waitForAuditRow(harness.dir, 'ops_bash')
  assert.ok(row, '应有审计行')
  assert.equal(row.decision, 'allow')
  assert.ok(Array.isArray(row.scripts), `allow 路径也应写 scripts：${JSON.stringify(row.scripts)}`)
  const hit = row.scripts.find((item) => item.path === script)
  assert.ok(hit !== undefined, `scripts 应包含送审脚本：${JSON.stringify(row.scripts)}`)
  assert.match(hit.sha256, /^[0-9a-f]{64}$/)
  assert.equal(hit.size, fs.statSync(script).size)
  assert.equal(hit.hasReasonTag, false)
})

test('审计行：规则层放行被沙箱覆写时保留原结论与理由（sandbox.original）', async () => {
  const harness = makeHarness({
    llm: makeLlm(allowJson()),
    config: { reviewWorkspaceWrites: false },
    services: { sandboxPolicy: makeSandboxPolicy('read-only') },
  })
  apply(harness.ctx, harness.config)
  await harness.ctx.emitPreExecute(makeExec({
    agent: makeAgent(harness.session),
    name: 'ops_write_file',
    arguments: { path: 'a.txt', content: 'hi' },
  }))
  const row = await waitForAuditRow(harness.dir, 'ops_write_file')
  assert.ok(row, '应有审计行')
  assert.equal(row.decision, 'deny')
  assert.equal(row.source, 'sandbox')
  assert.equal(row.sandbox?.original?.decision, 'allow')
  assert.equal(row.sandbox?.original?.source, 'rules')
  assert.equal(typeof row.sandbox?.original?.reason, 'string')
  assert.ok(row.sandbox.original.reason.length > 0, '原审查理由不应为空')
})

test('审计行：AI 放行被沙箱覆写时保留原 AI 结论与理由（sandbox.original）', async () => {
  const harness = makeHarness({
    llm: makeLlm(allowJson()),
    services: { sandboxPolicy: makeSandboxPolicy('read-only') },
  })
  apply(harness.ctx, harness.config)
  await harness.ctx.emitPreExecute(makeExec({
    agent: makeAgent(harness.session),
    name: 'ops_write_file',
    arguments: { path: 'a.txt', content: 'hi' },
  }))
  const row = await waitForAuditRow(harness.dir, 'ops_write_file')
  assert.ok(row, '应有审计行')
  assert.equal(row.decision, 'deny')
  assert.equal(row.source, 'sandbox')
  assert.equal(row.sandbox?.original?.decision, 'allow')
  assert.equal(row.sandbox?.original?.source, 'ai')
  assert.equal(typeof row.sandbox?.original?.reason, 'string')
  assert.ok(row.sandbox.original.reason.length > 0, '原审查理由不应为空')
})
