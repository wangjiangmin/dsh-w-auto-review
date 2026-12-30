/**
 * src/pipeline/support.ts —— 判定链的模块级常量与无状态支撑（迁移自旧 lib/index.js 顶部与底部）。
 *
 * 顶层无副作用约定保持：这里只有常量、纯函数与进程级提权票据表（与旧版同为模块级 Map）。
 * AST L1 层（懒加载 tree-sitter、告警翻译、打回说明）也归这里：它不依赖 apply 闭包。
 */
import { createSignal } from '../shared/signals.js'
import { resolveLanguage } from '../shared/languages.js'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expandHome } from '../shared/paths.js'
import { defaultBackupDir, locateProfilePatch } from '../client/global-config.js'

/** 插件名（与 cordis 行 id 同值；index.ts 的 `export const name` 引用这里，避免反向依赖）。 */
export const PLUGIN_NAME = 'w-auto-review'

/** 插件版本（写入审批审计；旧版 approval/decided 引用未定义 `version` 变量属遗留 bug，v1 修正为常量）。 */
export const PLUGIN_VERSION = '1.0.0'

/** 插件包根目录：入口编译到 `dist/index.js`，dirname 即包根（旧 lib/index.js 同构）。 */
export const PLUGIN_ROOT = dirname(import.meta.dirname)

/**
 * 启动诊断：宿主日志拿不到时，把「插件执行到哪一步」同时写进插件自己的日志目录
 * （`~/.dsh/logs/wjm-auto-review/boot.log`，用户可见、可贴）与系统临时目录。诊断失败绝不影响插件。
 * 文件名沿用 wjm-auto-review（兼容决策：~/.dsh 下的历史标识不变）。
 */
export function bootTrace(message: string): void {
  const line = `${new Date().toISOString()} ${message}\n`
  try {
    appendFileSync(join(tmpdir(), 'wjm-auto-review-boot.log'), line)
  } catch {
    // 忽略
  }
  try {
    const dir = join(homedir(), '.dsh', 'logs', 'wjm-auto-review')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'boot.log'), line)
  } catch {
    // 忽略
  }
}

/**
 * 自保护路径清单：会话改动这些位置时，默认/无人值守模式禁止（除非开发模式）。
 * 覆盖插件代码、profile 补丁、备份、状态/账本/日志——改哪一处都会让后续审查失真。
 */
export function selfProtectedPathsOf(config: any): string[] {
  const paths: string[] = [PLUGIN_ROOT]
  try {
    const located = locateProfilePatch({ pluginRoot: PLUGIN_ROOT })
    if (typeof located?.file === 'string' && located.file !== '') paths.push(located.file)
  } catch {
    // 定位不到补丁就只保护插件目录本身
  }
  try {
    paths.push(defaultBackupDir())
  } catch {
    // 备份目录不可得时忽略
  }
  for (const value of [config?.stateFile, config?.scriptLedger?.file, config?.logDir]) {
    if (typeof value !== 'string' || value === '') continue
    try {
      const expanded = expandHome(value)
      if (expanded !== '') paths.push(expanded)
    } catch {
      // 忽略单个路径的展开失败
    }
  }
  return paths
}

/** run_code 外层调用（真正的 shell/脚本执行在它的内层 PTC 调用里）直通，避免双审。 */
export const RUN_CODE_NAME = 'run_code'

/** ask 落到 `never` 审批策略时的追加说明（方案 §5.2 / 契约 §2）。 */
export const ASK_NEVER_SUFFIX = '（当前会话审批策略为 never，ask 会被自动拒绝，因此改为拒绝）'

/** 判定理由缺省值。 */
export const NO_REASON = '（审查模型未给出理由）'

/**
 * 0.6.0：AST 层改为「告警器」。三种模式（`config.ast.mode`）：
 *   · `signal`（默认）——不短路，只把结构化证据 + findings 交给 AI，由 AI 拍板；
 *   · `shadow` ——只记录「如果生效会怎样」，判定仍交 AI（0.5.x 的默认）；
 *   · `gate` ——旧行为：deny 直接拒、allow 直接放（适合想省 token 的无人值守场景）。
 */
export function astModeOf(config: any): 'signal' | 'shadow' | 'gate' {
  const mode = config?.ast?.mode
  if (mode === 'gate' || mode === 'shadow') return mode
  // 兼容旧开关（0.5.x）：shadow=false 等价于 gate；mode 未显式选 gate/shadow 时尊重旧开关。
  if (config?.ast?.shadow === false) return 'gate'
  return 'signal'
}

/**
 * 打回阈值：`warning`（默认）——deny 与 review(warn) 级命中都打回；`deny`——只有 deny 级打回。
 * 用户 2026-12-08 定：打回也认 warn 级，宁可多拦，但要带打回说明。
 */
export function astDenyOn(config: any): 'warning' | 'deny' {
  return config?.ast?.denyOn === 'deny' ? 'deny' : 'warning'
}

/**
 * 打回说明：规则、结构事实、命令原文缺一不可。
 *
 * 「打回」是允许的（每一层都能打回），但打回必须让人看得懂**为什么**，
 * 所以理由里带三样：命中的规则与解释、结构化事实、命令原文片段（截断但忠实）。
 *
 * @param ast analyze() 的返回值
 * @param findings 触发打回的命中
 * @param command 原始命令
 */
export function astBounceReason(ast: any, findings: Array<{ id?: string, message?: string, decision?: string }>, command: string): string {
  const ids = findings.map((f) => String(f?.id ?? 'unknown'))
  const why = findings.map((f) => `${f?.id ?? 'unknown'}：${f?.message ?? '命中了高危结构'}`).join('；')
  const facts = ast?.facts ?? {}
  const bits: string[] = []
  if (Array.isArray(facts.commands) && facts.commands.length > 0) bits.push(`命令 ${facts.commands.slice(0, 4).join('、')}`)
  if (facts.sawWriteFile === true) bits.push('含写文件')
  if (Number(facts.heredocs) > 0) bits.push(`heredoc ${facts.heredocs} 段`)
  if (Array.isArray(facts.redirects) && facts.redirects.length > 0) bits.push(`重定向 ${facts.redirects.length} 处`)
  if (Array.isArray(facts.dynamic) && facts.dynamic.length > 0) bits.push(`动态求值 ${facts.dynamic.slice(0, 3).join('、')}`)
  const raw = typeof command === 'string' ? command.replace(/\s+/gu, ' ').trim() : ''
  const excerpt = raw === '' ? '（未取到命令原文）' : (raw.length > 300 ? `${raw.slice(0, 300)}…` : raw)
  return [
    `[AST 打回] ${why}（规则 ${ids.join(', ')}）`,
    `证据：${excerpt}`,
    bits.length > 0 ? `结构事实：${bits.join('，')}` : '',
  ].filter((part) => part !== '').join('｜')
}

/** config.ast.language='auto' 时按工具名选语法；显式 bash/powershell 则强制。 */
export function astLanguageOf(exec: any, config: any): { language?: string, unsupported?: string } {
  const resolved = resolveLanguage(exec?.name, config?.ast?.language)
  return { language: resolved.language, unsupported: resolved.unsupported }
}

/**
 * 把 AST 结果翻译成「告警」（signals），供 AI 参考。
 * @param ast analyze() 的返回值
 */
export function astSignalsOf(ast: any, language: string): any[] {
  const signals: any[] = []
  const facts = ast?.facts
  if (facts !== undefined && facts !== null) {
    if (facts.parseError === true) {
      signals.push(createSignal('ast', 'ast.parse-error', 'warn',
        `${language} 语法解析出错了（可能有语法错误或用了不支持的写法），结构化结论只能部分采信`, { language }))
    }
    if (Array.isArray(facts.dynamic) && facts.dynamic.length > 0) {
      signals.push(createSignal('ast', 'ast.dynamic', 'warn',
        `命令含运行期求值（${facts.dynamic.slice(0, 3).join('、')}），静态分析看不透其内容`, { language, dynamic: facts.dynamic.slice(0, 6) }))
    }
    if (Number(facts.heredocs) > 0) {
      signals.push(createSignal('ast', 'ast.heredoc', 'info',
        `命令含 ${facts.heredocs} 段 heredoc 内联脚本（正文在命令里，见 arguments）`, { language }))
    }
    if (facts.sawWriteFile === true) {
      signals.push(createSignal('ast', 'ast.write-file', 'warn', '命令中含文件写入/落盘指令', { language }))
    }
  }
  for (const finding of Array.isArray(ast?.findings) ? ast.findings : []) {
    const level = finding?.decision === 'deny' ? 'high' : 'warn'
    signals.push(createSignal('ast', `ast.rule.${finding?.id ?? 'unknown'}`, level,
      String(finding?.message ?? finding?.id ?? '规则命中'), { language, ruleId: finding?.id }))
  }
  if (ast?.readonly === true) {
    signals.push(createSignal('ast', 'ast.readonly', 'info',
      `结构化分析认为这条命令是只读的（${(ast.ruleIds ?? []).join(', ') || '—'}）`, { language }))
  }
  return signals
}

/**
 * AST L1：懒加载 tree-sitter（wasm），仅处理 shell 工具；任何失败都降级返回 undefined。
 * 返回 { verdict:'allow'|'deny'|'review'|'skip', ruleIds, riskSummary, message, findings, facts, readonly, ms, engine }。
 */
export async function astLayer(exec: any, config: any, workspaceRoot: string | undefined, logger: any, langInfo: { language?: string, unsupported?: string }) {
  const args = exec?.arguments ?? {}
  const command = typeof args.command === 'string'
    ? args.command
    : (typeof args.script === 'string' ? args.script : '')
  if (command.trim() === '') return undefined
  if (typeof langInfo?.unsupported === 'string' && langInfo.unsupported !== '') {
    // 0.6.0：语法不可用时如实上报，不再"猜着当 bash 解析"。
    return {
      verdict: 'skip',
      reason: 'language-unavailable',
      message: langInfo.unsupported,
      findings: [],
      facts: { language: langInfo.language ?? null },
      ruleIds: [],
      ms: 0,
      engine: 'ast',
    }
  }
  if (command.length > (config?.ast?.maxScriptBytes ?? 65536)) return undefined
  try {
    const mod: any = await import('../ast/index.js')
    const result = await mod.analyze(command, { workspaceRoot, language: langInfo?.language, timeoutMs: config?.ast?.timeoutMs })
    if (result === undefined || result === null) return undefined
    if (!['allow', 'deny', 'review', 'skip'].includes(result.verdict)) return undefined
    return result
  } catch (error) {
    logger?.debug?.('AST 层不可用，降级为原判定', error)
    return undefined
  }
}

/**
 * 提权请求档位（v0.9.20，用户 2026-12-22）：`arguments.sandbox_permissions` 高于只读即视为提权请求。
 */
export function elevationRequestOf(exec: any): string | undefined {
  const requested = exec?.arguments?.sandbox_permissions
  return typeof requested === 'string'
    && requested !== 'read-only'
    && (requested === 'workspace-write' || requested === 'danger-full-access')
    ? requested
    : undefined
}

/** 已审查通过、可直接答复的提权调用（callId → {expiresAt, viaAi}）。 */
export const ELEVATION_GRANTS = new Map<string, { expiresAt: number, viaAi: boolean }>()

/** 提权票据有效期（毫秒）：一次工具调用的审批不会等太久，5 分钟足够。 */
export const ELEVATION_TTL_MS = 5 * 60 * 1000

/**
 * 登记一次「已审查放行」的提权调用，供 approval/request 阶段直接答复。
 * @param viaAi 放行来自审查模型（true）还是规则层（false）
 */
export function grantElevation(callId: unknown, viaAi = false): void {
  if (typeof callId === 'string' && callId !== '') {
    ELEVATION_GRANTS.set(callId, { expiresAt: Date.now() + ELEVATION_TTL_MS, viaAi })
  }
}

/** 取走一次提权票据（一次性）。 */
export function consumeElevationGrant(callId: unknown): { expiresAt: number, viaAi: boolean } | null {
  const ticket = ELEVATION_GRANTS.get(callId as string)
  if (ticket === undefined) return null
  ELEVATION_GRANTS.delete(callId as string)
  return ticket.expiresAt >= Date.now() ? ticket : null
}

/** 提权兜底策略：'next'（默认，不接管）/ 'rules'（规则判为放行即答复）/ 'ai'（AI 放行即答复）。 */
export function elevationPolicyOf(config: any): 'next' | 'rules' | 'ai' {
  const value = config?.elevationPolicy
  return value === 'ai' || value === 'rules' ? value : 'next'
}

/**
 * 等待若干毫秒（配额恢复轮询用）。
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 无人值守配额等待上限（毫秒，0 表示立即搁置）。 */
export function quotaWaitMsOf(config: any): number {
  const value = Number(config?.quotaWaitMs)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** 每分钟审查上限（与 state 的令牌桶一致，仅用于文案）。 */
export function quotaLimitOf(config: any): number {
  const value = Number(config?.maxReviewsPerMinute)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 10
}

/**
 * 重复命中的签名：shell 工具按「工具名|命令头」，其它工具按工具名。
 *
 * 相似参数落进同一签名（`cat a` 与 `cat b` 都算 `bash|cat`），阈值才不会被
 * 不同参数稀释；命令头取不到时退回工具名。
 */
export function repeatSignatureOf(exec: any): string {
  const name = typeof exec?.name === 'string' ? exec.name : ''
  if (name === '') return ''
  const args = exec?.arguments ?? {}
  const raw = typeof args?.command === 'string' ? args.command
    : typeof args?.code === 'string' ? args.code
      : typeof args?.script === 'string' ? args.script
        : ''
  const head = raw.trim().split(/[\s;|&]+/u)[0].replace(/^.*[\\/]/u, '').replace(/\.exe$/iu, '').toLowerCase()
  return head === '' ? name : `${name}|${head}`
}
