// test/repeat-hint.test.mjs —— v0.9.18 配额治理单元测试
//
// 覆盖：
// - state.noteRepeat / repeatInfo / markHinted（重复命中计数与一次性提示）
// - config 新字段（工具白名单、重复阈值、无人值守等待）默认值
// - rules.classify 的工具白名单直通（不消耗配额）
import assert from 'node:assert/strict'
import test from 'node:test'

import { Config, DEFAULTS } from '../dist/config/index.js'
import { makeCtx, makeExec, makeSession } from './_fake.mjs'
import { createState } from '../dist/state/index.js'

const CONFIG = Config({})

test('state：重复命中累计、超窗归零、markHinted 只标记不重置计数', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-repeat' })
  const base = 1_700_000_000_000
  const exec = { ...makeExec({ name: 'bash', arguments: { command: 'ls -la' } }), agent: { session } }

  const signature = 'bash|ls'
  assert.equal(state.repeatInfo(exec, signature, base).count, 0)

  state.noteRepeat(exec, signature, base)
  state.noteRepeat(exec, signature, base + 1_000)
  const info = state.repeatInfo(exec, signature, base + 2_000)
  assert.equal(info.count, 2)
  assert.equal(info.hinted, false)

  state.markHinted(exec, signature)
  assert.equal(state.repeatInfo(exec, signature, base + 3_000).hinted, true)

  // 标记后再次累计：计数继续增长，hinted 保持不变（同一签名不重复提示）
  state.noteRepeat(exec, signature, base + 4_000)
  const after = state.repeatInfo(exec, signature, base + 5_000)
  assert.equal(after.count, 3)
  assert.equal(after.hinted, true)

  // 超过 10 分钟窗口视为新的一组
  assert.equal(state.repeatInfo(exec, signature, base + 11 * 60_000).count, 0)
  assert.equal(state.repeatInfo(exec, signature, base + 11 * 60_000).hinted, false)
})

test('state：不同签名独立计数，未知会话不崩', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-repeat-2' })
  const base = 1_700_000_000_000
  const exec = { ...makeExec(), agent: { session } }

  state.noteRepeat(exec, 'bash|cat', base)
  state.noteRepeat(exec, 'bash|cat', base + 1)
  state.noteRepeat(exec, 'bash|grep', base + 2)
  assert.equal(state.repeatInfo(exec, 'bash|cat', base + 3).count, 2)
  assert.equal(state.repeatInfo(exec, 'bash|grep', base + 3).count, 1)

  // 没有会话归属：返回空信息，不抛
  assert.deepEqual(state.repeatInfo({}, 'bash|cat', base), { count: 0, hinted: false })
  state.markHinted({}, 'bash|cat')
})

test('config：v0.9.18 新字段默认值', () => {
  const config = Config({})
  assert.deepEqual(config.trustedTools, [])
  // v0.9.20：白名单提示弹框整体移除，whitelistHintAfter 不再是配置项。
  assert.equal(config.whitelistHintAfter, undefined)
  assert.equal(config.quotaWaitMs, 65_000)
  assert.deepEqual(config.toolRules, {})
  assert.equal(config.elevationPolicy, 'rules')
  // DEFAULTS 与 schema 默认值一致
  assert.deepEqual(DEFAULTS.trustedTools, [])
  assert.equal(DEFAULTS.whitelistHintAfter, undefined)
  assert.equal(DEFAULTS.quotaWaitMs, 65_000)
})

test('rules：工具白名单精确名与 MCP 前缀通配直通（不送 AI）', async () => {
  const { classify } = await import('../dist/rules/index.js')
  const config = Config({ trustedTools: ['mcp__ashareapi__*', 'str_replace'], enabled: true })
  const options = { workspaceRoot: 'C:\\ws' }
  const hit = classify({ name: 'mcp__ashareapi__get_price', arguments: { symbol: '600519' } }, config, options)
  assert.ok(hit, '命中白名单应返回 allow')
  assert.equal(hit.kind, 'allow')
  assert.equal(hit.rule.id, 'whitelist:trusted-tool')

  const miss = classify({ name: 'mcp__other__x', arguments: {} }, config, options)
  assert.notEqual(miss?.rule?.id, 'whitelist:trusted-tool')

  // 白名单排在敏感路径之后：同一工具读密钥仍被拒
  const sensitive = classify(
    { name: 'str_replace', arguments: { path: 'C:\\Users\\x\\.ssh\\id_rsa', old_string: 'a', new_string: 'b' } },
    config,
    options,
  )
  assert.ok(sensitive, '敏感路径不能因白名单直接放行')
  assert.notEqual(sensitive.kind, 'allow', `敏感路径应拒绝，实际 ${sensitive.kind}`)
})