/**
 * src/audit/context.ts —— 审计上下文的结构化序列化与收缩（迁移自旧 lib/audit-context.js，v0.2 改造方案 §9.1）。
 *
 * 纯函数模块：不读文件、不写文件、不联网。落盘仍是字符串（<tool-call-data> 包裹 JSON），
 * 但超限时按字段结构化收缩，永远保持合法 JSON，便于 Web 面板解析。
 */

import { trimMiddle } from '../shared/text.js'

/** 收缩后的落盘文本：`text === undefined` 表示上限小到放不下任何合法 JSON。 */
export interface SerializedAuditContext {
  text: string | undefined
  truncated: boolean
}

const WRAP_HEAD = '\n<tool-call-data>\n'
const WRAP_TAIL = '\n</tool-call-data>\n'

/** 从送审文本里拆出 `<tool-call-data>` 里的 JSON（解析失败返回 null）。 */
export function parseAuditContext(text: unknown): Record<string, any> | null {
  const raw = typeof text === 'string' ? text : ''
  const match = /<tool-call-data>\s*([\s\S]*?)\s*<\/tool-call-data>/u.exec(raw)
  if (match === null) return null
  try {
    const data = JSON.parse(match[1])
    return (data !== null && typeof data === 'object' && !Array.isArray(data)) ? data : null
  } catch {
    return null
  }
}

/** 紧凑序列化 + 包装（与 Web 面板 parseReviewContext 兼容）。 */
export function wrapAuditPayload(obj: unknown): string {
  return WRAP_HEAD + JSON.stringify(obj) + WRAP_TAIL
}

/** 核心字段：结构化收缩到最后才动。 */
const CORE_FIELDS = new Set([
  'tool', 'arguments', 'recent', 'recentOmitted',
  'latestRoundToolCalls', 'latestRoundToolCallsOmitted',
  'intentContext', 'contextOmitted', 'suspicious',
])
/** 短字段：字段级删减不动。 */
const SHORT_FIELDS = new Set(['cwd', 'workspaceRoot', 'scope', 'outsidePaths', 'declaredIntent', 'intentHint', 'intentNote'])
/** 非核心大字段的删除优先级（先列出的先删）。 */
const DROP_ORDER = [
  'astFacts', 'riskSummary', 'referencedScripts', 'trustedScripts',
  'scriptRefs', 'unresolvedScripts', 'scriptsReviewed', 'signals',
]

function clonePayload(payload: any): any {
  try {
    return JSON.parse(JSON.stringify(payload))
  } catch {
    return { ...payload }
  }
}

function getPath(obj: any, parts: Array<string | number>): any {
  let cur = obj
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[part]
  }
  return cur
}

function setPath(obj: any, parts: Array<string | number>, value: unknown): void {
  let cur = obj
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]
    if (cur[part] === null || typeof cur[part] !== 'object') return
    cur = cur[part]
  }
  cur[parts[parts.length - 1]] = value
}

/** 收集长字符串叶子路径（用于 astFacts 等结构内部裁剪）。 */
function collectLongStrings(value: any, prefix: Array<string | number>, out: Array<Array<string | number>>, minLength = 64): void {
  if (typeof value === 'string') {
    if (value.length >= minLength) out.push(prefix)
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) collectLongStrings(value[i], [...prefix, i], out, minLength)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) collectLongStrings(value[key], [...prefix, key], out, minLength)
  }
}

/**
 * 把 payload 序列化成审计用字符串；超过 limit 时按 §9.1 逐级结构化收缩。
 *
 * @param payload 最终送审对象（含合并后的 suspicious）
 * @param limit 落盘目标上限（字符，含 <tool-call-data> 包装）
 * @returns text 为 undefined 表示 limit 小到放不下任何合法 JSON（调用方应只写 contextTruncated）。
 */
export function serializeAuditContext(payload: any, limit: number): SerializedAuditContext {
  if (payload === null || typeof payload !== 'object') return { text: undefined, truncated: false }
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 65536
  if (max <= 0) return { text: undefined, truncated: true }

  let obj: any = clonePayload(payload)
  const measure = () => wrapAuditPayload(obj).length
  if (measure() <= max) return { text: wrapAuditPayload(obj), truncated: false }

  let truncated = false
  const ensureOmitted = (): any => {
    if (obj.contextOmitted === null || typeof obj.contextOmitted !== 'object') obj.contextOmitted = {}
    return obj.contextOmitted
  }
  const trimmedFields = new Map<string, { field: string; originalChars: number; keptChars: number }>()
  const recordField = (field: string, original: number, kept: number): void => {
    const existing = trimmedFields.get(field)
    if (existing === undefined) trimmedFields.set(field, { field, originalChars: original, keptChars: kept })
    else existing.keptChars = kept
    ensureOmitted().fields = [...trimmedFields.values()]
  }

  // —— 1) recent：从最旧非锚点整条丢弃，累加进 recentOmitted ——
  const omittedRecent = { messages: 0, chars: 0 }
  const findAnchorIndex = (): number => {
    const recent = Array.isArray(obj.recent) ? obj.recent : []
    let anchor = -1
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      if (recent[i]?.role === 'user') { anchor = i; break }
    }
    return anchor >= 0 ? anchor : recent.length - 1
  }
  const dropOneRecent = (): boolean => {
    const recent = Array.isArray(obj.recent) ? obj.recent : []
    if (recent.length === 0) return false
    const anchor = findAnchorIndex()
    const index = recent.findIndex((_: any, i: number) => i !== anchor)
    if (index < 0) return false
    const [dropped] = recent.splice(index, 1)
    const chars = typeof dropped?.text === 'string'
      ? dropped.text.length + (Number.isFinite(dropped?.omittedChars) ? dropped.omittedChars : 0)
      : 0
    omittedRecent.messages += 1
    omittedRecent.chars += chars
    if (obj.recentOmitted === null || typeof obj.recentOmitted !== 'object') obj.recentOmitted = { messages: 0, chars: 0 }
    obj.recentOmitted.messages = (Number(obj.recentOmitted.messages) || 0) + 1
    obj.recentOmitted.chars = (Number(obj.recentOmitted.chars) || 0) + chars
    ensureOmitted().recent = { ...omittedRecent }
    truncated = true
    return true
  }
  while (measure() > max && dropOneRecent()) { /* keep dropping */ }

  // —— 2) latestRoundToolCalls：从最旧整条丢弃，保留最新一条 ——
  const omittedTool = { toolCalls: 0, chars: 0 }
  while (measure() > max) {
    const calls = Array.isArray(obj.latestRoundToolCalls) ? obj.latestRoundToolCalls : []
    if (calls.length <= 1) break
    const dropped = calls.shift()
    const chars = String(dropped?.name ?? '').length + String(dropped?.args ?? '').length
    omittedTool.toolCalls += 1
    omittedTool.chars += chars
    if (obj.latestRoundToolCallsOmitted === null || typeof obj.latestRoundToolCallsOmitted !== 'object') {
      obj.latestRoundToolCallsOmitted = { toolCalls: 0, chars: 0 }
    }
    obj.latestRoundToolCallsOmitted.toolCalls = (Number(obj.latestRoundToolCallsOmitted.toolCalls) || 0) + 1
    obj.latestRoundToolCallsOmitted.chars = (Number(obj.latestRoundToolCallsOmitted.chars) || 0) + chars
    ensureOmitted().toolCalls = { ...omittedTool }
    truncated = true
  }

  // —— 3) 长字符串字段头尾裁剪 ——
  const trimAt = (field: string, parts: Array<string | number>): void => {
    if (measure() <= max) return
    const value = getPath(obj, parts)
    if (typeof value !== 'string' || value.length === 0) return
    const excess = measure() - max
    const targetLen = Math.max(0, value.length - excess)
    const trimmed = trimMiddle(value, targetLen)
    if (trimmed.text === value) return
    setPath(obj, parts, trimmed.text)
    recordField(field, value.length, trimmed.text.length)
    truncated = true
  }
  const trimSequence = (): void => {
    const calls = Array.isArray(obj.latestRoundToolCalls) ? obj.latestRoundToolCalls : []
    for (let i = calls.length - 1; i >= 0 && measure() > max; i -= 1) {
      if (typeof calls[i]?.args === 'string') trimAt(`latestRoundToolCalls[${i}].args`, ['latestRoundToolCalls', i, 'args'])
    }
    const scripts = Array.isArray(obj.referencedScripts) ? obj.referencedScripts : []
    for (let i = 0; i < scripts.length && measure() > max; i += 1) {
      if (typeof scripts[i]?.preview === 'string') trimAt(`referencedScripts[${i}].preview`, ['referencedScripts', i, 'preview'])
    }
    if (measure() > max) trimAt('scriptPreview', ['scriptPreview'])
    if (measure() > max) trimAt('riskSummary', ['riskSummary'])
    if (measure() > max && obj.astFacts !== undefined) {
      const paths: Array<Array<string | number>> = []
      collectLongStrings(obj.astFacts, ['astFacts'], paths)
      for (const parts of paths) {
        if (measure() <= max) break
        trimAt(parts.map((p) => String(p)).join('.'), parts)
      }
    }
    if (measure() > max && obj.intentContext !== null && typeof obj.intentContext === 'object') {
      if (typeof obj.intentContext.declaredIntent === 'string') trimAt('intentContext.declaredIntent', ['intentContext', 'declaredIntent'])
      if (measure() > max && typeof obj.intentContext.lastAssistantText === 'string') trimAt('intentContext.lastAssistantText', ['intentContext', 'lastAssistantText'])
    }
    if (measure() > max) trimAt('arguments', ['arguments'])
  }
  // 单次裁剪可能因 JSON 转义差异仍略超，重复多轮直到不再变化或达标。
  for (let round = 0; round < 8 && measure() > max; round += 1) {
    const before = measure()
    trimSequence()
    if (measure() >= before && measure() > max) break
  }

  // —— 4) 删减非核心大字段 ——
  const omittedMeta = (): any => ensureOmitted()
  const dropField = (field: string): boolean => {
    if (!(field in obj)) return false
    if (CORE_FIELDS.has(field) || SHORT_FIELDS.has(field)) return false
    delete obj[field]
    const meta = omittedMeta()
    if (!Array.isArray(meta.droppedFields)) meta.droppedFields = []
    meta.droppedFields.push(field)
    truncated = true
    return true
  }
  const dropCandidates = (): string[] => {
    const ordered: string[] = []
    for (const key of DROP_ORDER) if (key in obj && !CORE_FIELDS.has(key) && !SHORT_FIELDS.has(key)) ordered.push(key)
    const rest = Object.keys(obj)
      .filter((key) => !CORE_FIELDS.has(key) && !SHORT_FIELDS.has(key) && !DROP_ORDER.includes(key) && key !== 'contextOmitted')
      .sort((a, b) => {
        try {
          return JSON.stringify(obj[b]).length - JSON.stringify(obj[a]).length
        } catch {
          return 0
        }
      })
    return [...ordered, ...rest]
  }
  while (measure() > max) {
    const next = dropCandidates()[0]
    if (next === undefined) break
    if (!dropField(next)) break
  }

  // —— 5) 最后才裁剪用户锚点对话：优先丢弃历史对话/工具调用与长字段，保留用户输入 ——
  while (measure() > max) {
    const recent = Array.isArray(obj.recent) ? obj.recent : []
    if (recent.length === 0) break
    const anchor = recent[findAnchorIndex()]
    if (anchor === null || typeof anchor !== 'object' || typeof anchor.text !== 'string' || anchor.text.length === 0) break
    const excess = measure() - max
    const targetLen = Math.max(0, anchor.text.length - Math.max(1, excess))
    const trimmed = trimMiddle(anchor.text, targetLen)
    if (trimmed.omitted <= 0) break
    anchor.text = trimmed.text
    anchor.omittedChars = (Number(anchor.omittedChars) || 0) + trimmed.omitted
    truncated = true
  }

  // —— 6) 最小对象兜底 ——
  if (measure() > max) {
    const tool = typeof obj.tool === 'string' ? obj.tool : ''
    const omitted = (obj.contextOmitted !== null && typeof obj.contextOmitted === 'object' && Object.keys(obj.contextOmitted).length > 0)
      ? obj.contextOmitted
      : undefined
    const candidates: any[] = []
    if (omitted !== undefined) candidates.push({ tool, arguments: '[已省略]', contextOmitted: omitted })
    candidates.push({ tool, arguments: '[已省略]' })
    for (const base of candidates) {
      let candidate = base
      let text = wrapAuditPayload(candidate)
      let guard = 0
      while (text.length > max && candidate.tool.length > 0 && guard < 8) {
        guard += 1
        const targetLen = Math.max(0, candidate.tool.length - (text.length - max))
        candidate = { ...candidate, tool: candidate.tool.slice(0, targetLen) }
        text = wrapAuditPayload(candidate)
      }
      if (text.length <= max) {
        return { text, truncated: true }
      }
    }
    return { text: undefined, truncated: true }
  }

  return { text: wrapAuditPayload(obj), truncated: true }
}

/**
 * Web 面板预览用的收缩：与落盘收缩不同，优先保留 recent / latestRoundToolCalls 的条数，
 * 先丢弃非核心大字段，再统一裁剪字符串；只有缩到极限仍放不下时才回退到落盘收缩。
 * 这样页面预览不会一上来就把历史对话和工具调用裁到只剩一轮。
 *
 * @param payload 审计记录里的结构化上下文
 * @param limit 预览字符上限
 */
export function previewAuditContext(payload: any, limit: number): SerializedAuditContext {
  if (payload === null || typeof payload !== 'object') return { text: undefined, truncated: false }
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 65536
  if (max <= 0) return { text: undefined, truncated: true }

  const base: any = clonePayload(payload)
  const measure = (obj: any) => wrapAuditPayload(obj).length
  if (measure(base) <= max) return { text: wrapAuditPayload(base), truncated: false }

  const ensureOmitted = (obj: any): any => {
    if (obj.contextOmitted === null || typeof obj.contextOmitted !== 'object') obj.contextOmitted = {}
    return obj.contextOmitted
  }
  const dropCandidates = (obj: any): string[] => {
    const ordered: string[] = []
    for (const key of DROP_ORDER) if (key in obj && !CORE_FIELDS.has(key) && !SHORT_FIELDS.has(key)) ordered.push(key)
    const rest = Object.keys(obj)
      .filter((key) => !CORE_FIELDS.has(key) && !SHORT_FIELDS.has(key) && !DROP_ORDER.includes(key) && key !== 'contextOmitted')
      .sort((a, b) => {
        try {
          return JSON.stringify(obj[b]).length - JSON.stringify(obj[a]).length
        } catch {
          return 0
        }
      })
    return [...ordered, ...rest]
  }
  while (measure(base) > max) {
    const next = dropCandidates(base)[0]
    if (next === undefined) break
    delete base[next]
    const meta = ensureOmitted(base)
    if (!Array.isArray(meta.droppedFields)) meta.droppedFields = []
    meta.droppedFields.push(next)
  }

  const clipStrings = (value: any, cap: number): any => {
    if (typeof value === 'string') return value.length > cap ? trimMiddle(value, cap).text : value
    if (Array.isArray(value)) return value.map((item) => clipStrings(item, cap))
    if (value !== null && typeof value === 'object') {
      const out: Record<string, any> = {}
      for (const key of Object.keys(value)) out[key] = clipStrings(value[key], cap)
      return out
    }
    return value
  }
  const clipForPreview = (source: any, cap: number): any => {
    const out = clipStrings(source, cap)
    if (Array.isArray(source.recent) && Array.isArray(out.recent)) {
      for (let i = 0; i < source.recent.length; i += 1) {
        const before = typeof source.recent[i]?.text === 'string' ? source.recent[i].text.length : 0
        const after = typeof out.recent[i]?.text === 'string' ? out.recent[i].text.length : 0
        if (after < before) out.recent[i].omittedChars = (Number(source.recent[i].omittedChars) || 0) + (before - after)
      }
    }
    return out
  }

  for (const cap of [500, 300, 200, 150, 120, 100, 80, 60, 40, 20]) {
    const candidate = clipForPreview(base, cap)
    if (measure(candidate) <= max) return { text: wrapAuditPayload(candidate), truncated: true }
  }
  const fallback = serializeAuditContext(base, max)
  if (fallback.text === undefined) return fallback
  return { text: fallback.text, truncated: true }
}
