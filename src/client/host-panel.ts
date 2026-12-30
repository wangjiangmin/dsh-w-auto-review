/**
 * host-panel.ts — 全局配置半与面板自身开关（自 `lib/client/host-api.js` 迁出）。
 *
 * 覆盖四类编排：
 *   GET/POST `<prefix>/api/plugin/global`     全局配置读写（写 profile 补丁 + 触发重组）
 *   GET/POST `<prefix>/api/plugin/webpanel`   面板运行时开关（配置总开关优先）
 *   GET      `<prefix>/api/plugin/tools`      环境工具清单（供「工具规则」自动读取）
 *   GET/POST `<prefix>/api/plugin/services`   后台服务快照与起停
 *
 * 会话服务白名单判定 `serviceAllowedFor` 在此本地实现（与 `src/tools/services.ts` 同一规则）：
 * 客户端半不得静态依赖尚未落盘的宿主半模块（增量迁移期 t6 可能未编译），
 * 该谓词是 6 行纯函数，重复的代价远小于跨 owner 的静态 import。
 */
import { defaultBackupDir, readGlobalState, saveGlobalConfig } from './global-config.js'
import { writeRuntime } from './panel-runtime.js'
import { allowedServicesOf, fail, modeCards, sandboxModeOf, text } from './host-support.js'
import { HOT_KEYS, HOT_SCHEMA, effectiveConfig, sessionKeyFrom } from './session-settings.js'
import { PLUGIN_ID } from './global-config-schema.js'
import type {
  ApiFailure,
  ApiSuccess,
  GlobalDescription,
  HostApiScope,
  HostPanelApi,
  PanelLanguage,
  ServiceManagerLike,
  ServicesDescription,
} from './host-api-types.js'

/** 与 `tools/services.ts` 的 `serviceAllowedFor` 同规则：白名单未开启则全部允许。 */
export function serviceAllowedFor(cfg: { allowedServicesEnabled?: unknown; allowedServices?: unknown } | null | undefined, serviceId: string): boolean {
  if (cfg?.allowedServicesEnabled !== true) return true
  const allowed = Array.isArray(cfg?.allowedServices)
    ? (cfg.allowedServices as unknown[]).map((item) => String(item).trim().toLowerCase()).filter((item) => item !== '')
    : []
  return allowed.includes(String(serviceId).toLowerCase())
}

/** 面板语言：只认 `en`，其余一律 `zh`。 */
export function languageOf(config: any): PanelLanguage {
  return config?.language === 'en' ? 'en' : 'zh'
}

/** 全局面板半的返回（比 `HostPanelApi` 多两个给会话半复用的快照函数）。 */
export interface HostPanelImpl extends HostPanelApi {
  /** 全局快照（会话面板里的「全局默认」区）。 */
  globalSnapshot: () => Record<string, unknown>
  /** 热键表（带当前生效值与文案）。 */
  hotSnapshot: (language: PanelLanguage, effective: Record<string, any>) => Array<Record<string, unknown>>
}

/**
 * 创建全局 / 面板半。
 * @param scope 工厂共享依赖
 */
export function createHostPanel(scope: HostApiScope): HostPanelImpl {
  const { config, logger, now } = scope

  /** 全局（宿主）配置快照：只暴露与审查行为相关、且不敏感的值。 */
  function globalSnapshot(): Record<string, unknown> {
    return {
      enabled: config?.enabled === true,
      mode: String(config?.mode ?? 'default').trim().toLowerCase() === 'unsupervised' ? 'unsupervised' : 'default',
      // 顶层这两项是旧口径：只用于「未写 reviewProfiles 时」的回显。
      reviewFailure: config?.reviewFailure === 'deny' ? 'deny' : 'ask',
      reviewRetries: Number.isInteger(config?.reviewRetries) ? config.reviewRetries : 1,
      language: languageOf(config),
      aiDenyAction: config?.aiDenyAction === 'ask' ? 'ask' : 'deny',
      modeFollowsSandbox: config?.modeFollowsSandbox !== false,
      profiles: modeCards(config),
    }
  }

  /** 热键表（带当前生效值与文案）。mode 不在表内：它由顶部三态按钮表达，再给一个下拉会重复。 */
  function hotSnapshot(language: PanelLanguage, effective: Record<string, any>): Array<Record<string, unknown>> {
    return HOT_KEYS.filter((key) => key !== 'mode').map((key) => {
      const spec = HOT_SCHEMA[key]
      return {
        key,
        type: spec.type,
        values: spec.type === 'boolean' ? [true, false] : [...spec.values],
        label: text(spec.label, language),
        hint: text(spec.hint, language),
        value: effective[key],
        reload: spec.reload,
      }
    })
  }

  /** 全局面板视图（白名单当前值 + 只读项 + 补丁/面板状态）。 */
  function describeGlobal(origin?: string): GlobalDescription {
    const located = scope.resolvePatch()
    const state = readGlobalState({ config, patchFile: located.file, reason: located.reason })
    const runtime = scope.runtimeState()
    const language: PanelLanguage = config?.language === 'en' ? 'en' : 'zh'
    return {
      // plugin.name 是 profile 补丁里的行 id（`w-auto-review`），面板测试按它断言。
      plugin: { name: PLUGIN_ID, version: scope.version },
      now: now(),
      language,
      prefix: scope.prefix,
      patchFile: state.patchFile,
      patchFound: state.patchFound,
      patchReason: state.patchFound === true ? undefined : state.patchReason ?? located.reason,
      patchCandidates: located.candidates ?? [],
      backupDir: scope.backupDir ?? defaultBackupDir(),
      items: state.items,
      readonly: state.readonly,
      global: { profiles: state.profiles },
      webpanel: {
        configEnabled: config?.webpanel?.enabled !== false,
        runtimeEnabled: runtime.enabled,
        runtimeUpdatedAt: runtime.updatedAt,
        prefix: scope.prefix,
        url: typeof origin === 'string' && origin !== '' ? `${origin}${scope.prefix}/` : null,
        restartHint:
          config?.webpanel?.enabled === false
            ? 'webpanel.enabled=false：插件启动时没挂载面板，保存后也需重启 DSH 才出现地址'
            : null,
      },
      hotReload: {
        mode: 'recompose',
        note: '保存会写入 profile 补丁并触发一次 profile 重组（约 1 秒），插件按新配置重载；重载会重置内存态（信任账本、限流计数）',
      },
    }
  }

  /**
   * 环境工具清单（v0.9.20）：面板「工具规则」自动读取，
   * 供搜索、逐工具设置 allow / rules / ai；同时回传当前规则，便于面板高亮。
   */
  function describeTools(): { tools: Array<{ name: string; description: string; rule: string }>; rules: Record<string, string> } {
    const rules = config?.toolRules !== null && typeof config?.toolRules === 'object' && !Array.isArray(config.toolRules)
      ? { ...(config.toolRules as Record<string, string>) }
      : {}
    const byName = new Map<string, { name: string; description: string; rule: string }>()
    const addDefs = (defs: unknown): void => {
      for (const def of (Array.isArray(defs) ? defs : []) as Array<{ name?: unknown; description?: unknown }>) {
        const name = typeof def?.name === 'string' ? def.name : ''
        if (name === '' || byName.has(name)) continue
        byName.set(name, {
          name,
          description: typeof def?.description === 'string' ? def.description : '',
          rule: typeof rules[name] === 'string' ? rules[name] : 'rules',
        })
      }
    }
    try {
      // DSH 的 tools 服务没有 definitions()；当前 API 是 getAll(scope?)（返回 root 注册表条目）。
      // 保留 definitions() 分支兼容旧宿主/旧测试夹具。
      const toolsService: any = typeof scope.ctx?.get === 'function' ? (scope.ctx.get('tools') ?? scope.ctx.tools) : scope.ctx?.tools
      const defs = typeof toolsService?.getAll === 'function'
        ? toolsService.getAll()
        : typeof toolsService?.definitions === 'function'
          ? toolsService.definitions()
          : []
      addDefs(defs)

      // 插件工具（例如 dsh-ops 的 ops_*）注册在各自 agent scope 里，无参数 getAll() 看不到。
      // DSH 以 agent 实例本身作为 scope key：tools.getAll(agent) 返回该 agent 可见的工具清单。
      const agentsService: any = typeof scope.ctx?.get === 'function' ? scope.ctx.get('agents') : undefined
      const agents = typeof agentsService?.list === 'function' ? agentsService.list() : []
      for (const agent of (Array.isArray(agents) ? agents : []) as unknown[]) {
        try {
          if (typeof toolsService?.getAll === 'function') addDefs(toolsService.getAll(agent))
        } catch (error) {
          logger?.warn?.('[wjm-review] 读取 agent 工具清单失败', error)
        }
      }
    } catch (error) {
      logger?.warn?.('[wjm-review] 读取工具清单失败（返回空清单）', error)
    }
    const list = [...byName.values()]
    list.sort((a, b) => a.name.localeCompare(b.name))
    return { tools: list, rules }
  }

  /**
   * 后台服务快照：全局定义、运行记录与会话白名单一起返回，供全局/会话两处界面使用。
   * 记录只暴露 publicRecord 字段（uid/status/pid/sessionId/...），不回传命令原文。
   */
  function describeServices(rawSessionId?: string): ServicesDescription {
    const sessionKey = sessionKeyFrom(rawSessionId)
    const effective = effectiveConfig(config, sessionKey, { ...scope.options(), sandboxMode: sandboxModeOf(config, sessionKey) })
    let definitions: any[] = []
    let records: any[] = []
    let available = false
    const services: ServiceManagerLike | null | undefined = scope.services
    if (services !== undefined && services !== null) {
      available = true
      try {
        definitions = services.definitions?.() ?? []
        records = services.listRecords?.() ?? []
      } catch (error) {
        logger?.warn?.('[wjm-review] 读取后台服务状态失败（返回空列表）', error)
      }
    }
    return {
      language: languageOf(effective),
      available,
      sessionId: sessionKey ?? null,
      definitions,
      records,
      allowedServicesEnabled: effective?.allowedServicesEnabled === true,
      allowedServices: allowedServicesOf(effective),
    }
  }

  /** 写全局配置（profile 补丁）；值未变化时不写，也不触发重组。 */
  function saveGlobal(body: any, origin?: string): ApiSuccess<any> | ApiFailure {
    const located = scope.resolvePatch()
    if (typeof located.file !== 'string' || located.file === '') {
      return fail(409, 'patch_not_found', located.reason ?? '找不到本插件的 profile 补丁，无法写入全局配置')
    }
    const saved = saveGlobalConfig({ patchFile: located.file, patch: body?.patch, backupDir: scope.backupDir, now })
    if (saved.ok !== true) {
      const invalid = Array.isArray(saved.errors) === true
      return fail(invalid ? 400 : 500, invalid ? 'invalid_config' : 'write_failed', saved.reason ?? '写入失败', saved.errors)
    }
    logger?.info?.(`[wjm-review] 全局配置已写入 ${located.file}：${(saved.changed ?? []).join(', ') || '(无变化)'}`)
    return {
      data: {
        ...describeGlobal(origin),
        changed: saved.changed,
        backup: saved.backup ?? null,
        hotReloadPending: (saved.changed ?? []).length > 0,
        note: (saved.changed ?? []).length === 0 ? '值与现有配置相同，未写入' : undefined,
      },
    }
  }

  /** 切面板运行时开关；配置里的总开关关掉时运行时不能越过它。 */
  function setWebpanel(body: any, origin?: string): ApiSuccess<GlobalDescription> | ApiFailure {
    if (body === null || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') {
      return fail(400, 'bad_request', '请求体必须是 { enabled: boolean }')
    }
    if (body.enabled === true && config?.webpanel?.enabled === false) {
      return fail(409, 'killed_by_config', '配置里 webpanel.enabled=false：运行时不能越过总开关，请改配置并重启 DSH')
    }
    const written = writeRuntime({ file: scope.runtimePath(), enabled: body.enabled, now })
    if (written.ok !== true) return fail(500, 'write_failed', written.reason ?? '写入运行时开关失败')
    logger?.info?.(`[wjm-review] 人工审查面板运行时开关：${body.enabled ? '开' : '停'}（${scope.runtimePath()}）`)
    return { data: describeGlobal(origin) }
  }

  /**
   * services 端点的 POST 动作：保存定义 / 启动 / 停止。
   * 会话请求要过白名单（`serviceAllowedFor`）；全局请求（无 sessionId）不过。
   */
  function postServices(body: any, origin?: string): ApiSuccess<ServicesDescription & { result: unknown }> | ApiFailure {
    const services: ServiceManagerLike | null | undefined = scope.services
    if (services === undefined || services === null) {
      return fail(503, 'services_unavailable', '后台服务管理器不可用')
    }
    const action = typeof body?.action === 'string' ? body.action : ''
    const sessionKey = sessionKeyFrom(body?.sessionId)
    if (action === 'save-definitions') {
      const saved = services.saveDefinitions?.(body.definitions)
      if (saved?.ok !== true) {
        return fail(400, 'invalid_service_definition', saved?.reason ?? '服务定义不合法', saved?.errors)
      }
      return { data: { ...describeServices(sessionKey), result: { ok: true } } }
    }
    if (action === 'start') {
      const wanted = typeof body.service === 'string' ? (body.service as string).trim().toLowerCase() : ''
      if (wanted === '') return fail(400, 'bad_request', 'start 需要 service（服务 id）')
      const definition = (services.definitions?.() ?? []).find((item: { id?: string }) => item?.id === wanted)
      if (definition === undefined) return fail(404, 'service_not_found', `未找到服务：${wanted}`)
      if (sessionKey !== undefined) {
        const effective = effectiveConfig(config, sessionKey, { ...scope.options(), sandboxMode: sandboxModeOf(config, sessionKey) })
        if (!serviceAllowedFor(effective, wanted)) {
          return fail(403, 'service_not_allowed', `本会话未授权启动服务「${wanted}」`)
        }
      }
      const started = services.start?.(definition, { sessionId: sessionKey })
      if (started?.ok !== true) {
        return fail(409, 'service_start_failed', started?.reason ?? '启动失败', started?.record)
      }
      return { data: { ...describeServices(sessionKey), result: started } }
    }
    if (action === 'stop') {
      const uid = typeof body.uid === 'string' ? (body.uid as string).trim() : ''
      if (uid === '') return fail(400, 'bad_request', 'stop 需要 uid')
      const found = services.getRecord?.(uid)
      if (found === undefined) return fail(404, 'service_not_found', `未找到服务记录：${uid}`)
      if (sessionKey !== undefined && found.sessionId !== sessionKey) {
        const effective = effectiveConfig(config, sessionKey, { ...scope.options(), sandboxMode: sandboxModeOf(config, sessionKey) })
        if (!serviceAllowedFor(effective, String(found.serviceId ?? ''))) {
          return fail(403, 'service_not_allowed', `本会话没有权限停止服务「${found.serviceId}」`)
        }
      }
      const stopped = services.stop?.(uid)
      if (stopped?.ok !== true) {
        return fail(409, 'service_stop_failed', stopped?.reason ?? '关闭失败', stopped?.record)
      }
      return { data: { ...describeServices(sessionKey), result: stopped } }
    }
    return fail(400, 'bad_request', `未知的 services action：${action || '（空）'}`)
  }

  return { describeGlobal, describeTools, describeServices, postServices, saveGlobal, setWebpanel, globalSnapshot, hotSnapshot }
}
