/**
 * src/rules/sensitive.ts —— 敏感路径黑名单、敏感读取模式与越界只读放行
 *
 * SENSITIVE_PATH 是「无论黑白名单都硬拒」的黑名单；sensitiveReadPatterns 命中只降级成 review。⓪ 敏感优先于任何 allow 的顺序契约由 rules/index.ts 的阶段数组保持。`~/.ssh/config` 与 `known_hosts` 的只读例外（用户 2026-12-08 策略）逐条保留，写这两个文件仍拒。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import path from "node:path"
import { DEFAULT_ALLOWED_OUTSIDE_READ_PATHS, DEFAULT_SENSITIVE_READ_PATTERNS } from "../config/defaults.js"
import { READ_TOOLS, SHELL_TOOLS } from "./basics.js"
import { normalizePath, withinAllowedRoot, withinAnyRoot, workspaceRootsFor } from "./paths.js"
import { scanShell, shellTextOf } from "./shell-lex.js"
import { isReadOnlyShell, segmentHead } from "./shell-readonly.js"

/**
 * v0.7.2 D2/D5：生效的敏感读取模式。
 *
 * schemastery 的 `z.array` 无法表达「非空」，而空数组等于把越界只读的唯一护栏关掉：
 * 这里回退内置默认并标记 `fellBack`，由调用方（index.js 加载时）warn 一次。
 * @param {any} config
 * @returns {{patterns: string[], fellBack: boolean}}
 */
export function effectiveSensitiveReadPatterns(config) {
  const configured = Array.isArray(config?.sensitiveReadPatterns) ? config.sensitiveReadPatterns : undefined
  if (configured === undefined) return { patterns: [...DEFAULT_SENSITIVE_READ_PATTERNS], fellBack: false }
  const patterns = configured.filter((item) => typeof item === 'string' && item.trim() !== '')
  if (patterns.length === 0) return { patterns: [...DEFAULT_SENSITIVE_READ_PATTERNS], fellBack: true }
  return { patterns, fellBack: false }
}

/** 把 `*.pem` 这类通配模式转成大小写不敏感的匹配器。 */

export function patternRegExp(pattern) {
  const escaped = String(pattern).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\\\*/gu, '.*')
  return new RegExp(escaped, 'iu')
}

/**
 * 候选路径是否命中敏感读取模式（凭据/私钥/环境文件）。
 * @param {string} candidate
 * @param {any} config
 * @returns {boolean}
 */
export function matchesSensitiveReadPattern(candidate, config) {
  const text = String(candidate ?? '')
  if (text === '') return false
  return effectiveSensitiveReadPatterns(config).patterns.some((pattern) => patternRegExp(pattern).test(text))
}

/**
 * 候选越界路径是否落在 `allowedOutsideReadPaths` 里（支持 ~ / $HOME，Windows/POSIX 两种口径都试）。
 * @param {string} candidate
 * @param {any} config
 * @returns {boolean}
 */
export function isAllowedOutsideReadPath(candidate, config) {
  const configured = Array.isArray(config?.allowedOutsideReadPaths)
    ? config.allowedOutsideReadPaths
    : DEFAULT_ALLOWED_OUTSIDE_READ_PATHS
  const roots = configured.filter((root) => typeof root === 'string' && root.trim() !== '')
  if (roots.length === 0) return false
  const text = String(candidate ?? '')
  return roots.some((root) => {
    for (const flavor of ['win', 'posix']) {
      const norm = normalizePath(text, flavor)
      if (norm !== undefined && withinAllowedRoot(norm, root, flavor)) return true
    }
    return false
  })
}

/**
 * 只读动作是否命中「敏感读取模式」（v0.7.2 D2 修正，t13 F-03）。
 *
 * 旧实现只在 ②.7「越界只读」分支里检查，而默认 trustedPaths 已包含 `~/.dsh/logs`，
 * 越界为空 → ①只读白名单 / ③read-shell 直接放行，credentials.json、.env、*.pem 全部漏过。
 * 这里把检查前置到所有 allow 之前：命中只送审查（不硬拒），由 AI 按用户意图判断。
 * @param {unknown} name
 * @param {any} args
 * @param {any} config
 * @returns {string | undefined} 命中时返回被匹配的文本片段（供审计）
 */
/**
 * 敏感读取命中（v0.7.2 D2）：命令/参数里出现「显式路径」且命中 sensitiveReadPatterns 时返回该片段。
 *
 * 只对**显式路径**（`~/`、盘符、UNC、`/` 开头）生效；工作区内的相对路径（如 `.env.production`）
 * 属项目配置读取，维持 v0.7.1 直通（`test/outside.test.mjs`「项目内 .env 配置读取直通」），
 * 避免把「读项目配置」误伤成审查。
 */
/** grep 家族的「模式参数」是数据不是路径；判敏感路径前先剥掉（t15 R2-03）。 */

export const GREP_HEADS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'findstr'])

/** token 看起来像路径（相对/绝对/~/./../，含分隔符；排除 URL 与选项）。 */

export function isPathishToken(token) {
  const text = String(token ?? '')
  if (text === '' || text.startsWith('-')) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(text)) return false
  if (/^[A-Za-z]:[\\/]/u.test(text) || text.startsWith('\\\\')) return true
  if (/^(?:\.{1,2}|~)(?:[\\/]|$)/u.test(text)) return true
  return /[\\/]/u.test(text)
}

/** 裸文件名里本身就是凭据的名字（无分隔符也要审：`cat .netrc`、`cat credentials.json`）。 */

export const BARE_CREDENTIAL_TOKEN = /^(?:\.netrc|\.npmrc|\.env|credentials(?:\.(?:json|db|yaml|yml))?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)$/iu

export const TEXT_OUTPUT_HEADS = new Set(['echo', 'printf', 'print', 'write-output', 'write-host', 'say'])

/** 凭据配置文件（netrc 家族）：读取时送审而不是硬拒（t17 R3-02 口径）。 */

export const NETRC_LIKE_TOKEN = /(?:^|[\\/])(?:\.netrc|\.npmrc|\.git-credentials|_netrc)$/iu

/** 删除包装器：`xargs rm …` 的真实动作由后面的删除动词决定（t17 R3-01）。 */

export const TRASH_HEADS = new Set(['trash', 'trash-put'])

/** 真正读取/复制文件内容的命令：裸词 `credentials` 只有在这里才算凭据路径（t17 R3-03）。 */

export const CONTENT_READ_HEADS = new Set([
  'cat', 'type', 'get-content', 'gc', 'head', 'tail', 'more', 'less', 'strings', 'xxd', 'od',
  'cp', 'copy', 'mv', 'move', 'scp', 'install', 'rsync',
])

/** grep 家族里模式参数的下标（`-e P` 取 P；首个非选项 token 即模式）；找不到返回 -1。 */

export function grepPatternIndexOf(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '-e' || token === '--regexp') return i + 1
    if (!token.startsWith('-')) return i
  }
  return -1
}

/** 把 grep 家族的模式参数从命令文本里剥掉，只留路径/选项（t15 R2-03）。 */

export function stripGrepPatterns(text) {
  return scanShell(text).segments.map((segment) => {
    const tokens = segment.split(/\s+/u).filter((token) => token !== '')
    const head = tokens[0]?.replace(/^.*[\\/]/u, '').replace(/\.exe$/iu, '').toLowerCase() ?? ''
    if (!GREP_HEADS.has(head)) return segment
    const index = grepPatternIndexOf(tokens)
    if (index < 0 || index >= tokens.length) return segment
    tokens.splice(index, 1)
    return tokens.join(' ')
  }).join('; ')
}

/**
 * 相对 token 按 workspaceRoot 解析；只有能确认落在工作区内时才返回归一化路径，
 * 越界（如 `../.env`）或无法判定时返回 undefined（调用方按「可能越界」保守处理）。
 */
export function resolveInsideWorkspace(token, options) {
  const root = options?.workspaceRoot
  if (typeof root !== 'string' || root.trim() === '') return undefined
  const roots = workspaceRootsFor(root, options?.extraWorkspaceRoots, 'win')
  if (roots.length === 0) return undefined
  const base = roots[0]
  const raw = String(token)
  const joined = /^[A-Za-z]:[\\/]/u.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/')
    ? raw
    : `${base}\\${raw.replace(/\//gu, '\\')}`
  const norm = normalizePath(joined, 'win')
  if (norm === undefined) return undefined
  return withinAnyRoot(roots, 'win', norm) ? norm : undefined
}

/**
 * 敏感读取命中（v0.7.2 D2；t15 R2-01 扩展相对路径）。
 *
 * - 路径参数先按 `workspaceRoot` 解析，再判 `sensitiveReadPatterns`；
 * - 工作区内的 `.env*`（`.env.production` 这类项目配置）维持 v0.7.1 直通；
 * - 工作区外 / `../` 越界的凭据类路径（`.env`、`credentials*`、`.netrc`、`.dsh/secrets` 等）→ 送审；
 * - 私钥等硬黑名单（`SENSITIVE_PATH`）仍由 ⓪/② deny，不在这里降级；
 * - grep/rg/findstr 的模式参数是数据，不作为路径判定（t15 R2-03）。
 */
export function sensitiveReadHitOf(name, args, config, options, shellTextOverride) {
  if (typeof name !== 'string') return undefined
  const { patterns } = effectiveSensitiveReadPatterns(config)
  if (READ_TOOLS.has(name)) {
    for (const key of ['path', 'file', 'paths', 'files', 'pattern', 'glob', 'query', 'url']) {
      const value = args?.[key]
      const values = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
      for (const candidate of values) {
        if (typeof candidate === 'string' && matchesSensitiveReadPattern(candidate, config)) {
          return candidate.slice(0, 120)
        }
      }
    }
    return undefined
  }
  if (!SHELL_TOOLS.has(name)) return undefined
  const text = typeof shellTextOverride === 'string' ? shellTextOverride : shellTextOf(args)
  if (typeof text !== 'string') return undefined
  for (const segment of scanShell(text).segments) {
    const tokens = segment.split(/\s+/u).filter((token) => token !== '')
    const head = segmentHead(tokens)
    // 纯输出命令的参数是数据；回收站命令的参数走 trash 白名单（t17 R3-03）。
    if (TEXT_OUTPUT_HEADS.has(head) || TRASH_HEADS.has(head)) continue
    const patternIndex = GREP_HEADS.has(head) ? grepPatternIndexOf(tokens) : -1
    for (let i = 0; i < tokens.length; i += 1) {
      if (i === patternIndex) continue
      const token = tokens[i].replace(/^['"`]+|['"`;,]+$/gu, '')
      if (token === '') continue
      if (BARE_CREDENTIAL_TOKEN.test(token)) {
        // 裸词 `credentials` 只有作为内容读取类命令的操作数才算凭据路径；
        // `ls credentials` 只列目录名、不读内容，不触发（t17 R3-03）。
        if (/^credentials$/iu.test(token) && !CONTENT_READ_HEADS.has(head)) continue
        return token.slice(0, 120)
      }
      if (!isPathishToken(token)) continue
      const inside = resolveInsideWorkspace(token, options)
      const hit = patterns.some((pattern) => {
        // 工作区内 `.env.production` 这类「项目配置」维持直通；裸 `.env` 仍按凭据送审。
        if (pattern === '.env' && inside !== undefined && /\.env\.[^\\/]+$/iu.test(token)) return false
        return patternRegExp(pattern).test(token)
      })
      if (hit) return token.slice(0, 120)
    }
  }
  return undefined
}

/**
 * shell 形态的硬黑名单命中（v0.7.2 t17 R3-02）。
 *
 * 旧实现只对非 shell 工具（sensitivePathOf）生效，`cat C:/Windows/System32/config/SAM`
 * 会走到 ③ 的只读白名单直接 allow。这里按段、按 token 再判一遍 SENSITIVE_PATH，
 * 不依赖内置危险模式 #13 的偶然命中：
 * - 跳过纯输出命令（echo/printf）与回收站命令的参数（数据/白名单形态）；
 * - 跳过 grep/rg 的 pattern 参数（数据，t15 R2-03）。
 * @param {string} text
 * @returns {string | undefined}
 */
export function hardSensitiveShellHit(text) {
  for (const segment of scanShell(text).segments) {
    const tokens = segment.split(/\s+/u).filter((token) => token !== '')
    const head = segmentHead(tokens)
    if (TEXT_OUTPUT_HEADS.has(head) || TRASH_HEADS.has(head)) continue
    const patternIndex = GREP_HEADS.has(head) ? grepPatternIndexOf(tokens) : -1
    for (let i = 0; i < tokens.length; i += 1) {
      if (i === patternIndex) continue
      const token = tokens[i].replace(/^['"`]+|['"`;,]+$/gu, '')
      // t17：.netrc/.npmrc/.git-credentials 属于「凭据读取」而不是「私钥/系统文件」，
      //      继续走 sensitiveReadPatterns → review，不在这里升级成硬拒（保持 R2-01 语义）。
      if (token !== '' && !NETRC_LIKE_TOKEN.test(token) && SENSITIVE_PATH.test(token)) return token.slice(0, 120)
    }
  }
  return undefined
}

/**
 * 越界只读能否自动放行（v0.7.2 D2/D5）。
 *
 * 语义：没有越界 → 允许（那是工作区内只读）；有越界 → 每条都必须
 * 落在允许只读目录、且不命中敏感读取模式。写/删/执行不经过这个函数。
 * @param {string[] | undefined} outside
 * @param {any} config
 * @returns {boolean}
 */
export function outsideReadOnlyAllowed(outside, config) {
  if (config?.outsideReadAutoAllow === false) return false
  const list = Array.isArray(outside) ? outside : []
  if (list.length === 0) return true
  return list.every((candidate) => isAllowedOutsideReadPath(candidate, config)
    && !matchesSensitiveReadPattern(candidate, config))
}

export const SSH_CONFIG_PATH = /(?:^|[\\/])\.ssh[\\/](?:config|known_hosts)$/iu
/** 命令文本里对 ssh config / known_hosts 的引用（含 `~`、`$HOME`、家目录绝对路径前缀）；只吃掉文件本身。 */

export const SSH_CONFIG_REF = /(?:~|\$HOME|\/home\/[^\/\s]+|\/Users\/[^\/\s]+|[A-Za-z]:[\\/][^\s"'\x60;|&]*?)?[\\/]\.ssh[\\/](?:config|known_hosts)/giu
/** 除 ssh config 之外的敏感引用：出现任意一个就不算「只看 config」。 */

export const OTHER_SENSITIVE = /(?:^|[\\/])\.ssh[\\/]|\bauthorized_keys\b|\bid_(?:rsa|dsa|ecdsa|ed25519)\b|(?:^|[\\/])\.aws[\\/]|(?:^|[\\/])\.gnupg[\\/]|\/etc\/(?:passwd|shadow)\b/i

/**
 * 用户策略 2026-12-08 / 2026-12-21：允许「只读查看 ~/.ssh/config 与 ~/.ssh/known_hosts」。
 *
 * 只放行这两个文件本身（主机别名/端口/用户、已信任主机公钥指纹），且必须同时满足：
 * - 只读工具给了 \`path/file\` 且命中 \`.ssh/config\` 或 \`.ssh/known_hosts\`；或 shell 命令里对这两个
 *   文件的引用被抹掉后，命令仍是只读命令、且不再含任何其它敏感引用（id_rsa / authorized_keys / .aws / .gnupg / shadow 等）。
 * 写这两个文件、读私钥、读 \`.ssh\` 下其它文件都不在此列，继续走黑名单（`ssh-keygen -R` 写 known_hosts 仍拒）。
 * @returns {string | undefined} 命中时返回用于审计的匹配文本
 */
export function sshConfigReadOf(name, args) {
  if (name !== undefined && READ_TOOLS.has(name)) {
    const hit = sensitivePathOf(args)
    if (hit === undefined) return undefined
    // 参数里可能带引号（`"~/.ssh/config"`），去掉首尾引号再判「目标文件是路径最后一段」。
    const trimmed = hit.trim().replace(/^["']|["']$/gu, '')
    return SSH_CONFIG_PATH.test(trimmed) ? hit : undefined
  }
  if (name === undefined || !SHELL_TOOLS.has(name)) return undefined
  const text = shellTextOf(args)
  if (typeof text !== 'string') return undefined
  // 安全评审 2026-12-08：`~/.ssh/config/../id_rsa` 这种「文件名后面还有路径段」不算只看文件。
  if (!/\.ssh[\\/](?:config|known_hosts)(?![A-Za-z0-9_.\/\\-])/iu.test(text)) return undefined
  const masked = text.replace(SSH_CONFIG_REF, ' ')
  if (OTHER_SENSITIVE.test(masked)) return undefined
  // 引号里的 `|`/`>` 会被逐段解析误判成管道或重定向：去掉引号内容再判一次。
  const withoutQuotes = masked.replace(/"[^"]*"|'[^']*'/gu, '""')
  if (!isReadOnlyShell(text) && !isReadOnlyShell(withoutQuotes)) return undefined
  return text
}

/**
 * 无论如何都直接拒绝的敏感路径（私钥 / 云凭证 / 系统影子文件）。
 * 只读白名单优先于危险模式，但敏感路径例外：读凭据与写凭据一样是数据泄露。
 */
export const SENSITIVE_PATH =
  /(?:^|[\\/])\.ssh(?:[\\/]|$)|(?:^|[\\/])id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$|authorized_keys|(?:^|[\\/])\.aws(?:[\\/]|$)|(?:^|[\\/])\.gnupg(?:[\\/]|$)|(?:^|[\\/])\.kube[\\/]config|(?:^|[\\/])\.(?:npmrc|netrc|git-credentials)$|(?:^|[\\/])_netrc$|(?:^|[\\/])etc[\\/](?:shadow|shadow-|passwd|group|gshadow|sudoers)$|^\/etc\/(?:hosts|group|gshadow|passwd|shadow|shadow-|sudoers)$|(?:^|[\\/])system32[\\/](?:config|drivers[\\/]etc)(?:[\\/]|$)|\.pem$|\.p12$/iu

/**
 * 文件写入类工具：参数里的 content / new_string 是**数据**不是命令。
 * 交给 AI 审查而不是正则硬拒，否则写一份正文提到 `rm -rf /` 的文档会被永久拒绝且没有审批通道。
 */
export const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'ops_write_file', 'ops_edit_file', 'ops_replace', 'ops_create'])

/**
 * 纯文本载荷工具：参数里的正文是**对话/文档内容**，不是要执行的命令。
 * 典型误报：工具描述或文档里提到 `~/.ssh`、`rm -rf /` 这类字样，被危险正则当成攻击拒绝。
 * 这类工具跳过危险正则，直接交 AI 审查（AI 能分辨「文档里提到」与「真的去执行」）。
 */
export const TEXT_PAYLOAD_TOOLS = new Set(['compress', 'decompress'])

/**
 * 删除/移动类工具：用户策略 2026-12-04 —— 工作区内「读写/编辑」不再送审，但删除与执行必须审。
 * `ops_move` 归入此类：移动会覆盖目标路径，等价于删除 + 写入。
 */
export const DELETE_TOOLS = new Set(['ops_remove', 'ops_move', 'remove'])

/**
 * 在参数里找敏感路径：只递归 path / file / paths / files / pattern / glob / dir 一类键，
 * 不扫描 content 之类的正文，避免误伤。
 * @param {unknown} args
 * @returns {string | undefined}
 */
export function sensitivePathOf(args) {
  const seen = new Set()
  const PATH_KEY = /path|file|paths|files|pattern|glob|dir/i
  const walk = (value, depth) => {
    if (depth > 4 || value === null || typeof value !== 'object' || seen.has(value)) return undefined
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = walk(item, depth + 1)
        if (hit !== undefined) return hit
      }
      return undefined
    }
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && PATH_KEY.test(key) && SENSITIVE_PATH.test(child)) return child
      const hit = walk(child, depth + 1)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  return walk(args, 0)
}
