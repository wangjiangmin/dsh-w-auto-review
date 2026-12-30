/**
 * src/trash/index.ts —— 删除命令的只读分析工具（迁移自旧 lib/trash.js，v0.9.35 起不再包含任何脚本安装或命令改写）。
 *
 * 删除动作统一由插件内化的 wjm_delete 工具完成（Windows 内联 PowerShell 调用 Shell API，
 * POSIX 直接写入 FreeDesktop 回收站），因此本模块只保留规则层需要的：
 * - 删除命令识别（analyzeDelete）：判断 shell 命令里是否有删除动词、目标是什么；
 * - 路径判定（pathInside / isAbsoluteTarget / resolveTarget）：确认工作区与提示路径；
 * - 回收站配置解析（resolveTrash）：只读 enabled / platform / 上限。
 *
 * 无顶层副作用，不读写文件、不依赖任何外置脚本。
 * 迁移说明：判定逻辑与中文文案逐字保留；旧文件里的 COMPOUND / CONTROL 两个常量
 * 在 v0.9.35 内化改造后已无任何引用（死代码），本文件不再搬运。
 */
import { isAbsolute, posix as posixPath, win32 as win32Path } from 'node:path'

/** resolveTrash 的返回形状：平台能力与上限。 */
export interface TrashResolution {
  enabled: boolean
  platform: 'win32' | 'posix'
  maxBytes: number
  maxEntries: number
  supported: boolean
  hint: string
}

/**
 * 解析回收站配置：只给平台能力与上限，不再有脚本路径。
 * @param options.config 会话有效配置（只读 config.trash）
 * @param options.platform 目标平台（默认 process.platform）
 */
export function resolveTrash({ config, platform = process.platform }: { config?: any; platform?: string } = {}): TrashResolution {
  const trash = config?.trash ?? {}
  const isWin = platform === 'win32'
  const maxBytes = Number.isFinite(trash.maxBytes) && trash.maxBytes > 0 ? Math.trunc(trash.maxBytes) : 1073741824
  const maxEntries = Number.isFinite(trash.maxEntries) && trash.maxEntries > 0 ? Math.trunc(trash.maxEntries) : 5000
  return {
    enabled: trash.enabled !== false,
    platform: isWin ? 'win32' : 'posix',
    maxBytes,
    maxEntries,
    supported: isWin || platform === 'linux' || platform === 'darwin',
    hint: isWin
      ? 'wjm_delete 会先探测 $Recycle.Bin 能否写入（沙箱下 SHFileOperation 会静默永久删除），再按 $I 索引核验落库。'
      : 'wjm_delete 按 FreeDesktop 回收站规范移动目标（macOS 移到 ~/.Trash）；无法移入时拒绝，绝不回退 rm。',
  }
}

/**
 * 轻量分词（引号感知，不做变量展开）。两种壳分开处理：
 * - `ps`（PowerShell）：单引号内 `''` 表示一个字面单引号；
 * - `posix`（bash/sh）：单引号内不能出现单引号，`'\''` 是 sh 的标准转义。
 * 返回 undefined 表示引号未闭合/无法确定，调用方必须放弃解析（绝不猜）。
 */
function splitTokens(text: string, flavor: 'ps' | 'posix' = 'posix'): string[] | undefined {
  const ps = flavor === 'ps'
  const tokens: string[] = []
  let current = ''
  let quote = ''
  let started = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (ps && quote === "'" && ch === "'" && text[i + 1] === "'") {
        current += "'"
        i += 1
        continue
      }
      if (ch === quote) { quote = ''; started = true; continue }
      if (quote === '"' && ch === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        current += text[i + 1]
        i += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue }
    if (!ps && ch === '\\' && text[i + 1] !== undefined) {
      current += text[i + 1]
      i += 1
      started = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (current !== '' || started) { tokens.push(current); current = ''; started = false }
      continue
    }
    current += ch
    started = true
  }
  if (quote !== '') return undefined
  if (current !== '' || started) tokens.push(current)
  return tokens
}

/**
 * 从工具参数里取出「删除目标」。
 */
export function trashPathsOf(args: Record<string, any> | null | undefined): string[] {
  const out: string[] = []
  if (args === null || typeof args !== 'object') return out
  for (const key of ['path', 'paths', 'file', 'files', 'target', 'targets']) {
    const value = args[key]
    if (typeof value === 'string' && value !== '') out.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item !== '') out.push(item)
      }
    }
  }
  return out
}

/**
 * 绝对路径是否在 root 内（相对路径按会话工作目录解析，视为在内）。
 * Windows 下按大小写不敏感比较。
 */
export function pathInside(root: string, target: string, platform: string = process.platform): boolean {
  if (typeof root !== 'string' || root.trim() === '') return false
  if (typeof target !== 'string' || target.trim() === '') return false
  if (!isAbsolute(target)) return true
  const isWin = platform === 'win32'
  const normalize = (value: string): string => {
    const replaced = isWin ? value.replace(/\//gu, '\\') : value
    const resolved = isWin ? win32Path.resolve(replaced) : posixPath.resolve(replaced)
    const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/u, '') : resolved
    return isWin ? trimmed.toLowerCase() : trimmed
  }
  const base = normalize(root)
  const probe = normalize(target)
  if (probe === base) return true
  if (base === '/') return probe.startsWith('/')
  const separator = isWin ? '\\' : '/'
  return probe.startsWith(`${base}${separator}`)
}

/**
 * 是否是本平台的绝对路径。
 */
export function isAbsoluteTarget(target: string, platform: string = process.platform): boolean {
  if (typeof target !== 'string' || target === '') return false
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/u.test(target) || target.startsWith('\\\\')
  return target.startsWith('/')
}

/**
 * 把相对目标解析到 root 下（用于提示路径，不参与改写判定）。
 */
export function resolveTarget(target: string, root: string, platform: string = process.platform): string {
  if (isAbsoluteTarget(target, platform)) return target
  const isWin = platform === 'win32'
  const separator = isWin ? '\\' : '/'
  const base = String(root ?? '').replace(/[\\/]+$/u, '')
  const rest = target.replace(/^[\\/]+/u, '')
  return `${base}${separator}${isWin ? rest.replace(/\//gu, '\\') : rest}`
}

/** 永久删除类命令头。 */
const DELETE_HEADS = new Set(['rm', 'unlink', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'ri', 'trash-put', 'trash', 'gio'])
/** 包装命令：跳过它们继续看真正的命令头。 */
const WRAPPER_HEADS = new Set(['sudo', 'doas', 'command', 'env', 'nohup', 'time', 'exec', 'nice'])
/** 解释器：展开 `-Command` / `-c` 里的内层命令继续判定。 */
const INTERPRETER_HEADS = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'ksh'])

function bareHead(token: string | undefined): string {
  return String(token ?? '').replace(/^.*[\\/]/u, '').replace(/\.(?:exe|cmd|bat)$/iu, '').toLowerCase()
}

/**
 * 按顶层分隔符切段（引号内不切）。`> <` 也算分隔：重定向目标不是命令，但要进扫描范围。
 * @param flavor 壳语法口径（ps=PowerShell / posix=sh 系）
 */
export function splitTopLevel(text: string, flavor: 'posix' | 'ps' = 'posix'): string[] {
  const ps = flavor === 'ps'
  const out: string[] = []
  let current = ''
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (ps && quote === "'" && ch === "'" && text[i + 1] === "'") { current += ch + text[i + 1]; i += 1; continue }
      if (ch === quote) { quote = ''; current += ch; continue }
      if (quote === '"' && ch === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        current += ch + text[i + 1]
        i += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    if (!ps && ch === '\\' && text[i + 1] !== undefined) { current += ch + text[i + 1]; i += 1; continue }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '>' || ch === '<' || ch === '\r' || ch === '\n') {
      if (current.trim() !== '') out.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim() !== '') out.push(current)
  return out
}

/** analyzeDelete 的返回形状。 */
export interface DeleteAnalysis {
  /** 命令里是否出现了删除动词（解析失败时也保守为 true）。 */
  deleteLike: boolean
  /** 词法提取出的删除目标。 */
  targets: string[]
  /** 是否至少有一个明确的目标（区别于「疑似删除但目标不明」）。 */
  explicit: boolean
}

/**
 * 判定「这条命令里有没有删除动作」以及删除目标（只做词法判定，不执行、不改写）。
 * @param platform 目标文件系统的路径口径（不是壳语法）
 */
export function analyzeDelete(command: string, platform: 'win32' | 'posix' = 'posix'): DeleteAnalysis {
  const flavor: 'posix' | 'ps' = platform === 'win32' ? 'ps' : 'posix'
  const targets: string[] = []
  let deleteLike = false
  let explicit = false
  const visit = (text: string, depth: number): void => {
    if (depth > 3) { deleteLike = true; return }
    for (const segment of splitTopLevel(text, flavor)) {
      const tokens = splitTokens(segment, flavor)
      if (tokens === undefined) { deleteLike = true; continue }
      let index = 0
      while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[index])) index += 1
      let head = bareHead(tokens[index])
      while (WRAPPER_HEADS.has(head) && index + 1 < tokens.length) {
        index += 1
        head = bareHead(tokens[index])
      }
      if (INTERPRETER_HEADS.has(head)) {
        const long = tokens.findIndex((token, i) => i > index && /^-(?:command|c)$/iu.test(token))
        const slash = tokens.findIndex((token, i) => i > index && /^\/[ck]$/iu.test(token))
        const from = long >= 0 ? long : slash
        if (from >= 0 && from + 1 < tokens.length) {
          const payload = tokens.slice(from + 1)
          if (long >= 0 && payload.length > 1) visit(payload.join(' '), depth + 1)
          else visit(payload[0], depth + 1)
        }
        continue
      }
      if (!DELETE_HEADS.has(head)) continue
      deleteLike = true
      let cursor = index + 1
      let wantsPath = false
      let seen = 0
      while (cursor < tokens.length) {
        const token = tokens[cursor]
        if (wantsPath) {
          for (const item of String(token).split(',')) {
            if (item !== '') { targets.push(item); seen += 1 }
          }
          wantsPath = false
          cursor += 1
          continue
        }
        if (/^-(?:path|literalpath)$/iu.test(token)) { wantsPath = true; cursor += 1; continue }
        if (token.startsWith('-')) { cursor += 1; continue }
        if (platform === 'win32' && /^\/[a-z]+$/iu.test(token)) { cursor += 1; continue }
        targets.push(token)
        seen += 1
        cursor += 1
      }
      if (seen > 0) explicit = true
    }
  }
  visit(String(command ?? ''), 0)
  return { deleteLike, targets, explicit }
}
