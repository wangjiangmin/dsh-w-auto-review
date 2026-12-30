/**
 * src/rules/delete-only.ts —— 回收站链路的判定与出口文案
 *
 * trash 开启时永久删除一律拒绝并给出可复制的 `wjm_delete` 调用（B1~B4）；cd 目标解析不出来时宁可不给命令，也不猜一个可能指错目录的目标（F3）。工作区外的删除目标交给 AI 审查（v0.9.38），不再由规则层硬拒。路径口径按 shell 方言选平台：pwsh/powershell → win32，其余 → posix。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import os from "node:os"
import path from "node:path"
import { analyzeDelete, isAbsoluteTarget, resolveTarget } from "../trash/index.js"
import { flavorOf, normalizePath, withinAnyRoot, workspaceRootsFor } from "./paths.js"
import { stripHeredocBodies } from "./shell-lex.js"

export function trashOnOf(options) {
  return options?.trash?.enabled === true && options.trash.platform !== undefined
}

/** `~` / `~/x` / `~\x` 按平台展开成绝对路径；无可用家目录时返回 undefined（= 不猜）。 */

export function expandHomeTarget(target, platform) {
  const text = String(target ?? '')
  if (!(text === '~' || text.startsWith('~/') || text.startsWith('~\\'))) return text
  let home
  try {
    home = os.homedir()
  } catch {
    return undefined
  }
  if (typeof home !== 'string' || home.trim() === '') return undefined
  const win = platform === 'win32'
  const homePath = win ? home.replace(/\//gu, '\\') : home.replace(/\\/gu, '/')
  const absolute = win ? /^(?:[A-Za-z]:\\|\\\\)/u.test(homePath) : homePath.startsWith('/')
  if (!absolute) return undefined
  const rest = text.length <= 1 ? '' : text.slice(2).replace(/^[\\/]+/u, '')
  if (rest === '') return homePath
  const separator = win ? '\\' : '/'
  return `${homePath.replace(/[\\/]+$/u, '')}${separator}${win ? rest.replace(/\//gu, '\\') : rest.replace(/\\/gu, '/')}`
}

/** 目标平台的绝对路径形态；相对路径返回 undefined。 */

export function absolutePlatformOf(target) {
  const text = String(target ?? '')
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(text)) return 'win32'
  if (text.startsWith('/')) return 'posix'
  return undefined
}

/** 按目标平台统一分隔符（win32 全反斜杠、posix 全斜杠），不改目标语义。 */

export function normalizeTargetSeparators(target, platform) {
  return platform === 'win32' ? String(target).replace(/\//gu, '\\') : String(target).replace(/\\/gu, '/')
}

/** 归一化后是否等于盘符根 / 文件系统根 / 家目录本身：这类目标不给可复制命令（B2）。 */

export function isRootOrHomeTarget(target, platform) {
  const text = normalizeTargetSeparators(target, platform).replace(/[\\/]+$/u, '')
  if (platform === 'win32') {
    if (/^[A-Za-z]:$/u.test(text) || text === '' || /^\\\\[^\\]+$/u.test(text)) return true
  } else if (text === '') {
    return true
  }
  const home = expandHomeTarget('~', platform)
  if (home === undefined) return false
  return text === normalizeTargetSeparators(home, platform).replace(/[\\/]+$/u, '')
}

/** 相对目标采用的路径口径：目标自身绝对形态 > 会话/shell 目录形态 > 回收站脚本平台（B3）。 */

export function hintPathPlatform(toolName, trash, root) {
  const rootPlatform = absolutePlatformOf(root)
  if (rootPlatform !== undefined) return rootPlatform
  if (toolName === 'pwsh' || toolName === 'powershell') return 'win32'
  if (toolName === 'ops_bash' || toolName === 'bash' || toolName === 'wsl_terminal') {
    return shellDeletePlatformOf(toolName)
  }
  return trash?.platform === 'win32' ? 'win32' : 'posix'
}

/**
 * 生成「改用的 wjm_delete 工具调用」提示（B1~B4）。返回 `{ ok:true, hint, note }` 或
 * `{ ok:false, note }`：后者表示宁可不给调用，也不猜一个可能指错目录的目标。
 */
export function trashCommandHint(options, targets, toolName) {
  const trash = options?.trash ?? {}
  const trashPlatform = trash.platform === 'win32' ? 'win32' : 'posix'
  const root = deleteBaseCwdOf(options)
  const fallbackPlatform = hintPathPlatform(toolName, trash, root)
  const list = (Array.isArray(targets) ? targets : []).slice(0, 20)
  const resolved = []
  for (const raw of list) {
    const expanded = expandHomeTarget(raw, fallbackPlatform)
    if (expanded === undefined) {
      return { ok: false, note: '无法确定家目录，请把删除目标改成绝对路径后重试' }
    }
    const platform = absolutePlatformOf(expanded) ?? fallbackPlatform
    const absolute = isAbsoluteTarget(expanded, platform) ? expanded : resolveTarget(expanded, root, platform)
    const normalized = normalizeTargetSeparators(absolute, platform)
    if (isRootOrHomeTarget(normalized, platform)) {
      return { ok: false, note: '目标为根目录或家目录本身，请细化到具体子目录后再调用 wjm_delete' }
    }
    resolved.push({ platform, target: normalized })
  }
  const platforms = new Set(resolved.map((entry) => entry.platform))
  if (platforms.size > 1) {
    return { ok: false, note: '目标同时含 Windows 与 POSIX 路径，请拆分或统一成同一种绝对路径后重试' }
  }
  const targetPlatform = resolved.length === 0 ? trashPlatform : resolved[0].platform
  if (targetPlatform !== trashPlatform) {
    return { ok: false, note: `删除目标是 ${targetPlatform} 路径，但本机 wjm_delete 只处理 ${trashPlatform} 路径：请调整路径后重试` }
  }
  const paths = resolved.map((entry) => entry.target)
  return {
    ok: true,
    hint: `wjm_delete({ "paths": ${JSON.stringify(paths)} })`,
    note: options?.trash?.hint ?? 'wjm_delete 由插件直接移入系统回收站，可恢复且不依赖外置脚本。',
  }
}

/** 删除被拒的统一文案：说清「为什么拒」+「改用 wjm_delete 工具」。 */

export function trashDenyReason(options, targets, toolName, detail) {
  const hint = trashCommandHint(options, targets, toolName)
  const note = options?.trash?.hint ?? 'wjm_delete 由插件直接移入系统回收站，可恢复且不依赖外置脚本。'
  const head = /[。：:!！?？]$/u.test(detail.trimEnd()) ? detail.trimEnd() : `${detail.trimEnd()}。`
  const tail = '（如确需永久删除，必须由用户明确要求并手动执行；本插件不会自动放行）'
  if (!hint.ok) return `${head}\n（本次未生成 wjm_delete 调用：${hint.note}）\n${tail}`
  return `${head}\n改用 wjm_delete 工具：\n${hint.hint}\n${hint.note ?? note}\n${tail}`
}
/** shell 工具里删除目标的路径口径（决定用哪套 shell 词法解析）。 */

export function shellDeletePlatformOf(name) {
  return name === 'pwsh' || name === 'powershell' ? 'win32' : 'posix'
}

/** 回收站命令解析相对路径用的基准目录：会话 cwd，缺省回落到工作区根。 */

export function deleteBaseCwdOf(options) {
  if (typeof options?.cwd === 'string' && options.cwd.trim() !== '') return options.cwd
  return typeof options?.workspaceRoot === 'string' ? options.workspaceRoot : ''
}

/**
 * 未改写删除的「cd 目标」解析（F3）：能按段确定时返回删除发生时的有效 cwd，否则返回 undefined。
 *
 * 只解析顶层的 `cd <path> && …` / `cd <path>; …`；变量、通配、`~`、引号内或子 shell 里的 cd
 * 一律不猜——猜错会把可复制命令指向另一个目录（例如把 `cd tmp-verify && rm -rf .run` 解析到仓库根）。
 * @param {string} command
 * @param {'win32'|'posix'} platform
 * @param {string} baseCwd
 * @returns {string|undefined}
 */
export function deleteCwdOf(command, platform, baseCwd) {
  const text = String(command ?? '')
  if (text.trim() === '') return baseCwd
  /** @type {string[]} */
  const segments = []
  let current = ''
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue }
    if ((ch === '&' && text[i + 1] === '&') || (ch === '|' && text[i + 1] === '|')) {
      segments.push(current)
      current = ''
      i += 1
      continue
    }
    if (ch === ';' || ch === '|') {
      segments.push(current)
      current = ''
      continue
    }
    if (ch === '`' || ch === '(' || ch === ')') {
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  segments.push(current)
  let cwd = baseCwd
  let sawCd = false
  for (const raw of segments) {
    const segment = raw.trim()
    const match = /^(?:cd|chdir|pushd|Set-Location|sl)\s+([\s\S]+)$/iu.exec(segment)
    if (match === null) continue
    sawCd = true
    const arg = match[1].trim().replace(/^["']|["']$/gu, '')
    if (arg === '' || arg.startsWith('~') || /[$%`*?[\]{}~]/u.test(arg)) return undefined
    cwd = isAbsoluteTarget(arg, platform) ? arg : resolveTarget(arg, cwd, platform)
  }
  // 文本里出现 cd 却没被按段解析（在引号/子 shell 里）→ 不猜。
  if (!sawCd && /(?:^|[\s;&|])cd\s/iu.test(text)) return undefined
  return cwd
}

/**
 * 工作区外的删除目标（不按 trustedPaths 过滤）：排除根目录/家目录本身；
 * 目标经 `~` 展开、相对路径按 cwd 解析并词法归一化；不在工作区与白名单内即返回（最多 8 条）。
 * 这些目标交给 AI 审查决定，而不是由规则层硬拒。
 * @param {any} options
 * @param {'win32'|'posix'} platform
 * @param {string[]} targets
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function outsideDeleteTargetsOf(options, platform, targets, cwd) {
  const workspaceRoot = options?.workspaceRoot
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') return []
  const flavor = flavorOf(workspaceRoot)
  const roots = workspaceRootsFor(workspaceRoot, options?.extraWorkspaceRoots, flavor)
  if (roots.length === 0) return []
  const baseCwd = typeof cwd === 'string' && cwd.trim() !== '' ? cwd : deleteBaseCwdOf(options)
  /** @type {string[]} */
  const out = []
  for (const raw of Array.isArray(targets) ? targets : []) {
    const expanded = expandHomeTarget(raw, platform)
    if (expanded === undefined) continue
    const targetPlatform = absolutePlatformOf(expanded) ?? platform
    if (isRootOrHomeTarget(expanded, targetPlatform)) continue
    const absolute = resolveTarget(expanded, baseCwd, targetPlatform)
    const normalized = normalizePath(normalizeTargetSeparators(absolute, targetPlatform), flavor)
    if (normalized === undefined) continue
    if (withinAnyRoot(roots, flavor, normalized)) continue
    if (!out.includes(normalized)) out.push(normalized)
    if (out.length >= 8) break
  }
  return out
}

/**
 * 未改写删除的 deny 文案（F1/F3）：
 * - 能确定 cd 目标（或目标本身都是绝对路径）→ 给出可复制的回收站命令；
 * - 不能确定 → 不生成可能指错目录的命令，改为要求把删除目标改成绝对路径重试。
 * @param {any} options
 * @param {string} name
 * @param {string} command
 * @param {string} detail 前置理由（builtin 命中说明 / 回收站规则说明）
 */
export function unrecycledDeleteDetail(options, name, command, detail) {
  const platform = shellDeletePlatformOf(name)
  // v0.7.2 FIX-B2：只按「可执行面」分析删除——heredoc 正文是数据，不是要删的路径。
  const executable = stripHeredocBodies(command)
  const del = analyzeDelete(executable, platform)
  if (!del.deleteLike) return { del, reason: detail }
  const baseCwd = deleteBaseCwdOf(options)
  let cwd = deleteCwdOf(executable, platform, baseCwd)
  if (cwd === undefined && del.targets.every((target) => isAbsoluteTarget(target, platform))) cwd = baseCwd
  if (cwd === undefined) {
    return {
      del,
      reason: `${detail}\n（无法确定 cd 之后的目标目录，本次未生成可复制命令：请把删除目标改成绝对路径后重试）`,
    }
  }
  return { del, reason: trashDenyReason({ ...options, cwd }, del.targets, name, detail) }
}
