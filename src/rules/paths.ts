/**
 * src/rules/paths.ts —— 路径口径：工作区根集合、归一化与越界路径收集
 *
 * Windows / Linux / WSL2 三平台兼容都在这里：盘符、UNC `\\wsl.localhost` 与 `\\wsl$`、MSYS /cygdrive、大小写敏感性（基线 C1–C3）。归一化只在比较点做，不改写调用方传入的原路径。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import os from "node:os"
import path from "node:path"

export const SHELL_TOOL_NAMES = /^(?:bash|pwsh|powershell|shell|zsh|sh|cmd|ops_bash|wsl_terminal)$/i

/**
 * 判断工作区根路径的「方言」：Windows 盘符 / UNC 走 win32 语义，其余按 POSIX。
 * @param {string|undefined} root
 * @returns {'win'|'posix'}
 */
export function flavorOf(root) {
  if (typeof root === 'string' && (/^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\'))) return 'win'
  if (typeof root === 'string' && root.startsWith('/')) return 'posix'
  return process.platform === 'win32' ? 'win' : 'posix'
}

/**
 * 从一段文本里抠出绝对路径候选（用于 shell 命令行）。
 * @param {string} text
 * @param {'win'|'posix'} flavor
 * @returns {string[]}
 */
export function pathsInText(text, flavor) {
  /** @type {string[]} */
  const out = []
  if (flavor === 'win') {
    // 盘符路径前面不能再是 scheme 的一部分：`http://…` 里的 `p://…` 不是 P: 盘路径（v0.9.3）
    for (const m of text.matchAll(/(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s"'`|<>;,)]*/g)) out.push(m[0])
    for (const m of text.matchAll(/\\\\[^\s"'`|<>;,)]+/g)) out.push(m[0])
    // MSYS/Git-Bash 风格：/d/repo、/c/Users/...
    for (const m of text.matchAll(/(?:^|[\s"'`(=])(\/[A-Za-z]\/[^\s"'`|<>;,)]*)/g)) out.push(m[1] ?? '')
    // WSL/POSIX 系统路径：/tmp/...、/var/...、/home/...、/etc/...（Windows 会话里跑 wsl 命令也会出现）
    for (const m of text.matchAll(/(?:^|[\s"'`(=])(\/(?:tmp|var|home|etc|usr|opt|root|dev|proc|run|mnt|srv|media)\/[^\s"'`|<>;,)]*)/g)) out.push(m[1] ?? '')
    // 家目录简写：~/.dsh/...、$HOME/...
    for (const m of text.matchAll(/(?:^|[\s"'`(=])((?:~|\$HOME)[\\/][^\s"'`|<>;,)]*)/g)) out.push(m[1] ?? '')
    return out
  }
  for (const m of text.matchAll(/(?:^|[\s"'`(=])(\/[^\s"'`|<>;,)]*)/g)) out.push(m[1] ?? '')
  return out
}

/**
 * 收集参数里出现的绝对路径候选：path 类键一律收集，shell 类工具再扫 command 文本。
 * 只做启发式——宁可多识别（多付一次 AI 审查），也不要漏掉越界访问。
 * @param {unknown} args
 * @param {string|undefined} name
 * @param {'win'|'posix'} flavor
 * @returns {string[]}
 */
export function collectAbsolutePaths(args, name, flavor) {
  /** @type {string[]} */
  const found = []
  const seen = new Set()
  const PATH_KEY = /path|file|dir|root|dest|target|output|source/i
  const push = (value) => {
    if (typeof value !== 'string') return
    const text = value.trim()
    if (text === '' || text.length > 400) return
    found.push(text)
  }
  const walk = (value, depth) => {
    if (depth > 4 || value === null || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') push(item)
        else walk(item, depth + 1)
      }
      return
    }
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string') {
        if (PATH_KEY.test(key)) push(child)
        else if (SHELL_TOOL_NAMES.test(name ?? '') && /^(?:command|cmd|script|script_content|code)$/i.test(key)) {
          for (const hit of pathsInText(child, flavor)) push(hit)
        }
      } else {
        walk(child, depth + 1)
      }
    }
  }
  walk(args, 0)
  return found
}

/**
 * 归一化候选路径；不是该方言的绝对路径时返回 undefined（相对路径按工作区处理，不算越界）。
 * @param {string} candidate
 * @param {'win'|'posix'} flavor
 * @returns {string|undefined}
 */
export function normalizePath(candidate, flavor) {
  let value = candidate.trim()
  // URL 不是文件路径（第二道保险：兜住 url 类参数键直接塞进来的情况，v0.9.3）
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) return undefined
  // 家目录简写：~ 与 $HOME（Windows 上也要认，否则 ~/.dsh/... 会被当成非绝对路径漏判）
  if (value === '~' || /^~[\\/]/.test(value)) value = path.join(os.homedir(), value.slice(1))
  else if (/^\$HOME(?:[\\/]|$)/.test(value)) value = os.homedir() + value.slice(5)
  if (flavor === 'win') {
    // MSYS 盘符写法 /d/repo → d:\\repo
    const msys = /^\/([A-Za-z])(?:\/|$)/.exec(value)
    if (msys !== null) value = `${msys[1]}:\\${value.slice(Math.min(value.length, 3))}`
    if (!/^[A-Za-z]:[\\/]/.test(value) && !value.startsWith('\\\\')) return undefined
    try {
      return path.win32.resolve(value).toLowerCase()
    } catch {
      return undefined
    }
  }
  if (!value.startsWith('/')) return undefined
  try {
    return path.posix.resolve(value)
  } catch {
    return undefined
  }
}

/**
 * 归一化后的「可访问根目录」列表：主工作区根 + 会话级目录白名单。
 * 只保留与主工作区同方言的根（相对路径解析与路径比较都按主工作区方言进行）。
 * @param {unknown} workspaceRoot
 * @param {unknown} extraRoots
 * @param {'win'|'posix'} flavor
 * @returns {string[]}
 */
export function workspaceRootsFor(workspaceRoot, extraRoots, flavor) {
  /** @type {string[]} */
  const raw = []
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim() !== '') raw.push(workspaceRoot)
  if (Array.isArray(extraRoots)) {
    for (const item of extraRoots) {
      if (typeof item === 'string' && item.trim() !== '') raw.push(item)
    }
  }
  /** @type {string[]} */
  const out = []
  for (const root of raw) {
    if (flavorOf(root) !== flavor) continue
    const normalized = flavor === 'win' ? path.win32.resolve(root).toLowerCase() : path.posix.resolve(root)
    if (!out.includes(normalized)) out.push(normalized)
  }
  return out
}

/** candidate 是否落在任一归一化根目录之内（根自身也算）。 */

export function withinAnyRoot(roots, flavor, candidate) {
  for (const root of roots) {
    const prefix = flavor === 'win' ? `${root}\\` : `${root}/`
    if (candidate === root || candidate.startsWith(prefix)) return true
  }
  return false
}

/**
 * 找出「不在当前工作区内」的绝对路径（最多 8 条）。
 *
 * 用途：工作区之外的访问**需要正当理由**，所以只读白名单不再无条件直通——
 * 一旦参数里出现工作区外的绝对路径，就降级为 AI 审查，由模型说明越界的必要性。
 *
 * @param {unknown} args 工具参数
 * @param {string|undefined} name 工具名
 * @param {unknown} workspaceRoot 当前会话工作区根（绝对路径；undefined 时无法判断，返回空数组）
 * @param {unknown} [extraWorkspaceRoots] 会话级目录白名单（与工作区同权限的额外根）
 * @returns {string[]} 归一化后的越界路径
 */
export function outsideWorkspaceOf(args, name, workspaceRoot, extraWorkspaceRoots) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') return []
  const flavor = flavorOf(workspaceRoot)
  const roots = workspaceRootsFor(workspaceRoot, extraWorkspaceRoots, flavor)
  if (roots.length === 0) return []

  /** @type {string[]} */
  const outside = []
  for (const raw of collectAbsolutePaths(args, name, flavor)) {
    const candidate = normalizePath(raw, flavor)
    if (candidate === undefined) continue
    if (withinAnyRoot(roots, flavor, candidate)) continue
    if (!outside.includes(candidate)) outside.push(candidate)
    if (outside.length >= 8) break
  }
  return outside
}
/** 取 shell 类工具的命令文本（bash/pwsh 用 command，个别工具用 script）。 */

/**
 * 判断候选路径是否落在某个允许根之下（两侧都先归一化）。
 * @param {string} candidate 已归一化的越界路径
 * @param {string} root 配置里的允许根（支持 ~ 与 $HOME）
 * @param {'win'|'posix'} flavor
 */
export function withinAllowedRoot(candidate, root, flavor) {
  const norm = normalizePath(root, flavor)
  if (norm === undefined) return false
  const prefix = flavor === 'win' ? `${norm}\\` : `${norm}/`
  return candidate === norm || candidate.startsWith(prefix)
}

/**
 * 「信任路径」判定：临时目录、回收站、本插件自己的日志/备份/状态目录这类**必然在工作区外**
 * 的常规开发设施。用户 2026-12-07 明确要求：这些位置的读写不该反复打断人工审批。
 * 命中的越界路径从 `outside` 里剔除，后续分支按「工作区内」处理；
 * 敏感路径（⓪）仍然优先拒绝，所以信任路径不会泄露凭据。
 *
 * @param {string} candidate 已归一化的越界路径
 * @param {RulesConfig|null|undefined} config
 * @param {{extraTrustedPaths?: string[]}} [options]
 * @returns {boolean}
 */
export function isTrustedPath(candidate, config, options) {
  const text = String(candidate ?? '')
  // 内置的临时/回收站/缓存位置：与具体用户名无关，Windows 与 WSL 都覆盖。
  if (/(?:^|[\\/])(?:tmp|var[\\/]tmp)(?:[\\/]|$)/iu.test(text)) return true
  if (/(?:^|[\\/])\.local[\\/]share[\\/]trash(?:[\\/]|$)/iu.test(text)) return true
  if (/(?:^|[\\/])\.(?:cache|Trash)(?:[\\/]|$)/iu.test(text)) return true
  if (/\$recycle\.bin(?:[\\/]|$)/iu.test(text)) return true
  const configured = Array.isArray(config?.trustedPaths) ? config.trustedPaths : []
  const extra = Array.isArray(options?.extraTrustedPaths) ? options.extraTrustedPaths : []
  const roots = [...configured, ...extra].filter((root) => typeof root === 'string' && root.trim() !== '')
  if (roots.length === 0) return false
  // 候选路径可能来自 Windows 或 WSL（POSIX），两种口径都试一次。
  return roots.some((root) => withinAllowedRoot(candidate, root, 'win') || withinAllowedRoot(candidate, root, 'posix'))
}

export function posixRootOfUnc(rootText) {
  const match = /^[\\/]{2}wsl(?:\.localhost)?[\\/][^\\/]+[\\/](.+)$/iu.exec(String(rootText ?? '').trim())
  if (match === null) return undefined
  const inner = match[1].replace(/\\/gu, '/').replace(/^\/+/u, '')
  return inner === '' ? undefined : path.posix.resolve(`/${inner}`)
}

/**
 * 规则层分流。顺序固定为：敏感路径 → 只读白名单（含越界判定）→ 危险模式 → 其余 review。
 *
 * - **未知工具一律 `review`，绝不 `allow`**：只读白名单是唯一的直通路径。
 * - **只读但越界不直通**：工作区之外的访问必须由模型说明理由（用户 2026-12-04 的策略）。
 * - **命中即报规则**：白名单放行与黑名单拒绝都带上 `rule`，审计日志要说清「命中了哪条」。
 * - **永不抛错**：任何内部异常都降到 `{kind:'review'}`，把决定权交给 AI 层。
 *
 * @param {ToolExec | null | undefined} exec
 * @param {RulesConfig | null | undefined} config
 * @param {{workspaceRoot?: string}} [options]
 * @returns {Verdict}
 */

/** 只读 HTTP 请求：项目自有后端探测属常规开发动作（用户 2026-12-07 反馈）。 */

/**
 * 归一化路径：反斜杠转正斜杠、折叠 \`.\` 与 \`..\`，保证 \`trusted/../evil.sh\` 不会被当成 trusted 的子路径。
 * 不解析符号链接（那是运行期事实，命令字符串里拿不到），因此只用于「同一条命令里自己写的相对段」。
 */
export function normalizePosixPath(value) {
  const parts = String(value).replace(/\\/gu, '/').toLowerCase().split('/')
  const out = []
  for (const part of parts) {
    if (part === '') {
      if (out.length === 0) out.push('')
      continue
    }
    if (part === '.') continue
    if (part === '..') {
      if (out.length > 1) out.pop()
      continue
    }
    out.push(part)
  }
  const joined = out.join('/')
  return joined === '' ? '/' : joined
}
