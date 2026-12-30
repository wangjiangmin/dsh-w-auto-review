/**
 * src/ast/rules/types.ts —— AST 规则表的类型（运行时由 rules/index.ts 装配成 RULES 数组）
 *
 * 形状与旧 lib/ast/index.js 的规则字面量一一对应：`test(ctx)` 返回 true 即命中，
 * `decision` 只有 deny / review 两档（allow 由 readonly.ts 的整表通过判定给出，不来自单条规则）。
 */

/** 单条规则的结论档位。 */
export type AstRuleDecision = 'deny' | 'review'

/** 一条 AST 规则。 */
export interface AstRule {
  id: string
  language: string
  decision: AstRuleDecision
  message: string
  test: (ctx: AstRuleContext) => boolean
}

/**
 * 规则谓词的输入：structure.extract 的结构化事实，加上 analyze 注入的
 * `commands / text / language / workspaceRoot`。字段宽松是刻意的——各方言只用自己的那部分。
 */
export interface AstRuleContext {
  commands: any[]
  calls: any[]
  redirects: any[]
  heredocs: string[]
  dynamic: string[]
  modules: string[]
  pipelines: any[]
  sawWriteFile?: boolean
  hasError?: boolean
  secrets?: boolean
  text: string
  language: string
  workspaceRoot?: string
  [key: string]: any
}
