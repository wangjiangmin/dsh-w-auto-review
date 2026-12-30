/**
 * src/ast/index.ts —— AST L1 判定层的对外 barrel。
 *
 * 旧 lib/ast/index.js 的对外面只有三个符号：`analyze`（宿主每次工具调用都问一遍）、
 * `ruleTable`、`ruleCounts`（`/auto-review ast`、文档表格与测试共用）。这里保留同样的
 * 入口形状，内部已按职责拆开：
 *   analyze.ts        —— 判定流程（含嵌套命令递归、超时/异常降级 review）
 *   rules/index.ts    —— RULES 装配（bash → powershell → python → javascript → typescript 克隆）
 *   rules/<dialect>.ts—— 各方言规则数组（顺序即旧数组顺序，是行为契约）
 *   rules/predicates.ts —— 规则表共用的只读白名单常量与谓词
 *   readonly.ts       —— isReadonlyBash / isReadonlyPowerShell 与破坏性形态
 *   rule-counts.ts    —— ruleTable / ruleCounts
 *   engine.ts         —— tree-sitter wasm 引擎（也供 shared/languages 直接 import）
 *   structure.ts      —— 语法树 → 结构化事实
 *   aststat.ts        —— 灰度统计（host/commands 直接 import 本目录文件）
 *
 * 输出契约（见方案 §4）：
 *   { verdict: 'allow'|'deny'|'review'|'skip', ruleIds, message?, riskSummary?, readonly?, ms, engine:'ast' }
 */

export { analyze } from './analyze.js'
export type { AnalyzeOptions, AnalyzeVerdict, AstVerdict } from './analyze.js'
export { ruleCounts, ruleTable } from './rule-counts.js'
export { RULES } from './rules/index.js'
export type { AstRule, AstRuleContext, AstRuleDecision } from './rules/types.js'
export { isReadonlyBash, isReadonlyPowerShell } from './readonly.js'
export { parse, languageSupported, languageReport, initParser, loadLanguage, DEFAULT_LANGUAGE, EXTRA_AVAILABLE, UNSUPPORTED } from './engine.js'
export type { LanguageReport, ParseOutcome } from './engine.js'
export { extract, commandNames } from './structure.js'
export type { AstCommand, AstInfo, AstRedirect } from './structure.js'
export { collectAstStats, renderAstStats } from './aststat.js'
export type { AstStats, AstStatOptions, AstStatSample } from './aststat.js'
