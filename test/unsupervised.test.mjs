import assert from 'node:assert/strict'
import test from 'node:test'
import { planUnsupervised, shelveMarker, unsupervisedActive } from '../dist/state/unsupervised.js'
import { hasReasonTagOf } from '../dist/review/index.js'

test('两种模式：默认模式不进入无人监管，mode=unsupervised 或自主会话才进入', () => {
  assert.equal(unsupervisedActive({}), false)
  assert.equal(unsupervisedActive({ mode: 'default' }), false)
  assert.equal(unsupervisedActive({ mode: 'unsupervised' }), true)
  assert.equal(unsupervisedActive({ autonomy: { unsupervised: true } }), true)
  const running = { active: () => true }
  const idle = { active: () => false }
  assert.equal(unsupervisedActive({ mode: 'default' }, {}, running), true)
  assert.equal(unsupervisedActive({ mode: 'default' }, {}, idle), false)
})

test('越界且未脚本化 → 脚本化指令（含理由标记要求）', () => {
  const plan = planUnsupervised({
    reason: '工作区外写入',
    outside: ['D:/outside/a.txt'],
    scripts: [],
    source: 'ai',
    tag: 'AUTO-REVIEW-REASON',
  })
  assert.equal(plan.kind, 'scriptify')
  assert.match(plan.text, /无人监管·脚本化/)
  assert.match(plan.text, /AUTO-REVIEW-REASON/)
  assert.match(plan.marker, /^SHELVED-/)
})

test('脚本已带必要原因但仍不通过 → 搁置并打标记', () => {
  const plan = planUnsupervised({
    reason: '脚本会删除系统目录',
    outside: ['/etc/passwd'],
    scripts: [{ path: 'scripts/clean.mjs', hasReasonTag: true }],
    source: 'ai',
  })
  assert.equal(plan.kind, 'shelve')
  assert.match(plan.text, /无人监管·搁置/)
  assert.ok(plan.text.includes(plan.marker))
})

test('脚本缺必要原因 → 让补写原因（不搁置）', () => {
  const plan = planUnsupervised({
    reason: '脚本用途不明',
    outside: ['/srv'],
    scripts: [{ path: 'scripts/deploy.mjs', hasReasonTag: false }],
    source: 'ai',
  })
  assert.equal(plan.kind, 'scriptify')
  assert.match(plan.text, /缺少必要原因/)
})

test('审查失败/配额耗尽/脚本读不到 → 直接搁置，保证会话继续', () => {
  for (const source of ['review-failure', 'exhausted', 'unresolved']) {
    const plan = planUnsupervised({ reason: '审查不可用', source })
    assert.equal(plan.kind, 'shelve', source)
  }
})

test('工作区内可优化问题 → 打回要求换方式', () => {
  const plan = planUnsupervised({ reason: '命令可优化', outside: [], scripts: [], source: 'ai' })
  assert.equal(plan.kind, 'optimize')
  assert.match(plan.text, /无人监管·打回/)
})

test('脚本理由标记大小写不敏感', () => {
  const config = { autonomy: { scriptReasonTag: 'AUTO-REVIEW-REASON' } }
  assert.equal(hasReasonTagOf('# auto-review-reason: 需要访问设备 A', config), true)
  assert.equal(hasReasonTagOf('console.log(1)', config), false)
})

test('搁置标记格式稳定可检索', () => {
  assert.match(shelveMarker(Date.UTC(2026, 11, 8, 1, 2, 3)), /^SHELVED-\d{8}-\d{6}-[0-9a-f]{4}$/)
})