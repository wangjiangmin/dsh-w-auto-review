/**
 * src/ast/rules/index.ts —— AST 规则表 RULES 的装配点
 *
 * 顺序 = bash → PowerShell → Python → JavaScript → （由 JavaScript 克隆出的 TypeScript），与旧 lib/ast/index.js
 * 完全一致：analyze 的命中顺序、ruleTable 的快照顺序、ruleCounts 的条数都由这里决定。
 */

import { BASH_RULES } from './bash.js'
import { POWERSHELL_RULES } from './powershell.js'
import { PYTHON_RULES } from './python.js'
import { JAVASCRIPT_RULES } from './javascript.js'

// TS 与 JS 共用规则（同一套调用名）
export const RULES = [...BASH_RULES, ...POWERSHELL_RULES, ...PYTHON_RULES, ...JAVASCRIPT_RULES]

for (const rule of RULES.slice()) {
  if (rule.language === 'javascript') RULES.push({ ...rule, id: rule.id.replace('ast.js.', 'ast.ts.'), language: 'typescript' })
}
