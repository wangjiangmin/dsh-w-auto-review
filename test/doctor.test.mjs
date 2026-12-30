/**
 * test/doctor.test.mjs —— 自检（lib/doctor.js）行为，契约 §7。
 *
 * 六项检查的成功与失败分支各覆盖一次，并断言 runDoctor 永不抛错。
 * 全部使用临时目录，不触碰 ~/.dsh。
 *
 * 运行：node test/doctor.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { EXPECTED_INJECT, expandHome, runDoctor } from '../dist/doctor.js'
import { DEFAULTS } from '../dist/config/index.js'
import { makeAgent, makeCtx, makeLlm, makeSession } from './_fake.mjs'

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-auto-review-doctor-'))

let seq = 0
function freshDir() {
  seq += 1
  const dir = path.join(TMP_ROOT, `case-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function makeConfig(dir, patch = {}) {
  return {
    ...structuredClone(DEFAULTS),
    reviewWorkspaceWrites: true,
    stateFile: path.join(dir, 'state.json'),
    logDir: path.join(dir, 'logs'),
    ...patch,
  }
}

/** 六个 id 的稳定顺序。 */
const CHECK_IDS = ['listener', 'inject', 'llm', 'route', 'ast', 'state-file', 'log-dir', 'log-retention', 'trash']

function idsOf(report) {
  return report.checks.map((item) => item.id)
}

function findCheck(report, id) {
  return report.checks.find((item) => item.id === id)
}

test('七项检查 id 与顺序固定；全部正常时 ok=true', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  // 模拟监听已注册
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir), undefined, {
    inject: EXPECTED_INJECT,
    session,
  })
  assert.deepEqual(idsOf(report), CHECK_IDS)
  assert.equal(report.ok, true, JSON.stringify(report.checks, null, 2))
  for (const item of report.checks) assert.equal(item.ok, true, `${item.id}: ${item.detail}`)
})

test('监听缺失：监听表里没有 tools/pre-execute → ok=false 且带 fix', async () => {
  const dir = freshDir()
  const ctx = makeCtx({ session: makeSession({ config: { provider: 'p', model: 'm' } }) })
  const report = await runDoctor(ctx, makeConfig(dir), undefined, {
    inject: EXPECTED_INJECT,
    listeners: [],
  })
  const item = findCheck(report, 'listener')
  assert.equal(item.ok, false)
  assert.match(item.detail, /没有 tools\/pre-execute/)
  assert.match(item.fix, /重启/)
  assert.equal(report.ok, false)
})

test('监听探针返回 false → ok=false；返回 true → ok=true', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  const bad = await runDoctor(ctx, makeConfig(dir), undefined, {
    inject: EXPECTED_INJECT,
    probeListener: () => false,
    session,
  })
  assert.equal(findCheck(bad, 'listener').ok, false)

  const good = await runDoctor(ctx, makeConfig(dir), undefined, {
    inject: EXPECTED_INJECT,
    probeListener: async () => true,
    session,
  })
  assert.equal(findCheck(good, 'listener').ok, true)
})

test('inject 不完整：按传入的实际 inject 数组比对，列出缺失项', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir), undefined, {
    inject: ['approval', 'commands'],
    session,
  })
  const item = findCheck(report, 'inject')
  assert.equal(item.ok, false)
  for (const id of ['llm', 'sessions', 'tools', 'workingDirectory']) {
    assert.match(item.detail, new RegExp(id))
  }
  assert.match(item.fix, /inject/)
})

test('未传 inject 时回退检查 ctx 上的六个服务；缺 llm 时报 missing', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  delete ctx.llm
  const report = await runDoctor(ctx, makeConfig(dir), undefined, { session })
  const injectCheck = findCheck(report, 'inject')
  assert.equal(injectCheck.ok, false)
  assert.match(injectCheck.detail, /llm/)
  assert.equal(findCheck(report, 'llm').ok, false)
})

test('ctx.llm 不可用 → llm 检查失败并给出 fix', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session, llm: {} })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir), undefined, { inject: EXPECTED_INJECT, session })
  const item = findCheck(report, 'llm')
  assert.equal(item.ok, false)
  assert.match(item.detail, /stream/)
  assert.match(item.fix, /llm/)
})

test('路由可解析：显示 provider/model 与来源', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir), undefined, { inject: EXPECTED_INJECT, session })
  const item = findCheck(report, 'route')
  assert.equal(item.ok, true)
  assert.match(item.detail, /p\/m/)
  assert.match(item.detail, /本会话|session/)
})

test('路由不可解析：无会话配置且无 config.reviewer → ok=false 指向 config.reviewer', async () => {
  const dir = freshDir()
  const session = makeSession({ config: undefined })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir), undefined, { inject: EXPECTED_INJECT, session })
  const item = findCheck(report, 'route')
  assert.equal(item.ok, false)
  assert.match(item.detail, /路由不可解析/)
  assert.match(item.fix, /reviewer\.provider/)
})

test('无会话可探测时 route 检查失败但不抛错', async () => {
  const dir = freshDir()
  const ctx = makeCtx({ session: makeSession({ config: { provider: 'p', model: 'm' } }) })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  // sessions.list 返回空
  ctx.sessions = { get: () => undefined, list: () => [] }
  const report = await runDoctor(ctx, makeConfig(dir), undefined, { inject: EXPECTED_INJECT })
  const item = findCheck(report, 'route')
  assert.equal(item.ok, false)
  assert.match(item.detail, /没有可探测的会话/)
})

test('stateFile 父目录不存在 → ok=false 且 fix 含 mkdir', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const config = makeConfig(dir, { stateFile: path.join(dir, 'no-such-dir', 'state.json') })
  const report = await runDoctor(ctx, config, undefined, { inject: EXPECTED_INJECT, session })
  const item = findCheck(report, 'state-file')
  assert.equal(item.ok, false)
  assert.match(item.detail, /父目录不存在/)
  assert.match(item.fix, /mkdir/)
})

test('stateFile 父路径是普通文件（不是目录）→ ok=false', async () => {
  const dir = freshDir()
  const blocker = path.join(dir, 'blocker')
  fs.writeFileSync(blocker, 'x')
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir, { stateFile: path.join(blocker, 'state.json') }), undefined, {
    inject: EXPECTED_INJECT,
    session,
  })
  const item = findCheck(report, 'state-file')
  assert.equal(item.ok, false)
  assert.match(item.detail, /不是目录/)
})

test('日志目录不存在但祖先可写 → ok=true（懒创建语义）', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir), undefined, { inject: EXPECTED_INJECT, session })
  const item = findCheck(report, 'log-dir')
  assert.equal(item.ok, true)
  assert.match(item.detail, /自动创建/)
})

test('日志目录路径中有一段是文件 → ok=false', async () => {
  const dir = freshDir()
  const blocker = path.join(dir, 'blocker')
  fs.writeFileSync(blocker, 'x')
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir, { logDir: path.join(blocker, 'logs') }), undefined, {
    inject: EXPECTED_INJECT,
    session,
  })
  const item = findCheck(report, 'log-dir')
  assert.equal(item.ok, false)
  assert.match(item.detail, /不是目录|不可写/)
})

test('stateFile / logDir 为空时各自给出明确失败', async () => {
  const dir = freshDir()
  const session = makeSession({ config: { provider: 'p', model: 'm' } })
  const ctx = makeCtx({ session })
  ctx.__listeners.push({ name: 'tools/pre-execute', listener: () => {}, options: { prepend: true } })
  const report = await runDoctor(ctx, makeConfig(dir, { stateFile: '', logDir: '' }), undefined, {
    inject: EXPECTED_INJECT,
    session,
  })
  const state = findCheck(report, 'state-file')
  const logDirCheck = findCheck(report, 'log-dir')
  assert.equal(state.ok, false)
  assert.equal(logDirCheck.ok, false)
  assert.match(state.detail, /为空/)
  assert.match(logDirCheck.detail, /为空/)
})

test('绝不抛错：残缺 ctx / 残缺 config 也返回结构化结果', async () => {
  const report = await runDoctor({}, {}, undefined, {})
  assert.equal(typeof report.ok, 'boolean')
  assert.equal(report.ok, false)
  assert.deepEqual(idsOf(report), CHECK_IDS)
  for (const item of report.checks) {
    assert.equal(typeof item.ok, 'boolean')
    assert.equal(typeof item.detail, 'string')
    if (item.ok === false && item.fix !== undefined) assert.equal(typeof item.fix, 'string')
  }
})

test('expandHome 展开 ~ 与 ~/x', () => {
  assert.equal(expandHome('~'), os.homedir())
  assert.equal(expandHome('~/a/b.json'), path.join(os.homedir(), 'a/b.json'))
  assert.equal(expandHome('/abs/path'), '/abs/path')
  assert.equal(expandHome(''), '')
})

test('EXPECTED_INJECT 与插件 inject 一致', async () => {
  const { inject } = await import('../dist/index.js')
  assert.deepEqual(inject, EXPECTED_INJECT)
})
// —— 0.7.1：回收站检查可注入（v0.9.35 起只报告平台与上限，不依赖脚本） ——

const TRASH_BASE = {
  enabled: true,
  supported: true,
  platform: 'win32',
  maxBytes: 1024 * 1024 * 1024,
  maxEntries: 5000,
}

function trashCheckWith(resolveTrash) {
  return runDoctor({}, makeConfig(freshDir()), undefined, {
    inject: EXPECTED_INJECT,
    resolveTrash,
  }).then((report) => findCheck(report, 'trash'))
}

test('trash 检查：enabled=false 时直接 ok（不访问脚本）', async () => {
  const check = await trashCheckWith(() => ({ ...TRASH_BASE, enabled: false }))
  assert.equal(check.ok, true)
  assert.match(check.detail, /已关闭/)
})

test('trash 检查：平台不受支持时报失败并给平台说明', async () => {
  const check = await trashCheckWith(() => ({ ...TRASH_BASE, supported: false, platform: 'aix' }))
  assert.equal(check.ok, false)
  assert.match(check.detail, /不受支持/)
  assert.match(check.fix, /仅支持 Windows \/ Linux \/ macOS/)
})

test('trash 检查：受支持平台报告内化回收站与上限', async () => {
  const check = await trashCheckWith(() => TRASH_BASE)
  assert.equal(check.ok, true)
  assert.match(check.detail, /内化回收站/)
  assert.match(check.detail, /wjm_delete/)
  assert.match(check.detail, /1024 MiB\/5000 个文件/)
})

test('打包自检（P0-5）：package.json 的 files 必须包含 assets，且不再分发回收站脚本', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  // 不写死版本号：升级版本时这条自检不该失败（v0.7.2 就因此误报过），只校验是合法 semver。
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'package.json 版本必须是合法 semver')
  // v0.7.3：不得再声明 @deepseek-ai/dsh-* 为 peerDependencies——pnpm 安装时会尝试解析/链接它们，
  // 在 Windows 无符号链接权限时抛 ERR_PNPM_EPERM（另一台设备实测）。运行时只依赖 schemastery + cosmokit。
  assert.equal(pkg.peerDependencies, undefined, 'peerDependencies 会阻塞插件管理器安装（EPERM）')
  assert.ok(pkg.dependencies['@deepseek-ai/schemastery'], 'schemastery 必须是普通依赖')
  assert.ok(pkg.dependencies['@deepseek-ai/cosmokit'], 'cosmokit 必须是普通依赖（schemastery 的运行时依赖）')
  assert.ok(pkg.files.includes('assets'), 'files 缺 assets：图标等资产会漏打包')
  for (const script of ['trash.ps1', 'trash.sh']) {
    const file = new URL(`../assets/${script}`, import.meta.url)
    assert.equal(fs.existsSync(file), false, `assets/${script} 已内化，不应再存在`)
  }
})
