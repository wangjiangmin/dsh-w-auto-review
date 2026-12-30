// test/state.test.mjs —— state.js 单测（契约 §2、方案 §8 / §17-A1、A4）
// 只跑本文件：node --test test/state.test.mjs
//
// 说明：state.js 静态 import 了 ./rules.js（契约 §2），而 rules.js 由另一个 agent 负责。
// 在它尚未落地时，这里用 Node 24 的 `module.registerHooks` 把该说明符替换成内存桩，
// 只桩 hashArgs（sha256 前 16 位十六进制，与契约 §4 同语义）；rules.js 一旦存在就自动走真实实现。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { Config, DEFAULTS } from '../dist/config/index.js'
import { makeAgent, makeCtx, makeExec, makeSession } from './_fake.mjs'

const rulesPath = fileURLToPath(new URL('../dist/rules/index.js', import.meta.url))
if (!existsSync(rulesPath)) {
  const stub = [
    'import { createHash } from "node:crypto"',
    'export function hashArgs(args, budgetBytes = 32768) {',
    '  let text = ""',
    '  try { text = JSON.stringify(args) ?? "" } catch { text = "" }',
    '  if (text.length > budgetBytes) text = text.slice(0, budgetBytes)',
    '  return createHash("sha256").update(text).digest("hex").slice(0, 16)',
    '}',
    '',
  ].join('\n')
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './rules.js' && /\/dist\/state\/index\.js$/.test(context.parentURL ?? '')) {
        return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
}

const { createState } = await import('../dist/state/index.js')

/** 一份校验过的配置（默认值可直接用）。 */
const CONFIG = Config({})

/**
 * 造一个「带会话归属」的工具调用，供缓存/统计用。
 * @param {any} session
 * @param {Record<string, any>} [overrides]
 */
function execOf(session, overrides = {}) {
  return { ...makeExec(overrides), agent: makeAgent(session) }
}

test('config：DEFAULTS 与 schema 默认值完全一致，且每个字段都有中文 description', () => {
  assert.deepEqual(Config({}), { ...DEFAULTS })
  assert.equal(Config({}).maxReviewsPerMinute, 10)
  assert.equal(Config({}).stateFile, '~/.dsh/auto-review-wjm.json')
  assert.equal(Config({}).logDir, '~/.dsh/logs/wjm-auto-review')

  // 关键字段的 description 必须是中文（配置面板/文档直接复用）
  const dict = Config.dict ?? Config
  const description = dict.enabled?.meta?.description ?? ''
  assert.match(description, /[\u4e00-\u9fa5]/, 'enabled 需要中文 description')
  assert.match(dict.reviewer.meta?.description ?? '', /[\u4e00-\u9fa5]/)
})

test('配额：10 次内成功、第 11 次 false、窗口滑过后恢复，且各会话独立', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-quota' })
  const other = makeSession({ id: 'sess-quota-2' })
  const base = 1_700_000_000_000

  for (let i = 0; i < 10; i += 1) {
    assert.equal(state.consume(session, base + i), true, `第 ${i + 1} 次应成功`)
  }
  assert.equal(state.remaining(session, base + 9), 0)
  assert.equal(state.consume(session, base + 10), false, '第 11 次必须被拦')

  // 另一个会话的桶不受影响
  assert.equal(state.remaining(other, base + 10), 10)

  // 窗口滑动：60 s 后补满
  assert.equal(state.consume(session, base + 60_000), true)
  assert.equal(state.remaining(session, base + 60_000), 9)
})

test('配额：容量随 maxReviewsPerMinute 配置变化，consume 也接受 ToolExecution 形态', () => {
  const state = createState(makeCtx(), Config({ maxReviewsPerMinute: 3 }))
  const session = makeSession({ id: 'sess-cap' })
  const exec = execOf(session)

  assert.equal(state.consume(exec, 0), true)
  assert.equal(state.consume(exec, 0), true)
  assert.equal(state.consume(exec, 0), true)
  assert.equal(state.consume(exec, 0), false)
  assert.equal(state.remaining(exec, 0), 0)
})

test('缓存：命中返回判定、TTL 默认 600 s 过期、跨会话共享同一命令（D7）', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-cache' })
  const exec = execOf(session)
  const otherExec = execOf(makeSession({ id: 'sess-cache-other' }))

  assert.equal(state.cached(exec), undefined)

  state.remember(exec, { decision: 'deny', reason: '会删除系统目录' }, 1_000)
  assert.deepEqual(state.cached(exec, 1_000), { decision: 'deny', reason: '会删除系统目录' })
  assert.equal(state.stats(session).cacheHits, 1)

  // 命中也会刷新 LRU 位置，但过期时间仍是首次写入 + 600 s
  assert.deepEqual(state.cached(exec, 600_999), { decision: 'deny', reason: '会删除系统目录' })
  assert.equal(state.cached(exec, 601_000), undefined, '到 600 s 必须失效')

  // v0.7.2 D7：键不含 session.id，同一命令在新会话里也能命中（省一次 AI 调用）
  state.remember(exec, { decision: 'deny', reason: '会删除系统目录' }, 2_000)
  assert.deepEqual(state.cached(otherExec, 2_000), { decision: 'deny', reason: '会删除系统目录' })
})

test('D7 缓存键：工具 + 完整参数 + 工作区 + 审批策略 + AST 结论；不同上下文不复用', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-d7' })
  const exec = execOf(session, { name: 'ops_bash', arguments: { command: 'git status' } })
  const scope = { workspaceRoot: 'C:\\w1', policy: 'default', ast: { verdict: 'allow', readonly: true, ruleIds: ['r1'] } }

  state.remember(exec, { decision: 'allow' }, 0, scope)
  // 同一命令重复执行：命中
  assert.deepEqual(state.cached(exec, 1, scope), { decision: 'allow' })
  assert.deepEqual(state.cached(exec, 2, scope), { decision: 'allow' })
  // 不同工作区 / 审批策略 / AST 结论 / 参数：一律不复用
  assert.equal(state.cached(exec, 0, { ...scope, workspaceRoot: 'C:\\w2' }), undefined)
  assert.equal(state.cached(exec, 0, { ...scope, policy: 'never' }), undefined)
  assert.equal(state.cached(exec, 0, { ...scope, ast: { verdict: 'review', readonly: false, ruleIds: [] } }), undefined)
  assert.equal(
    state.cached(execOf(session, { name: 'ops_bash', arguments: { command: 'git status --short' } }), 0, scope),
    undefined,
  )
  // 键不含送审上下文：带 context 的判定仍命中，context 只用于审计展示
  state.remember(exec, { decision: 'deny', reason: 'r', context: 'ctx-abc' }, 10, scope)
  assert.deepEqual(state.cached(exec, 11, scope), { decision: 'deny', reason: 'r', context: 'ctx-abc' })

  // 旧键模式（cacheKeyMode=session-tool-args）保持会话内命中语义
  const legacy = createState(makeCtx(), Config({ cacheKeyMode: 'session-tool-args' }))
  legacy.remember(exec, { decision: 'allow' }, 0)
  assert.deepEqual(legacy.cached(exec, 0), { decision: 'allow' })
  assert.equal(legacy.cached(execOf(makeSession({ id: 'sess-other' }), { name: 'ops_bash', arguments: { command: 'git status' } }), 0), undefined)
})

test('缓存：allow 判定不带 reason 时返回对象也不带 reason 键；LRU 超 1024 淘汰最旧', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-lru' })
  const first = execOf(session, { name: 'ops_write_file', token: 't-0', callId: 'c-0', arguments: { i: 0 } })

  state.remember(first, { decision: 'allow' }, 0)
  assert.deepEqual(state.cached(first, 0), { decision: 'allow' })
  assert.equal(Object.hasOwn(state.cached(first, 0) ?? {}, 'reason'), false)

  // 再塞 1030 条不同参数的判定 → 最旧的 first 被挤出
  for (let i = 1; i <= 1030; i += 1) {
    const exec = execOf(session, {
      name: 'ops_write_file',
      token: `t-${i}`,
      callId: `c-${i}`,
      arguments: { i },
    })
    state.remember(exec, { decision: 'deny' }, 0)
  }
  assert.equal(state.cached(first, 0), undefined, '最旧条目应被 LRU 淘汰')

  const last = execOf(session, {
    name: 'ops_write_file',
    token: 't-1030',
    callId: 'c-1030',
    arguments: { i: 1030 },
  })
  assert.deepEqual(state.cached(last, 0), { decision: 'deny' })
})

test('forget：条目、桶、缓存、路由、豁免一次性清空', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-forget' })
  const exec = execOf(session)

  state.setRouteOverride(session, { provider: 'p', model: 'm' })
  state.markExempt(session.id)
  state.consume(session, 1_000)
  state.remember(exec, { decision: 'allow', reason: 'ok' }, 2_000)

  assert.equal(state.isExempt(session.id), true)
  assert.equal(state.stats(session).reviews, 1)

  state.forget(session)

  assert.equal(state.remaining(session), 10, '令牌桶重置为满')
  assert.equal(state.cached(exec), undefined, '该会话的缓存必须清掉')
  assert.equal(state.isExempt(session.id), false)
  assert.equal(state.routeOverride(session), undefined)
  assert.deepEqual(state.stats(session), {
    reviews: 0,
    allows: 0,
    denies: 0,
    asks: 0,
    cacheHits: 0,
    avgMs: 0,
  })
})

test('hydrate / snapshot：往返一致，且经 JSON 序列化后仍能载入', () => {
  const session = makeSession({ id: 'sess-persist' })
  const other = makeSession({ id: 'sess-other' })
  const state = createState(makeCtx(), CONFIG)

  state.setRouteOverride(null, { provider: 'deepseek', model: 'deepseek-v4' })
  state.setRouteOverride(session, { provider: 'local', model: 'local-model' })
  state.markExempt('reviewer-sess')

  const snapshot = state.snapshot()
  assert.deepEqual(snapshot, {
    schemaVersion: 1,
    routeOverrides: {
      global: { provider: 'deepseek', model: 'deepseek-v4' },
      sessions: { 'sess-persist': { provider: 'local', model: 'local-model' } },
    },
    exempt: ['reviewer-sess'],
  })

  const restored = createState(makeCtx(), CONFIG)
  restored.hydrate(JSON.parse(JSON.stringify(snapshot)))

  assert.equal('enabled' in restored.snapshot(), false, '开关不随状态文件持久化')
  assert.equal(restored.isExempt('reviewer-sess'), true)
  assert.deepEqual(restored.routeOverride(session), {
    provider: 'local',
    model: 'local-model',
    source: 'session',
  })
  assert.deepEqual(restored.routeOverride(other), {
    provider: 'deepseek',
    model: 'deepseek-v4',
    source: 'global',
  })
  assert.deepEqual(restored.snapshot(), snapshot)
})

test('hydrate：坏数据一律静默忽略，不影响默认状态', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-bad' })

  for (const bad of [null, undefined, 42, 'nope', [1, 2], { schemaVersion: 2, enabled: { global: false } }]) {
    assert.doesNotThrow(() => state.hydrate(/** @type {any} */ (bad)))
  }
  assert.equal(state.routeOverride(session), undefined)
  assert.deepEqual(state.snapshot().exempt, [])

  // 字段级坏数据：只跳过坏字段，好字段照收
  state.hydrate(
    /** @type {any} */ ({
      enabled: { global: false },
      routeOverrides: {
        global: { provider: '', model: 'x' },
        sessions: { 'sess-bad': { provider: 1, model: 2 }, 'sess-good': { provider: 'p', model: 'm' } },
      },
      exempt: [null, 42, '', 'sess-real'],
    }),
  )
  assert.equal(state.isExempt('sess-real'), true)
  assert.equal(state.isExempt(''), false)
  // 坏的路由条目（provider 为空 / 非字符串）被跳过，好的照收
  assert.equal(state.routeOverride(session), undefined)
  assert.deepEqual(state.routeOverride(makeSession({ id: 'sess-good' })), {
    provider: 'p',
    model: 'm',
    source: 'session',
  })
})

test('v0.2.3：状态机不再暴露会话级开关，快照也不含 enabled 字段', () => {
  const state = createState(makeCtx(), Config({ enabled: false }))
  const a = makeSession({ id: 'sess-a' })

  assert.equal(typeof state.enabled, 'undefined', '不允许 AI 或命令自行关闭审查')
  assert.equal(typeof state.setEnabled, 'undefined')
  assert.equal('enabled' in state.snapshot(), false, '开关不落状态文件')

  // 旧版本文件里残留的 enabled 字段必须被忽略（不能让历史文件成为后门）
  state.hydrate(/** @type {any} */ ({ schemaVersion: 1, enabled: { global: true }, routeOverrides: {}, exempt: [] }))
  assert.equal('enabled' in state.snapshot(), false)
  assert.equal(state.routeOverride(a), undefined)
})

test('exhaustedReason：中文提示包含配额上限与临时关闭方式', () => {
  const state = createState(makeCtx(), CONFIG)
  const reason = state.exhaustedReason(CONFIG)
  assert.match(reason, /每分钟最多 10 次/)
  assert.match(reason, /插件管理里禁用本插件/)
  assert.match(state.exhaustedReason(Config({ maxReviewsPerMinute: 3 })), /每分钟最多 3 次/)
})
// —— 0.7.1：中断退配额 / 计数迁移 / 会话条目上限 ——

test('refund：中止的审查退还配额、撤回 review 计数（0.7.1 审计/状态一致性）', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-refund' })
  const exec = execOf(session, { token: 'tok-refund', callId: 'call-refund', arguments: { command: 'ls' } })

  assert.equal(state.consume(exec, 1_000), true)
  assert.equal(state.remaining(exec, 1_000), 9)
  assert.equal(state.stats(session).reviews, 1)

  state.refund(exec)
  assert.equal(state.remaining(exec, 1_000), 10, '中止后配额必须退还')
  assert.equal(state.stats(session).reviews, 0, '中止不算一次审查')

  // 退还后还能继续用满整桶：证明没把配额吞掉
  for (let i = 0; i < 10; i += 1) assert.equal(state.consume(exec, 1_000 + i), true)
  assert.equal(state.consume(exec, 1_010), false)

  // 非法入参不抛错（会话缺失 / 非对象）
  assert.doesNotThrow(() => state.refund(undefined))
  assert.doesNotThrow(() => state.uncount(null, 'deny'))
})

test('refund：撤掉待结算起点，后续 remember 不会把中止耗时算进均值', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-refund-ms' })
  const exec = execOf(session, { token: 'tok-ms', callId: 'call-ms', arguments: { command: 'pwd' } })

  assert.equal(state.consume(exec, 5_000), true)
  state.refund(exec)
  state.remember(exec, { decision: 'allow', reason: 'ok' }, 5_900)
  assert.equal(state.stats(session).avgMs, 0, '被中止的审查不应进入耗时统计')
})

test('uncount：ask 双计数修正后 denies 能收回一次，且不会出现负数', () => {
  const state = createState(makeCtx(), CONFIG)
  const session = makeSession({ id: 'sess-uncount' })

  state.note(session, 'deny')
  assert.equal(state.stats(session).denies, 1)
  state.uncount(session, 'deny')
  assert.equal(state.stats(session).denies, 0)
  state.uncount(session, 'deny')
  assert.equal(state.stats(session).denies, 0, '重复收回也不能变负')

  // 没有条目的会话：不创建条目、不抛错
  assert.doesNotThrow(() => state.uncount(makeSession({ id: 'sess-absent' }), 'ask'))
  assert.equal(state.stats(makeSession({ id: 'sess-absent' })).asks, 0)
})

test('会话条目上限：LRU 淘汰最久未用的会话，活跃会话不被误杀（长期运行内存不涨）', () => {
  const state = createState(makeCtx(), CONFIG)
  const first = makeSession({ id: 'sess-lru-first' })
  state.note(first, 'allow')

  for (let i = 0; i < 199; i += 1) state.note(makeSession({ id: `sess-lru-${i}` }), 'allow')
  assert.equal(state.sessionCount(), 200)

  // 触碰最早的会话，把它变成「最近使用」
  state.note(first, 'allow')
  const coldest = makeSession({ id: 'sess-lru-0' })
  state.note(makeSession({ id: 'sess-lru-overflow' }), 'allow')

  assert.equal(state.sessionCount(), 200, '上限必须守住')
  assert.equal(state.stats(first).allows, 2, '刚访问过的会话不能被淘汰')
  assert.equal(state.stats(coldest).allows, 0, '最久未用的会话被淘汰（重新计数）')
})
