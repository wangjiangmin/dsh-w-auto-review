/**
 * src/ast/rules/javascript.ts —— JavaScript 方言的 AST 规则数组（5 条）
 *
 * TypeScript 复用同一组对象：rules/index.ts 里按旧逻辑把 id 前缀换成 `ast.ts.` 后追加，条数不翻倍到别的方言。
 */

import { CALLEE_FILE, CALLEE_PROC, destructiveShell } from '../readonly.js'
import { SENSITIVE_WRITE, isRootLike } from './predicates.js'

export const JAVASCRIPT_RULES = [
  // ——————————————————— JavaScript / TypeScript ———————————————————
  {
    id: 'ast.js.delete-root',
    language: 'javascript',
    decision: 'deny',
    test: ({ calls }) => calls.some((c) => CALLEE_FILE.test(c.name) && c.args.some((a) => isRootLike(a))),
    message: '删除根目录/家目录',
  },
  {
    id: 'ast.js.child-process',
    language: 'javascript',
    decision: 'review',
    test: ({ calls }) => calls.some((c) => CALLEE_PROC.test(c.name)),
    message: 'JS 启动子进程',
  },
  {
    id: 'ast.js.child-process-dangerous',
    language: 'javascript',
    decision: 'deny',
    test: ({ calls }) => calls.some((c) => CALLEE_PROC.test(c.name) && destructiveShell(c.text)),
    message: 'JS 执行破坏性 shell 命令',
  },
  {
    id: 'ast.js.eval',
    language: 'javascript',
    decision: 'review',
    test: ({ calls }) => calls.some((c) => /^(eval|Function)$/.test(c.name)),
    message: '动态执行 JS 代码（eval/Function）',
  },
  {
    id: 'ast.js.write-sensitive',
    language: 'javascript',
    decision: 'review',
    test: ({ calls }) => calls.some((c) => /(?:^|\.)(writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream)$/.test(c.name) && c.args.some((a) => SENSITIVE_WRITE.test(a))),
    message: '写入凭据/系统路径',
  },
]
