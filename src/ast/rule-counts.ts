/**
 * src/ast/rule-counts.ts —— 规则表快照与条数统计
 *
 * `/auto-review ast`、文档表格与 test/ast-rules.test.mjs 共用；ruleCounts 的期望值
 * {bash:26,powershell:19,python:5,javascript:5,typescript:5} 是拆分后的回归基线。
 */

import { RULES } from './rules/index.js'

/** 规则表快照（`/auto-review ast`、文档、测试共用）。 */
export function ruleTable() {
  return RULES.map((r) => ({ id: r.id, language: r.language, decision: r.decision, message: r.message }))
}

export function ruleCounts() {
  const counts = {}
  for (const rule of RULES) counts[rule.language] = (counts[rule.language] ?? 0) + 1
  return counts
}
