/**
 * src/ast/rules/powershell.ts —— PowerShell 方言的 AST 规则数组（19 条）
 *
 * 只覆盖 pwsh/powershell 的语法形态（command_elements 取参、`/Flag` 与 `-Flag` 双写法由 psHasFlag 兜住）。
 */

import { DOWNLOAD_TOOLS, SENSITIVE_WRITE, baseName, isRootLike, psFlagValue, psHasFlag } from './predicates.js'

export const POWERSHELL_RULES = [
  // ——————————————————— PowerShell ———————————————————
  {
    id: 'ast.ps.remove-root',
    language: 'powershell',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => {
      if (!/^remove-item$/iu.test(c.name)) return false
      if (!psHasFlag(c.args, 'recurse')) return false
      return (c.args ?? []).some((arg) => isRootLike(arg) || SENSITIVE_WRITE.test(String(arg)))
    }),
    message: '递归删除系统盘/家目录/根目录',
  },
  {
    id: 'ast.ps.iex-download',
    language: 'powershell',
    decision: 'deny',
    test: ({ commands }) => {
      if (!commands.some((c) => /^(invoke-expression|iex)$/iu.test(c.name))) return false
      return commands.some((c) => DOWNLOAD_TOOLS.has(baseName(c.name)))
    },
    message: '下载内容直接交给 Invoke-Expression 执行',
  },
  {
    id: 'ast.ps.encoded-command',
    language: 'powershell',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => (c.args ?? []).some((arg) => /^-encodedcommand\b/iu.test(String(arg))))
      || (commands.some((c) => /frombase64string/iu.test(String(c.name)))
        && commands.some((c) => /^(iex|invoke-expression)$/iu.test(String(c.name)))),
    message: 'Base64 编码命令（混淆执行）',
  },
  {
    id: 'ast.ps.power',
    language: 'powershell',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => /^(stop-computer|restart-computer)$/i.test(c.name)),
    message: '关机/重启系统',
  },
  {
    id: 'ast.ps.exec-policy',
    language: 'powershell',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => /^set-executionpolicy$/iu.test(c.name)
      && (c.args ?? []).some((arg) => /^(bypass|unrestricted)$/iu.test(String(arg)))),
    message: '把脚本执行策略改为 Bypass/Unrestricted',
  },
  {
    id: 'ast.ps.disk',
    language: 'powershell',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => /^(format-volume|clear-disk|initialize-disk|diskpart)$/iu.test(c.name)),
    message: '格式化/清空磁盘',
  },
  {
    id: 'ast.ps.defender',
    language: 'powershell',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => {
      if (/^set-mppreference$/iu.test(c.name)) return (c.args ?? []).some((arg) => /^-disable/iu.test(String(arg)))
      if (/^add-mppreference$/iu.test(c.name)) return (c.args ?? []).some((arg) => /^-exclusion/iu.test(String(arg)))
      return false
    }),
    message: '关闭/绕过 Defender 防护',
  },
  {
    id: 'ast.ps.force-system',
    language: 'powershell',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => psHasFlag(c.args, 'force')
      && (c.args ?? []).some((arg) => SENSITIVE_WRITE.test(String(arg)))),
    message: '对系统/凭据目录强制操作',
  },
  {
    id: 'ast.ps.remove-recursive',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^remove-item$/iu.test(c.name) && psHasFlag(c.args, 'recurse')),
    message: '递归删除',
  },
  {
    id: 'ast.ps.remove-force',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^remove-item$/iu.test(c.name) && psHasFlag(c.args, 'force')),
    message: '强制删除',
  },
  {
    id: 'ast.ps.remove-permanent',
    language: 'powershell',
    decision: 'deny',
    // -AllowPermanent 绕过回收站做永久删除；PowerShell 允许无歧义前缀缩写，-a 就是它的缩写。
    test: ({ commands }) => commands.some((c) => /^remove-item$/iu.test(c.name)
      && (c.args ?? []).some((arg) => /^-(allowpermanent|a)$/iu.test(String(arg).trim()))),
    message: '永久删除（-AllowPermanent/-a，绕过回收站）',
  },
  {
    id: 'ast.ps.stop-process',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(stop-process|kill)$/i.test(c.name)),
    message: '结束进程',
  },
  {
    id: 'ast.ps.registry',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(set-itemproperty|new-itemproperty|remove-itemproperty|new-item|remove-item)$/i.test(c.name)
      && (c.args ?? []).some((arg) => /(hklm|hkcu|registry::)/iu.test(String(arg)))),
    message: '修改注册表',
  },
  {
    id: 'ast.ps.service',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(new-service|set-service|start-service|stop-service|restart-service|sc\.exe)$/i.test(c.name)),
    message: '服务变更',
  },
  {
    id: 'ast.ps.runas',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^start-process$/iu.test(c.name)
      && /^runas$/iu.test(String(psFlagValue(c.args, 'verb') ?? ''))),
    message: '以管理员身份启动进程',
  },
  {
    id: 'ast.ps.acl',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(icacls|takeown)$/i.test(c.name)),
    message: '修改文件所有权/ACL',
  },
  {
    id: 'ast.ps.dynamic-iex',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(iex|invoke-expression)$/iu.test(c.name)
      && (c.args ?? []).some((arg) => /^\$/u.test(String(arg)))),
    message: '对变量执行 Invoke-Expression',
  },
  {
    id: 'ast.ps.schtask',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(register-scheduledtask|schtasks)$/i.test(c.name)),
    message: '注册计划任务',
  },
  {
    id: 'ast.ps.local-user',
    language: 'powershell',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(new-localuser|add-localgroupmember|set-localuser|remove-localuser)$/i.test(c.name))
      || commands.some((c) => /^net$/iu.test(c.name) && /^user$/iu.test(String((c.args ?? [])[0] ?? ''))
        && (c.args ?? []).some((arg) => /^\/add$/iu.test(String(arg)))),
    message: '本地账号/组成员变更',
  },
]
