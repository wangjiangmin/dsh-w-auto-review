/**
 * lib/webpanel/tool-calls.js —— 插件工具调用的只读查询（数据源：DSH 会话日志）。
 *
 * M5 审计日志只记录「审查判定」，不记录插件工具真正执行后的结果。
 * 本模块按日期读取 `~/.dsh/sessions/<workspace>/<sid>/session.v4.jsonl(.zstd)`，
 * 抽取发给插件工具（wjm_delete / wjm_service / wjm_request_dir）的 tool/call
 * 及对应 tool/result，供面板在用户勾选「显示工具调用」时并入 M5 列表。
 *
 * 只读、无副作用；按 (文件 size, mtimeMs) 缓存每个会话的解析结果。
 */

import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

import { describeCall, redactSecrets } from '../shared/describe-call.js'

/** 插件注册的工具名（与 lib/delete-tool.js / services.js / dir-tool.js 保持一致）。 */
export const PLUGIN_TOOL_NAMES = Object.freeze(['wjm_delete', 'wjm_service', 'wjm_request_dir'])
const PLUGIN_TOOL_SET = new Set(PLUGIN_TOOL_NAMES)

/** 会话日志文件名（zstd 优先）。 */
const LOG_RE = /^session.*\.jsonl(?:\.zstd)?$/u
const DEFAULT_ARGS_MAX = 240
const DEFAULT_TEXT_MAX = 4000
const MAX_CACHED_SESSIONS = 32
const DIR_MISS_TTL_MS = 10_000

/** DSH 数据目录：`DSH_HOME` 优先，否则 `~/.dsh`。 */
function dshHome() {
  const env = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return env === '' ? join(homedir(), '.dsh') : env
}

/** 本地 `YYYY-MM-DD`（与 lib/log.js / api.js 同口径）。 */
export function localDateOf(ms?: any) {
  const date = new Date(ms)
  const pad = (value?: any) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 单行化 + 截断。 */
function clipOneLine(value?: any, maxChars?: any) {
  const flat = redactSecrets(String(value ?? '')).replace(/\s+/gu, ' ').trim()
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 1 ? Math.trunc(Number(maxChars)) : DEFAULT_ARGS_MAX
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat
}

/** 多行文本截断（保留换行）。 */
function clipText(value?: any, maxChars?: any) {
  const raw = String(value ?? '')
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.trunc(Number(maxChars)) : DEFAULT_TEXT_MAX
  if (raw.length <= cap) return { text: raw, truncated: false }
  return { text: `${raw.slice(0, cap)}\n…（已截断，原文 ${raw.length} 字符）`, truncated: true }
}

/** 结果消息 → 文本 + 是否错误。 */
function resultOf(message?: any) {
  const content = Array.isArray(message?.content) ? message.content : []
  const texts: any = []
  for (const item of content) {
    if (typeof item === 'string') texts.push(item)
    else if (item !== null && typeof item === 'object' && typeof item.text === 'string') texts.push(item.text)
  }
  return { text: texts.join('\n'), isError: message?.isError === true }
}

/**
 * 解析一个会话日志文本，返回插件工具调用列表（含日期）。
 * @param {string} raw
 * @param {string} sid
 * @param {number} argsMaxChars
 * @param {number} textMaxChars
 */
export function parseSessionToolCalls(raw?: any, sid?: any, argsMaxChars: any = DEFAULT_ARGS_MAX, textMaxChars: any = DEFAULT_TEXT_MAX) {
  /** @type {Map<string, any>} */
  const calls = new Map()
  /** @type {Map<string, {text: string, isError: boolean}>} */
  const results = new Map()
  for (const line of String(raw ?? '').split('\n')) {
    if (line.trim() === '') continue
    let event: any
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event?.type === 'tool/call') {
      const data = event.data ?? {}
      const callId = typeof data.callId === 'string' && data.callId !== '' ? data.callId : undefined
      if (callId !== undefined) calls.set(callId, { seq: Number(event.seq), time: Number(event.time), name: data.name, arguments: data.arguments })
    } else if (event?.type === 'tool/result') {
      const message = event.data?.message ?? {}
      const callId = typeof message.toolCallId === 'string' && message.toolCallId !== ''
        ? message.toolCallId
        : (typeof message.source?.callId === 'string' && message.source.callId !== '' ? message.source.callId : undefined)
      if (callId !== undefined) results.set(callId, resultOf(message))
    }
  }

  const out: any = []
  for (const [callId, call] of calls) {
    const name = typeof call.name === 'string' ? call.name : ''
    if (!PLUGIN_TOOL_SET.has(name)) continue
    if (!Number.isFinite(call.seq) || !Number.isInteger(call.seq) || call.seq < 0) continue
    if (!Number.isFinite(call.time) || call.time <= 0) continue
    const rawArgs = call.arguments
    let argsObj: any = {}
    let parsed = false
    let paramsText = ''
    try {
      const value = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        argsObj = value
        parsed = true
        paramsText = JSON.stringify(value, null, 2) ?? ''
      } else if (value !== undefined && value !== null) {
        paramsText = String(value)
      }
    } catch {
      paramsText = typeof rawArgs === 'string' ? rawArgs : ''
    }
    const argsSummary = parsed
      ? describeCall(name, argsObj, argsMaxChars)
      : clipOneLine(rawArgs, argsMaxChars)
    const paramsClip = clipText(paramsText, textMaxChars)
    const result = results.get(callId)
    const resultClip = clipText(result?.text ?? '', textMaxChars)
    out.push({
      sid,
      date: localDateOf(call.time),
      i: -(call.seq + 1),
      entry: {
        kind: 'tool-call',
        ts: new Date(call.time).toISOString(),
        tool: name,
        args: argsSummary,
        params: paramsClip.text,
        paramsTruncated: paramsClip.truncated,
        result: resultClip.text,
        resultTruncated: resultClip.truncated,
        isError: result?.isError === true,
        source: 'tool-call',
        callId,
        seq: call.seq,
      },
    })
  }
  return out
}

/**
 * 创建插件工具调用查询器。
 * @param {{dir?: string, argsMaxChars?: number, maxTextChars?: number, logger?: any}} [options]
 */
export function createToolCallLog({ dir, argsMaxChars = DEFAULT_ARGS_MAX, maxTextChars = DEFAULT_TEXT_MAX, logger }: any = {}) {
  const sessionsDir = typeof dir === 'string' && dir !== '' ? dir : join(dshHome(), 'sessions')
  /** @type {Map<string, {file: string, size: number, mtimeMs: number, calls: any[]}>} */
  const cache = new Map()
  /** @type {Map<string, {at: number, path: string|null}>} */
  const dirCache = new Map()

  /** 在会话根目录下找到某 sid 的日志文件（优先 zstd）。 */
  async function findSessionLog(sid?: any) {
    const cached = dirCache.get(sid)
    if (cached !== undefined && (cached.path !== null || Date.now() - cached.at < DIR_MISS_TTL_MS)) return cached.path
    let found = null
    try {
      const workspaces = await fsp.readdir(sessionsDir, { withFileTypes: true })
      for (const ws of workspaces) {
        if (!ws.isDirectory()) continue
        const sidDir = join(sessionsDir, ws.name, sid)
        let names: any
        try {
          names = await fsp.readdir(sidDir)
        } catch {
          continue
        }
        const hit = names.filter((name?: any) => LOG_RE.test(name)).sort().reverse()[0]
        if (hit !== undefined) {
          found = join(sidDir, hit)
          break
        }
      }
    } catch (error) {
      logger?.warn?.(`[wjm-review] 读取会话目录失败：${error?.message ?? error}`)
    }
    dirCache.set(sid, { at: Date.now(), path: found })
    if (dirCache.size > 512) dirCache.delete(dirCache.keys().next().value)
    return found
  }

  /** 读取（或复用缓存）一个会话的插件工具调用。 */
  async function readSession(sid?: any) {
    const file = await findSessionLog(sid)
    if (file === null) return []
    let stat: any
    try {
      stat = await fsp.stat(file)
    } catch {
      return []
    }
    const hit = cache.get(sid)
    if (hit !== undefined && hit.file === file && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.calls
    let raw: any
    try {
      const buffer = await fsp.readFile(file)
      raw = file.endsWith('.zstd') ? zstdDecompressSync(buffer).toString('utf8') : buffer.toString('utf8')
    } catch (error) {
      logger?.warn?.(`[wjm-review] 读取会话日志失败（${sid}）：${error?.message ?? error}`)
      return []
    }
    const calls = parseSessionToolCalls(raw, sid, argsMaxChars, maxTextChars)
    cache.set(sid, { file, size: stat.size, mtimeMs: stat.mtimeMs, calls })
    if (cache.size > MAX_CACHED_SESSIONS) cache.delete(cache.keys().next().value)
    return calls
  }

  /**
   * 某日期、给定会话集合中的插件工具调用（行结构 {date, sid, i, entry}）。
   * @param {{date: string, sids: string[]}} input
   */
  async function callsForDate({ date, sids }: any) {
    const unique: any = [...new Set(Array.isArray(sids) ? sids : [])]
    const out: any = []
    for (const sid of unique) {
      if (typeof sid !== 'string' || sid === '') continue
      const calls = await readSession(sid)
      for (const call of calls) {
        if (call.date === date) out.push(call)
      }
    }
    return out
  }

  return { callsForDate, dir: sessionsDir }
}
