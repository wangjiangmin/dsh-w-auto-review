/**
 * src/doctor.ts —— 软件自检（旧 lib/doctor.js，契约 §7，方案 §12）。
 *
 * 九项：监听已注册 / inject 完整 / ctx.llm 可用 / 审查路由可解析 / AST 层状态 /
 * stateFile 父目录可写 / 日志目录可写 / 审计日志保留策略 / 回收站就位。
 * 返回 `{ok, checks:[{id, ok, detail, fix?}]}`；**绝不抛错**，任何异常都归入对应检查项的 detail。
 *
 * 只读探测：除 `fs.access` 外不写任何文件（日志目录不存在也只在 detail 里说明，不创建）。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { resolveRoute } from './review/index.js'
import { analyze, ruleCounts } from './ast/index.js'
import { languageCapabilities } from './shared/languages.js'
import { resolveTrash } from './trash/index.js'
import { expandHome } from './shared/paths.js'

// 旧 lib/doctor.js:29 是 `export function expandHome`（测试与外部调用方直接从 doctor 导入）。
// 迁移后统一用 shared/paths 的单一实现（语义逐字节一致），此处仅再导出以保持导出面兼容。
export { expandHome }

/** 插件声明依赖的宿主服务（与 index.ts 的 inject 保持一致）。 */
export const EXPECTED_INJECT = ['approval', 'commands', 'llm', 'sessions', 'tools', 'workingDirectory'] as const

/** 监听事件名。 */
const PRE_EXECUTE = 'tools/pre-execute'

/** 单个检查项的结果形状（`fix` 仅在未通过且可修时给出）。 */
export interface DoctorCheck {
  id: string
  ok: boolean
  detail: string
  fix?: string
}

/** 自检总输出。 */
export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
}

/** 目录探测结果。 */
interface DirProbe {
  exists: boolean
  writable: boolean
  error?: string
}

/** 审计日志统计（`lib/audit/log` 的 `stats()` 形状）。 */
interface LogStatsLike {
  totalBytes: number
  files: number
  dates: string[]
  dir: string
}

/**
 * 取错误码（跨平台：Node 的 errno 字符串）。
 */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' ? code : ''
}

/**
 * 判定目录是否存在且可写。
 */
async function probeDir(dir: string): Promise<DirProbe> {
  if (dir === '') return { exists: false, writable: false, error: '路径为空' }
  try {
    // 先确认是目录：父路径指向普通文件时 access(W_OK) 会成功，必须显式排除。
    const stat = await fs.stat(dir)
    if (!stat.isDirectory()) return { exists: true, writable: false, error: '不是目录' }
    await fs.access(dir, fs.constants.W_OK)
    return { exists: true, writable: true }
  } catch (error) {
    const code = codeOf(error)
    if (code === 'ENOENT') return { exists: false, writable: false, error: '目录不存在' }
    if (code === 'ENOTDIR') {
      // 路径中有一段是普通文件：这个目录永远建不出来，不能再往上找祖先。
      return { exists: true, writable: false, error: '路径中有一段不是目录' }
    }
    return { exists: true, writable: false, error: `不可写（${code || '未知错误'}）` }
  }
}

/**
 * 找一个已存在且可写的最近祖先目录，用于「目录尚不存在但将被懒创建」的场景。
 */
async function nearestWritableAncestor(dir: string): Promise<string | undefined> {
  let current = path.resolve(dir)
  for (;;) {
    const probe = await probeDir(current)
    if (probe.writable) return current
    if (probe.error === '不是目录' || probe.error === '路径中有一段不是目录') return undefined
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * 包一层：任何检查项内部异常都转成 `ok:false`，保证 runDoctor 永不抛错。
 */
async function check(
  id: string,
  fn: () => Promise<{ ok: boolean; detail: string; fix?: string }>,
): Promise<DoctorCheck> {
  try {
    const result = await fn()
    const item: DoctorCheck = {
      id,
      ok: result.ok === true,
      detail: typeof result.detail === 'string' ? result.detail : '',
    }
    if (item.ok !== true && typeof result.fix === 'string' && result.fix !== '') item.fix = result.fix
    return item
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { id, ok: false, detail: `检查过程异常：${detail}`, fix: '这是插件缺陷，请连同 /auto-review doctor 输出提交 issue' }
  }
}

/** runDoctor 的可选注入（测试用，全部向后兼容缺省值）。 */
export interface DoctorOptions {
  /** 实际 inject 数组；提供时与 EXPECTED_INJECT 比对（用于校验真实清单而非桩对象）。 */
  inject?: string[]
  /** 监听到的表；缺省读 `ctx.__listeners`。 */
  listeners?: Array<{ name?: string; options?: any }>
  /** 监听探针；优先级高于 listeners。 */
  probeListener?: () => boolean | Promise<boolean>
  /** 用于路由探测的会话；缺省取 `ctx.sessions.list()[0]`。 */
  session?: any
  /** 审计日志实例（提供 stats() 时输出占用与保留概况）。 */
  log?: { stats?: () => LogStatsLike | Promise<LogStatsLike | undefined> }
  /**
   * 回收站解析器（默认 `recycle/trash` 的 resolveTrash；
   * 测试可注入假解析结果，避免 doctor 依赖本机 ~/.dsh 的真实安装状态）。
   */
  resolveTrash?: (input: { config: any }) => any
}

/**
 * 运行自检。
 *
 * @param ctx 插件上下文
 * @param config 插件配置
 * @param state state 服务（需要 routeOverride 参与路由解析）
 * @param options 见 DoctorOptions
 */
export async function runDoctor(
  ctx: any,
  config: any,
  state?: any,
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []
  /** 审计日志统计入口（日志实例可选注入，缺省时只报策略不报占用）。 */
  const logStatsOf = typeof options.log?.stats === 'function' ? () => options.log!.stats!() : undefined
  /** 回收站解析器（可注入，便于在测试里固定「脚本是否就位」这一维度）。 */
  const resolveTrashFn = typeof options.resolveTrash === 'function' ? options.resolveTrash : resolveTrash

  // ① 监听已注册
  checks.push(await check('listener', async () => {
    if (typeof options.probeListener === 'function') {
      const probed = await options.probeListener()
      if (probed === true) return { ok: true, detail: `外部探针确认 ${PRE_EXECUTE} 已注册` }
      if (probed === false) {
        return {
          ok: false,
          detail: `外部探针报告 ${PRE_EXECUTE} 未注册`,
          fix: '确认插件已启用（profile 的 cordis.patch.yml 里该插件未被 disable），然后重启 DSH',
        }
      }
    }
    const listeners = Array.isArray(options.listeners) ? options.listeners : ctx?.__listeners
    if (Array.isArray(listeners)) {
      const hits = listeners.filter((entry) => entry?.name === PRE_EXECUTE)
      if (hits.length === 0) {
        return {
          ok: false,
          detail: `监听表里没有 ${PRE_EXECUTE}`,
          fix: '确认插件已启用并重启 DSH；若同时启用了 dsh-auto-review，请先停用它',
        }
      }
      const prepended = hits.some((entry) => entry?.options === true || entry?.options?.prepend === true)
      return {
        ok: true,
        detail: `${PRE_EXECUTE} 已注册（${hits.length} 个监听器${prepended ? '，含 prepend' : '，但未使用 prepend'}）`,
      }
    }
    // 宿主未暴露监听表：退化为能力探测，detail 里明确标注「弱校验」。
    const canProbe = typeof ctx?.on === 'function'
    return canProbe
      ? { ok: true, detail: '宿主未暴露监听表，跳过强校验（事件系统可用；以 inject 检查为准）' }
      : { ok: false, detail: '既没有监听表也没有 ctx.on，无法确认监听已注册', fix: '升级 DSH 或向 doctor 传入 probeListener' }
  }))

  // ② inject 完整性
  checks.push(await check('inject', async () => {
    if (Array.isArray(options.inject)) {
      const missing = EXPECTED_INJECT.filter((id) => !options.inject!.includes(id))
      if (missing.length > 0) {
        return {
          ok: false,
          detail: `inject 缺少：${missing.join(', ')}`,
          fix: `把 ${missing.join(', ')} 追加到插件的 inject 数组，并确认对应插件已启用`,
        }
      }
      return { ok: true, detail: `inject 完整（${EXPECTED_INJECT.length} 项）` }
    }
    const missing = EXPECTED_INJECT.filter((id) => ctx?.[id] === undefined || ctx?.[id] === null)
    if (missing.length > 0) {
      return {
        ok: false,
        detail: `宿主没提供：${missing.join(', ')}`,
        fix: '确认这些依赖插件已启用，或把缺失项加入 inject 让宿主等待依赖',
      }
    }
    return { ok: true, detail: `宿主服务齐全（${EXPECTED_INJECT.join(', ')}）` }
  }))

  // ③ ctx.llm 可用
  checks.push(await check('llm', async () => {
    if (typeof ctx?.llm?.stream !== 'function') {
      return {
        ok: false,
        detail: 'ctx.llm.stream 不可用，AI 审查无法发起',
        fix: '确认 dsh 的 llm 服务已启用（插件 inject 里已声明 llm）',
      }
    }
    return { ok: true, detail: 'ctx.llm.stream 可用' }
  }))

  // ④ 审查路由可解析
  checks.push(await check('route', async () => {
    const session = options.session ?? ctx?.sessions?.list?.()[0]
    if (session === undefined || session === null || typeof session.id !== 'string') {
      return {
        ok: false,
        detail: '没有可探测的会话，无法验证路由',
        fix: '在任意会话里执行一次 /auto-review doctor，或先发送一条消息建立会话',
      }
    }
    try {
      const route = resolveRoute(ctx, { agent: { session }, name: '__doctor__', arguments: {} }, config, state)
      return { ok: true, detail: `路由可解析：${route.provider}/${route.model}（来源：${route.source}）` }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        detail: `路由不可解析：${detail}`,
        fix: '在 profile 的插件 config 里设置 reviewer.provider / reviewer.model，或临时用 /auto-review model <provider>/<model>',
      }
    }
  }))

  // ④.5 AST 层：如实报告「哪些语言能解析、哪些有规则」
  checks.push(await check('ast', async () => {
    const mode = config?.ast?.mode ?? (config?.ast?.shadow === false ? 'gate' : 'signal')
    if (config?.ast?.enabled === false) {
      return { ok: true, detail: 'AST 层已关闭（ast.enabled=false），结构化信号不会产生' }
    }
    // 0.7.1：打回阈值默认 deny —— review 级只作信号送 AI，不再硬拒（P0-4）。
    const denyOn = config?.ast?.denyOn === 'warning' ? 'warning' : 'deny'
    const bounce = denyOn === 'warning' ? 'deny 与 review 级都直接打回' : 'deny 级直接打回、review 级送 AI'
    const behavior = mode === 'shadow'
      ? '只记录不改判定（全部送 AI）'
      : mode === 'gate'
        ? `${bounce}；只读命令由 AST 证据短路放行（省 token）`
        : `${bounce}；未命中把命令原文与结构事实透传给 AI`
    const lines = [`模式 ${mode}（${behavior}；denyOn=${denyOn}）`]
    const counts = ruleCounts()
    lines.push(`规则 ${Object.entries(counts).map(([name, count]) => `${name} ${count}`).join(' / ')}（共 ${Object.values(counts).reduce((a: number, b: number) => a + b, 0)} 条）`)
    for (const [language, sample] of [['bash', 'ls -la'], ['powershell', 'Get-ChildItem'], ['python', 'print(1)'], ['javascript', 'console.log(1)'], ['typescript', 'const x: number = 1']] as Array<[string, string]>) {
      try {
        const result = await analyze(sample, { language, timeoutMs: 800, maxScriptBytes: 4096 })
        if (result?.verdict === 'skip') lines.push(`${language}: 跳过（${result.reason ?? 'unknown'}）`)
        else lines.push(`${language}: 可解析（规则 ${result?.findings?.length ?? 0} 条命中）`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        lines.push(`${language}: 不可用（${message}）`)
      }
    }
    for (const row of languageCapabilities()) {
      if (row.rules === false) lines.push(`${row.language}: ${row.grammar ? '仅可解析、无规则' : '无 grammar（本层跳过）'}`)
    }
    return { ok: true, detail: lines.join('；') }
  }))

  // ⑤ stateFile 父目录可写
  checks.push(await check('state-file', async () => {
    const file = expandHome(String(config?.stateFile ?? ''))
    if (file === '') {
      return { ok: false, detail: 'config.stateFile 为空', fix: '设置 config.stateFile（默认 ~/.dsh/auto-review-wjm.json）' }
    }
    const dir = path.dirname(file)
    const probe = await probeDir(dir)
    if (probe.writable) {
      return { ok: true, detail: `父目录可写：${dir}` }
    }
    if (probe.exists === false) {
      return {
        ok: false,
        detail: `父目录不存在：${dir}`,
        fix: `创建目录后重启：mkdir -p "${dir}"`,
      }
    }
    return {
      ok: false,
      detail: `父目录不可写：${dir}（${probe.error ?? '未知错误'}）`,
      fix: '修正目录权限，或把 config.stateFile 指到可写路径（如 ~/.dsh/auto-review-wjm.json）',
    }
  }))

  // ⑥ 日志目录可写（允许懒创建：只要最近的已存在祖先可写即可）
  checks.push(await check('log-dir', async () => {
    const dir = expandHome(String(config?.logDir ?? ''))
    if (dir === '') {
      return { ok: false, detail: 'config.logDir 为空', fix: '设置 config.logDir（默认 ~/.dsh/logs/wjm-auto-review）' }
    }
    const probe = await probeDir(dir)
    if (probe.writable) return { ok: true, detail: `日志目录可写：${dir}` }
    if (probe.error === '目录不存在') {
      const ancestor = await nearestWritableAncestor(dir)
      if (ancestor !== undefined) {
        return { ok: true, detail: `日志目录不存在，将在首次写入时自动创建（最近可写祖先：${ancestor}）` }
      }
      return { ok: false, detail: `日志目录与其祖先都不可写：${dir}`, fix: `mkdir -p "${dir}" 并检查父目录权限` }
    }
    return {
      ok: false,
      detail: `日志目录不可写：${dir}（${probe.error ?? '未知错误'}）`,
      fix: '修正目录权限，或把 config.logDir 指到可写路径',
    }
  }))

  // ⑦ 审计日志保留策略与实际占用（v0.2.5：日期目录/会话文件 + 按天/按大小清理）
  checks.push(await check('log-retention', async () => {
    const keepDays = Number(config?.logKeepDays)
    const maxBytes = Number(config?.logMaxTotalBytes)
    const contextMax = Number(config?.auditContextMaxChars)
    const contextOn = config?.auditContext === true && Number.isFinite(contextMax) && contextMax > 0
    const parts = [
      Number.isFinite(keepDays) && keepDays > 0 ? `保留 ${keepDays} 天` : '不按时间清理',
      Number.isFinite(maxBytes) && maxBytes > 0
        ? `总量上限 ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB`
        : '不按大小清理',
      contextOn ? `上下文上限 ${contextMax} 字符（含近期对话与脚本片段；涉密环境请设 auditContext=false）` : '不记录送审上下文',
    ]
    if (typeof logStatsOf !== 'function') return { ok: true, detail: `保留策略：${parts.join('；')}` }
    const stats = await logStatsOf()
    if (stats === undefined) return { ok: true, detail: `保留策略：${parts.join('；')}（暂无日志统计）` }
    const size = stats.totalBytes >= 1024 * 1024
      ? `${(stats.totalBytes / (1024 * 1024)).toFixed(1)} MiB`
      : `${Math.max(1, Math.round(stats.totalBytes / 1024))} KiB`
    return {
      ok: true,
      detail: `保留策略：${parts.join('；')}；现有 ${stats.files} 个文件/${size}，日期 ${stats.dates.length} 天（${stats.dir}）`,
    }
  }))

  // ⑧ 回收站（v0.9.35 内化）：不依赖外置脚本，只报告平台与上限
  checks.push(await check('trash', async () => {
    const resolved = resolveTrashFn({ config })
    if (resolved.enabled !== true) {
      return { ok: true, detail: '回收站已关闭（config.trash.enabled=false）：删除恢复旧的「工作区内直接放行」行为' }
    }
    if (resolved.supported !== true) {
      return {
        ok: false,
        detail: `当前平台不受支持：${process.platform}`,
        fix: '仅支持 Windows / Linux / macOS',
      }
    }
    const base = `平台 ${resolved.platform}｜内化回收站（不依赖外置脚本、不改写命令）｜上限 ${(resolved.maxBytes / (1024 * 1024)).toFixed(0)} MiB/${resolved.maxEntries} 个文件`
    return {
      ok: true,
      detail: `${base}｜删除由 wjm_delete 直接移入系统回收站`,
    }
  }))

  return { ok: checks.every((item) => item.ok), checks }
}
