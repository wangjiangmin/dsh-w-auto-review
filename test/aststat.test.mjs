import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { collectAstStats, renderAstStats } from '../dist/ast/aststat.js'

function makeLogDir() {
  const root = mkdtempSync(join(tmpdir(), 'wjm-aststat-'))
  const day = join(root, '2099-01-01')
  mkdirSync(day, { recursive: true })
  const rows = [
    { tool: 'bash', decision: 'allow', astShadow: { wouldAllow: true, wouldDeny: false, ruleIds: ['ast.bash.readonly'] } },
    { tool: 'bash', decision: 'deny', astShadow: { wouldAllow: true, wouldDeny: false, ruleIds: ['ast.bash.readonly'] } },
    { tool: 'pwsh', decision: 'deny', astShadow: { wouldAllow: false, wouldDeny: true, ruleIds: ['ast.ps.exec-policy'] } },
    { tool: 'bash', decision: 'ask', astShadow: { wouldAllow: false, wouldDeny: false, ruleIds: [] } },
    { tool: 'bash', decision: 'allow' },
  ]
  writeFileSync(join(day, 'session-a.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  return root
}

test('统计 astShadow 的一致/误放行/灰区，并忽略无字段行', async () => {
  const root = makeLogDir()
  try {
    const stats = await collectAstStats({ logDir: root, days: 7 })
    assert.equal(stats.rows, 5)
    assert.equal(stats.withAst, 4)
    assert.equal(stats.wouldAllow, 2)
    assert.equal(stats.agreeAllow, 1)
    assert.equal(stats.falseAllow, 1)
    assert.equal(stats.wouldDeny, 1)
    assert.equal(stats.agreeDeny, 1)
    assert.equal(stats.grayCount, 1)
    const text = renderAstStats(stats, 7)
    assert.match(text, /误放行 1/)
    assert.match(text, /不建议开 gate/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('样本不足与空目录不下结论', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wjm-aststat-empty-'))
  try {
    const stats = await collectAstStats({ logDir: root, days: 7 })
    assert.equal(stats.withAst, 0)
    assert.match(renderAstStats(stats, 7), /样本不足/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})