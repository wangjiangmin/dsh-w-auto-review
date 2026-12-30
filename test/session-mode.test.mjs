/**
 * test/session-mode.test.mjs —— 模式跟随沙箱档位（v0.9.2）
 *
 * 会话没有显式覆盖时，插件 mode 由当前会话沙箱档位推导：
 *   read-only → off / workspace-write → default / danger-full-access → unsupervised
 * 已知档位推导值优先于全局 mode；显式会话覆盖（override.mode）仍然最高优先；
 * `modeFollowsSandbox:false` 时行为回到 v0.9.1。状态里用 modeSource 标明来源。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  SANDBOX_MODE_TO_PLUGIN_MODE,
  applyModeProfile,
  badgeState,
  effectiveConfig,
  normalizeSandboxMode,
  setOverride,
} from '../dist/client/session-settings.js'
import { createClientApi, registerSandboxModeProvider } from '../dist/client/host-api.js'

/** 一份最小的全局配置（够 describeState 用）。 */
function makeConfig(global = {}) {
  return {
    enabled: true,
    mode: 'default',
    modeFollowsSandbox: true,
    reviewFailure: 'ask',
    reviewRetries: 1,
    language: 'zh',
    ...global,
  }
}

/** 状态端点小夹具：临时 settings/patch 文件 + 可选沙箱档位 provider。 */
function makeState({ global = {}, sandboxMode = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-session-mode-'))
  const file = path.join(root, 'session-settings.json')
  const config = makeConfig(global)
  const api = createClientApi({
    config,
    settingsFile: () => file,
    patchFile: path.join(root, 'cordis.patch.yml'),
    env: {},
  })
  if (sandboxMode !== null) registerSandboxModeProvider(config, () => sandboxMode)
  /** 读一份 state（默认会话 s1）。 */
  const state = (sessionId = 's1') =>
    api.handle({
      rest: '/api/plugin/state',
      method: 'GET',
      searchParams: new URLSearchParams({ sessionId }),
    }).data
  return { root, file, config, api, state, options: () => ({ file }) }
}

test('档位映射表与规范化：只认三档，其余一律 null（不猜测）', () => {
  assert.deepEqual(SANDBOX_MODE_TO_PLUGIN_MODE, {
    'read-only': 'off',
    'workspace-write': 'default',
    'danger-full-access': 'unsupervised',
  })
  assert.equal(normalizeSandboxMode('read-only'), 'read-only')
  assert.equal(normalizeSandboxMode('  WORKSPACE-WRITE '), 'workspace-write')
  assert.equal(normalizeSandboxMode('sandbox'), null)
  assert.equal(normalizeSandboxMode(''), null)
  assert.equal(normalizeSandboxMode(undefined), null)
  assert.equal(normalizeSandboxMode(null), null)
})

test('四档映射：已知档位推导 mode 且 modeSource=sandbox；未知档位回落全局', () => {
  const { options } = makeState()
  const config = makeConfig()
  for (const [sandboxMode, expected] of Object.entries(SANDBOX_MODE_TO_PLUGIN_MODE)) {
    const cfg = effectiveConfig(config, 's-1', { ...options(), sandboxMode })
    assert.equal(cfg.mode, expected, `${sandboxMode} → ${expected}`)
    assert.equal(cfg.modeSource, 'sandbox')
    assert.equal(cfg.sandboxMode, sandboxMode)
    assert.equal(cfg.enabled, true, '模式映射不改 enabled 语义')
  }
  const unknown = effectiveConfig(config, 's-1', { ...options(), sandboxMode: null })
  assert.equal(unknown.mode, 'default', '档位未知必须回落到全局 mode')
  assert.equal(unknown.modeSource, 'global')
  assert.equal(unknown.sandboxMode, null)
})

test('会话级 mode 覆盖：覆盖优先于档位（modeSource=session），reviewFailure 仍拒', () => {
  const { file, options } = makeState()
  const config = makeConfig({ mode: 'default' })
  // v0.9.5：mode 回到会话级可调（三态按钮），覆盖优先于沙箱档位。
  assert.equal(setOverride('s-session', { mode: 'unsupervised' }, { file }).ok, true)
  const overridden = effectiveConfig(config, 's-session', { ...options(), sandboxMode: 'read-only' })
  assert.equal(overridden.mode, 'unsupervised', '会话覆盖压过档位推导')
  assert.equal(overridden.modeSource, 'session')
  assert.equal(overridden.sandboxMode, 'read-only', '档位仍如实回显')
  // 失败处置仍然只能全局按模式配置
  assert.equal(setOverride('s-session', { reviewFailure: 'deny' }, { file }).ok, false)
  // 没有 mode 覆盖时跟档位（modeSource=sandbox）
  setOverride('s-enabled', { enabled: false }, { file })
  const enabledOnly = effectiveConfig(config, 's-enabled', { ...options(), sandboxMode: 'danger-full-access' })
  assert.equal(enabledOnly.mode, 'unsupervised')
  assert.equal(enabledOnly.modeSource, 'sandbox')
  assert.equal(enabledOnly.enabled, false)
})

test('modeFollowsSandbox:false：回到 v0.9.1，忽略档位且 modeSource=global', () => {
  const { options } = makeState()
  const config = makeConfig({ modeFollowsSandbox: false })
  const cfg = effectiveConfig(config, 's-2', { ...options(), sandboxMode: 'danger-full-access' })
  assert.equal(cfg.mode, 'default')
  assert.equal(cfg.modeSource, 'global')
  assert.equal(cfg.sandboxMode, 'danger-full-access', '档位仍如实回显，只是不参与推导')
})

test('旧调用（不传 options.sandboxMode）行为不变：无覆盖返回原 config 同一引用', () => {
  const { file, options } = makeState()
  const config = makeConfig()
  const same = effectiveConfig(config, 'nobody', { file })
  assert.equal(same, config, '无覆盖时必须返回同一对象（旧行为）')
  assert.equal('modeSource' in same, false, '不带沙箱档位的旧调用不应新增字段')
  // v0.9.5：mode 回到热键，旧数据里的 mode 覆盖重新生效；退役的 reviewFailure 不再生效。
  fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: 1, sessions: { 'legacy-override': { mode: 'unsupervised', reviewFailure: 'deny', updatedAt: 1 } } }))
  const merged = effectiveConfig(config, 'legacy-override', { file })
  assert.equal(merged.mode, 'unsupervised', 'mode 覆盖生效')
  assert.equal(config.mode, 'default', '不得改动原 config')
  assert.equal(merged.reviewFailure, config.reviewFailure, '退役键不生效')
  assert.equal('modeSource' in merged, false)
  assert.equal('sandboxMode' in merged, false)
})

test('badgeState：mode=off 视为「关闭」态但 enabled 仍为 true（off 是模式不是禁用）', () => {
  const config = makeConfig()
  const off = badgeState({ ...config, mode: 'off' }, undefined)
  assert.equal(off.state, 'off')
  assert.equal(off.enabled, true)
  assert.equal(off.mode, 'off')
  assert.equal(badgeState({ ...config, mode: 'off', enabled: false }, undefined).enabled, false)
  assert.equal(badgeState(config, undefined).state, 'default')
  assert.equal(badgeState({ ...config, mode: 'unsupervised' }, undefined).state, 'unsupervised')
})

test('state：danger-full-access 会话 → unsupervised + modeSource=sandbox + 徽标标明来源', () => {
  const { state } = makeState({ sandboxMode: 'danger-full-access' })
  const data = state('s-danger')
  assert.equal(data.effective.mode, 'unsupervised')
  assert.equal(data.effective.modeSource, 'sandbox')
  assert.equal(data.effective.sandboxMode, 'danger-full-access')
  assert.equal(data.badge.state, 'unsupervised')
  assert.match(data.badge.label, /无人值守/)
  assert.match(data.badge.label, /跟随权限（完全权限）/)
  assert.equal(data.global.mode, 'default', 'global 段必须仍给全局原始值')
  assert.equal(data.inherited, true)
})

test('state：read-only 会话 → mode=off / enabled=true，文案说明跟随权限', () => {
  const { state } = makeState({ sandboxMode: 'read-only' })
  const data = state('s-ro')
  assert.equal(data.effective.mode, 'off')
  assert.equal(data.effective.enabled, true, 'off 是模式，不是 disabled')
  assert.equal(data.effective.modeSource, 'sandbox')
  assert.equal(data.badge.state, 'off')
  assert.equal(data.badge.enabled, true)
  assert.match(data.badge.label, /审查已关闭/)
  assert.match(data.badge.label, /跟随权限（仅可查看）/)
})

test('state：会话覆盖 mode 时 modeSource=session，badge 跟随覆盖', () => {
  const { file, state, config } = makeState({ sandboxMode: 'danger-full-access' })
  setOverride('s-session', { mode: 'default' }, { file })
  const overridden = state('s-session')
  assert.equal(overridden.effective.mode, 'default', '会话覆盖优先')
  assert.equal(overridden.effective.modeSource, 'session')
  assert.equal(overridden.badge.state, 'default')
  setOverride('s-session', { enabled: false }, { file })
  assert.equal(state('s-session').effective.enabled, false)

  // reviewFailure 仍是退役键：如实标出 staleOverride，判定不受影响。
  fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: 1, sessions: { 's-session': { reviewFailure: 'deny', updatedAt: 1 } } }))
  const stale = state('s-session')
  assert.equal(stale.effective.mode, 'unsupervised', '无 mode 覆盖时跟档位')
  assert.equal(stale.effective.modeSource, 'sandbox')
  assert.deepEqual(stale.staleOverride, ['reviewFailure'], '退役键要如实告知，便于 UI 提示清除')

  // 未注册 provider 的会话（或 resolver 异常）→ 档位未知，回落全局
  registerSandboxModeProvider(config, () => {
    throw new Error('boom')
  })
  const failing = state('s-fail')
  assert.equal(failing.effective.sandboxMode, null)
  assert.equal(failing.effective.modeSource, 'global')
  assert.equal(failing.effective.mode, 'default')
  assert.doesNotMatch(failing.badge.label, /跟随权限/)
})

// ---------------------------------------------------------------------------
// v0.9.4：默认模式 / 无人值守模式分别配置失败处置与重试次数
// ---------------------------------------------------------------------------
const PROFILES = {
  default: { reviewFailure: 'deny', reviewRetries: 0 },
  unsupervised: { reviewFailure: 'ask', reviewRetries: 3 },
}

test('applyModeProfile：按当前模式取判定策略', () => {
  const def = applyModeProfile({ mode: 'default', reviewFailure: 'ask', reviewRetries: 1, reviewProfiles: PROFILES })
  assert.equal(def.reviewFailure, 'deny', '默认模式取 reviewProfiles.default')
  assert.equal(def.reviewRetries, 0)

  const uns = applyModeProfile({ mode: 'unsupervised', reviewFailure: 'ask', reviewRetries: 1, reviewProfiles: PROFILES })
  assert.equal(uns.reviewFailure, 'ask', '无人值守模式取 reviewProfiles.unsupervised')
  assert.equal(uns.reviewRetries, 3)
})

test('applyModeProfile：子项缺省回落顶层，非法值不采信', () => {
  const partial = applyModeProfile({
    mode: 'unsupervised',
    reviewFailure: 'deny',
    reviewRetries: 5,
    reviewProfiles: { unsupervised: { reviewRetries: 2 } },
  })
  assert.equal(partial.reviewFailure, 'deny', '缺 reviewFailure 时回落顶层')
  assert.equal(partial.reviewRetries, 2)

  const bad = applyModeProfile({
    mode: 'default',
    reviewFailure: 'ask',
    reviewRetries: 1,
    reviewProfiles: { default: { reviewFailure: 'nope', reviewRetries: -1 } },
  })
  assert.equal(bad.reviewFailure, 'ask', '非法 reviewFailure 时回落顶层值')
  assert.equal(bad.reviewRetries, 1, '非法 reviewRetries 时保持顶层值')

  assert.equal(applyModeProfile(null), null)
})

test('effectiveConfig：分模式策略随档位推导出的 mode 生效', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-prof-')), 'sessions.json')
  const config = {
    enabled: true,
    mode: 'default',
    reviewFailure: 'ask',
    reviewRetries: 1,
    language: 'zh',
    reviewProfiles: PROFILES,
  }
  // workspace-write → default 模式
  const merged = effectiveConfig(config, 'sess-profile', { file, sandboxMode: 'workspace-write' })
  assert.equal(merged.mode, 'default')
  assert.equal(merged.reviewFailure, 'deny')
  assert.equal(merged.reviewRetries, 0)

  // danger-full-access → unsupervised 模式
  const auto = effectiveConfig(config, 'sess-profile', { file, sandboxMode: 'danger-full-access' })
  assert.equal(auto.mode, 'unsupervised')
  assert.equal(auto.reviewFailure, 'ask')
  assert.equal(auto.reviewRetries, 3)
  assert.equal(config.reviewFailure, 'ask', '不得写回宿主共享的 config')
})
