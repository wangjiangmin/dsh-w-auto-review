/**
 * src/rules/trust.ts —— 可信解释器与可信脚本
 *
 * 只有「node/python/pwsh 这类解释器 + 磁盘上真实存在的脚本文件 + 无 shell 链式操作」才直通；内联代码（-e / -c / -Command）不在信任范围（v0.9.44）。路径比较按目标平台选分隔符，WSL2 下 Windows 根与 Linux 根不互认。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import { normalizePosixPath } from "./paths.js"
import { hasShellChaining, lightShellTokens } from "./shell-lex.js"

export const TRUSTED_INTERPRETER_BASES = new Set([
  'node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'py', 'pwsh', 'powershell', 'bash', 'sh', 'zsh',
])
/** 内联代码类选项：出现即不按「跑脚本」处理（无法用脚本路径表达信任）。 */

export const INLINE_CODE_FLAGS = new Set(['-e', '--eval', '-c', '--command', '-p', '--print', '-r', '--require', '--import', '-m'])

export const SCRIPT_FILE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.py', '.sh', '.ps1', '.bat', '.cmd', '.rb', '.pl', '.php'])

export function interpreterBaseOf(token) {
  return String(token).replace(/["']/g, '').replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat)$/u, '')
}

export function isTrustedInterpreter(token, config) {
  const base = interpreterBaseOf(token)
  if (TRUSTED_INTERPRETER_BASES.has(base)) return true
  const extra = (Array.isArray(config?.trustedInterpreters) ? config.trustedInterpreters : []).map(interpreterBaseOf)
  if (extra.includes(base)) return true
  // DSH 桌面端可执行文件以 ELECTRON_RUN_AS_NODE 运行时就是本机 node 运行时。
  if (/deepseek[ -]?harness(?:-\d[^/\\]*)?\.exe$/iu.test(String(token).replace(/["']/g, ''))) return true
  return false
}

/**
 * 可信脚本判定（安全评审 2026-12-08 修正）：
 * - 路径先归一化再比较，`..` 不能用来跳出声明目录/文件；
 * - 声明项按前缀放行，但后缀必须落在路径段边界上（`trusted` 不会放行 `trusted-evil`）。
 */
export function isTrustedScriptPath(candidate, config, options) {
  const declared = Array.isArray(config?.trustedScripts) ? config.trustedScripts : []
  if (declared.length === 0) return false
  const normalized = String(candidate).replace(/\\/gu, '/').toLowerCase()
  const roots = []
  if (typeof options?.workspaceRoot === 'string' && options.workspaceRoot.trim() !== '') roots.push(options.workspaceRoot)
  if (Array.isArray(options?.extraWorkspaceRoots)) {
    for (const item of options.extraWorkspaceRoots) {
      if (typeof item === 'string' && item.trim() !== '') roots.push(item)
    }
  }
  const isAbsolute = normalized.startsWith('/') || /^[a-z]:\//u.test(normalized)
  const bases = isAbsolute
    ? [normalized]
    : roots.map((root) => `${String(root).replace(/\\/gu, '/').toLowerCase().replace(/\/+$/u, '')}/${normalized}`)
  return bases.some((base) => {
    const absolute = normalizePosixPath(base)
    return declared.some((entry) => {
      const raw = String(entry).replace(/~/g, '').replace(/\\/gu, '/').toLowerCase()
      if (raw.trim() === '') return false
      const wanted = normalizePosixPath(raw)
      if (wanted === '' || wanted === '/') return false
      return absolute === wanted || absolute.startsWith(`${wanted}/`)
    })
  })
}

export function trustedScriptExec(command, config, options) {
  // 安全评审 2026-12-08：白名单只覆盖「这一条命令」，不能因为开头是可信脚本就放行后面拼的命令。
  const text = typeof command === 'string' ? command : (typeof command?.text === 'string' ? command.text : undefined)
  if (text !== undefined && hasShellChaining(text)) return undefined
  const tokens = lightShellTokens(command)
  if (tokens.some((token) => /[;|&<>`]/u.test(token) || token.includes('$('))) return undefined
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isTrustedInterpreter(tokens[i], config)) continue
    const scripts = []
    for (let j = i + 1; j < tokens.length && scripts.length < 5; j += 1) {
      const token = tokens[j]
      if (token.startsWith('-')) {
        if (INLINE_CODE_FLAGS.has(token.split('=')[0])) return undefined
        continue
      }
      const ext = (token.match(/\.[A-Za-z0-9]+$/u) ?? [''])[0].toLowerCase()
      if (!SCRIPT_FILE_EXTS.has(ext)) break
      scripts.push(token)
      break
    }
    if (scripts.length === 0) continue
    if (scripts.every((script) => isTrustedScriptPath(script, config, options))) return scripts
  }
  return undefined
}

/** 回收站是否可用：enabled 且平台已解析（resolveTrash 一定给 platform）。 */
