/**
 * test/client-global.test.mjs —— 右侧全局设置面板的宿主层（v0.9.0 t3）
 *
 * 覆盖：白名单校验、profile 补丁读写（就地改写/保留注释/备份/原子写/并发）、
 * 全局视图组装、客户端 API（合法/非法/并发）、webpanel 运行时开关两态与闸门。
 *
 * 全部在临时目录里跑：绝不触碰真实 profile 或 ~/.dsh。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  SPEC,
  READONLY,
  applyPatchToText,
  locateProfilePatch,
  readConfigFromPatch,
  readGlobalState,
  saveGlobalConfig,
  validatePatch,
} from '../dist/client/global-config.js'
import { createClientApi } from '../dist/client/host-api.js'
import { gate, readRuntime, writeRuntime } from '../dist/client/panel-runtime.js'

const PATCH_TEXT = `# DSH profile patch（测试样本，勿当真实配置）
plugins:
  - id: w-auto-review
    name: dsh-w-auto-review
    base: "../../../Documents/deepseek-harness/default-workspace/dsh-w-auto-review"
    config:
      enabled: true
      language: zh
      reviewProfiles:          # 默认模式 / 无人值守模式 各自的判定策略（v0.9.4）
        default:
          reviewFailure: ask
          reviewRetries: 1
        unsupervised:
          reviewFailure: deny
          reviewRetries: 2
      reviewer:
        provider: ""
        model: ""
    disabled: false
  - id: other-plugin
    name: other
    config:
      enabled: true
`

/** 建临时目录并放一份 profile 补丁。 */
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wjm-global-'))
  const patchFile = path.join(root, 'cordis.patch.yml')
  writeFileSync(patchFile, PATCH_TEXT, 'utf8')
  const backupDir = path.join(root, 'backups')
  const runtimeFile = path.join(root, 'panel-runtime.json')
  return { root, patchFile, backupDir, runtimeFile }
}

function apiFor(fx, config = { webpanel: { enabled: true, routePrefix: '/wjm-review' }, mode: 'default', language: 'zh' }) {
  let tick = 0
  return createClientApi({
    config,
    now: () => 1_700_000_000_000 + ++tick,
    prefix: '/wjm-review',
    patchFile: fx.patchFile,
    backupDir: fx.backupDir,
    runtimeFile: fx.runtimeFile,
  })
}

const call = (api, rest, options = {}) => api.handle({ rest, method: 'GET', searchParams: new URLSearchParams(), ...options })

test('白名单校验：合法值被归一化（枚举/整数/布尔/字符串去空白）', () => {
  const result = validatePatch({
    enabled: false,
    'reviewProfiles.unsupervised.reviewFailure': 'deny',
    'reviewProfiles.default.reviewRetries': 2,
    modeFollowsSandbox: false,
    reviewerTools: true,
    'reviewer.provider': '  deepseek  ',
    'webpanel.pageSize': 100,
  })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.deepEqual(result.normalized, {
    enabled: false,
    'reviewProfiles.unsupervised.reviewFailure': 'deny',
    'reviewProfiles.default.reviewRetries': 2,
    modeFollowsSandbox: false,
    reviewerTools: true,
    'reviewer.provider': 'deepseek',
    'webpanel.pageSize': 100,
  })
  // 类型必须精确：表单/脚本传字符串一律拒，避免 `"false"` 被当成 true 写成配置。
  const loose = validatePatch({ enabled: 'false', 'reviewProfiles.default.reviewRetries': '2' })
  assert.equal(loose.ok, false)
  assert.ok(loose.errors.every((item) => item.code === 'bad_type'))
  // v0.9.4：顶层 mode 不再由面板写入（判定来自会话权限或两张模式卡），必须被拒。
  assert.equal(validatePatch({ mode: 'unsupervised' }).errors[0].code, 'unknown_key')
})

test('白名单校验：未知键/只读键/非法枚举/越界整数/非法字符全部拒绝', () => {
  const cases = [
    [{ nope: 1 }, 'unknown_key'],
    [{ 'webpanel.enabled': false }, 'readonly_key'],
    [{ 'logDir': '' }, 'bad_pattern'],
    [{ 'reviewProfiles.default.reviewFailure': 'autopilot' }, 'bad_enum'],
    [{ 'reviewProfiles.unsupervised.reviewRetries': 9 }, 'out_of_range'],
    [{ mode: 'autopilot' }, 'unknown_key'],
    [{ 'reviewer.model': 'bad model!' }, 'bad_pattern'],
    [{}, 'empty_patch'],
  ]
  for (const [patch, code] of cases) {
    const result = validatePatch(patch)
    assert.equal(result.ok, false, `${JSON.stringify(patch)} 应被拒绝`)
    assert.ok(result.errors.some((item) => item.code === code), `期望错误码 ${code}，实际 ${JSON.stringify(result.errors)}`)
  }
  for (const key of Object.keys(SPEC)) assert.ok(SPEC[key].label.zh.length > 0)
  for (const item of READONLY) assert.ok(['restart', 'danger'].includes(item.reason))
})

test('高级设置可编辑（v0.9.11）：规则清单是 list 类型，字符串列表可写入', () => {
  const list = validatePatch({ 'dangerousPatterns': ['rm -rf /', 'git push'] })
  assert.equal(list.ok, true, JSON.stringify(list.errors))
  assert.deepEqual(list.normalized['dangerousPatterns'], ['rm -rf /', 'git push'])
  const text = validatePatch({ 'trustedScripts': 'a.sh\nb.sh' })
  assert.equal(text.ok, true, JSON.stringify(text.errors))
  assert.deepEqual(text.normalized['trustedScripts'], ['a.sh', 'b.sh'])
  assert.equal(validatePatch({ 'trustedPaths': [1, 2] }).errors[0].code, 'bad_type')
  const dev = validatePatch({ development: true })
  assert.equal(dev.ok, true)
  assert.equal(dev.normalized.development, true)
  assert.ok(SPEC['development'] !== undefined, 'development 必须在 SPEC 白名单里')
  assert.equal(READONLY.some((item) => item.key === 'dangerousPatterns'), false, '规则清单不再只读')
})

test('审查超时可配（v0.9.9）：5000–600000 合法，越界拒绝', () => {
  const ok = validatePatch({ 'reviewer.maxLatencyMs': 60000 })
  assert.equal(ok.ok, true)
  assert.equal(ok.normalized['reviewer.maxLatencyMs'], 60000)
  assert.equal(validatePatch({ 'reviewer.maxLatencyMs': 1000 }).errors[0].code, 'out_of_range')
  assert.equal(validatePatch({ 'reviewer.maxLatencyMs': 600001 }).errors[0].code, 'out_of_range')
  assert.equal(SPEC['reviewer.maxLatencyMs'].type, 'int')
  assert.equal(SPEC['reviewer.maxLatencyMs'].group, 'reviewer')
})

test('补丁改写：就地改行、保留行尾注释、不动其它插件块', () => {
  const result = applyPatchToText(PATCH_TEXT, {
    'reviewProfiles.unsupervised.reviewFailure': 'ask',
    'reviewProfiles.default.reviewRetries': 3,
    'reviewProfiles.unsupervised.reviewRetries': 0,
    modeFollowsSandbox: false,
    'reviewer.provider': 'deepseek',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.changed.sort(), [
    'reviewProfiles.unsupervised.reviewFailure',
    'reviewProfiles.default.reviewRetries',
    'reviewProfiles.unsupervised.reviewRetries',
    'modeFollowsSandbox',
    'reviewer.provider',
  ].sort())
  const rewritten = readConfigFromPatch(result.text)
  assert.equal(rewritten.values['reviewProfiles.unsupervised.reviewFailure'], 'ask', '嵌套键应就地替换到两级映射里')
  assert.equal(rewritten.values['reviewProfiles.default.reviewRetries'], 3)
  assert.equal(rewritten.values['reviewProfiles.unsupervised.reviewRetries'], 0)
  assert.equal(rewritten.values.modeFollowsSandbox, false)
  assert.ok(result.text.includes('# 默认模式 / 无人值守模式 各自的判定策略（v0.9.4）'), '块内注释必须原样保留')
  assert.ok(result.text.includes('provider: deepseek'), '嵌套键应写进 reviewer 子块')
  assert.ok(result.text.includes('- id: other-plugin'), '其它插件块必须原样保留')
  assert.equal(/^enabled: true$/mu.test(result.text.split('- id: other-plugin')[0]), false, '不得把键写到根级')
})

test('补丁解析：嵌套点号键与字符串引号都能读回', () => {
  const parsed = readConfigFromPatch(PATCH_TEXT)
  assert.equal(parsed.found, true)
  assert.equal(parsed.values['reviewProfiles.default.reviewFailure'], 'ask')
  assert.equal(parsed.values['reviewProfiles.unsupervised.reviewRetries'], 2)
  assert.equal(parsed.values.language, 'zh')
  assert.equal(parsed.values['reviewer.provider'], '')
  // 顶层缺项时，面板按 config 回落：只从 config 里读（patch 里没有这个键）。
  const state = readGlobalState({
    config: { reviewProfiles: { default: { reviewFailure: 'deny' } }, webpanel: { enabled: true } },
    patchFile: null,
  })
  const item = state.items.find((one) => one.key === 'reviewProfiles.default.reviewFailure')
  assert.equal(item.value, 'deny', '无补丁时取 config 里 reviewProfiles 的嵌套值')
  const fromConfig = readGlobalState({ config: { reviewProfiles: { default: { reviewFailure: 'deny' } } } })
  assert.equal(fromConfig.items.find((one) => one.key === 'reviewProfiles.default.reviewFailure').source, 'config')
})

test('保存：写前备份、原子替换、返回 changed；值未变时不写也不备份', () => {
  const fx = fixture()
  const patch = { 'reviewProfiles.unsupervised.reviewFailure': 'ask', modeFollowsSandbox: false }
  const first = saveGlobalConfig({ patchFile: fx.patchFile, patch, backupDir: fx.backupDir })
  assert.equal(first.ok, true)
  assert.deepEqual(first.changed, ['reviewProfiles.unsupervised.reviewFailure', 'modeFollowsSandbox'])
  assert.ok(existsSync(first.backup), '必须留下备份')
  assert.equal(readFileSync(first.backup, 'utf8'), PATCH_TEXT, '备份必须是写前内容')
  assert.equal(readConfigFromPatch(readFileSync(fx.patchFile, 'utf8')).values['reviewProfiles.unsupervised.reviewFailure'], 'ask')

  const before = readFileSync(fx.patchFile, 'utf8')
  const second = saveGlobalConfig({ patchFile: fx.patchFile, patch, backupDir: fx.backupDir })
  assert.equal(second.ok, true)
  assert.deepEqual(second.changed, [])
  assert.equal(readFileSync(fx.patchFile, 'utf8'), before)
  assert.equal(readdirSync(fx.backupDir).length, 1, '无变化不应再备份')

  const invalid = saveGlobalConfig({ patchFile: fx.patchFile, patch: { 'reviewProfiles.default.reviewFailure': 'nope' }, backupDir: fx.backupDir })
  assert.equal(invalid.ok, false)
  assert.equal(readFileSync(fx.patchFile, 'utf8'), before, '校验失败不得落盘')
})

test('保存：并发写不产生半截文件，最终值必为某次写入值', async () => {
  const fx = fixture()
  const values = ['ask', 'deny', 'ask', 'deny', 'ask', 'deny']
  const results = await Promise.all(values.map((failure, index) => new Promise((resolve) => {
    setImmediate(() => resolve(saveGlobalConfig({
      patchFile: fx.patchFile,
      patch: { 'reviewProfiles.unsupervised.reviewFailure': failure, 'reviewProfiles.default.reviewRetries': index % 4 },
      backupDir: fx.backupDir,
      now: () => 1_700_000_000_000 + index,
    })))
  })))
  for (const result of results) assert.equal(result.ok, true, result.reason)
  const final = readFileSync(fx.patchFile, 'utf8')
  assert.match(final, /reviewFailure: (ask|deny)/u)
  assert.equal(final.endsWith('\n'), true)
  assert.equal(readdirSync(fx.root).filter((name) => name.includes('.tmp')).length, 0, '不得残留 .tmp')
  assert.ok(readdirSync(fx.backupDir).length >= 1)
  const parsed = readConfigFromPatch(final)
  assert.equal(parsed.found, true)
})

test('定位：按「含本插件 id 且 base 指向插件目录」挑 profile 补丁；多份时要求显式指定', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'wjm-home-'))
  const pluginRoot = path.join(home, 'workspace', 'dsh-w-auto-review')
  mkdirSync(pluginRoot, { recursive: true })
  const target = path.join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')
  mkdirSync(path.dirname(target), { recursive: true })
  // 真实 profile 里 base 是相对 profile 目录的相对路径（与用户实际文件同形）。
  const base = path.relative(path.dirname(target), pluginRoot).replace(/\\/gu, '/')
  writeFileSync(target, PATCH_TEXT.replace('../../../Documents/deepseek-harness/default-workspace/dsh-w-auto-review', base), 'utf8')
  const other = path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
  mkdirSync(path.dirname(other), { recursive: true })
  writeFileSync(other, `plugins:\n  - id: w-auto-review\n    base: "../../elsewhere/dsh-w-auto-review"\n`, 'utf8')

  const located = locateProfilePatch({ env: {}, home, pluginRoot })
  assert.equal(located.file, target)

  const ambiguous = locateProfilePatch({ env: {}, home, pluginRoot: undefined })
  assert.equal(ambiguous.file, undefined)
  assert.match(ambiguous.reason, /WJM_PROFILE_PATCH/u)

  const explicit = locateProfilePatch({ env: { WJM_PROFILE_PATCH: other }, home })
  assert.equal(explicit.file, other)
})

test('API：GET /api/plugin/global 返回白名单项、只读项与访问地址', () => {
  const fx = fixture()
  const api = apiFor(fx)
  const result = call(api, '/global', { origin: 'http://127.0.0.1:43108' })
  assert.equal(result.error, undefined)
  const data = result.data
  assert.equal(data.patchFile, fx.patchFile)
  assert.equal(data.patchFound, true)
  assert.ok(data.items.length >= 15)
  assert.equal(data.items.find((item) => item.key === 'reviewProfiles.default.reviewFailure').value, 'ask')
  assert.equal(data.items.find((item) => item.key === 'reviewProfiles.unsupervised.reviewRetries').value, 2)
  assert.equal(data.items.find((item) => item.key === 'mode'), undefined, '顶层 mode 不再出现在面板')
  assert.deepEqual(data.global.profiles.map((card) => card.id), ['default', 'unsupervised'])
  assert.ok(data.readonly.some((item) => item.key === 'webpanel.enabled'))
  assert.equal(data.webpanel.url, 'http://127.0.0.1:43108/wjm-review/')
  assert.equal(data.webpanel.runtimeEnabled, true)
  assert.equal(data.hotReload.mode, 'recompose')
})

test('API：POST 非法值 → 400 且文件不变；合法 → 200 并真正写入', () => {
  const fx = fixture()
  const api = apiFor(fx)
  const rejected = call(api, '/global', {
    method: 'POST',
    body: { patch: { 'reviewProfiles.unsupervised.reviewRetries': 99 } },
  })
  assert.equal(rejected.error.status, 400)
  assert.equal(readFileSync(fx.patchFile, 'utf8'), PATCH_TEXT)

  const accepted = call(api, '/global', {
    method: 'POST',
    origin: 'http://127.0.0.1:43108',
    body: { patch: { 'reviewProfiles.unsupervised.reviewFailure': 'ask', 'reviewProfiles.default.reviewRetries': 0 } },
  })
  assert.equal(accepted.error, undefined)
  assert.deepEqual(accepted.data.changed.sort(), ['reviewProfiles.unsupervised.reviewFailure', 'reviewProfiles.default.reviewRetries'].sort())
  assert.equal(accepted.data.hotReloadPending, true)
  assert.ok(accepted.data.backup.endsWith('.bak'))
  const text = readFileSync(fx.patchFile, 'utf8')
  assert.equal(readConfigFromPatch(text).values['reviewProfiles.unsupervised.reviewFailure'], 'ask')
  assert.equal(accepted.data.items.find((item) => item.key === 'reviewProfiles.default.reviewRetries').value, 0)
})

test('API：webpanel 运行时开关两态 + 闸门只拦页面与业务 API', () => {
  const fx = fixture()
  const api = apiFor(fx)

  const off = call(api, '/webpanel', { method: 'POST', body: { enabled: false } })
  assert.equal(off.error, undefined)
  assert.equal(off.data.webpanel.runtimeEnabled, false)
  assert.equal(readRuntime({ file: fx.runtimeFile }).enabled, false)

  assert.equal(gate({ rest: '/', runtimeFile: fx.runtimeFile }).serve, false)
  assert.equal(gate({ rest: '/api/summary', runtimeFile: fx.runtimeFile }).serve, false)
  assert.equal(gate({ rest: '/api/plugin/state', runtimeFile: fx.runtimeFile }).serve, true, '客户端通道必须永远放行')

  const on = call(api, '/webpanel', { method: 'POST', body: { enabled: true } })
  assert.equal(on.data.webpanel.runtimeEnabled, true)
  assert.equal(gate({ rest: '/', runtimeFile: fx.runtimeFile }).serve, true)

  const bad = call(api, '/webpanel', { method: 'POST', body: { enabled: 'yes' } })
  assert.equal(bad.error.status, 400)
})

test('API：配置 kill switch 打开面板 → 409；运行时文件损坏按开启处理', () => {
  const fx = fixture()
  const killed = apiFor(fx, { webpanel: { enabled: false, routePrefix: '/wjm-review' }, language: 'zh' })
  const result = call(killed, '/webpanel', { method: 'POST', body: { enabled: true } })
  assert.equal(result.error.status, 409)
  assert.equal(result.error.code, 'killed_by_config')

  writeFileSync(fx.runtimeFile, '{ not json', 'utf8')
  const state = readRuntime({ file: fx.runtimeFile })
  assert.equal(state.enabled, true)
  assert.match(state.reason, /损坏/u)
  assert.equal(gate({ rest: '/api/summary', runtimeFile: fx.runtimeFile }).serve, true)
  assert.equal(writeRuntime({ file: fx.runtimeFile, enabled: false, now: () => 1 }).ok, true)
  assert.equal(readRuntime({ file: fx.runtimeFile }).updatedAt, 1)
  assert.ok(statSync(fx.runtimeFile).size > 0)
})