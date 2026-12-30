/**
 * lib/webpanel/titles.js —— 会话标题查询（只读，供面板把会话 id 显示成 DSH 标题）。
 *
 * 数据源：`<DSH_HOME>/storages/session_projcache/sessions/<sid>.json` → `record.rows.title.val`
 * （实测该文件由宿主 projcache 持续写入；标题可能尚未生成或已被清理，缺失一律返回 null）。
 *
 * 只读、无副作用：按 sid 缓存 30 秒（面板刷新频率远低于此），文件读失败不抛错。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TTL_MS = 30_000
const MAX_CACHE = 512

/** DSH 数据目录：`DSH_HOME` 优先，否则 `~/.dsh`。 */
function dshHome() {
  const env = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return env === '' ? join(homedir(), '.dsh') : env
}

/**
 * @param {{ dir?: string, ttlMs?: number, now?: () => number }} [options]
 * @returns {{ titleOf: (sid: string) => string|null }}
 */
export function createSessionTitles({ dir, ttlMs = TTL_MS, now = () => Date.now() }: any = {}) {
  const baseDir = typeof dir === 'string' && dir !== ''
    ? dir
    : join(dshHome(), 'storages', 'session_projcache', 'sessions')
  /** @type {Map<string, {at: number, title: string|null}>} */
  const cache = new Map()

  /** 读一个会话的标题；不在缓存或已过期才读盘。 */
  function titleOf(sid?: any) {
    if (typeof sid !== 'string' || sid === '') return null
    const at = now()
    const hit = cache.get(sid)
    if (hit !== undefined && at - hit.at < ttlMs) return hit.title
    let title = null
    try {
      const parsed = JSON.parse(readFileSync(join(baseDir, `${sid}.json`), 'utf8'))
      const value = parsed?.record?.rows?.title?.val
      if (typeof value === 'string' && value.trim() !== '') title = value.trim()
    } catch {
      title = null
    }
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value)
    cache.set(sid, { at, title })
    return title
  }

  return { titleOf }
}
