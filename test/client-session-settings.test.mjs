/**
 * test/client-session-settings.test.mjs —— 会话级设置存储（v0.9.0）
 *
 * 覆盖：白名单校验、落盘结构、读回、损坏容错、清空、会话键解析、三态折算、
 * 以及「写完之后 effectiveConfig 立刻读到」（accept 实测项）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  HOT_KEYS,
  READONLY_FIELDS,
  badgeState,
  clearOverride,
  defaultSettingsFile,
  effectiveConfig,
  getOverride,
  readSettings,
  sessionKeyFrom,
  setOverride,
  validatePatch,
  validateValue,
} from '../dist/client/session-settings.js'

/** 每个用例独立的临时存储文件。 */
function tempFile(name = 'session-settings.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wjm-session-settings-'))
  return path.join(dir, name)
}

const GLOBAL = Object.freeze({
  enabled: true,
  mode: 'default',
  reviewFailure: 'ask',
  reviewRetries: 1,
  language: 'zh',
  webpanel: { routePrefix: '/wjm-review' },
  logDir: '~/.dsh/logs/wjm-auto-review',
})

test('热键白名单：合法 patch 通过，退役键/未知键/越域值被拒绝', () => {
  const ok = validatePatch({
    enabled: false,
    mode: 'unsupervised',
    language: 'en',
    allowedServicesEnabled: true,
    allowedServices: ['nginx'],
    allowedDirsEnabled: true,
    allowedDirs: ['D:\\work\\docs', '/home/me/notes'],
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(Object.keys(ok.value).sort(), [...HOT_KEYS].sort())
  assert.deepEqual(Object.keys(validatePatch({ language: 'en' }).value), ['language'], '未传的键不该被补上')

  // v0.9.22：目录白名单校验（必须绝对路径、去空白去重、数量与长度有界）。
  const dirs = validatePatch({ allowedDirs: ['  D:\\work\\docs  ', 'd:\\work\\docs\\', '/home/me/notes'] })
  assert.equal(dirs.ok, true)
  assert.deepEqual(dirs.value.allowedDirs, ['D:\\work\\docs', '/home/me/notes'])
  for (const bad of [['relative/path'], [''], ['D:\\a\nb'], 'not-an-array', [42]]) {
    const rejected = validatePatch({ allowedDirs: bad })
    assert.equal(rejected.ok, false, `应拒绝：${JSON.stringify(bad)}`)
    assert.match(rejected.errors[0].message, /allowedDirs/u)
  }
  const tooMany = validatePatch({ allowedDirs: Array.from({ length: 33 }, (_, i) => `D:\\dir${i}`) })
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.errors[0].message, /最多 32/u)

  // v0.9.5：失败处置与重试次数只在全局设置里按模式配置。
  for (const key of ['reviewFailure', 'reviewRetries']) {
    const retired = validatePatch({ [key]: key === 'reviewRetries' ? 2 : 'deny' })
    assert.equal(retired.ok, false, `${key} 必须被拒绝`)
    assert.match(retired.errors[0].message, /不再支持会话级覆盖/u)
  }

  const unknown = validatePatch({ routePrefix: '/x' })
  assert.equal(unknown.ok, false)
  assert.match(unknown.errors[0].message, /不允许会话级覆盖/u)

  const badEnum = validatePatch({ language: 'god-mode' })
  assert.equal(badEnum.ok, false)
  assert.match(badEnum.errors[0].message, /zh \/ en/u)

  assert.equal(validateValue('reviewRetries', 3, { allowRetired: true }).ok, false)
  assert.equal(validateValue('reviewRetries', 1, { allowRetired: true }).ok, true)
  assert.equal(validateValue('enabled', 'false').ok, false)
})

test('写入 → 读回 → 文件结构符合契约（version/sessions/updatedAt）', () => {
  const file = tempFile()
  const written = setOverride('sess-A', { enabled: false, language: 'en' }, { file, now: () => 1700000000000 })
  assert.equal(written.ok, true)
  assert.equal(written.override.enabled, false)
  assert.equal(written.override.language, 'en')

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.updatedAt, 1700000000000)
  assert.deepEqual(raw.sessions['sess-A'], { enabled: false, language: 'en', updatedAt: 1700000000000 })

  assert.deepEqual(getOverride('sess-A', { file }), { enabled: false, language: 'en', updatedAt: 1700000000000 })
  assert.equal(getOverride('sess-B', { file }), undefined)

  // mode 是会话级热键；reviewFailure/reviewRetries 仍写不进去。
  const modeWritten = setOverride('sess-A', { mode: 'unsupervised' }, { file })
  assert.equal(modeWritten.ok, true)
  assert.equal(modeWritten.override.mode, 'unsupervised')
  const rejected = setOverride('sess-A', { reviewFailure: 'deny' }, { file })
  assert.equal(rejected.ok, false)
  assert.match(rejected.errors[0].message, /不再支持会话级覆盖/u)
})

test('effectiveConfig 只覆盖热键，且无覆盖时原样返回入参（同一引用）', () => {
  const file = tempFile()
  assert.equal(effectiveConfig(GLOBAL, 'sess-A', { file }), GLOBAL, '没有覆盖时必须零拷贝')

  setOverride('sess-A', { language: 'en', enabled: false }, { file })
  const effective = effectiveConfig(GLOBAL, 'sess-A', { file })
  assert.equal(effective.language, 'en')
  assert.equal(effective.enabled, false)
  assert.equal(effective.mode, GLOBAL.mode, '未覆盖 mode 时保持全局')
  assert.equal(effective.reviewFailure, GLOBAL.reviewFailure, '会话级不再能覆盖失败处置')
  assert.equal(effective.logDir, GLOBAL.logDir, '非白名单键不得被覆盖')
  assert.equal(effective.webpanel, GLOBAL.webpanel)

  setOverride('sess-A', { mode: 'unsupervised' }, { file })
  const modeOverridden = effectiveConfig(GLOBAL, 'sess-A', { file })
  assert.equal(modeOverridden.mode, 'unsupervised', '会话级 mode 覆盖优先于全局')
})

test('落盘即热生效：写文件后不重启、重新调用 effectiveConfig 立刻读到新值', () => {
  const file = tempFile()
  const before = effectiveConfig(GLOBAL, 'hot-session', { file })
  assert.equal(before.language, 'zh')

  setOverride('hot-session', { language: 'en' }, { file })
  // 模拟宿主下一次审查：重新调用（模块无缓存），必须立刻是 en。
  const after = effectiveConfig(GLOBAL, 'hot-session', { file })
  assert.equal(after.language, 'en')

  // 外部进程改写同一文件也应被读到（证明每次读盘）。
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.sessions['hot-session'].language = 'zh'
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
  assert.equal(effectiveConfig(GLOBAL, 'hot-session', { file }).language, 'zh')
})

test('容错：文件缺失/损坏/结构不对 → 空存储，不抛错', () => {
  const missing = tempFile('nope.json')
  assert.deepEqual(readSettings({ file: missing }), { version: 1, updatedAt: 0, sessions: {} })
  assert.equal(getOverride('x', { file: missing }), undefined)

  const broken = tempFile('broken.json')
  fs.writeFileSync(broken, '{ this is not json', 'utf8')
  assert.deepEqual(readSettings({ file: broken }).sessions, {})

  const wrong = tempFile('wrong.json')
  fs.writeFileSync(wrong, JSON.stringify({ sessions: { a: { nonsense: true }, b: { mode: 'unsupervised' } } }), 'utf8')
  const parsed = readSettings({ file: wrong })
  assert.equal(parsed.sessions.a, undefined, '没有合法热键的记录被丢弃')
  assert.deepEqual(parsed.sessions.b, { mode: 'unsupervised' })
})

test('清空覆盖：删除记录并恢复继承；重复清空幂等', () => {
  const file = tempFile()
  setOverride('sess-C', { enabled: false }, { file })
  const first = clearOverride('sess-C', { file })
  assert.equal(first.ok, true)
  assert.equal(first.removed, true)
  assert.equal(getOverride('sess-C', { file }), undefined)

  const second = clearOverride('sess-C', { file })
  assert.equal(second.removed, false)
})

test('会话键解析：字符串/对象/缺失', () => {
  assert.equal(sessionKeyFrom('  sid-1 '), 'sid-1')
  assert.equal(sessionKeyFrom({ id: 'sid-2' }), 'sid-2')
  assert.equal(sessionKeyFrom({ sessionId: 'sid-3' }), 'sid-3')
  assert.equal(sessionKeyFrom({ key: 'sid-4' }), 'sid-4')
  assert.equal(sessionKeyFrom({ id: '   ' }), undefined)
  assert.equal(sessionKeyFrom({}), undefined)
  assert.equal(sessionKeyFrom(undefined), undefined)
  assert.equal(sessionKeyFrom(null), undefined)
})

test('三态折算：关闭 / 默认 / 无人值守（会话覆盖优先于全局）', () => {
  assert.equal(badgeState(GLOBAL, undefined).state, 'default')
  assert.equal(badgeState({ ...GLOBAL, mode: 'unsupervised' }, undefined).state, 'unsupervised')
  assert.equal(badgeState({ ...GLOBAL, enabled: false }, undefined).state, 'off')
  assert.equal(badgeState(GLOBAL, { enabled: false, mode: 'unsupervised' }).state, 'off', '关闭优先于模式')
  assert.equal(badgeState(GLOBAL, { mode: 'unsupervised' }).state, 'unsupervised')
  assert.equal(badgeState({ ...GLOBAL, mode: 'unsupervised' }, { mode: 'default' }).state, 'default')
})

test('只读清单标明需重启的键，且不含热键', () => {
  const keys = READONLY_FIELDS.map((field) => field.key)
  for (const hot of HOT_KEYS) assert.equal(keys.includes(hot), false, `${hot} 不应出现在只读清单`)
  for (const field of READONLY_FIELDS) assert.equal(field.reason, 'restart')
  assert.ok(keys.includes('webpanel.routePrefix'))
})

test('默认存储路径与 env 覆盖', () => {
  const custom = path.join(os.tmpdir(), 'wjm-custom-settings.json')
  assert.equal(defaultSettingsFile({ WJM_REVIEW_SESSION_SETTINGS_FILE: custom }), custom)
  assert.match(defaultSettingsFile({}), /session-settings\.json$/)
  assert.match(defaultSettingsFile({}), /storages/u)
})
