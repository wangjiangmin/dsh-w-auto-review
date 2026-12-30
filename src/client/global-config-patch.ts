// src/client/global-config-patch.ts —— profile 补丁的读、校验、行级手术与原子写
// （自旧 lib/client/global-config.js §校验/YAML/定位/写入 迁移，逐字符保持行为）
//
// 设计口径见 global-config-schema.ts 头注。这里只放「怎么改文本」，白名单在 schema，
// 面板装配在 global-config.ts。

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { PLUGIN_ID, READONLY, SPEC } from './global-config-schema.js'

/** 校验错误条目。 */
export interface ConfigValidationIssue {
  key: string
  code: string
  message: string
}

/** 补丁校验结果。 */
export interface ConfigPatchCheck {
  ok: boolean
  normalized: Record<string, unknown>
  errors: ConfigValidationIssue[]
}

/**
 * 默认备份目录（写前备份到这里，保留最近 10 份）。
 * `WJM_REVIEW_BACKUP_DIR` 可指向别处：受限沙箱里 `~/.dsh` 不可写时（以及把补丁
 * 纳入备份仓库时），备份目标要能离开家目录。
 */
export function defaultBackupDir(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.WJM_REVIEW_BACKUP_DIR === 'string' ? env.WJM_REVIEW_BACKUP_DIR.trim() : ''
  return override === '' ? path.join(home, '.dsh', 'backups', 'wjm-auto-review') : override
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 把扁平点号补丁展开成嵌套对象（`reviewer.provider` → `{reviewer:{provider}}`）。 */
export function expandPatch(patch: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch ?? {})) {
    const parts = String(key).split('.')
    let cursor = out as Record<string, unknown>
    for (let index = 0; index < parts.length - 1; index += 1) {
      const part = parts[index]
      if (!isPlainObject(cursor[part])) cursor[part] = {}
      cursor = cursor[part] as Record<string, unknown>
    }
    cursor[parts[parts.length - 1]] = value
  }
  return out
}

/**
 * 校验一份补丁（键名 + 类型 + 枚举/范围/正则）。非法值整单不通过，调用方不得落盘。
 */
export function validatePatch(patch: Record<string, unknown> | null | undefined): ConfigPatchCheck {
  const errors: ConfigValidationIssue[] = []
  const normalized: Record<string, unknown> = {}
  if (!isPlainObject(patch)) {
    return { ok: false, normalized, errors: [{ key: '', code: 'bad_body', message: 'patch 必须是 JSON 对象' }] }
  }
  const entries = Object.entries(patch)
  if (entries.length === 0) {
    return { ok: false, normalized, errors: [{ key: '', code: 'empty_patch', message: 'patch 为空：没有任何要写的键' }] }
  }
  if (entries.length > 30) {
    return { ok: false, normalized, errors: [{ key: '', code: 'too_many', message: 'patch 键太多（>30）' }] }
  }
  for (const [key, value] of entries) {
    const spec = SPEC[key]
    if (spec === undefined) {
      const readonly = READONLY.find((item) => item.key === key)
      errors.push({
        key,
        code: readonly === undefined ? 'unknown_key' : 'readonly_key',
        message: readonly === undefined ? `未知或不开放的配置键：${key}` : `${key} 是只读项（${readonly.reason === 'restart' ? '改动需重启' : '危险项不开放'}）`,
      })
      continue
    }
    if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') {
        errors.push({ key, code: 'bad_type', message: `${key} 必须是布尔值` })
        continue
      }
      normalized[key] = value
    } else if (spec.type === 'enum') {
      if (typeof value !== 'string' || !(spec.values as readonly string[]).includes(value)) {
        errors.push({ key, code: 'bad_enum', message: `${key} 只能是 ${spec.values!.join(' / ')} 之一` })
        continue
      }
      normalized[key] = value
    } else if (spec.type === 'int') {
      if (typeof value !== 'number' || Number.isInteger(value) === false) {
        errors.push({ key, code: 'bad_type', message: `${key} 必须是整数` })
        continue
      }
      if ((spec.min !== undefined && value < spec.min) || (spec.max !== undefined && value > spec.max)) {
        errors.push({ key, code: 'out_of_range', message: `${key} 必须在 ${spec.min}..${spec.max} 之间` })
        continue
      }
      normalized[key] = value
    } else if (spec.type === 'list') {
      const items = Array.isArray(value)
        ? value
        : typeof value === 'string'
          ? value.split(/\r?\n/u)
          : null
      if (items === null) {
        errors.push({ key, code: 'bad_type', message: `${key} 必须是字符串数组（或一行一条的文本）` })
        continue
      }
      if (items.some((item) => typeof item !== 'string')) {
        errors.push({ key, code: 'bad_type', message: `${key} 的每一项都必须是字符串` })
        continue
      }
      const cleaned = (items as string[]).map((item) => item.trim()).filter((item) => item !== '')
      if (cleaned.length > 200) {
        errors.push({ key, code: 'too_many', message: `${key} 条目太多（>200）` })
        continue
      }
      if (cleaned.some((item) => item.length > 300)) {
        errors.push({ key, code: 'too_long', message: `${key} 单条太长（>300）` })
        continue
      }
      normalized[key] = cleaned
    } else if (spec.type === 'string') {
      if (typeof value !== 'string') {
        errors.push({ key, code: 'bad_type', message: `${key} 必须是字符串` })
        continue
      }
      const trimmed = value.trim()
      if (trimmed === '' && spec.allowEmpty !== true) {
        errors.push({ key, code: 'bad_pattern', message: `${key} 不能为空` })
        continue
      }
      if (trimmed !== '' && spec.pattern !== undefined && new RegExp(spec.pattern, 'u').test(trimmed) === false) {
        errors.push({ key, code: 'bad_pattern', message: `${key} 只允许字母/数字/._:/-，长度 1..80` })
        continue
      }
      const limit = spec.maxLength ?? 120
      if (trimmed.length > limit) {
        errors.push({ key, code: 'too_long', message: `${key} 太长（>${limit}）` })
        continue
      }
      normalized[key] = trimmed
    } else if (spec.type === 'json') {
      // v0.9.20（用户 2026-12-22）：toolRules 这类「名字→枚举」映射。
      const allowed: readonly string[] = Array.isArray(spec.anyOf) ? spec.anyOf : ['allow', 'rules', 'ai']
      if (value === null || typeof value !== 'object' || Array.isArray(value) === true) {
        errors.push({ key, code: 'bad_type', message: `${key} 必须是对象（工具名 → ${allowed.join('/')}）` })
        continue
      }
      const out: Record<string, string> = {}
      let bad = false
      for (const [name, rule] of Object.entries(value)) {
        if (name === '' || name.length > 120) {
          errors.push({ key, code: 'too_long', message: `${key} 的工具名必须 1..120 字符` })
          bad = true
          break
        }
        if (typeof rule !== 'string' || allowed.includes(rule) === false) {
          errors.push({ key, code: 'bad_enum', message: `${key} 的「${name}」只能是 ${allowed.join(' / ')}` })
          bad = true
          break
        }
        out[name] = rule
      }
      if (bad) continue
      if (Object.keys(out).length > 500) {
        errors.push({ key, code: 'too_many', message: `${key} 规则太多（>500）` })
        continue
      }
      normalized[key] = out
    }
  }
  return { ok: errors.length === 0, normalized, errors }
}

/** 标量 → YAML 文本（只覆盖本插件白名单用到的类型）。 */
export function formatScalar(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => formatScalar(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  const text = String(value ?? '')
  if (text === '' || /^[A-Za-z_][A-Za-z0-9_.-]*$/u.test(text) === true) return text === '' ? "''" : text
  return `'${text.replace(/'/gu, "''")}'`
}

/** YAML 标量文本 → JS 值（只解本插件会用到的形态；解析不了就当字符串）。 */
export function parseScalar(raw: unknown): unknown {
  let text = String(raw ?? '').trim()
  if (text === '') return ''
  // 去掉行尾注释（引号外的 ` #`）
  if (text.startsWith("'") === false && text.startsWith('"') === false) {
    const hash = text.indexOf(' #')
    if (hash !== -1) text = text.slice(0, hash).trim()
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null' || text === '~') return null
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1).replace(/''/gu, "'")
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) return text.slice(1, -1)
  if (text.startsWith('[') && text.endsWith(']')) return splitFlowArray(text)
  if (/^-?\d+(?:\.\d+)?$/u.test(text) === true) return Number(text)
  return text
}

/**
 * 拆 YAML flow 序列（`[a, 'b, c']`）：逗号只在引号外才算分隔符。
 */
function splitFlowArray(text: string): string[] {
  const body = text.slice(1, -1)
  const items: string[] = []
  let cursor = ''
  let quote = ''
  for (const char of body) {
    if (quote !== '') {
      cursor += char
      if (char === quote) quote = ''
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      cursor += char
      continue
    }
    if (char === ',') {
      items.push(cursor)
      cursor = ''
      continue
    }
    cursor += char
  }
  if (cursor.trim() !== '') items.push(cursor)
  return items.map((item) => String(parseScalar(item))).filter((item) => item !== '')
}

const indentOf = (line: string): number => line.length - line.trimStart().length
const isBlankOrComment = (line: string): boolean => {
  const trimmed = line.trim()
  return trimmed === '' || trimmed.startsWith('#')
}
const KV = /^(\s*)([A-Za-z0-9_.$-]+)\s*:\s*(.*)$/u

/** 插件块定位结果（`end` 为开区间）。 */
export interface PluginBlock {
  start: number
  end: number
  indent: number
}

/**
 * 在补丁行里定位本插件的列表项（`- id: w-auto-review`）。
 */
export function locatePluginBlock(lines: string[], pluginId: string = PLUGIN_ID): PluginBlock | undefined {
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)-\s+id:\s*(.+?)\s*$/u.exec(lines[index])
    if (match === null) continue
    const value = parseScalar(match[2])
    if (String(value) !== pluginId) continue
    const baseIndent = match[1].length
    let end = lines.length
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor]
      if (isBlankOrComment(line)) continue
      if (indentOf(line) <= baseIndent && /^\s*-\s/u.test(line) === true) {
        end = cursor
        break
      }
    }
    return { start: index, end, indent: baseIndent }
  }
  return undefined
}

/** `config:` 节点定位结果。 */
export interface ConfigNode {
  line: number
  indent: number
  childIndent: number
  start: number
  end: number
  inline: boolean
}

/**
 * 定位 `config:` 节点及其子块。
 */
export function locateConfigNode(lines: string[], block: PluginBlock): ConfigNode | undefined {
  for (let index = block.start + 1; index < block.end; index += 1) {
    const match = KV.exec(lines[index])
    if (match === null || match[2] !== 'config') continue
    const indent = match[1].length
    const inline = match[3].trim()
    if (inline !== '' && inline.startsWith('#') === false) {
      return { line: index, indent, childIndent: indent + 2, start: index + 1, end: index + 1, inline: true }
    }
    let end = block.end
    let childIndent = indent + 2
    let seenChild = false
    for (let cursor = index + 1; cursor < block.end; cursor += 1) {
      const line = lines[cursor]
      if (isBlankOrComment(line)) continue
      const current = indentOf(line)
      if (current <= indent) {
        end = cursor
        break
      }
      if (seenChild === false) {
        childIndent = current
        seenChild = true
      }
    }
    return { line: index, indent, childIndent, start: index + 1, end, inline: false }
  }
  return undefined
}

/** 补丁文本的读取结果。 */
export interface PatchReadResult {
  found: boolean
  reason?: string
  values: Record<string, unknown>
  tree?: Record<string, unknown>
  block?: PluginBlock
  config?: ConfigNode
}

/**
 * 从补丁文本读出本插件当前的 config（扁平点号 → JS 值）。
 */
export function readConfigFromPatch(text: string, pluginId: string = PLUGIN_ID): PatchReadResult {
  const lines = String(text ?? '').split(/\r?\n/u)
  const block = locatePluginBlock(lines, pluginId)
  if (block === undefined) return { found: false, reason: `profile 补丁里找不到 - id: ${pluginId}`, values: {} }
  const node = locateConfigNode(lines, block)
  if (node === undefined) return { found: false, reason: `- id: ${pluginId} 这一项没有 config: 块`, values: {}, block }
  if (node.inline === true) return { found: false, reason: 'config: 写成行内 YAML，本工具不改行内形态', values: {}, block, config: node }
  const stack: Array<{ indent: number; key: string }> = []
  const values: Record<string, unknown> = {}
  const tree: Record<string, unknown> = {}
  for (let index = node.start; index < node.end; index += 1) {
    const line = lines[index]
    if (isBlankOrComment(line)) continue
    const match = KV.exec(line.replace(/^\s*-\s+/u, '  '))
    if (match === null) continue
    const indent = indentOf(line)
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop()
    const pathParts = [...stack.map((item) => item.key), match[2]]
    const raw = match[3].trim()
    // 行尾注释不是值：`reviewProfiles:   # 说明` 是映射开头，不是标量。
    if (raw === '' || raw.startsWith('#')) {
      stack.push({ indent, key: match[2] })
      continue
    }
    const value = parseScalar(raw)
    const dotted = pathParts.join('.')
    // `values` 用 config 根起的完整点号路径（与 SPEC、覆盖键同一坐标系）。
    values[dotted] = value
    let cursor = tree as Record<string, unknown>
    for (const part of pathParts.slice(0, -1)) {
      if (!isPlainObject(cursor[part])) cursor[part] = {}
      cursor = cursor[part] as Record<string, unknown>
    }
    cursor[pathParts[pathParts.length - 1]] = value
  }
  return { found: true, values, tree, block, config: node }
}

/** 找到映射块里某个键的行下标（同缩进）。 */
function findKeyLine(block: string[], indent: number, key: string): number {
  for (let index = 0; index < block.length; index += 1) {
    const line = block[index]
    if (isBlankOrComment(line)) continue
    const match = KV.exec(line)
    if (match === null) continue
    if (match[1].length === indent && match[2] === key) return index
  }
  return -1
}

/** 子块范围（开区间）：缩进大于父键缩进的连续行。 */
function childRange(block: string[], parentIndex: number, parentIndent: number): [number, number] {
  let end = block.length
  for (let cursor = parentIndex + 1; cursor < block.length; cursor += 1) {
    const line = block[cursor]
    if (isBlankOrComment(line)) continue
    if (indentOf(line) <= parentIndent) {
      end = cursor
      break
    }
  }
  return [parentIndex + 1, end]
}

/** 替换一行标量而保留行尾注释。 */
function replaceScalarLine(line: string, indent: number, key: string, value: unknown): string {
  const match = KV.exec(line)
  const raw = match?.[3] ?? ''
  const commentIndex = raw.startsWith("'") === false && raw.startsWith('"') === false ? raw.indexOf(' #') : -1
  const comment = commentIndex === -1 ? '' : raw.slice(commentIndex)
  return `${' '.repeat(indent)}${key}: ${formatScalar(value)}${comment}`
}

/**
 * 在映射块内设置一个点号路径（就地修改 block 数组）。
 */
export function setInBlock(block: string[], indent: number, parts: string[], value: unknown): void {
  const [head, ...rest] = parts
  const index = findKeyLine(block, indent, head)
  if (rest.length === 0) {
    if (index !== -1) {
      block[index] = replaceScalarLine(block[index], indent, head, value)
      return
    }
    block.push(`${' '.repeat(indent)}${head}: ${formatScalar(value)}`)
    return
  }
  if (index === -1) {
    block.push(`${' '.repeat(indent)}${head}:`)
    setInBlock(block, indent + 2, rest, value)
    return
  }
  const [start, end] = childRange(block, index, indent)
  const child = block.slice(start, end)
  let childIndent = indent + 2
  for (const line of child) {
    if (isBlankOrComment(line)) continue
    childIndent = indentOf(line)
    break
  }
  setInBlock(child, childIndent, rest, value)
  block.splice(start, end - start, ...child)
}

/** 文本补丁写入结果。 */
export interface PatchApplyResult {
  ok: boolean
  text: string
  changed: string[]
  reason?: string
}

/**
 * 把一份（已校验的）扁平补丁写进补丁文本，返回新文本。
 */
export function applyPatchToText(text: string, patch: Record<string, unknown>, { pluginId = PLUGIN_ID }: { pluginId?: string } = {}): PatchApplyResult {
  const lines = String(text ?? '').split(/\r?\n/u)
  const block = locatePluginBlock(lines, pluginId)
  if (block === undefined) return { ok: false, text, changed: [], reason: `profile 补丁里找不到 - id: ${pluginId}` }
  const node = locateConfigNode(lines, block)
  if (node === undefined) return { ok: false, text, changed: [], reason: `- id: ${pluginId} 这一项没有 config: 块` }
  if (node.inline === true) return { ok: false, text, changed: [], reason: 'config: 写成行内 YAML，本工具不改行内形态' }
  const configLines = lines.slice(node.start, node.end)
  // readConfigFromPatch 的 `values` 与补丁键同为 config 根起的完整点号路径，
  // 直接按同一坐标比较改动；换算坐标会漏报改动（值写进去却显示「未写入」）。
  const current = { ...(readConfigFromPatch(text, pluginId).values ?? {}) }
  const before = new Map(Object.keys(patch).map((key) => [key, current[key]]))
  for (const [key, value] of Object.entries(patch)) setInBlock(configLines, node.childIndent, key.split('.'), value)
  const changed = Object.keys(patch).filter((key) => before.get(key) !== patch[key])
  const next = [...lines.slice(0, node.start), ...configLines, ...lines.slice(node.end)]
  return { ok: true, text: next.join('\n'), changed }
}

/** profile 补丁定位结果。 */
export interface PatchLocateResult {
  file: string | undefined
  reason?: string
  candidates: string[]
}

/** profile 补丁定位选项。 */
export interface PatchLocateOptions {
  env?: NodeJS.ProcessEnv
  pluginRoot?: string
  home?: string
  exists?: (file: string) => boolean
  readFile?: (file: string) => string
  readdir?: (dir: string) => string[]
}

/**
 * 定位当前工程的 profile 补丁：优先环境变量，否则在 ~/.dsh/profiles/* 里找
 * 「含本插件 id 且 base 指向本插件目录」的那一份。
 */
export function locateProfilePatch({ env = process.env, pluginRoot, home = homedir(), exists = existsSync, readFile = (file) => readFileSync(file, 'utf8'), readdir = (dir) => readdirSync(dir) } = {} as PatchLocateOptions): PatchLocateResult {
  const explicit = env.WJM_PROFILE_PATCH ?? env.DSH_PROFILE_PATCH
  if (typeof explicit === 'string' && explicit !== '') {
    return exists(explicit) ? { file: explicit, candidates: [explicit] } : { file: undefined, reason: `WJM_PROFILE_PATCH 指向的文件不存在：${explicit}`, candidates: [explicit] }
  }
  const profilesDir = env.DSH_PROFILES_DIR ?? path.join(home, '.dsh', 'profiles')
  let candidates: string[] = []
  try {
    candidates = readdir(profilesDir).map((name) => path.join(profilesDir, name, 'cordis.patch.yml'))
  } catch {
    return { file: undefined, reason: `读不到 profile 目录：${profilesDir}`, candidates: [] }
  }
  const usable = candidates.filter((file) => exists(file))
  const target = pluginRoot === undefined ? undefined : path.resolve(pluginRoot).replace(/\\/gu, '/').toLowerCase()
  const withId: string[] = []
  for (const file of usable) {
    let text = ''
    try {
      text = readFile(file)
    } catch {
      continue
    }
    if (new RegExp(`-\\s+id:\\s*${PLUGIN_ID}`, 'u').test(text) === false) continue
    withId.push(file)
    if (target === undefined) continue
    const baseMatch = /base:\s*['"]?([^'"\n]+)['"]?/u.exec(text)
    if (baseMatch !== null) {
      const base = baseMatch[1].trim().replace(/\\/gu, '/').toLowerCase()
      if (base.includes(target) || target.includes(base.replace(/^(\.\.\/)+/u, ''))) {
        return { file, candidates: usable }
      }
    }
  }
  if (withId.length === 1) return { file: withId[0], candidates: usable }
  return {
    file: undefined,
    reason: withId.length === 0 ? `没有哪个 profile 的 cordis.patch.yml 装了 ${PLUGIN_ID}` : `有多个 profile 装了 ${PLUGIN_ID}：${withId.join(', ')}；请用 WJM_PROFILE_PATCH 指定`,
    candidates: usable,
  }
}

/** saveGlobalConfig 的返回。 */
export interface SaveGlobalConfigResult {
  ok: boolean
  changed: string[]
  backup?: string
  reason?: string
  errors?: ConfigValidationIssue[]
}

/**
 * 保存一份全局配置补丁。
 *
 * @param options.patchFile profile 补丁路径（必填；不自动定位，避免测试误写真实 profile）
 * @param options.patch 扁平点号补丁
 */
export function saveGlobalConfig({ patchFile, patch, backupDir = defaultBackupDir(), now = () => Date.now(), keepBackups = 10 }: { patchFile?: string; patch: Record<string, unknown>; backupDir?: string; now?: () => number; keepBackups?: number } = {} as { patch: Record<string, unknown>; patchFile?: string; backupDir?: string; now?: () => number; keepBackups?: number }): SaveGlobalConfigResult {
  const checked = validatePatch(patch)
  if (checked.ok === false) return { ok: false, changed: [], errors: checked.errors, reason: '校验未通过，未写入' }
  if (typeof patchFile !== 'string' || patchFile === '') return { ok: false, changed: [], reason: '没有可写的 profile 补丁路径' }
  let text: string
  try {
    text = readFileSync(patchFile, 'utf8')
  } catch (error) {
    return { ok: false, changed: [], reason: `读不到 profile 补丁：${(error as Error)?.message ?? error}` }
  }
  const next = applyPatchToText(text, checked.normalized)
  if (next.ok === false) return { ok: false, changed: [], reason: next.reason }
  if (next.changed.length === 0) return { ok: true, changed: [], reason: '值与现有配置相同，无需写入' }
  // 备份 → 原子写
  let backup: string
  try {
    mkdirSync(backupDir, { recursive: true })
    const stamp = new Date(now()).toISOString().replace(/[:.]/gu, '-')
    backup = path.join(backupDir, `${path.basename(patchFile)}.${stamp}.bak`)
    copyFileSync(patchFile, backup)
    pruneBackups(backupDir, keepBackups)
  } catch (error) {
    return { ok: false, changed: [], reason: `备份 profile 补丁失败（未写入）：${(error as Error)?.message ?? error}` }
  }
  const tmp = `${patchFile}.wjm-${process.pid}-${now()}.tmp`
  try {
    writeFileSync(tmp, next.text, 'utf8')
    renameSync(tmp, patchFile)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 忽略：临时文件清理失败不改变写失败的结论
    }
    return { ok: false, changed: [], reason: `写入 profile 补丁失败：${(error as Error)?.message ?? error}` }
  }
  return { ok: true, changed: next.changed, backup }
}

/** 只保留最近 N 份备份（按文件名倒序）。 */
function pruneBackups(dir: string, keep: number): void {
  try {
    const files = readdirSync(dir).filter((name) => name.endsWith('.bak')).sort().reverse()
    for (const name of files.slice(keep)) {
      try {
        rmSync(path.join(dir, name), { force: true })
      } catch {
        // 忽略
      }
    }
  } catch {
    // 忽略
  }
}

/** statSync 容错版（locateProfilePatch 之外的调用方也用得到）。 */
export function statSyncSafe(file: string, exists: (p: string) => boolean = existsSync): 'file' | 'other' | undefined {
  if (exists(file) === false) return undefined
  try {
    return statSync(file).isFile() ? 'file' : 'other'
  } catch {
    return 'other'
  }
}
