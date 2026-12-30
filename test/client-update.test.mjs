/**
 * test/client-update.test.mjs —— 插件详情页更新入口的宿主层（v0.9.14；v0.9.21 补 git 更新）
 *
 * 覆盖：无 pluginManager 的降级、registry 来源的版本比较、manual/auto 两种检查策略、
 * 60 秒缓存、git 固定 commit 来源的远端查询与 spec 生成、更新参数校验与官方通道调用
 * （requestId / spec / 失败归一）。
 *
 * 全部用假 pluginManager，不触网、不写盘。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createClientApi } from '../dist/client/host-api.js'

const NAME = 'dsh-w-auto-review'
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)

/**
 * 假宿主：`listBundles` / `listVersions` / `updateBundle`，记录调用次数与参数。
 * @param {object} [overrides]
 */
function fakeContext({ update = 'registry', versions = ['0.9.14', '0.9.13'], apply = undefined, bundleVersion = '0.9.13', source = update === 'git' ? `github:acme/wjm#${SHA_A}` : 'npm' } = {}) {
  const calls = { bundles: 0, versions: 0, updates: [] }
  const manager = {
    async listBundles() {
      calls.bundles += 1
      const self = { name: NAME, version: bundleVersion, source }
      if (update !== null) self.update = update
      return [{ name: 'other-plugin', version: '1.0.0' }, self]
    },
    async listVersions(name) {
      calls.versions += 1
      assert.equal(name, NAME)
      return { status: 'listed', versions: versions.map((version) => ({ version })) }
    },
    async updateBundle(name, version, options) {
      calls.updates.push({ name, version, requestId: options?.requestId, spec: options?.spec })
      if (apply !== undefined) return apply(name, version)
      return { from: '0.9.13', to: version, step: 'complete', result: { application: 'restart-required', restartReason: 'bundle changed', changed: true } }
    },
  }
  return { ctx: { get: (name) => (name === 'pluginManager' ? manager : undefined) }, calls }
}

function createApi(overrides = {}) {
  return createClientApi({
    config: { updateCheck: 'auto', ...(overrides.config ?? {}) },
    logger: { info() {}, warn() {} },
    ctx: overrides.ctx,
    version: '0.9.13',
    prefix: '/wjm-review',
    now: overrides.now ?? (() => 1_000_000),
    patchFile: '',
    gitRunner: overrides.gitRunner,
  })
}

/**
 * 假 git：模拟 ls-remote / 浅取 HEAD 的 package.json。
 * @param {{head?: string, tags?: Record<string, string>, headVersion?: string}} [options]
 */
function fakeGit({ head = SHA_A, tags = {}, headVersion = undefined, calls = [] } = {}) {
  return async (args, options = {}) => {
    calls.push(args)
    if (args.includes('ls-remote')) {
      const lines = [`${head}\tHEAD`]
      for (const [name, sha] of Object.entries(tags)) lines.push(`${sha}\trefs/tags/${name}`)
      return { stdout: lines.join('\n') }
    }
    if (args[0] === 'init' || args[0] === 'remote' || args[0] === 'fetch') return { stdout: '' }
    if (args[0] === 'rev-parse') return { stdout: `${head}\n` }
    if (args[0] === 'show') return { stdout: JSON.stringify({ version: headVersion }) }
    throw new Error(`unexpected git args: ${args.join(' ')} (cwd=${String(options.cwd ?? '')})`)
  }
}

test('update：没有 pluginManager 时降级为只读版本信息', async () => {
  const api = createApi()
  const outcome = await api.handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.data.available, false)
  assert.match(outcome.data.error, /plugin-manager-unavailable/u)
  assert.equal(outcome.data.current, '0.9.13')
})

test('update：registry 来源读出最新可用版本', async () => {
  const { ctx } = fakeContext()
  const outcome = await createApi({ ctx }).handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  assert.equal(outcome.data.available, true)
  assert.equal(outcome.data.updateKind, 'registry')
  assert.equal(outcome.data.latest, '0.9.14')
  assert.equal(outcome.data.checked, true)
  assert.equal(outcome.data.error, null)
})

test('update：manual 模式打开详情页不联网，force 才查', async () => {
  const { ctx, calls } = fakeContext()
  const api = createApi({ ctx, config: { updateCheck: 'manual' } })

  const passive = await api.handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  assert.equal(passive.data.configured, 'manual')
  assert.equal(passive.data.checked, false)
  assert.equal(calls.bundles, 0)

  const forced = await api.handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams('force=1') })
  assert.equal(forced.data.checked, true)
  assert.equal(forced.data.latest, '0.9.14')
  assert.equal(calls.bundles, 1)
})

test('update：60 秒内复用缓存，过期后重新查询', async () => {
  const { ctx, calls } = fakeContext()
  let clock = 1_000_000
  const api = createApi({ ctx, now: () => clock })
  await api.handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  await api.handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  assert.equal(calls.bundles, 1)
  clock += 61_000
  await api.handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  assert.equal(calls.bundles, 2)
})

test('update：git 来源不查 registry，已是最新时回显已安装版本', async () => {
  const { ctx } = fakeContext({ update: 'git' })
  const gitCalls = []
  const outcome = await createApi({ ctx, gitRunner: fakeGit({ calls: gitCalls }) }).handle({
    rest: '/api/plugin/update',
    method: 'GET',
    searchParams: new URLSearchParams(),
  })
  assert.equal(outcome.data.updateKind, 'git')
  assert.equal(outcome.data.latest, '0.9.13')
  assert.equal(outcome.data.latestCommit, SHA_A)
  assert.equal(outcome.data.source, `github:acme/wjm#${SHA_A}`)
  assert.equal(gitCalls.some((args) => args.includes('ls-remote')), true)
})

test('update：git 来源有更高 tag 时给出新版本与新 commit（不额外浅取 HEAD）', async () => {
  const { ctx, calls } = fakeContext({ update: 'git' })
  const gitCalls = []
  const gitRunner = fakeGit({ head: SHA_B, tags: { 'v0.9.14': SHA_B }, calls: gitCalls })
  const outcome = await createApi({ ctx, gitRunner }).handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  assert.equal(outcome.data.latest, '0.9.14')
  assert.equal(outcome.data.latestCommit, SHA_B)
  assert.equal(outcome.data.error, null)
  assert.equal(calls.versions, 0)
  assert.equal(gitCalls.some((args) => args[0] === 'fetch'), false)
})

test('update：git 来源没有更高 tag 时读取 HEAD 的 package.json 版本', async () => {
  const { ctx } = fakeContext({ update: 'git' })
  const gitCalls = []
  const gitRunner = fakeGit({ head: SHA_C, tags: {}, headVersion: '0.9.15', calls: gitCalls })
  const outcome = await createApi({ ctx, gitRunner }).handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  assert.equal(outcome.data.latest, '0.9.15')
  assert.equal(outcome.data.latestCommit, SHA_C)
  assert.equal(gitCalls.some((args) => args[0] === 'fetch'), true)
})

test('update：POST 走官方通道并透传 requestId', async () => {
  const { ctx, calls } = fakeContext()
  const outcome = await createApi({ ctx }).handle({
    rest: '/api/plugin/update',
    method: 'POST',
    body: { version: '0.9.14' },
  })
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.data.application, 'restart-required')
  assert.equal(outcome.data.restartReason, 'bundle changed')
  assert.equal(calls.updates.length, 1)
  assert.equal(calls.updates[0].version, '0.9.14')
  assert.match(calls.updates[0].requestId, /^wjm-review-update-/u)
})

test('update：POST 版本必须合法，缺 manager 返回 409，通道抛错归一为 500', async () => {
  const invalid = await createApi().handle({ rest: '/api/plugin/update', method: 'POST', body: { version: 'latest' } })
  assert.equal(invalid.error.status, 400)

  const noManager = await createApi().handle({ rest: '/api/plugin/update', method: 'POST', body: { version: '0.9.14' } })
  assert.equal(noManager.error.status, 409)

  const broken = fakeContext({ apply: async () => Promise.reject(new Error('registry unreachable')) })
  const failed = await createApi({ ctx: broken.ctx }).handle({ rest: '/api/plugin/update', method: 'POST', body: { version: '0.9.14' } })
  assert.equal(failed.error.status, 500)
  assert.match(failed.error.message, /registry unreachable/u)
})
test('update：git 来源按目标版本带固定 spec 调官方通道；目标过期返回 409', async () => {
  const { ctx, calls } = fakeContext({ update: 'git' })
  const gitRunner = fakeGit({ head: SHA_B, tags: { 'v0.9.14': SHA_B } })
  const api = createApi({ ctx, gitRunner })
  const outcome = await api.handle({ rest: '/api/plugin/update', method: 'POST', body: { version: '0.9.14' } })
  assert.equal(outcome.error, undefined)
  assert.equal(calls.updates.length, 1)
  assert.equal(calls.updates[0].version, '0.9.14')
  assert.equal(calls.updates[0].spec, `github:acme/wjm#${SHA_B}`)

  const stale = await createApi({ ctx, gitRunner }).handle({ rest: '/api/plugin/update', method: 'POST', body: { version: '0.9.12' } })
  assert.equal(stale.error.status, 409)
  assert.equal(stale.error.code, 'update_target_changed')
})

test('update：本地目录副本不提供版本更新（409 not_updatable）', async () => {
  const local = fakeContext({ update: null })
  const localOut = await createApi({ ctx: local.ctx }).handle({ rest: '/api/plugin/update', method: 'POST', body: { version: '0.9.14' } })
  assert.equal(localOut.error.status, 409)
  assert.match(localOut.error.message, /本地目录/u)

  const info = await createApi({ ctx: local.ctx }).handle({ rest: '/api/plugin/update', method: 'GET', searchParams: new URLSearchParams() })
  assert.equal(info.data.updateKind, 'local')
})
