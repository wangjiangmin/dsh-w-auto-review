/**
 * test/_webpanel.mjs —— 面板测试夹具（假 req/res + 临时日志目录）。
 *
 * 只做「测试基础设施」：写入确定的审计 JSONL、构造 logger/panel/store，
 * 并把面板的 `handleRequest` 包装成可直接 `await` 的调用。不做任何业务断言。
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createAuditLog } from '../dist/audit/log.js'
import { createScriptLedger } from '../dist/ledger/index.js'
import { createPanelStore } from '../dist/webpanel/store.js'
import { createWebpanel } from '../dist/webpanel/server.js'
import { createToolCallLog } from '../dist/webpanel/tool-calls.js'

/** 本地 `YYYY-MM-DD`（与 lib/log.js / api.js 同口径）。 */
export function localDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 收集日志的 logger 桩。 */
export function makeLogger() {
  const logs = []
  const push = (level) => (...args) => {
    logs.push({ level, text: args.map((item) => (item instanceof Error ? item.message : String(item))).join(' ') })
  }
  return { logs, debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') }
}

/**
 * 写一天的审计日志：`<dir>/<date>/<sid>.jsonl`，每条一行。
 * @param {string} dir logDir
 * @param {string} date
 * @param {Record<string, object[]>} bySession sid → 记录数组
 */
export function writeAuditDay(dir, date, bySession) {
  const dayDir = path.join(dir, date)
  mkdirSync(dayDir, { recursive: true })
  for (const [sid, entries] of Object.entries(bySession)) {
    const lines = entries.map((entry) => JSON.stringify(entry)).join('\n')
    writeFileSync(path.join(dayDir, `${sid}.jsonl`), `${lines}\n`, 'utf8')
  }
}

/** 假 req：headers 默认回环 Host。可异步迭代 body。 */
export function makeReq({ url = '/', method = 'GET', headers = {}, body } = {}) {
  const payload = body === undefined
    ? []
    : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')]
  return {
    method,
    url,
    headers: { host: '127.0.0.1:1772', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk
    },
  }
}

/** 假 res：记录状态码/头/正文。 */
export function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    ended: false,
    writeHead(status, headers = {}) {
      this.status = status
      this.headers = { ...headers }
      this.headersSent = true
      return this
    },
    end(body) {
      if (body !== undefined && body !== null) this.body += body
      this.ended = true
      return this
    },
  }
}

/** 解析 JSON 正文（空正文或非 JSON，如页面 HTML，返回 undefined）。 */
export function bodyJson(res) {
  if (res.body === '') return undefined
  try {
    return JSON.parse(res.body)
  } catch {
    return undefined
  }
}

/**
 * 创建一个面板实例 + 临时日志/账本（全部落在独立临时目录；不做任何 token 鉴权）。
 * @param {object} [options]
 * @param {Record<string, object[]>} [options.bySession]
 * @param {string} [options.date]
 * @param {object} [options.webpanel] webpanel 配置补丁
 */
export function createFixture(options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wjm-webpanel-'))
  const dir = path.join(root, 'logs')
  const date = options.date ?? localDate()
  const bySession = options.bySession ?? {}
  writeAuditDay(dir, date, bySession)
  const logger = makeLogger()
  const log = createAuditLog({ dir, logger, keepDays: 7, maxTotalBytes: 64 * 1024 * 1024 })
  const config = {
    webpanel: {
      enabled: true,
      routePrefix: '/wjm-review',
      actionLog: path.join(root, 'panel.jsonl'),
      pageSize: 50,
      maxLimit: 200,
      exportMaxRows: 5000,
      contextPreviewChars: 4096,
      summaryDays: 30,
      trust: { enabled: false },
      ...(options.webpanel ?? {}),
    },
  }
  const store = createPanelStore({ config, logger })
  const ledger = createScriptLedger({
    config: { scriptLedger: { enabled: true, file: path.join(root, 'ledger.jsonl'), ...(options.scriptLedger ?? {}) } },
    logger,
  })
  const sessionToolCalls = options.sessionToolCalls
    ?? (typeof options.toolCallsDir === 'string' ? createToolCallLog({ dir: options.toolCallsDir }) : undefined)
  const panel = createWebpanel({ config, logger, log, store, ledger, sessionToolCalls })

  /**
   * 调用面板：不带任何鉴权头（面板已取消 token 鉴权）。
   * @param {string} urlPath
   * @param {{method?: string, headers?: object, body?: any}} [init]
   */
  async function call(urlPath, init = {}) {
    const headers = { ...(init.headers ?? {}) }
    if (init.body !== undefined && headers['content-type'] === undefined) headers['content-type'] = 'application/json'
    const req = makeReq({ url: urlPath, method: init.method ?? 'GET', headers, body: init.body })
    const res = makeRes()
    await panel.handleRequest(req, res)
    return { res, json: bodyJson(res) }
  }

  return { root, dir, date, logger, log, store, ledger, config, panel, call, bySession }
}

/**
 * 「起一个面板」：`createFixture` + 页面资源加载辅助（A1.x / 验收组共用）。
 *
 * @param {Parameters<typeof createFixture>[0]} [options]
 */
export function startPanel(options = {}) {
  const fixture = createFixture(options)
  const prefix = fixture.config.webpanel.routePrefix

  /**
   * 取 `<prefix>/` 的 HTML，解析其中相对资源 URL（`./page.js`、`./page.css`）并逐个原样请求。
   * @returns {Promise<{page: {res: any, json: any}, html: string, assets: {name: string, url: string, res: any}[]}>}
   */
  async function loadPage() {
    const page = await fixture.call(`${prefix}/`)
    const html = String(page.res.body)
    const found = [...html.matchAll(/\.\/(page\.[a-z]+)/gu)]
    const seen = new Set()
    const assets = []
    for (const [, name, query] of found) {
      const url = `${prefix}/${name}${query ?? ''}`
      if (seen.has(url)) continue
      seen.add(url)
      assets.push({ name, url, res: (await fixture.call(url)).res })
    }
    return { page, html, assets }
  }

  return { ...fixture, prefix, request: fixture.call, loadPage }
}

/**
 * 2 万行规模下 summary 的冷/热耗时（A8 性能门槛）。
 *
 * @param {{rows?: number, sessions?: number}} [options]
 * @returns {Promise<{rows: number, coldMs: number, hotMs: number, total: number}>}
 */
export async function benchSummary({ rows = 20000, sessions = 20 } = {}) {
  const perSession = Math.ceil(rows / sessions)
  const bySession = {}
  for (let s = 0; s < sessions; s += 1) {
    const sid = `bench-${String(s).padStart(2, '0')}`
    const list = []
    for (let i = 0; i < perSession; i += 1) {
      const decision = i % 5 === 0 ? 'deny' : i % 7 === 0 ? 'ask' : 'allow'
      list.push({
        ts: `2026-12-15T0${String(i % 10)}:00:${String(i % 60).padStart(2, '0')}.000Z`,
        sid,
        tool: 'bash',
        decision,
        source: 'rules',
        args: `git status ${i}`,
        ms: 1,
      })
    }
    bySession[sid] = list
  }
  const fixture = createFixture({ bySession })
  const url = `${fixture.config.webpanel.routePrefix}/api/summary?date=${fixture.date}`
  const time = async () => {
    const startedAt = performance.now()
    const { res, json } = await fixture.call(url)
    const elapsed = performance.now() - startedAt
    return { elapsed, res, json }
  }
  const cold = await time()
  const hot = await time()
  if (cold.res.status !== 200 || hot.res.status !== 200) {
    throw new Error(`benchSummary 请求失败：cold=${cold.res.status} hot=${hot.res.status}`)
  }
  return { rows, coldMs: cold.elapsed, hotMs: hot.elapsed, total: cold.json?.data?.total }
}
