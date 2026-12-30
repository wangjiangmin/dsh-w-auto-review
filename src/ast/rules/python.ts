/**
 * src/ast/rules/python.ts —— Python 方言的 AST 规则数组（5 条）
 *
 * python 只做危险识别，不给 allow（结构层 extractPython 已把写模式打开与凭据路径标出）。
 */

import { PY_WRITE_RE, destructiveShell } from '../readonly.js'
import { SENSITIVE_WRITE, isRootLike } from './predicates.js'

export const PYTHON_RULES = [
  // ——————————————————— Python ———————————————————
  {
    id: 'ast.python.delete-root',
    language: 'python',
    decision: 'deny',
    test: ({ calls }) => calls.some((c) => /^(os\.(remove|unlink|rmdir|removedirs)|shutil\.rmtree|pathlib\.Path\.unlink)$/.test(c.name) && c.args.some((a) => isRootLike(a))),
    message: '删除根目录/家目录',
  },
  {
    id: 'ast.python.shell-exec',
    language: 'python',
    decision: 'review',
    test: ({ calls }) => calls.some((c) => /^(os\.system|os\.popen|subprocess\.(run|call|Popen|check_output|check_call))$/.test(c.name)),
    message: 'Python 调用系统 shell',
  },
  {
    id: 'ast.python.shell-exec-dangerous',
    language: 'python',
    decision: 'deny',
    test: ({ calls }) => calls.some((c) => /^(os\.system|os\.popen|subprocess\.(run|call|Popen|check_output|check_call))$/.test(c.name) && destructiveShell(c.text)),
    message: 'Python 执行破坏性 shell 命令',
  },
  {
    id: 'ast.python.eval-exec',
    language: 'python',
    decision: 'review',
    test: ({ calls }) => calls.some((c) => /^(eval|exec|compile)$/.test(c.name)),
    message: '动态执行 Python 代码（eval/exec/compile）',
  },
  {
    id: 'ast.python.write-sensitive',
    language: 'python',
    decision: 'review',
    test: ({ calls }) => calls.some((c) => c.name === 'open' && c.args.some((a) => PY_WRITE_RE.test(a)) && c.args.some((a) => SENSITIVE_WRITE.test(a))),
    message: '写入凭据/系统路径',
  },
]
