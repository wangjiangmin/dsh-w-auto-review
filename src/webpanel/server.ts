/**
 * src/webpanel/server.ts —— 人工审查 Web 面板的 HTTP 适配层（M1 只读 + M2 动作）。
 *
 * 契约：docs/design/webpanel-plan.md §5（API）、§7（安全）、§9（动作语义）。
 * 查询/序列化在 `api.js`；本文件只管：Host/Origin 校验、路由分派、安全头、
 * 静态资源（挂载时读入内存）、`POST /api/action` 的写动作。
 *
 * 设计要点：
 * - **不做 token 鉴权**（用户 2026-12-16 明确要求）：面板只监听回环地址 + 人工手动开启，
 *   页面刷新/直接输入地址都必须可用，因此不生成、不读取、不比对、不注入任何 token；
 * - 只注册一条 `kind:'prefix'` 路由（宿主对重复 (kind,path) 直接 throw），内部再分派；
 * - 只接受回环 Host；POST 额外要求同源 Origin + `application/json` + ≤64KB；
 * - 工厂是同步的（静态文件在挂载时一次读完），便于宿主 apply 内直接注册；
 * - 本模块不 import lib/index.js（避免环）。
 */

import { readFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { absoluteScriptPath } from '../commands/index.js'
import { fileSha256 } from '../ledger/ledger.js'
import { createClientApi } from '../client/host-api.js'
import { gate as clientGate } from '../client/panel-runtime.js'
import { createApi } from './api/index.js'
import { createTrustRules, isFullArgsSha } from './trust.js'

/** 默认前缀（与 lib/config.js 的 webpanel.routePrefix 默认值一致）。 */
const DEFAULT_PREFIX = '/wjm-review'

/** 静态文件路由表（§5.6）。 */
const STATIC_ROUTES = Object.freeze({
  '/': { file: 'page.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'page.html', type: 'text/html; charset=utf-8' },
  '/page.js': { file: 'page.js', type: 'text/javascript; charset=utf-8' },
  '/page.css': { file: 'page.css', type: 'text/css; charset=utf-8' },
})

const BODY_LIMIT = 64 * 1024

/**
 * 归一化路由前缀：必须以 `/` 开头、无尾斜杠。
 * @param {unknown} raw
 * @param {any} [logger]
 * @returns {string}
 */
export function normalizePrefix(raw: unknown, logger?: any): string {
  let prefix = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : DEFAULT_PREFIX
  if (!prefix.startsWith('/')) prefix = `/${prefix}`
  prefix = prefix.replace(/\/+$/u, '')
  if (prefix === '') prefix = DEFAULT_PREFIX
  if (prefix !== raw) logger?.debug?.(`[wjm-review] routePrefix 已归一化为 ${prefix}（原值 ${String(raw)}）`)
  return prefix
}

/**
 * 判断 Host/主机名是否回环（127.0.0.1 / localhost / ::1）。
 * 解析不了（缺 Host）时返回 `undefined`，调用方按回环处理并 warn 一次（队长裁定）。
 * @param {unknown} host
 * @returns {boolean | undefined}
 */
export function isLoopbackHost(host: unknown): boolean | undefined {
  if (typeof host !== 'string' || host.trim() === '') return undefined
  let value = host.trim().toLowerCase()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end < 0) return false
    value = value.slice(1, end)
  } else {
    const colon = value.indexOf(':')
    if (colon >= 0) value = value.slice(0, colon)
  }
  return value === '127.0.0.1' || value === 'localhost' || value === '::1'
}

/**
 * 创建 Web 面板（同步：静态资源在挂载时一次读完）。
 *
 * @param {object} options
 * @param {any} options.config 完整插件配置
 * @param {any} [options.logger]
 * @param {any} options.log createAuditLog 实例（需要 listDates/readDate）
 * @param {any} [options.ledger] createScriptLedger 实例
 * @param {any} [options.store] createPanelStore 实例（缺省则不提供 M2 动作）
 * @param {any} [options.ctx] 插件上下文（approve 的路径绝对化需要 workingDirectory）
 * @param {string} [options.pageDir] 静态文件目录（测试用；默认本文件目录）
 * @param {() => Date} [options.now]
 */
export interface WebpanelOptions {
  config?: any
  logger?: any
  log?: any
  ledger?: any
  store?: any
  ctx?: any
  pageDir?: string
  syncAllowedDirs?: any
  services?: any
  sessionToolCalls?: any
  now?: () => Date
}

export interface Webpanel {
  handleRequest: (req: any, res: any, peer?: any) => Promise<any>
  describe: () => any
  info: () => any
  dispose: () => void
  prefix: string
}

export function createWebpanel({ config, logger, log, ledger, store, ctx, pageDir, syncAllowedDirs, services, sessionToolCalls, now = () => new Date() }: WebpanelOptions = {}): Webpanel {
  const wp: any = {
    enabled: true,
    routePrefix: DEFAULT_PREFIX,
    actionLog: '~/.dsh/wjm-review-panel.jsonl',
    pageSize: 30,
    maxLimit: 200,
    exportMaxRows: 5000,
    contextPreviewChars: 4096,
    summaryDays: 30,
    trust: { enabled: false },
    ...(config?.webpanel ?? {}),
  }
  if (wp.trust === null || typeof wp.trust !== 'object') wp.trust = { enabled: false }
  const prefix = normalizePrefix(wp.routePrefix, logger)

  const trustRules = createTrustRules({
    enabled: wp.trust?.enabled === true,
    logger,
    readSnapshot: async () => {
      if (store === undefined) return { trust: new Map(), fingerprint: 'no-store' }
      return store.snapshot()
    },
  })
  const api = createApi({ config: { webpanel: wp }, logger, log, ledger, store, trustRules, sessionToolCalls, now })

  // v0.9.0：客户端通道（会话顶部三态徽标 + 会话级设置弹层）。只读磁盘里的会话覆盖，
  // 写入同一文件，宿主下一次审查即可读到（无缓存）。
  const clientApi = createClientApi({
    config,
    logger,
    ctx,
    prefix,
    ...(typeof syncAllowedDirs === 'function' ? { syncAllowedDirs } : {}),
    ...(services !== undefined ? { services } : {}),
    // 桌面端页面跑在 `dsh-app://app` 下，浏览器拼不出可访问的面板地址；
    // 宿主知道实际监听地址，这里直接把 `webServer.origin` 给出去（取不到时退回请求 Host）。
    origin: () => {
      try {
        const server = ctx?.get?.('webServer')
        return typeof server?.origin === 'string' ? server.origin : ''
      } catch {
        return ''
      }
    },
    now: () => now().getTime(),
    version: (() => {
      try {
        return JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')).version ?? '0.0.0'
      } catch {
        return '0.0.0'
      }
    })(),
  })

  // —— 静态资源：宿主不服务文件，挂载时读入内存（§3 ADR-05）——
  const staticDir = pageDir ?? path.dirname(fileURLToPath(import.meta.url))
  /** @type {Map<string, string | undefined>} */
  const staticFiles = new Map()
  for (const file of ['page.html', 'page.js', 'page.css']) {
    try {
      staticFiles.set(file, readFileSync(path.join(staticDir, file), 'utf8'))
    } catch {
      staticFiles.set(file, undefined)
      logger?.warn?.(`[wjm-review] 静态资源缺失：${path.join(staticDir, file)}（页面不可用，API 仍可用）`)
    }
  }
  /**
   * 页面 HTML 原样返回（无 token 注入：刷新/直达地址都必须可用）。
   *
   * v0.8.4 起静态资源按请求现读磁盘（读失败才退回挂载时的内存快照）：
   * 改 page.js/page.css 后刷新浏览器即可生效，不必重启 DSH（面板代码本身在插件里热重载）。
   */
  function readStatic(file?: any) {
    try {
      return readFileSync(path.join(staticDir, file), 'utf8')
    } catch {
      return staticFiles.get(file)
    }
  }

  let warnedUnparseableHost = false

  // ————————————————————— 响应 —————————————————————

  /** 统一响应头（安全头 + no-store，§7.5）。 */
  function baseHeaders(extra: any = {}) {
    return {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      ...extra,
    }
  }

  /** 写 JSON envelope。 */
  function sendJson(res?: any, status?: any, payload?: any, extraHeaders: any = {}) {
    res.writeHead(status, baseHeaders({ 'content-type': 'application/json; charset=utf-8', ...extraHeaders }))
    res.end(JSON.stringify(payload))
  }

  /** 写纯文本（静态资源缺失/非 API 404 用）。 */
  function sendText(res?: any, status?: any, text?: any, extraHeaders: any = {}) {
    res.writeHead(status, baseHeaders({ 'content-type': 'text/plain; charset=utf-8', ...extraHeaders }))
    res.end(text)
  }

  /** 统一错误 envelope。 */
  function sendError(res?: any, status?: any, code?: any, message?: any, detail?: any, extraHeaders: any = {}) {
    sendJson(res, status, { ok: false, error: { code, message, ...(detail === undefined ? {} : { detail }) } }, extraHeaders)
  }

  /** 查询层结果 → HTTP 响应（HEAD 只回头）。 */
  function reply(res?: any, result?: any, method?: any) {
    if (result.error !== undefined) {
      return sendError(res, result.error.status, result.error.code, result.error.message, result.error.detail)
    }
    if (result.csv !== undefined) {
      res.writeHead(200, baseHeaders({
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${result.csv.filename}"`,
      }))
      res.end(result.csv.body)
      return undefined
    }
    if (method === 'HEAD') {
      res.writeHead(200, baseHeaders({ 'content-type': 'application/json; charset=utf-8' }))
      res.end()
      return undefined
    }
    const payload: any = { ok: true, data: result.data }
    if (result.page !== undefined) payload.page = result.page
    return sendJson(res, 200, payload)
  }

  // ————————————————————— 动作 —————————————————————

  /** 追加动作账本。 */
  async function appendAction(input?: any) {
    if (store === undefined) return { ok: false, reason: 'no-store', message: '面板动作账本不可用' }
    return store.append(input)
  }

  /** POST approve：给脚本建档放行（§5.3.6）。 */
  async function actionApprove(body?: any, res?: any, origin?: any) {
    if (ledger?.enabled !== true) return sendError(res, 409, 'conflict', '脚本档案未启用（config.scriptLedger.enabled=false）')
    let targetPath: any
    if (typeof body?.path === 'string' && body.path.trim() !== '') {
      targetPath = absoluteScriptPath(body.path.trim(), undefined, ctx)
    }
    if (body?.date !== undefined || body?.sid !== undefined || body?.i !== undefined) {
      const located = await api.locateEntry(body)
      if (located.error !== undefined) return sendError(res, located.error.status, located.error.code, located.error.message)
      if (targetPath === undefined) {
        // 优先级（CHG-WP-001）：审计 scriptPaths（不受 argsMaxChars 截断）→ args 提取 → need_path。
        targetPath = Array.isArray(located.row.entry?.scriptPaths) && typeof located.row.entry.scriptPaths[0] === 'string'
          ? located.row.entry.scriptPaths[0]
          : extractPath(located.row.entry?.args)
      }
      if (targetPath === undefined) {
        return sendError(res, 400, 'need_path', '无法从这次调用里提取完整脚本路径，请显式提供 path', {
          hint: '面板只能对命令行/参数里的脚本路径建档',
        })
      }
    }
    if (targetPath === undefined) {
      return sendError(res, 400, 'need_path', 'approve 需要 path，或 date/sid/i 指向一条可提取脚本路径的审计记录')
    }
    const sha256 = await fileSha256(targetPath)
    if (sha256 === undefined) return sendError(res, 409, 'conflict', `读不到脚本，无法建档：${targetPath}`)
    let size = 0
    try {
      size = (await fsp.stat(targetPath)).size
    } catch {
      size = 0
    }
    const previous = await ledger.find(targetPath)
    const reason = typeof body?.reason === 'string' && body.reason.trim() !== ''
      ? body.reason.trim().slice(0, 300)
      : '面板人工签发，未附用途说明'
    await ledger.record({ path: targetPath, sha256, size, decision: 'allow', source: 'user', reason, summary: reason })
    const updated = !(previous !== undefined && previous.sha256 === sha256)
    await appendAction({ action: 'approve', target: { path: targetPath, sha256 }, note: reason, origin })
    return sendJson(res, 200, {
      ok: true,
      data: {
        action: 'approve',
        result: { sha256, path: targetPath, decision: 'allow', updated },
        ledger: { count: Number(ledger.count?.() ?? 0) },
      },
    })
  }

  /** POST revoke：撤销建档。 */
  async function actionRevoke(body?: any, res?: any, origin?: any) {
    if (ledger?.enabled !== true) return sendError(res, 409, 'conflict', '脚本档案未启用（config.scriptLedger.enabled=false）')
    const sha = typeof body?.sha256 === 'string' ? body.sha256.trim() : ''
    const rawPath = typeof body?.path === 'string' ? body.path.trim() : ''
    if (sha === '' && rawPath === '') return sendError(res, 400, 'bad_request', 'revoke 需要 sha256 或 path')
    if (sha !== '' && !/^[0-9a-f]{64}$/iu.test(sha)) return sendError(res, 400, 'bad_request', 'sha256 必须是 64 位十六进制')
    const target = rawPath === '' ? undefined : absoluteScriptPath(rawPath, undefined, ctx)
    const removed = await ledger.revoke({
      ...(sha === '' ? {} : { sha256: sha.toLowerCase() }),
      ...(target === undefined ? {} : { path: target }),
    })
    if (removed === 0) return sendError(res, 409, 'conflict', '档案里没有匹配项（可能已被撤销）')
    await appendAction({
      action: 'revoke',
      target: { ...(sha === '' ? {} : { sha256: sha.toLowerCase() }), ...(target === undefined ? {} : { path: target }) },
      origin,
    })
    return sendJson(res, 200, {
      ok: true,
      data: { action: 'revoke', result: { removed }, ledger: { count: Number(ledger.count?.() ?? 0) } },
    })
  }

  /** POST trust / trust-clear：精确（工具 + 64 位完整参数哈希）白名单。 */
  async function actionTrust(body?: any, res?: any, origin?: any) {
    if (store === undefined) return sendError(res, 409, 'conflict', '面板动作账本不可用（webpanel.actionLog 未启用）')
    const tool = typeof body?.tool === 'string' ? body.tool : ''
    const argsSha = typeof body?.argsSha === 'string'
      ? body.argsSha
      : (typeof body?.argsShaFull === 'string' ? body.argsShaFull : '')
    if (!/^[A-Za-z0-9_.:-]{1,64}$/u.test(tool)) return sendError(res, 400, 'bad_request', 'tool 格式不合法')
    if (!isFullArgsSha(argsSha)) {
      return sendError(res, 400, 'bad_request', 'argsSha 必须是 64 位完整参数哈希（16 位摘要不能用于信任匹配）')
    }
    // 从某条旧审计记录发起的信任：旧行没有 argsShaFull → 明确 409（CHG-WP-001）。
    if (body?.date !== undefined || body?.sid !== undefined || body?.i !== undefined) {
      const located = await api.locateEntry(body)
      if (located.error !== undefined) return sendError(res, located.error.status, located.error.code, located.error.message)
      if (!isFullArgsSha(located.row.entry?.argsShaFull)) {
        return sendError(res, 409, 'conflict', '该审计记录来自旧版本，没有 64 位完整参数哈希，不支持加入信任', {
          hint: '只支持新审计行（含 argsShaFull）',
        })
      }
      if (located.row.entry.argsShaFull !== argsSha) return sendError(res, 400, 'bad_request', 'argsSha 与目标审计记录不一致')
    }
    const snapshot = await store.snapshot()
    const exists = snapshot.trust.get(`${tool}\u0000${argsSha}`) !== undefined
    if (body?.clear === true) {
      if (!exists) return sendError(res, 409, 'conflict', '没有匹配的信任规则（可能已撤销）')
      const written = await appendAction({ action: 'trust-clear', target: { tool, argsSha }, note: body?.note, origin })
      if (written.ok !== true) return sendError(res, 409, 'conflict', written.message)
      const next = await store.snapshot()
      return sendJson(res, 200, { ok: true, data: { action: 'trust', result: { rules: next.trust.size } } })
    }
    if (exists) return sendError(res, 409, 'conflict', '该（工具 + 参数）已在信任规则里')
    const written = await appendAction({ action: 'trust', target: { tool, argsSha }, note: body?.note, origin })
    if (written.ok !== true) return sendError(res, 409, 'conflict', written.message)
    const next = await store.snapshot()
    return sendJson(res, 200, { ok: true, data: { action: 'trust', result: { rules: next.trust.size } } })
  }

  /** POST mark-misjudge / mark-clear：误判标记（只影响面板展示）。 */
  async function actionMark(body?: any, res?: any, origin?: any) {
    if (store === undefined) return sendError(res, 409, 'conflict', '面板动作账本不可用（webpanel.actionLog 未启用）')
    const date = typeof body?.date === 'string' ? body.date : ''
    const sid = typeof body?.sid === 'string' ? body.sid : ''
    const i = Number(body?.i)
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || date.includes('..') || !/^[A-Za-z0-9._-]{1,80}$/u.test(sid)
      || sid.includes('..') || !Number.isInteger(i) || i < 0) {
      return sendError(res, 400, 'bad_request', 'mark-misjudge 需要合法的 date、sid、i')
    }
    const snapshot = await store.snapshot()
    const exists = snapshot.marks.get(`${date}\u0000${sid}\u0000${i}`) !== undefined
    if (body?.clear === true) {
      if (!exists) return sendError(res, 409, 'conflict', '该条目没有误判标记（可能已取消）')
      const written = await appendAction({ action: 'mark-clear', target: { date, sid, i }, origin })
      if (written.ok !== true) return sendError(res, 409, 'conflict', written.message)
      return sendJson(res, 200, { ok: true, data: { action: 'mark-misjudge', result: { misjudge: false } } })
    }
    const located = await api.locateEntry({ date, sid, i })
    if (located.error !== undefined) return sendError(res, located.error.status, located.error.code, located.error.message)
    if (exists) {
      return sendJson(res, 200, { ok: true, data: { action: 'mark-misjudge', result: { misjudge: true, deduped: true } } })
    }
    const written = await appendAction({ action: 'mark', target: { date, sid, i }, note: body?.note, origin })
    if (written.ok !== true) return sendError(res, 409, 'conflict', written.message)
    return sendJson(res, 200, { ok: true, data: { action: 'mark-misjudge', result: { misjudge: true } } })
  }

  /** POST /api/action 分派。 */
  async function handleAction(res?: any, body?: any, origin?: any) {
    const action = typeof body?.action === 'string' ? body.action : ''
    try {
      if (action === 'approve') return await actionApprove(body, res, origin)
      if (action === 'revoke') return await actionRevoke(body, res, origin)
      if (action === 'trust') return await actionTrust(body, res, origin)
      if (action === 'mark-misjudge') return await actionMark(body, res, origin)
      return sendError(res, 400, 'bad_request', 'action 只能是 approve | revoke | trust | mark-misjudge')
    } catch (error) {
      logger?.warn?.(`[wjm-review] 面板动作失败（${action}）：${error?.stack ?? error}`)
      if (!res.headersSent) return sendError(res, 500, 'internal', '面板动作执行失败（详见宿主日志）')
      return undefined
    }
  }

  // ————————————————————— 请求入口 —————————————————————

  /**
   * 同源判断（POST 用）：Origin 缺省放行，有值则必须与 Host 同源；
   * 回环 Host 免登录（v0.8.2），非回环 Host 必须具备 DSH 已认证的 Peer（remote 设备）。
   * @param {any} req
   * @param {any} [peer]
   */
  function isSameOrigin(req?: any, peer?: any) {
    const origin = req.headers?.origin
    if (typeof origin !== 'string' || origin === '') return true
    let parsed: any
    try {
      parsed = new URL(origin)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = req.headers?.host
    if (typeof host === 'string' && host !== '' && parsed.host.toLowerCase() !== host.toLowerCase()) return false
    return isLoopbackHost(parsed.host) !== false || peer !== undefined
  }

  /** 读取 JSON body（≤64KB；非 JSON → 415）。 */
  async function readJsonBody(req?: any) {
    const type = String(req.headers?.['content-type'] ?? '')
    if (!/^application\/json\b/iu.test(type.trim())) {
      return { error: { status: 415, code: 'unsupported_media_type', message: 'POST body 必须是 application/json' } }
    }
    const chunks: any = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > BODY_LIMIT) return { error: { status: 400, code: 'bad_request', message: '请求体超过 64KB' } }
      chunks.push(chunk)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    if (text.trim() === '') return { error: { status: 400, code: 'bad_request', message: '请求体不能为空' } }
    try {
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { error: { status: 400, code: 'bad_request', message: '请求体必须是 JSON 对象' } }
      }
      return { body: parsed }
    } catch {
      return { error: { status: 400, code: 'bad_request', message: '请求体不是合法 JSON' } }
    }
  }

  /**
   * 主入口：宿主 webServer 的 handler（也可直接挂到 node:http 做 B 方案）。
   * @param {any} req
   * @param {any} res
   * @param {any} [peer] DSH 路由准入后传入的已认证 Peer（非回环 Host 时必须存在）
   */
  async function handleRequest(req?: any, res?: any, peer?: any) {
    try {
      const method = String(req.method ?? 'GET').toUpperCase()
      let url: any
      try {
        url = new URL(String(req.url ?? '/'), 'http://127.0.0.1')
      } catch {
        return sendError(res, 400, 'bad_request', '请求路径不合法')
      }

      // ① Host 必须回环（DNS rebinding 防护）；解析不了按回环处理并 warn 一次（队长裁定）。
      //    非回环 Host 仅在 DSH 路由已准入（传入 Peer，即该设备已登录 DSH）时放行。
      const loop = isLoopbackHost(req.headers?.host)
      if (loop === false && peer === undefined) {
        return sendError(res, 403, 'forbidden', '只允许从回环地址访问面板（远程设备请先登录 DSH）')
      }
      if (loop === undefined && !warnedUnparseableHost) {
        warnedUnparseableHost = true
        logger?.warn?.('[wjm-review] 请求缺少可解析的 Host 头，按回环处理（仍要求回环来源）')
      }

      const pathname = url.pathname
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
        return sendError(res, 404, 'not_found', '面板路径不存在')
      }
      const rest = pathname.slice(prefix.length)
      if (rest === '') {
        // `GET <prefix>`（无尾斜杠）：302 到 `<prefix>/`，否则相对资源会解析到站点根。
        res.writeHead(302, baseHeaders({ location: `${prefix}/${url.search}` }))
        res.end()
        return undefined
      }

      // ①.5 运行时开关（v0.9.0 t3）：面板可在运行时“停”掉，页面与业务 API 一律 503；
      //     例外是 `/api/plugin/*`（徽标/设置面板靠它，否则关了就再也打不开）。
      //     配置项 webpanel.enabled=false 是更外层的 kill switch（宿主压根不挂路由），不在此处。
      {
        const g = clientGate({ rest })
        if (g.serve === false) {
          if (rest.startsWith('/api/')) {
            return sendError(res, 503, 'panel_disabled', '人工审查面板已在运行时关闭（右侧设置面板可重新开启）')
          }
          return sendText(res, 503, '人工审查面板已在运行时关闭。\n请在 DSH 右侧设置面板（或会话顶部徽标弹层）里重新开启。')
        }
      }

      // ② 静态资源
      const staticRoute = STATIC_ROUTES[rest]
      if (staticRoute !== undefined) {
        if (method !== 'GET' && method !== 'HEAD') {
          return sendError(res, 403, 'forbidden', '静态资源只支持 GET/HEAD')
        }
        const body = readStatic(staticRoute.file)
        if (body === undefined) return sendText(res, 500, '页面资源缺失（面板静态目录找不到 page.html/page.js/page.css）')
        res.writeHead(200, baseHeaders({ 'content-type': staticRoute.type }))
        res.end(method === 'HEAD' ? undefined : body)
        return undefined
      }

      // ②.5 客户端通道（v0.9.0）：插件状态 / 会话级设置 / 徽标图标。
      //   回环 Host 校验已在①完成；POST 额外要求同源 + application/json + ≤64KB。
      //   注意：这一段只做转发与传输层校验，状态编排在 lib/client/host-api.js。
      if (rest.startsWith('/api/plugin/')) {
        let body: any
        if (method === 'POST') {
          if (!isSameOrigin(req, peer)) return sendError(res, 403, 'forbidden', 'POST 必须来自同源页面')
          const contentType = String(req.headers?.['content-type'] ?? '').toLowerCase()
          if (!contentType.startsWith('application/json')) {
            return sendError(res, 415, 'unsupported_media_type', 'POST 只接受 application/json（挡掉表单/文本跨站提交）')
          }
          const parsed = await readJsonBody(req)
          if (parsed.error !== undefined) {
            return sendError(res, parsed.error.status, parsed.error.code, parsed.error.message)
          }
          body = parsed.body
        } else if (method !== 'GET' && method !== 'HEAD') {
          return sendError(res, 405, 'method_not_allowed', '该端点只支持 GET/HEAD/POST', undefined, { allow: 'GET, HEAD, POST' })
        }
        const host = String(req.headers?.host ?? '127.0.0.1')
        const outcome: any = await clientApi.handle({ rest, method, searchParams: url.searchParams, body, origin: `http://${host}` })
        if (outcome.file !== undefined) {
          res.writeHead(200, baseHeaders({ 'content-type': outcome.file.type, 'cache-control': 'max-age=300' }))
          res.end(method === 'HEAD' ? undefined : outcome.file.buffer)
          return undefined
        }
        return reply(res, outcome, method)
      }

      // ③ API
      if (!rest.startsWith('/api/')) return sendText(res, 404, '面板路径不存在')
      const name = rest.slice('/api/'.length)
      if (name === 'action') {
        if (method !== 'POST') {
          return sendError(res, 405, 'method_not_allowed', '该端点只支持 POST', undefined, { allow: 'POST' })
        }
        if (!isSameOrigin(req, peer)) return sendError(res, 403, 'forbidden', 'POST 必须来自同源页面')
        const contentType = String(req.headers?.['content-type'] ?? '').toLowerCase()
        if (!contentType.startsWith('application/json')) {
          return sendError(res, 415, 'unsupported_media_type', 'POST 只接受 application/json（挡掉表单/文本跨站提交）')
        }
        const parsed = await readJsonBody(req)
        if (parsed.error !== undefined) {
          return sendError(res, parsed.error.status, parsed.error.code, parsed.error.message)
        }
        return await handleAction(res, parsed.body, req.socket?.remoteAddress)
      }
      if (!['summary', 'entries', 'entry', 'ledger', 'export'].includes(name)) {
        return sendError(res, 404, 'not_found', '未知的 API 路径')
      }
      if (method !== 'GET' && method !== 'HEAD') {
        return sendError(res, 403, 'forbidden', '只读端点只支持 GET/HEAD（写动作只允许 POST /api/action）')
      }
      const params = url.searchParams
      if (name === 'summary') return reply(res, await api.summary(params), method)
      if (name === 'entries') return reply(res, await api.entries(params), method)
      if (name === 'entry') return reply(res, await api.entry(params), method)
      if (name === 'ledger') return reply(res, await api.scriptLedger(params), method)
      return reply(res, await api.exportData(params), method)
    } catch (error) {
      logger?.warn?.(`[wjm-review] 面板请求失败：${error?.stack ?? error}`)
      if (!res.headersSent) return sendError(res, 500, 'internal', '面板内部错误（详见宿主日志）')
      try {
        res.end()
      } catch {
        // 已断开
      }
      return undefined
    }
  }

  /** 供 `/auto-review panel` 与测试使用的描述信息（不含任何凭据）。 */
  function describe() {
    return {
      prefix,
      actionLog: store?.file ?? wp.actionLog,
      routes: [
        `${prefix}/`,
        `${prefix}/page.js`,
        `${prefix}/page.css`,
        `${prefix}/api/summary`,
        `${prefix}/api/entries`,
        `${prefix}/api/entry`,
        `${prefix}/api/ledger`,
        `${prefix}/api/export`,
        `${prefix}/api/action`,
        `${prefix}/api/plugin/state`,
        `${prefix}/api/plugin/session-settings`,
        `${prefix}/api/plugin/session-reset`,
        `${prefix}/api/plugin/icon/off`,
        `${prefix}/api/plugin/icon/default`,
        `${prefix}/api/plugin/icon/unsupervised`,
        `${prefix}/api/plugin/global`,
        `${prefix}/api/plugin/webpanel`,
      ],
    }
  }

  function info() {
    return describe()
  }

  return { handleRequest, describe, info, dispose: () => {}, prefix }
}

/** 从已打码的 args 摘要里粗提脚本路径（approve 兜底）。 */
function extractPath(args?: any) {
  if (typeof args !== 'string' || args === '') return undefined
  const match = args.match(/(?:[A-Za-z]:[\\/]|\/)[^\s'"`;|&<>]+\.(?:mjs|cjs|js|ts|ps1|sh|py|bat|cmd)\b/iu)
  return match === null ? undefined : match[0]
}
