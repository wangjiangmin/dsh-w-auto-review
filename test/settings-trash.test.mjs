/**
 * test/settings-trash.test.mjs —— 「删除与回收站」组（v0.9.19，v0.9.35 收敛为内化实现）
 *
 * 覆盖：trash.* 可写白名单、分组为 trash、类型与范围校验。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { SPEC, validatePatch } from '../dist/client/global-config.js'

const TRASH_KEYS = ['trash.enabled', 'trash.maxEntries']

test('trash 组键都在可写白名单里且分组为 trash', () => {
  for (const key of TRASH_KEYS) {
    const spec = SPEC[key]
    assert.ok(spec !== undefined, `${key} 应在 SPEC 中`)
    assert.equal(spec.group, 'trash')
  }
  // 已下线的脚本/改写开关不再开放
  for (const key of ['trash.rewrite', 'trash.allowBareInvocation', 'trash.scriptPath']) {
    assert.equal(SPEC[key], undefined, `${key} 不应再出现在可写白名单`)
    const res = validatePatch({ [key]: true })
    assert.equal(res.errors[0]?.code, 'unknown_key')
  }
})

test('trash 开关可写且原样保存布尔值', () => {
  const result = validatePatch({ 'trash.enabled': false })
  assert.deepEqual(result.errors, [])
  assert.equal(result.normalized['trash.enabled'], false)
})

test('trash.maxEntries 越界拒绝、范围内通过', () => {
  assert.equal(validatePatch({ 'trash.maxEntries': 5000 }).errors.length, 0)
  assert.equal(validatePatch({ 'trash.maxEntries': 99 }).errors[0].code, 'out_of_range')
  assert.equal(validatePatch({ 'trash.maxEntries': 200001 }).errors[0].code, 'out_of_range')
})

test('trash 键类型错误被拒绝', () => {
  assert.equal(validatePatch({ 'trash.maxEntries': 'many' }).errors[0].code, 'bad_type')
  assert.equal(validatePatch({ 'trash.enabled': {} }).errors[0].code, 'bad_type')
})
