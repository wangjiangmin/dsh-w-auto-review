/**
 * src/commands/status.ts —— `/auto-review` 的 status/help 渲染、脚本路径解析与日志渲染。
 *
 * 从旧 lib/commands.js 拆出（子命令 help/status/log 的渲染部分）：文案与字段口径逐字保持，
 * 包括「status 必须展示会话合并后的模式（含来源/档位）」这条 2026-12-17 的行为。
 */
import path from 'node:path'

import { resolveRoute } from '../review/index.js'
import { wslUncPathOf } from '../review/wsl.js'

/** `/auto-review help` 的帮助正文（模块级常量，命令层与「未知子命令」提示共用）。 */
export const HELP_TEXT = [
  '[auto-review] 自动审查插件 · 命令帮助',
  '',
  '用法：/auto-review <子命令> [参数]',
  '',
  '  status                       开关 / 审批策略 / 审查路由 / 配额 / 本会话统计 / 今日审计条数',
  '  doctor                       七项自检（监听、inject、llm、路由、AST、状态文件目录、日志目录）',
  '  model [provider/model]       查看当前审查路由；给出 provider/model 则临时覆盖本次进程',
  '  log [n | YYYY-MM-DD | session_id]  查看审计日志（默认今日最近 20 条）',
  '  ast                          语言能力表：哪些能解析、哪些有规则、哪些如实跳过',
  '  aststat [days]               AST 统计：想放行/想拒绝/灰区与一致性（默认 7 天）',
  '  approve <path> [--note 说明] 人工签发脚本：内容不变时下次直接放行，不再送审全文',
  '  ledger [n]                   列出脚本档案（默认最近 20 条）',
  '  revoke <path|sha256>         撤销某脚本的档案（下次执行重新审查）',
  '  panel [on|off]               查看当前面板状态与访问地址；on/off 在运行时开关（回环免登录；远程设备需先登录 DSH）',
  '  auto on|off|stat             自主续跑（创建/暂停宿主 goal，带护栏），不是审查开关',
  '  help                         显示本帮助',
  '',
  '注意区分：panel on/off 只管 Web 面板；审查本身的启停只能由宿主「插件管理」控制（禁用/启用后需重挂载）。',
  '规则层直通的调用（只读、工作区内写入/删除、常规遍历）不会出现在审计日志里；',
  '审计日志只记录「送审 / 规则拒绝 / 命中危险模式」的调用。',
].join('\n')

/**
 * 把命令里给的脚本路径解析成可读的绝对路径（支持相对 cwd、`~/`、WSL 的 POSIX 路径）。
 * 0.8.0：导出给 Web 面板 `approve` 复用（路径绝对化单点，禁止面板自己拼路径）。
 */
export function absoluteScriptPath(raw: any, session: any, ctx: any): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const text = raw.trim()
  let cwd = ''
  try {
    cwd = ctx?.workingDirectory?.get?.(session) ?? session?.header?.cwd ?? ''
  } catch {
    cwd = ''
  }
  const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
  const unc = wslUncPathOf(text, base)
  if (unc !== undefined) return unc
  if (path.isAbsolute(text)) return path.normalize(text)
  if (text.startsWith('~/') || text.startsWith('~\\')) {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
    return path.join(home, text.slice(2))
  }
  return path.resolve(base, text)
}

/** 日期形态（YYYY-MM-DD）。 */
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** `log` 默认展示条数。 */
export const DEFAULT_LOG_LINES = 20

/** 指定日期时默认展示条数。 */
export const DEFAULT_DATE_LINES = 50

/** 单条日志理由的最大展示字符数。 */
export const REASON_PREVIEW = 120

/** 取当天本地日期 YYYY-MM-DD。 */
export function todayOf(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 截断展示文本。 */
export function preview(text: unknown, max: number = REASON_PREVIEW): string {
  if (typeof text !== 'string') return ''
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 最近一条用户消息（截断），作为档案的「当时目标」。 */
export function lastUserText(session: any, max: number): string {
  let messages: any[] = []
  try {
    const derived = session?.deriveMessages?.()
    if (Array.isArray(derived)) messages = derived
  } catch {
    messages = []
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'user') continue
    const content = message?.content
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((block: any) => (block?.type === 'text' || block?.type === 'input_text' ? String(block.text ?? '') : '')).join('')
        : ''
    const clean = text.trim().replace(/\s+/gu, ' ')
    if (clean !== '') return clean.slice(0, max)
  }
  return ''
}

/** 审计日志行的最小形状（只用到渲染需要的字段）。 */
export interface AuditRowLike {
  ts?: unknown
  sid?: unknown
  decision?: unknown
  tool?: unknown
  source?: unknown
  ms?: unknown
  scope?: unknown
  fromCache?: unknown
  args?: unknown
  reason?: unknown
  rule?: unknown
  outside?: unknown
  context?: unknown
  contextTruncated?: unknown
}

/**
 * 渲染日志条目列表。
 */
export function renderLog(rows: AuditRowLike[], heading: string): string {
  if (!Array.isArray(rows) || rows.length === 0) {
    return `${heading}\n（没有记录）`
  }
  const lines = rows.map((row) => {
    const ts = typeof row?.ts === 'string' ? row.ts.replace('T', ' ').replace('Z', '') : '?'
    const sid = typeof row?.sid === 'string' && row.sid !== '' ? row.sid : ''
    const parts: string[] = [
      ts,
      sid === '' ? 'sid=?' : `sid=${sid.slice(0, 8)}`,
      String(row?.decision ?? '?'),
      `tool=${String(row?.tool ?? '?')}`,
      `source=${String(row?.source ?? '?')}`,
    ]
    if (Number.isFinite(row?.ms as number)) parts.push(`${Math.round(Number(row.ms))}ms`)
    if (row?.scope === 'subagent') parts.push('subagent')
    if (row?.fromCache === true) parts.push('cache')
    const what = typeof row?.args === 'string' && row.args.trim() !== '' ? row.args.trim() : ''
    const reason = row?.source === 'rules' ? '' : preview(row?.reason)
    const rule = typeof row?.rule === 'string' && row.rule.trim() !== '' ? row.rule.trim() : ''
    const outside = Array.isArray(row?.outside) && row.outside.length > 0 ? row.outside : []
    const head = `- ${parts.join(' | ')}`
    const body = what === '' ? '' : `\n  调用：${preview(what, 200)}`
    const ruleLine = rule === '' ? '' : `\n  规则：${preview(rule, 120)}`
    const outsideLine = outside.length === 0 ? '' : `\n  越界：${outside.map((p: any) => preview(String(p), 100)).join('、')}`
    const contextText = typeof row?.context === 'string' && row.context !== '' ? row.context : ''
    const contextLine = contextText === ''
      ? ''
      : `\n  上下文：${preview(contextText.replace(/\s+/gu, ' ').trim(), 280)}${row?.contextTruncated === true ? '…（已截断）' : ''}`
    return `${head}${body}${ruleLine}${outsideLine}${contextLine}${reason === '' ? '' : `\n  理由：${reason}`}`
  })
  return `${heading}（${rows.length} 条）\n${lines.join('\n')}`
}

/** 尝试解析当前生效的审查路由（失败不抛，返回中文说明）。 */
export function routeText(ctx: any, config: any, state: any, session: any): { text: string; source?: string } {
  if (session === undefined || session === null) return { text: '未配置（命令没有归属会话）' }
  try {
    // resolveRoute 只用到 exec.agent.session，这里给最小 exec 桩。
    const route = resolveRoute(ctx, { agent: { session }, name: '__status__', arguments: {} }, config, state)
    return { text: `${route.provider}/${route.model}（来源：${route.source}）`, source: route.source }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { text: `未配置（${preview(detail, 200)}）` }
  }
}

/** 一行式自主模式摘要（详细用 /auto-review auto stat）。 */
export function autonomyText(autonomy: any, ctx: any): string {
  if (autonomy === undefined || typeof autonomy.stat !== 'function') return '不可用'
  try {
    const lines = String(autonomy.stat({ ctx, agent: undefined, session: undefined })).split('\n')
    // status 行自带「自主模式：」前缀，这里去掉重复前缀
    return String(lines[0] ?? '未知').replace(/^自主模式[:：]\s*/, '')
  } catch {
    return '未知'
  }
}

/** statusText 所需依赖（与旧命令闭包同名同义）。 */
export interface StatusDeps {
  ctx: any
  config: any
  state: any
  log?: any
  autonomy?: any
}

/**
 * 组装 status 文本。
 *
 * @param deps 命令依赖
 * @param session 归属会话
 * @param effective 会话合并配置（调用方已 await effectiveConfigOf(session)）；缺省用全局 config
 */
export async function statusText(deps: StatusDeps, session: any, effective?: any): Promise<string> {
  const { ctx, config, state, log, autonomy } = deps
  const cfg = effective !== null && typeof effective === 'object' ? effective : config
  const override = typeof ctx?.approval?.overrideOf === 'function' ? ctx.approval.overrideOf(session) : undefined
  const policy = override ?? ctx?.approval?.config?.policy ?? '未知'
  const policySource = override === undefined || override === null ? 'profile 默认' : '会话覆盖'
  const limit = Number(config?.maxReviewsPerMinute) > 0 ? Math.floor(Number(config.maxReviewsPerMinute)) : 10
  const remaining = session === undefined || session === null ? limit : state.remaining(session)
  const stats = typeof state?.stats === 'function'
    ? state.stats(session)
    : { reviews: 0, allows: 0, denies: 0, asks: 0, cacheHits: 0, avgMs: 0 }

  let today = { total: 0, deny: 0, ask: 0 }
  try {
    if (typeof log?.countDate === 'function') {
      today = await log.countDate(todayOf())
    } else {
      const rows = typeof log?.tailDate === 'function' ? await log.tailDate(todayOf()) : []
      today = {
        total: rows.length,
        deny: rows.filter((row: any) => row?.decision === 'deny').length,
        ask: rows.filter((row: any) => row?.decision === 'ask').length,
      }
    }
  } catch {
    // 审计日志不可读不影响 status 的其他部分。
  }

  const route = routeText(ctx, config, state, session)
  const mode = String(cfg?.mode ?? 'default')
  const modeSource = cfg?.modeSource === 'session' || cfg?.modeSource === 'sandbox' || cfg?.modeSource === 'global'
    ? cfg.modeSource
    : 'global'
  const sandboxMode = typeof cfg?.sandboxMode === 'string' && cfg.sandboxMode !== '' ? cfg.sandboxMode : null
  return [
    '自动审查（w-auto-review）',
    `- 开关：${cfg?.enabled === true ? '已开启' : '已关闭'}（由宿主插件管理控制；会话级可覆盖）`,
    `- 模式：${mode}（来源：${modeSource}）`,
    `- 沙箱档位：${sandboxMode ?? '未知'}`,
    `- 跟随权限：${cfg?.modeFollowsSandbox === false ? '关' : '开'}`,
    `- 审批策略：${String(policy)}（来源：${policySource}；ask 在 never 下会被自动拒绝）`,
    `- 审查路由：${route.text}`,
    `- 配额剩余：${remaining} / ${limit}（每分钟每会话）`,
    `- 本会话统计：审查 ${stats.reviews} 次｜放行 ${stats.allows}｜拒绝 ${stats.denies}` +
      `｜人工确认 ${stats.asks}｜缓存命中 ${stats.cacheHits}｜平均 ${stats.avgMs}ms`,
    `- 今日审计：${today.total} 条（拒绝 ${today.deny}｜人工确认 ${today.ask}）`,
    `- 自主模式：${autonomyText(autonomy, ctx)}`,
    `- 状态文件：${String(config?.stateFile ?? '')}`,
    `- 审计目录：${String(config?.logDir ?? '')}`,
  ].join('\n')
}
