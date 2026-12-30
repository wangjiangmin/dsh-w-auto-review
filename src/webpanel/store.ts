/**
 * lib/webpanel/store.js —— 面板动作账本（append-only JSONL）与派生视图。
 *
 * 设计依据：docs/design/webpanel-plan.md §9（数据模型）、§5.3.6（动作语义）、
 * §13.1（core 写集）。本模块只管「写一行 / 读全部 / 派生误判标记与信任规则」，
 * 不解析 HTTP、不碰审计日志、不做任何判定。
 *
 * 行格式（每行一个 JSON，≤4KB）：
 *   { v:1, ts, actor:'panel', action:'approve|revoke|trust|trust-clear|mark|mark-clear',
 *     target:{ tool?, argsSha?, date?, sid?, i?, path?, sha256? }, note?, origin? }
 *
 * 派生规则（§9.1）：按 key 取最后一条动作；trust 生效 → 规则存在，trust-clear → 失效；
 * mark 生效 → 误判，mark-clear → 取消。文件损坏时末行丢弃、其余照常生效。
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'

import { expandHome } from '../shared/paths.js'

/** 单文件行数上限（§9.1：超过后写侧不再追加并 warn，读侧照常）。 */
export const MAX_ACTION_LINES = 20000

/** `note` 字符上限（§5.3.6 统一约束）。 */
export const MAX_NOTE_CHARS = 300

/** 允许的动作名（写侧白名单；未知动作直接拒）。 */
export const ACTIONS = Object.freeze(['approve', 'revoke', 'trust', 'trust-clear', 'mark', 'mark-clear'])

/** 信任规则 key：tool + NUL + 64 位完整参数哈希。 */
export function trustKey(tool?: any, argsShaFull?: any) {
  return `${tool}\u0000${argsShaFull}`
}

/** 误判标记 key：date + sid + i。 */
export function markKey(date?: any, sid?: any, i?: any) {
  return `${date}\u0000${sid}\u0000${i}`
}

/**
 * 创建面板账本。
 *
 * @param {object} options
 * @param {any} options.config 插件配置（读 webpanel.actionLog）
 * @param {any} [options.logger] 只 warn/debug，不抛
 * @param {string} [options.file] 覆盖账本路径（测试用）
 * @param {() => Date} [options.now] 时间源（测试用）
 * @param {number} [options.maxLines]
 */
export function createPanelStore({ config, logger, file, now = () => new Date(), maxLines = MAX_ACTION_LINES }: any = {}) {
  const target = typeof file === 'string' && file !== ''
    ? file
    : expandHome(String(config?.webpanel?.actionLog ?? '~/.dsh/wjm-review-panel.jsonl'))

  /** @type {{size: number, mtimeMs: number, rows: object[], lines: number} | undefined} */
  let cache: any
  let warnOnce = false

  /** 动作行里的 ts 统一 ISO（本地时钟，面板只用于展示）。 */
  const isoNow = () => now().toISOString()

  /**
   * 读全部动作行：按 `(size, mtimeMs)` 缓存；坏行/半行跳过。
   * @returns {Promise<{rows: object[], lines: number, fingerprint: string}>}
   */
  async function readAll() {
    let stat: any
    try {
      stat = await fsp.stat(target)
    } catch (error) {
      if (error?.code !== 'ENOENT') logger?.warn?.(`[wjm-review] 读取面板账本失败：${error?.message ?? error}`)
      cache = { size: 0, mtimeMs: 0, rows: [], lines: 0 }
      return { rows: [], lines: 0, fingerprint: '0:0' }
    }
    const fingerprint = `${stat.size}:${stat.mtimeMs}`
    if (cache !== undefined && cache.size === stat.size && cache.mtimeMs === stat.mtimeMs) {
      return { rows: cache.rows, lines: cache.lines, fingerprint }
    }
    let text = ''
    try {
      text = await fsp.readFile(target, 'utf8')
    } catch (error) {
      logger?.warn?.(`[wjm-review] 读取面板账本失败：${error?.message ?? error}`)
      return { rows: [], lines: 0, fingerprint }
    }
    const rows: any = []
    let lines = 0
    for (const line of text.split(/\r?\n/u)) {
      if (line.trim() === '') continue
      lines += 1
      let row: any
      try {
        row = JSON.parse(line)
      } catch {
        // 半行/坏行：丢这一行，其余照常生效（§9.4）。
        continue
      }
      if (row === null || typeof row !== 'object' || typeof row.action !== 'string') continue
      if (!ACTIONS.includes(row.action)) continue
      rows.push(row)
    }
    cache = { size: stat.size, mtimeMs: stat.mtimeMs, rows, lines }
    return { rows, lines, fingerprint }
  }

  /**
   * 派生视图：信任规则 / 误判标记 / 计数。
   * @returns {Promise<{trust: Map<string, {tool: string, argsShaFull: string, note?: string, ts?: string}>, marks: Map<string, {note?: string, at?: string}>, counts: {actions: number, trust: number, marks: number}, fingerprint: string}>}
   */
  async function snapshot() {
    const { rows, fingerprint } = await readAll()
    /** @type {Map<string, {tool: string, argsShaFull: string, note?: string, ts?: string}>} */
    const trust = new Map()
    /** @type {Map<string, {note?: string, at?: string}>} */
    const marks = new Map()
    for (const row of rows) {
      const t = row?.target ?? {}
      if (row.action === 'trust' || row.action === 'trust-clear') {
        const tool = typeof t.tool === 'string' ? t.tool : ''
        const sha = typeof t.argsSha === 'string' ? t.argsSha : ''
        if (tool === '' || sha === '') continue
        const key = trustKey(tool, sha)
        if (row.action === 'trust') {
          trust.set(key, {
            tool,
            argsShaFull: sha,
            ...(typeof row.note === 'string' && row.note !== '' ? { note: row.note } : {}),
            ...(typeof row.ts === 'string' ? { ts: row.ts } : {}),
          })
        } else {
          trust.delete(key)
        }
        continue
      }
      if (row.action === 'mark' || row.action === 'mark-clear') {
        const date = typeof t.date === 'string' ? t.date : ''
        const sid = typeof t.sid === 'string' ? t.sid : ''
        const i = Number(t.i)
        if (date === '' || sid === '' || !Number.isInteger(i) || i < 0) continue
        const key = markKey(date, sid, i)
        if (row.action === 'mark') {
          marks.set(key, {
            ...(typeof row.note === 'string' && row.note !== '' ? { note: row.note } : {}),
            ...(typeof row.ts === 'string' ? { at: row.ts } : {}),
          })
        } else {
          marks.delete(key)
        }
      }
    }
    return { trust, marks, counts: { actions: rows.length, trust: trust.size, marks: marks.size }, fingerprint }
  }

  /**
   * 追加一条动作（单次 `appendFile`，O_APPEND；写前确保目录存在）。
   *
   * @param {object} input
   * @param {string} input.action ACTIONS 之一
   * @param {object} [input.target]
   * @param {string} [input.note]
   * @param {string} [input.origin]
   * @returns {Promise<{ok: true, row: object, lines: number} | {ok: false, reason: 'limit' | 'invalid' | 'error', message: string}>}
   */
  async function append(input?: any) {
    const action = typeof input?.action === 'string' ? input.action : ''
    if (!ACTIONS.includes(action)) {
      return { ok: false, reason: 'invalid', message: `未知的面板动作：${action || '(空)'}` }
    }
    const { lines } = await readAll()
    if (lines >= maxLines) {
      if (!warnOnce) {
        warnOnce = true
        logger?.warn?.(`[wjm-review] 面板账本已达上限（${maxLines} 行），本次动作未落盘；请人工归档 ${target}`)
      }
      return { ok: false, reason: 'limit', message: '面板账本已达上限，请人工归档后重试' }
    }
    const note = typeof input?.note === 'string' ? input.note.slice(0, MAX_NOTE_CHARS) : undefined
    const row: any = {
      v: 1,
      ts: isoNow(),
      actor: 'panel',
      action,
      target: sanitizeTarget(input?.target),
      ...(note !== undefined && note !== '' ? { note } : {}),
      ...(typeof input?.origin === 'string' && input.origin !== '' ? { origin: input.origin } : {}),
    }
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await fsp.appendFile(target, `${JSON.stringify(row)}\n`, 'utf8')
    } catch (error) {
      logger?.warn?.(`[wjm-review] 写入面板账本失败：${error?.message ?? error}`)
      return { ok: false, reason: 'error', message: '写入面板账本失败（详见宿主日志）' }
    }
    // 追加后让下一次 snapshot 重新读（size 已变，缓存自然失效；这里显式清掉更稳妥）。
    cache = undefined
    return { ok: true, row, lines: lines + 1 }
  }

  /** 只保留已知 target 字段，避免把任意 JSON 写进账本。 */
  function sanitizeTarget(target?: any) {
    const source = target !== null && typeof target === 'object' ? target : {}
    /** @type {Record<string, unknown>} */
    const out: any = {}
    for (const key of ['tool', 'argsSha', 'date', 'sid', 'i', 'path', 'sha256']) {
      const value = source[key]
      if (value === undefined || value === null) continue
      if (typeof value === 'number') {
        if (Number.isInteger(value)) out[key] = value
        continue
      }
      if (typeof value === 'string' && value !== '') out[key] = value.slice(0, 1024)
    }
    return out
  }

  return { file: target, append, readAll, snapshot }
}
