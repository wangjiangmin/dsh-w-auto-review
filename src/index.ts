/**
 * src/index.ts —— 插件入口（迁移自旧 lib/index.js 的导出与 apply 装配段，契约 §9 / 方案 §4）。
 *
 * Cordis 插件契约保持不变：`export const name` / `export const inject` /
 * `export { Config }` / `export function apply(ctx, config)`。apply 之后的全部副作用
 * （监听、命令、工具、审批兜底、面板、沙箱可写根）都登记进 per-apply 的 `disposers`，
 * 调用返回的挂载表 dispose 即可完整清理；同一 ctx 再次 apply（HMR）时先卸载旧实例，
 * 配置未变（configHash 相同）则复用会话级 state（配额 / 缓存 / 路由覆盖继续有效）。
 *
 * 本文件只做「装配」：判定链在 ./pipeline/tool-execute.ts，收敛在 ./pipeline/converge.ts，
 * 审批接线在 ./pipeline/request.ts，票据与沙箱可写根在 ./pipeline/audit.ts，
 * 命令在 ./commands/index.ts，自检在 ./doctor.ts，面板/服务/会话设置/工具上下文在 ./integrations。
 *
 * 兼容决策（t1 基线）：工具名 wjm_*、命令 /wjm-review 数据文件、WJM_* env 全保留；
 * 插件 id 与显示名随新包（name = w-auto-review）。
 */
import { Config, configHash, withDefaults } from './config/index.js'
import { hashArgs } from './shared/hashing.js'
import { createState, createAutonomy, loadSaved, saveSaved } from './state/index.js'
import { createScriptLedger } from './ledger/index.js'
import { createAuditLog } from './audit/log.js'
import { createAuditRecorder } from './audit/record.js'
import { createTrustRules } from './webpanel/trust.js'
import { resolveTrash } from './trash/index.js'
import { effectiveSensitiveReadPatterns } from './rules/index.js'
import { createDeleteTool, DELETE_TOOL_NAME } from './tools/delete.js'
import { SERVICE_TOOL_NAME, createServiceManager } from './tools/services.js'
import { createServiceTool } from './tools/service.js'
import { createDirTool, DIR_TOOL_NAME } from './tools/dir.js'
import { setOverride } from './client/session-settings.js'
import { createSessionSettingsRuntime } from './integrations/session-settings.js'
import { workspaceRootOf } from './integrations/tool-context.js'
import { createPanelController } from './integrations/panel.js'
import { allowedDirsOf, sandboxModeOf } from './pipeline/sandbox.js'
import { PLUGIN_NAME, bootTrace } from './pipeline/support.js'
import { createAuditWiring } from './pipeline/audit.js'
import { registerApprovalListeners } from './pipeline/request.js'
import { createReviewPipeline } from './pipeline/tool-execute.js'
import { createAutoReviewCommand } from './commands/index.js'
import { runDoctor } from './doctor.js'

/**
 * 热重载挂载表：同一个 ctx 被再次 `apply` 时（HMR / 插件重新挂载），
 * 先卸载上一个实例的监听与命令，避免出现「两个处理器同时审查、同一条命令注册两次」。
 * 配置未变时复用旧 `state`，让会话级配额 / 缓存 / 路由覆盖在重载后继续有效。
 */
const MOUNTS = new WeakMap<object, { dispose: () => void, state: any, configHash: string }>()

/** 插件名（与 cordis.patch.yml 的 `id` 对齐；t1 兼容决策：新 id w-auto-review）。 */
export const name = PLUGIN_NAME

/** 依赖的宿主服务：缺任何一项都无法注册命令或审查（与旧版逐项一致）。 */
export const inject: string[] = ['approval', 'commands', 'llm', 'sessions', 'tools', 'workingDirectory']

/** 配置 schema 再导出：宿主据此校验 `config`，命令层也可复用。 */
export { Config }

/**
 * 取插件 logger；宿主没给就退化为空实现（测试桩 / 半成品 ctx 不应崩）。
 * 与旧 lib/index.js:693 loggerOf 逐行一致。
 */
function loggerOf(ctx: any): { debug: (...a: any[]) => void, info: (...a: any[]) => void, warn: (...a: any[]) => void } {
  const noop = () => {}
  try {
    const logger = ctx?.logger?.(name)
    if (logger !== undefined && logger !== null) {
      return {
        debug: typeof logger.debug === 'function' ? logger.debug.bind(logger) : noop,
        info: typeof logger.info === 'function' ? logger.info.bind(logger) : noop,
        warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : noop,
      }
    }
  } catch {
    // 忽略：logger 不可用不影响核心逻辑
  }
  return { debug: noop, info: noop, warn: noop }
}

/**
 * 注册插件。宿主在 profile 加载时调用一次。
 *
 * @param ctx Cordis 插件上下文（approval / commands / llm / sessions / tools / workingDirectory）
 * @param rawConfig 已通过 Config 校验的配置；测试可直接传普通对象
 */
export function apply(ctx: any, rawConfig?: any): void {
  const config = withDefaults(rawConfig)
  const logger = loggerOf(ctx)
  const hash = configHash(config)
  bootTrace(`apply:start hash=${hash} enabled=${config.enabled} logDir=${config.logDir}`)

  // —— 卸载器集合：热重载时统一回收（ctx.effect 负责随插件 fiber 卸载，两者幂等）——
  // v0.9.20：提前到 apply 开头，删除工具/审批监听的注册都在中段，晚定义会 TDZ ReferenceError。
  const disposers: Array<() => void> = []
  const track = (dispose: any) => {
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  // —— 会话级设置运行时（v0.9.10 抽成独立模块）：覆盖合并 + 模式来源记录 ——
  const sessionSettings = createSessionSettingsRuntime({
    config,
    // 模式跟随沙箱：官方 `sandboxPolicy` 是唯一权威档位（取不到 → null，不猜）。
    resolveSandboxMode: (session: any) => sandboxModeOf(ctx, session, config),
  })
  const { modeOf, modeSourceOf, effectiveConfigOf } = sessionSettings

  // v0.7.2：sensitiveReadPatterns 置空等于关掉「越界只读」的唯一护栏——回退内置默认并 warn。
  if (effectiveSensitiveReadPatterns(config).fellBack) {
    logger.warn('[auto-review] sensitiveReadPatterns 配置为空，已回退内置默认 12 项（不允许置空，避免误关越界只读护栏）')
  }

  // —— 热重载：同 ctx 再次挂载时，先卸载旧实例；配置未变则复用会话级状态 ——
  const previous = MOUNTS.get(ctx)
  if (previous !== undefined) {
    try {
      previous.dispose()
    } catch (error) {
      logger.warn('热重载：卸载上一个实例时出错（已忽略）', error)
    }
  }
  const reuseState = previous !== undefined && previous.configHash === hash
  if (previous !== undefined) {
    logger.info(
      reuseState
        ? '[auto-review] 热重载：已卸载旧实例并复用会话级状态（配额 / 缓存 / 开关覆盖）'
        : '[auto-review] 热重载：配置已变化，已卸载旧实例并重建会话级状态',
    )
  }
  const state = reuseState ? previous.state : createState(ctx, config)
  /** 自主模式护栏（会话级计数 + goal 熔断）；不改变审查决策本身 */
  const autonomy = createAutonomy({ config, logger })
  const ledger = createScriptLedger({ config, logger })
  ledger.load().catch((error: unknown) => logger.warn('脚本档案加载失败', error))
  const log = createAuditLog({
    dir: config.logDir,
    logger,
    keepDays: config.logKeepDays,
    maxTotalBytes: config.logMaxTotalBytes,
  })
  /** 后台服务管理器（v0.9.28）：服务定义存插件自己的 JSON，运行记录跨重载保留。 */
  const serviceManager = createServiceManager({ logDir: config.logDir, logger })

  /** 面板动作账本（M2）：由面板控制器懒创建；这里留引用，供信任规则读快照。 */
  const panelStoreRef: { value: any } = { value: undefined }
  /** 面板信任规则（M2，默认关闭；读快照失败按未命中处理，不阻断审查）。 */
  const trustRules = createTrustRules({
    enabled: config.webpanel?.trust?.enabled === true,
    logger,
    readSnapshot: async () => (panelStoreRef.value === undefined
      ? { trust: new Map(), fingerprint: 'no-store' }
      : panelStoreRef.value.snapshot()),
  })

  // —— 回收站（v0.9.35）：插件内化实现，不安装、不依赖任何外置脚本，也不改写 shell 命令 ——
  const trash = resolveTrash({ config })
  bootTrace(`apply:trash enabled=${trash.enabled} platform=${trash.platform} maxBytes=${trash.maxBytes} maxEntries=${trash.maxEntries}`)

  // —— 审批票据 / 目录白名单→沙箱可写根 / 审批审计写入（v0.9.22 / v0.9.38；逻辑在 pipeline/audit.ts）——
  const wiring = createAuditWiring({ ctx, logger, log, effectiveConfigOf, allowedDirsOf, track })
  const { markDeleteApproval, consumeDeleteApproval, releaseAllowedDirs, syncAllowedDirs, syncAllowedDirsById, recordApprovalAudit } = wiring

  // —— 删除工具（v0.9.20，用户 2026-12-22）：注册 wjm_delete，模型直接调用；删除进系统回收站 ——
  // 删除由 trash/ 直接完成（Windows 内联 PowerShell / POSIX FreeDesktop），不依赖外置脚本；
  // 规则层会拒绝 shell 删除命令并引导使用本工具。trash 关闭时不注册。
  try {
    const tools = ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
    if (tools?.register !== undefined && trash.enabled) {
      track(tools.register(createDeleteTool({
        workspaceRootOf: (exec: any) => workspaceRootOf(ctx, exec?.agent?.session),
        consumeOutsideApproval: consumeDeleteApproval,
        extraRootsOf: async (exec: any) => {
          const session = exec?.agent?.session
          const cfg = await effectiveConfigOf(session)
          return cfg.enabled === true ? allowedDirsOf(cfg) : []
        },
        trash,
        logger,
      })))
      bootTrace('apply:delete-tool registered=wjm_delete')
    } else {
      bootTrace(`apply:delete-tool skipped reason=${tools?.register === undefined ? 'no-tools-service' : 'trash-disabled'}`)
    }
  } catch (error) {
    logger.warn('[delete-tool] 注册失败（删除仍走规则层送审）', error)
  }

  // —— 后台服务工具（v0.9.28）：模型按全局定义与会话白名单启动/查询/关闭托管服务 ——
  try {
    const tools = ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
    if (tools?.register !== undefined) {
      track(tools.register(createServiceTool({
        manager: serviceManager,
        effectiveConfigOf,
        sessionIdOf: (exec: any) => {
          const sid = exec?.agent?.session?.id
          return typeof sid === 'string' && sid !== '' ? sid : undefined
        },
        logger,
      })))
      bootTrace('apply:service-tool registered=wjm_service')
    } else {
      bootTrace('apply:service-tool skipped reason=no-tools-service')
    }
  } catch (error) {
    logger.warn('[service-tool] 注册失败（后台服务工具不可用）', error)
  }

  // —— 目录授权工具（v0.9.41）：模型可向用户申请把工作区外目录加入本会话白名单 ——
  try {
    const tools = ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
    if (tools?.register !== undefined) {
      track(tools.register(createDirTool({
        workspaceRootOf: (exec: any) => workspaceRootOf(ctx, exec?.agent?.session),
        effectiveConfigOf,
        sessionIdOf: (exec: any) => {
          const sid = exec?.agent?.session?.id
          return typeof sid === 'string' && sid !== '' ? sid : undefined
        },
        setOverride: (sessionId: string, patch: Record<string, unknown>) => setOverride(sessionId, patch),
        syncAllowedDirs: syncAllowedDirsById,
        askUser: async (request: any) => {
          let questions
          try {
            questions = typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined
          } catch {
            questions = undefined
          }
          if (questions === undefined || questions === null || typeof questions.ask !== 'function') {
            const error: any = new Error('当前宿主没有可用的 userQuestions 服务')
            error.code = 'NO_USER_QUESTIONS'
            throw error
          }
          return await questions.ask(request)
        },
        logger,
      })))
      bootTrace('apply:dir-tool registered=wjm_request_dir')
    } else {
      bootTrace('apply:dir-tool skipped reason=no-tools-service')
    }
  } catch (error) {
    logger.warn('[dir-tool] 注册失败（目录授权工具不可用）', error)
  }

  // —— 提权审批兜底与审批审计（v0.9.20，用户 2026-12-22；监听在 pipeline/request.ts）——
  registerApprovalListeners(ctx, config, { logger, track, recordApprovalAudit })

  /** prompt 指纹（审计用）：配置稳定则不变。 */
  const promptHash = hashArgs(
    { text: config.prompt?.text ?? '', file: config.prompt?.file ?? '', append: config.prompt?.append ?? '' },
    config.hashBudgetBytes,
  )

  /**
   * 持久化当前状态（A3：只写 stateFile，绝不重写 cordis.patch.yml）。
   * 失败只 warn：持久化不可用不应影响审查主流程。
   */
  async function persistState(): Promise<void> {
    try {
      await saveSaved(config.stateFile, state.snapshot())
    } catch (error) {
      logger.warn('持久化 auto-review 状态失败（本次仅内存生效）', error)
    }
  }

  // —— 审计记录器（v0.9.10 抽成独立模块）：per-apply 闭包，共享 promptHash 与模式记录 ——
  const { audit } = createAuditRecorder({
    ctx,
    config,
    logger,
    log,
    promptHash,
    modeOf,
    modeSourceOf,
    resolveSandboxMode: (session: any) => sandboxModeOf(ctx, session, config),
  })

  // —— 判定链（规则层/AST/缓存/配额/AI 审查/settle/decide 收敛；逻辑在 pipeline/tool-execute.ts）——
  const pipeline = createReviewPipeline({
    ctx,
    config,
    logger,
    state,
    autonomy,
    ledger,
    trash,
    trustRules,
    effectiveConfigOf,
    audit,
    markDeleteApproval,
    syncAllowedDirs,
  })

  // —— 监听注册：prepend 保证先于其他插件/默认策略；ctx.effect 负责随插件卸载回收 ——
  track(ctx.effect(() => ctx.on('tools/pre-execute', pipeline.handler, { prepend: true })))

  // 会话销毁时清理会话级状态（开关覆盖、配额、路由、缓存），避免长期运行内存增长。
  try {
    track(ctx.effect(() => ctx.on('session/disposed', (session: any) => {
      try {
        state.forget(session)
      } catch (error) {
        logger.warn('清理会话状态失败', error)
      }
      // 模式来源缓存随 effectiveConfigOf 的读写自清理；这里释放沙箱可写根登记。
      try {
        if (typeof session?.id === 'string') releaseAllowedDirs(session.id)
      } catch {
        // 忽略：释放沙箱可写根失败不影响会话销毁。
      }
    })))
  } catch (error) {
    logger.debug('宿主不支持 session/disposed 事件，跳过会话清理注册', error)
  }

  // —— 人工审查面板（v0.8.0，M1 只读 + M2 动作）：独立子系统，任何失败都只降级 ——
  const panel = createPanelController({
    ctx,
    config,
    logger,
    log,
    ledger,
    track,
    storeRef: panelStoreRef,
    // 会话级目录白名单（v0.9.22）：保存后把新增目录登记为 DSH 沙箱可写根。
    syncAllowedDirs: syncAllowedDirsById,
    // 后台服务（v0.9.28）：面板/客户端通道读取定义、状态与运行记录。
    services: serviceManager,
    // 模式跟随沙箱：webpanel 拿不到 ctx，用回调把权威档位解析交回去（取不到 → null，不猜）。
    resolveSandboxMode: (sessionId: string) => {
      try {
        const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
        const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
        if (session === undefined || session === null) return null
        return sandboxModeOf(ctx, session, config)
      } catch {
        return null
      }
    },
  })
  track(() => panel.dispose())
  const { panelInfo, panelControlRuntime } = panel

  // —— 命令注册：热重载/重复挂载时命令可能已存在，注册失败不能连坐审查功能 ——
  try {
    const command = createAutoReviewCommand({
      ctx,
      config,
      state,
      log,
      autonomy,
      ledger,
      doctor: (options: any) => runDoctor(ctx, config, state, { inject, log, ...options }),
      persist: persistState,
      panel: (mode?: string) => (mode === undefined ? panelInfo() : panelControlRuntime(mode as 'on' | 'off')),
      effectiveConfigOf,
    })
    // 服务可能通过属性（inject 生效）或 `ctx.get()` 暴露，两条通道都试，避免静默失败。
    const commands = ctx.commands ?? (typeof ctx.get === 'function' ? ctx.get('commands') : undefined)
    bootTrace(`command:service ${commands === undefined ? 'undefined' : typeof commands} register=${typeof commands?.register}`)
    if (commands === undefined || typeof commands.register !== 'function') {
      bootTrace('command:skip — 宿主没有 commands 服务')
    } else {
      track(ctx.effect(() => commands.register(command)))
      bootTrace(`command:registered ok name=${command.name} desc=${command.description?.length ?? 0}`)
    }
  } catch (error) {
    bootTrace(`command:register-failed ${error instanceof Error ? error.stack : String(error)}`)
    logger.warn(
      '[auto-review] 命令注册失败（多半是同名 /auto-review 已被其他插件占用，例如旧的 dsh-auto-review）；' +
        '工具审查仍然生效，停用旧插件后重载即可恢复命令',
      error,
    )
  }

  // —— A3：异步载入持久化状态（不阻塞加载；坏文件只 warn；复用的 state 不再重复 hydrate）——
  if (!reuseState) {
    void loadSaved(config.stateFile)
      .then((saved: any) => state.hydrate(saved))
      .catch((error: unknown) => logger.warn('读取 auto-review 持久化状态失败，使用内存默认值', error))
  }

  // —— 登记热重载挂载表（卸载幂等：重复 dispose 只 warn 不外抛）——
  MOUNTS.set(ctx, {
    state,
    configHash: hash,
    dispose: () => {
      try {
        panel.dispose()
      } catch (error) {
        logger.debug('卸载面板出错（已忽略）', error)
      }
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch (error) {
          logger.debug('卸载回调出错（已忽略）', error)
        }
      }
    },
  })

  const route = [config.reviewer?.provider, config.reviewer?.model].filter(Boolean).join('/')
  logger.info(
    `[auto-review] ${PLUGIN_NAME} 已启用（enabled=${config.enabled}，reviewer=${route || '跟随会话路由'}，` +
      `reviewFailure=${config.reviewFailure}，aiDenyAction=${config.aiDenyAction}，logDir=${config.logDir}）`,
  )
}
