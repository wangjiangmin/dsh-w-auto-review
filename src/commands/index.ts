/**
 * src/commands/index.ts —— `/auto-review` 命令实现（旧 lib/commands.js，契约 §8，行为见方案 §9）。
 *
 * 子命令：help | status | doctor | model [provider/model] | on | off | auto on|off|stat
 *        | approve <path> [--note 说明] | ledger [n] | revoke <path|sha256> | panel [on|off]
 *        | ast | aststat [days] | log [n|date|session_id]
 * （无会话级 on/off：插件开关由宿主「插件管理」控制；auto 是自主续跑的护栏，不是审查开关）
 * 返回统一为 `{kind:'success'|'error', text}`，文案全中文。
 *
 * 本模块不直接读配置文件，也不做审查：状态来自 state、日志来自 log、路由解析来自 review/route、
 * 自检来自 doctor 回调（由 index.ts 注入，便于测试）。status/log 的渲染拆到 ./status.ts。
 */
import { promises as fsp } from 'node:fs'

import { fileSha256 } from '../ledger/index.js'
import { collectAstStats, renderAstStats } from '../ast/aststat.js'
import { ruleCounts } from '../ast/index.js'
import { languageCapabilities } from '../shared/languages.js'
import {
  DATE_RE,
  DEFAULT_DATE_LINES,
  DEFAULT_LOG_LINES,
  HELP_TEXT,
  absoluteScriptPath,
  preview,
  renderLog,
  routeText,
  statusText,
  todayOf,
} from './status.js'
import type { DoctorReport } from '../doctor.js'

export { absoluteScriptPath }

/** 命令返回值（宿主 CommandDescriptor 的形状）。 */
export interface CommandResult {
  kind: 'success' | 'error'
  text: string
}

/** 自检回调（index.ts 注入，闭包已绑定 ctx/config/state/inject）。 */
export type DoctorRunner = (options?: { session?: any }) => Promise<DoctorReport>

/** 面板回调：无参查状态，'on'|'off' 运行时开关。 */
export type PanelController = (mode?: string) => any

export interface CreateAutoReviewCommandOptions {
  ctx: any
  config: any
  state: any
  log?: any
  doctor?: DoctorRunner
  /** 持久化回调；缺省时状态只存在于内存。 */
  persist?: () => Promise<void>
  autonomy?: any
  ledger?: any
  panel?: PanelController
  effectiveConfigOf?: (session: any) => Promise<any>
}

/**
 * 创建 `/auto-review` 命令定义。
 */
export function createAutoReviewCommand(options: CreateAutoReviewCommandOptions) {
  const { ctx, config, state, log, doctor, persist, autonomy, ledger, panel, effectiveConfigOf } = options

  /** 从命令请求里取会话（命令可能在无会话上下文里执行）。 */
  const sessionOf = (request: any) => request?.agent?.session

  /**
   * 持久化：缺省或失败都只影响下次启动，不影响本次命令结果。
   */
  async function save(): Promise<void> {
    if (typeof persist !== 'function') return
    try {
      await persist()
    } catch {
      // index.ts 的 persist 自己已 warn；这里再兜一层，避免命令失败。
    }
  }

  /**
   * 命令主入口。
   *
   * @param request `{commandId, agent, rawInput, attachments, signal}`
   */
  async function handler(request: any): Promise<CommandResult> {
    const session = sessionOf(request)
    // 宿主的 `rawInput` 是「去掉命令名之后的参数」：`/auto-review doctor` → `" doctor"`。
    // 兼容裸调用（rawInput 里可能带命令名本身），两种形态都要能解析。
    const raw = String(request?.rawInput ?? '').trim()
    const tokens = raw === '' ? [] : raw.split(/\s+/u).filter((token) => token !== '')
    const first = (tokens[0] ?? '').replace(/^\/+/u, '').toLowerCase()
    const leadingIsName = first === 'auto-review'
    const sub = ((leadingIsName ? tokens[1] : first) ?? 'status').toLowerCase()
    const args: string[] = leadingIsName ? tokens.slice(2) : tokens.slice(1)

    try {
      switch (sub) {
        case 'help':
        case '?': {
          return { kind: 'success', text: HELP_TEXT }
        }

        case 'status': {
          // 2026-12-17 模式跟随沙箱：status 必须展示会话合并后的模式（含来源/档位），不能只读全局 config。
          let merged: any
          if (typeof effectiveConfigOf === 'function') {
            try {
              merged = await effectiveConfigOf(session)
            } catch {
              merged = undefined
            }
          }
          return { kind: 'success', text: await statusText({ ctx, config, state, log, autonomy }, session, merged) }
        }

        case 'on':
        case 'off': {
          return {
            kind: 'error',
            text: '[auto-review] 不支持会话级开关：审查开关只能由宿主「插件管理」控制（禁用/启用插件后需重挂载）。',
          }
        }

        case 'auto': {
          if (autonomy === undefined || typeof autonomy.start !== 'function') {
            return { kind: 'error', text: '[auto-review] 自主模式不可用：命令层没有拿到 autonomy 控制器。' }
          }
          const action = (args[0] ?? 'stat').toLowerCase()
          const agent = request?.agent
          if (action === 'on' || action === 'start' || action === '开启') {
            const result = autonomy.start({ ctx, agent, session })
            return { kind: result.ok ? 'success' : 'error', text: result.text }
          }
          if (action === 'off' || action === 'stop' || action === '关闭') {
            const result = autonomy.stop({ ctx, agent, session })
            return { kind: result.ok ? 'success' : 'error', text: result.text }
          }
          if (action === 'stat' || action === 'status' || action === '状态') {
            return { kind: 'success', text: autonomy.stat({ ctx, agent, session }) }
          }
          return {
            kind: 'error',
            text: `[auto-review] 未知的自主模式动作："${action}"。用法：/auto-review auto on｜off｜stat`,
          }
        }

        case 'doctor': {
          if (typeof doctor !== 'function') {
            return { kind: 'error', text: '[auto-review] 自检不可用：命令层没有拿到 doctor 回调。' }
          }
          const report = await doctor({ session })
          const checks = Array.isArray(report?.checks) ? report.checks : []
          const lines = checks.map((check) => {
            const mark = check?.ok === true ? '✔' : '✖'
            const fix = check?.ok === true || typeof check?.fix !== 'string' || check.fix === ''
              ? ''
              : `\n    修复：${check.fix}`
            return `${mark} ${String(check?.id ?? '?')}：${String(check?.detail ?? '')}${fix}`
          })
          // 头行按实际通过数渲染：硬编码数字会在加检查项后立刻说谎。
          const passed = checks.filter((check) => check?.ok === true).length
          const head = report?.ok === true
            ? `自检通过（${passed}/${checks.length}）`
            : `自检发现问题（通过 ${passed}/${checks.length}）`
          return {
            kind: report?.ok === true ? 'success' : 'error',
            text: [`自动审查自检（${head}）`, ...lines].join('\n'),
          }
        }

        case 'model': {
          if (args.length === 0) {
            const route = routeText(ctx, config, state, session)
            const override = typeof state?.routeOverride === 'function' ? state.routeOverride(session) : undefined
            const overrideText = override === undefined || override === null
              ? '（未设置会话级覆盖）'
              : `${override.provider}/${override.model}（来源：${String(override.source ?? 'session')}）`
            return {
              kind: 'success',
              text: [
                `当前审查路由：${route.text}`,
                `会话级覆盖：${overrideText}`,
                '用法：/auto-review model <provider>/<model>｜/auto-review model reset',
              ].join('\n'),
            }
          }
          const rawModel = args[0]
          if (rawModel === 'reset' || rawModel === 'clear' || rawModel === 'default' || rawModel === '默认') {
            state.setRouteOverride(session ?? undefined, null)
            await save()
            return { kind: 'success', text: '已清除会话级审查路由覆盖，回退到 profile / 会话路由。' }
          }
          const slash = rawModel.indexOf('/')
          const provider = slash > 0 ? rawModel.slice(0, slash).trim() : ''
          const model = slash > 0 ? rawModel.slice(slash + 1).trim() : ''
          if (provider === '' || model === '') {
            return {
              kind: 'error',
              text: `[auto-review] 路由格式不正确："${rawModel}"。用法：/auto-review model <provider>/<model>`,
            }
          }
          if (session === undefined || session === null) {
            return { kind: 'error', text: '[auto-review] 没有归属会话，无法设置会话级路由覆盖。' }
          }
          state.setRouteOverride(session, { provider, model, source: 'command' })
          await save()
          return { kind: 'success', text: `已把本会话的审查路由设为 ${provider}/${model}。` }
        }

        case 'approve': {
          if (args[0] === undefined || String(args[0]).startsWith('-')) {
            return {
              kind: 'success',
              text: '[auto-review] 用法：/auto-review approve <脚本路径> [--note 说明]\n人工签发后，脚本内容不变时下次直接放行，不再送审全文。',
            }
          }
          if (ledger?.enabled !== true) return { kind: 'error', text: '[auto-review] 脚本档案未启用（config.scriptLedger.enabled=false）。' }
          const noteIndex = args.indexOf('--note')
          const note = noteIndex >= 0 ? args[noteIndex + 1] : undefined
          const rawPath = args.find((item, index) => item !== '--note' && index !== noteIndex + 1 || (noteIndex < 0 && index === 0))
          if (rawPath === undefined || rawPath.trim() === '') {
            return { kind: 'error', text: '[auto-review] 用法：/auto-review approve <脚本路径> [--note "用途说明"]' }
          }
          const absolute = absoluteScriptPath(rawPath.trim(), sessionOf(request), ctx)
          if (absolute === undefined) return { kind: 'error', text: `[auto-review] 无法解析脚本路径："${rawPath}"` }
          const sha256 = await fileSha256(absolute)
          if (sha256 === undefined) {
            return { kind: 'error', text: `[auto-review] 读不到脚本，无法建档：${absolute}` }
          }
          let size = 0
          try {
            size = (await fsp.stat(absolute)).size
          } catch {
            size = 0
          }
          const summary = typeof note === 'string' && note.trim() !== '' ? note.trim().slice(0, 200) : '用户签发，未附用途说明'
          await ledger.record({
            path: absolute,
            sha256,
            size,
            decision: 'allow',
            source: 'user',
            reason: summary,
            summary,
          })
          return {
            kind: 'success',
            text: `[auto-review] 已建档：${absolute}\n- sha256：${sha256}\n- 只要脚本内容不变，下次执行将直接使用档案，不再重复送审全文。`,
          }
        }

        case 'ledger': {
          if (ledger?.enabled !== true) return { kind: 'error', text: '[auto-review] 脚本档案未启用（config.scriptLedger.enabled=false）。' }
          const limit = Number(args[0]) > 0 ? Math.min(200, Number(args[0])) : 20
          const rows = await ledger.list(limit)
          if (rows.length === 0) return { kind: 'success', text: `[auto-review] 脚本档案为空。当前共有 ${ledger.count?.() ?? 0} 条。` }
          const lines = rows.map((row: any) => {
            const sha = String(row.sha256 ?? '').slice(0, 12)
            const source = row.source === 'user' ? '用户签发' : 'AI 审阅'
            const summary = row.summary !== undefined && row.summary !== '' ? `｜${row.summary}` : ''
            return `- ${row.path}｜sha256 ${sha}…｜${source}${summary}｜已用 ${row.hits ?? 0} 次｜${row.reviewedAt ?? ''}`
          })
          return {
            kind: 'success',
            text: [`脚本档案（共 ${ledger.count?.() ?? rows.length} 条，显示最近 ${rows.length} 条）：`, ...lines].join('\n'),
          }
        }

        case 'revoke': {
          if (ledger?.enabled !== true) return { kind: 'error', text: '[auto-review] 脚本档案未启用（config.scriptLedger.enabled=false）。' }
          const rawTarget = args[0]
          if (rawTarget === undefined || rawTarget.trim() === '') {
            return { kind: 'error', text: '[auto-review] 用法：/auto-review revoke <脚本路径|sha256>' }
          }
          const value = rawTarget.trim()
          const isSha = /^[0-9a-f]{64}$/iu.test(value)
          const removed = isSha
            ? await ledger.revoke({ sha256: value.toLowerCase() })
            : await ledger.revoke({ path: absoluteScriptPath(value, sessionOf(request), ctx) ?? value })
          return {
            kind: removed > 0 ? 'success' : 'error',
            text: removed > 0
              ? `[auto-review] 已撤销 ${removed} 条脚本档案；该脚本再次执行时会重新送审。`
              : `[auto-review] 档案里没有匹配项："${value}"。`,
          }
        }

        case 'panel': {
          if (typeof panel !== 'function') {
            return {
              kind: 'error',
              text: '[auto-review] 人工审查面板不可用：当前宿主没有 webServer 服务，或 webpanel.enabled=false。',
            }
          }
          const panelMode = (args[0] ?? '').toLowerCase()
          if (panelMode !== '' && panelMode !== 'on' && panelMode !== 'off') {
            return { kind: 'error', text: '[auto-review] 用法：/auto-review panel [on|off]（无参数查看状态与地址）' }
          }
          let info: any
          try {
            info = panelMode === '' ? panel() : panel(panelMode)
          } catch (error: any) {
            return { kind: 'error', text: `[auto-review] 读取面板信息失败：${preview(error?.message ?? error, 200)}` }
          }
          if (panelMode !== '') {
            if (info?.ok !== true) {
              return {
                kind: 'error',
                text: `[auto-review] 面板${panelMode === 'on' ? '开启' : '关闭'}失败：${info?.reason ?? '未知原因'}`,
              }
            }
            const head = info.changed === true
              ? `[auto-review] 面板已在运行时${panelMode === 'on' ? '开启' : '关闭'}：`
              : `[auto-review] 面板${panelMode === 'on' ? '本来就在运行' : '本来就没运行'}（幂等，无变化）：`
            const lines = [head]
            if (typeof info.url === 'string' && info.url !== '') lines.push(`  ${info.url}`)
            lines.push('  此开关只改运行时状态；持久生效请改配置 webpanel.enabled（true/false）后重载。')
            return { kind: 'success', text: lines.join('\n') }
          }
          const mounted = info?.enabled === true || (info?.enabled === undefined && typeof info?.url === 'string')
          if (mounted !== true || typeof info.url !== 'string' || info.url === '') {
            return { kind: 'error', text: `[auto-review] ${info?.reason ?? '人工审查面板未挂载。'}` }
          }
          return {
            kind: 'success',
            text: [
              '[auto-review] 人工审查面板（回环免登录；远程设备需先登录 DSH）：',
              `  ${info.url}`,
              '  回环地址刷新页面或直接输入地址都能打开（不带任何凭据参数）；远程设备先登录 DSH 再打开。',
              '  运行时开关：/auto-review panel on|off；持久关闭：配置 webpanel.enabled=false（改完需重载）。',
            ].join('\n'),
          }
        }

        case 'ast': {
          const mode = config?.ast?.mode ?? (config?.ast?.shadow === false ? 'gate' : 'signal')
          const denyOn = config?.ast?.denyOn === 'deny' ? 'deny' : 'warning'
          // 0.7.1：打回阈值默认 deny —— review 级命中只作信号随命令交给 AI，不硬拒（P0-4）。
          const bounce = denyOn === 'warning' ? 'deny 与 review 级都打回' : '仅 deny 级打回、review 级送 AI'
          const behavior = mode === 'shadow'
            ? '只记录不改判定：全部送 AI'
            : mode === 'gate'
              ? `${bounce}；只读命令由 AST 证据短路放行`
              : `${bounce}；未命中把命令原文与 astFacts 透传给 AI`
          const header = `AST 层：${config?.ast?.enabled === false ? '已关闭' : `开启，模式 ${mode}`}（${behavior}）`
          const rows = languageCapabilities().map((row) => {
            const rowState = row.grammar === false ? '无 grammar（跳过）' : row.rules ? '可解析 + 有规则' : '可解析、无规则'
            return `  ${row.language.padEnd(13)}${rowState}  ${row.note}`
          })
          const counts = ruleCounts()
          const rulesLine = `规则数：${Object.entries(counts).map(([name, count]) => `${name} ${count}`).join(' / ')}（共 ${Object.values(counts).reduce((a: number, b: number) => a + b, 0)} 条）`
          return { kind: 'success', text: [header, rulesLine, '语言能力：', ...rows].join('\n') }
        }

        case 'aststat': {
          const days = Number.parseInt(args[0] ?? '7', 10)
          const stats = await collectAstStats({ logDir: config?.logDir, days: Number.isFinite(days) ? days : 7 })
          return { kind: 'success', text: renderAstStats(stats, Number.isFinite(days) ? days : 7) }
        }

        case 'log': {
          const arg = args[0]
          if (arg !== undefined && DATE_RE.test(arg)) {
            if (typeof log?.tailDate !== 'function') {
              return { kind: 'error', text: '[auto-review] 审计日志不可用。' }
            }
            const rows = await log.tailDate(arg, DEFAULT_DATE_LINES)
            return { kind: 'success', text: renderLog(rows, `审计日志 ${arg}`) }
          }
          let lines = DEFAULT_LOG_LINES
          let sessionId: string | undefined
          if (arg !== undefined) {
            const parsed = Number(arg)
            if (Number.isInteger(parsed)) {
              if (parsed < 1 || parsed > 500) {
                return {
                  kind: 'error',
                  text: `[auto-review] 条数不合法："${arg}"。用法：/auto-review log [n|YYYY-MM-DD|<session_id>]，n 取 1..500`,
                }
              }
              lines = parsed
            } else if (arg.trim() !== '') {
              // 非数字且非日期：按会话 id 查（日志按 <date>/<session_id>.jsonl 分开存）
              sessionId = arg.trim()
            }
          }
          if (sessionId !== undefined) {
            if (typeof log?.tailSession !== 'function') {
              return { kind: 'error', text: '[auto-review] 审计日志不可用。' }
            }
            const rows = await log.tailSession(sessionId, lines)
            return { kind: 'success', text: renderLog(rows, `会话 ${sessionId.slice(0, 8)} 最近 ${lines} 条`) }
          }
          if (typeof log?.tail !== 'function') {
            return { kind: 'error', text: '[auto-review] 审计日志不可用。' }
          }
          const rows = await log.tail(lines)
          return { kind: 'success', text: renderLog(rows, `最近 ${lines} 条审计日志（${todayOf()}）`) }
        }

        default: {
          return {
            kind: 'error',
            text: [
              `[auto-review] 未知子命令："${sub}"`,
              '输入 /auto-review help 查看全部子命令。',
            ].join('\n'),
          }
        }
      }
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      return { kind: 'error', text: `[auto-review] 命令执行失败：${detail}` }
    }
  }

  return {
    name: 'auto-review',
    description: '自动 AI 审查工具调用：查看状态、开关、自检、审查模型路由与审计日志',
    // 必须声明 input：宿主 Composer 对「没有 input 的描述符」只认裸命令
    // （/auto-review 无参数才会执行），带参数的 /auto-review status 会被
    // 当成普通消息发给模型。声明 input 后客户端走 leadingInput claim，
    // 参数随行一起提交给 execute。
    input: {
      hint: 'status | doctor | model [provider/model] | on | off | auto on|off|stat | panel [on|off] | ledger [n] | approve <path> [--note 说明] | revoke <path|sha256> | log [n|date|session_id]',
    },
    handler,
  }
}
