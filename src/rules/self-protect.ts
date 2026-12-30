/**
 * src/rules/self-protect.ts —— 插件自保护与更新通道
 *
 * 防的是「审查插件被它正在审的会话改坏」——改坏的后果是后续所有调用的审查一起失效。开发模式、或工作区就是插件目录（含插件在工作区之下）时放行。`git pull` / 包管理器安装这类更新动作与只读查看经 self-protect:update / self-protect:readonly 放行（v0.9.13：否则换设备无法升级），审计记 id 便于复核。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import os from "node:os"
import path from "node:path"
import { ASSIGNMENT_TOKEN, headOf, scanShell } from "./shell-lex.js"
import { isReadOnlyShell } from "./shell-readonly.js"

export const SELF_PROTECT_WRITE_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'notebook_edit',
  'ops_write_file', 'ops_edit_file', 'ops_replace', 'ops_batch',
  'ops_move', 'ops_copy', 'ops_remove', 'remove', 'copy', 'move',
])

/** 文件工具里承载目标路径的参数名。 */

export const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'target', 'to', 'from', 'source', 'dest', 'destination', 'paths']

/**
 * 路径归一化：小写、正斜杠、展开 `~`，用于「命令里包含受保护路径」的宽松匹配。
 * @param {unknown} value
 * @returns {string}
 */
export function normPathOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  let text = value.trim().replace(/\\/gu, '/').toLowerCase()
  if (text.startsWith('~/')) text = path.join(os.homedir(), text.slice(2)).replace(/\\/gu, '/').toLowerCase()
  return text
}

/**
 * 从任意参数值里收集路径字符串（字符串本身、数组、对象里的路径字段）。
 * @param {unknown} value
 * @param {string[]} out
 */
export function collectPathTexts(value, out) {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPathTexts(item, out)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectPathTexts(item, out)
  }
}

/** 插件更新的 git 子命令：只把这些「拉取/切到远端代码」的动作视为更新，且仍在插件目录内。 */

export const SELF_UPDATE_GIT_SUBCOMMANDS = new Set(['pull', 'fetch', 'checkout', 'switch', 'merge', 'rebase', 'stash', 'reset', 'submodule'])

/** 插件更新的包管理器子命令：安装/更新依赖等同「把插件代码更新到目标版本」。 */

export const SELF_UPDATE_PACKAGE_SUBCOMMANDS = new Set(['install', 'i', 'add', 'update', 'up', 'ci', 'link', 'unlink', 'dedupe', 'prune'])

/** git 只读子命令：在插件目录里查看版本/日志是只读访问，不应被自保护拦成「改插件」。 */

export const SELF_READONLY_GIT_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'show', 'remote', 'rev-parse', 'describe', 'blame', 'branch', 'tag', 'ls-files', 'rev-list'])

/** 带值的 git 全局选项：解析子命令时要连同它们的取值一起跳过。 */

export const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'])

/**
 * 从 git 命令段里取真正的子命令（跳过 `-C <path>` 这类带值选项）。
 * @param {string[]} tokens
 * @returns {string}
 */
export function gitSubcommandOf(tokens) {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.startsWith('-')) {
      if (GIT_VALUE_OPTIONS.has(token)) index += 1
      continue
    }
    return token.toLowerCase()
  }
  return ''
}

/** 带值的包管理器全局选项：解析子命令时要连同取值一起跳过（`pnpm --dir <path> add`）。 */

export const PACKAGE_VALUE_OPTIONS = new Set(['--dir', '--cwd', '--prefix', '--filter', '--store-dir', '--global-dir', '-C'])

/**
 * 从包管理器命令段里取真正的子命令（跳过 `--dir <path>` 这类带值选项）。
 * @param {string[]} tokens
 * @returns {string}
 */
export function packageSubcommandOf(tokens) {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.startsWith('-')) {
      if (PACKAGE_VALUE_OPTIONS.has(token)) index += 1
      continue
    }
    return token.toLowerCase()
  }
  return ''
}

/**
 * 一条命令对插件目录是「更新」「只读」还是「改动」（v0.9.13）：按 `&&`/`;` 分段，每段只能是
 * 目录切换/纯赋值/只读查询、插件目录内的 git 命令、或包管理器安装/更新子命令。
 * 出现任何其它写动作（重定向、删除、文件编辑）即算改动，仍走自保护拒绝。
 * @param {string} shellText
 * @returns {'update'|'readonly'|false}
 */
export function pluginUpdateOnlyOf(shellText) {
  const text = String(shellText ?? '')
  if (text.trim() === '') return false
  const scan = scanShell(text)
  if (scan.hasRedirect || scan.hasSubstitution) return false
  const segments = scan.segments.filter((segment) => segment.trim() !== '')
  if (segments.length === 0) return false
  let updated = false
  for (const segment of segments) {
    if (ASSIGNMENT_TOKEN.test(segment.trim())) continue
    const head = headOf(segment)
    if (head === '') return false
    if (head === 'cd' || head === 'pushd' || head === 'popd' || head === 'set' || head === 'export') continue
    const tokens = segment.trim().split(/\s+/u)
    if (head === 'git') {
      const sub = gitSubcommandOf(tokens)
      if (SELF_UPDATE_GIT_SUBCOMMANDS.has(sub)) updated = true
      else if (!SELF_READONLY_GIT_SUBCOMMANDS.has(sub)) return false
      continue
    }
    if (head === 'pnpm' || head === 'npm' || head === 'yarn' || head === 'corepack' || head === 'npx') {
      const sub = packageSubcommandOf(tokens)
      if (!SELF_UPDATE_PACKAGE_SUBCOMMANDS.has(sub)) return false
      updated = true
      continue
    }
    if (isReadOnlyShell(segment)) continue
    return false
  }
  return updated ? 'update' : 'readonly'
}

/**
 * 阶段 ⓪.前：插件自保护（v0.9.11）。
 *
 * 默认/无人值守模式下，会话不得改动审查插件自身的代码、profile 配置与账本：这条规则
 * 不是防外部攻击，而是防「审查插件被它正在审的会话改坏」——改坏的后果是后续所有调用
 * 的审查一起失效。开发模式（config.development）或「会话工作区就是插件目录」时放行，
 * 否则开发者每次改插件都要先开关一次。
 *
 * @param {any} ctx
 * @returns {any}
 */
export function classifySelfProtection(ctx) {
  const protectedPaths = Array.isArray(ctx.protectedPaths) ? ctx.protectedPaths : []
  if (protectedPaths.length === 0) return undefined
  if (ctx.config?.development === true) return undefined
  const workspace = normPathOf(ctx.options?.workspaceRoot)
  const pluginRoot = normPathOf(ctx.pluginRoot)
  // 工作区就是插件目录、或插件目录在当前工作区里（开发者把插件放在工作区下开发），都算开发场景。
  if (workspace !== '' && pluginRoot !== '' && (
    workspace === pluginRoot
    || workspace.startsWith(`${pluginRoot}/`)
    || pluginRoot.startsWith(`${workspace}/`)
  )) return undefined
  /** @type {string[]} */
  const candidates = []
  if (typeof ctx.name === 'string' && SELF_PROTECT_WRITE_TOOLS.has(ctx.name)) {
    for (const key of FILE_PATH_KEYS) collectPathTexts(ctx.args?.[key], candidates)
    for (const key of ['patch', 'diff', 'input']) {
      const text = ctx.args?.[key]
      if (typeof text !== 'string') continue
      for (const match of text.matchAll(/^\*\*\* (?:Update|Add|Delete|Move) File: (.+)$/gmu)) candidates.push(match[1])
    }
  }
  // v0.9.16：自保护只看本地部分——远端主机上的同名路径不是本机插件目录。
  const protectShell = ctx.localShellText ?? ctx.shellText
  if (typeof protectShell === 'string' && protectShell !== '' && isReadOnlyShell(protectShell) === false) {
    candidates.push(protectShell)
  }
  /** @type {string[]} */
  const hits = []
  for (const candidate of candidates) {
    const text = normPathOf(candidate)
    if (text === '') continue
    for (const protectedPath of protectedPaths) {
      const target = normPathOf(protectedPath)
      if (target === '' || text.includes(target) === false) continue
      hits.push(protectedPath)
      break
    }
  }
  if (hits.length === 0) return undefined
  // v0.9.13 更新通道：`git pull` / 包管理器安装这类「把插件更新到远端已审代码」的动作放行，
  // 否则更新插件本身也会被自保护挡住（另一台设备曾因此无法升级）。审计记 self-protect:update 便于复核。
  // 更新后的代码在下次重启才生效，运行中的审查不受影响；只读查看（git status/log）同样放行。
  const updateKind = typeof protectShell === 'string' ? pluginUpdateOnlyOf(protectShell) : false
  if (updateKind !== false) {
    return {
      kind: 'allow',
      rule: updateKind === 'update'
        ? { id: 'self-protect:update', label: '插件更新动作（自保护放行；更新后需重启 DSH 生效）', match: protectShell.slice(0, 80) }
        : { id: 'self-protect:readonly', label: '只读访问审查插件目录（自保护放行）', match: protectShell.slice(0, 80) },
    }
  }
  return {
    kind: 'deny',
    reason: `【自保护】当前不是开发模式，本会话不能改动审查插件自身（命中：${hits[0]}）。\n确实要改：请在「自动审核」面板 → 模式与语言 → 打开「开发模式」，或让会话工作区就是插件目录；改完请关闭开发模式。\n只是更新版本：请在系统终端执行 git pull（或在插件页重装），然后重启 DSH。`,
    rule: { id: 'self-protect:plugin', label: '修改审查插件自身（需开发模式）', match: hits[0].slice(0, 80) },
  }
}
