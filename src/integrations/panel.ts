/**
 * src/integrations/panel.ts —— 人工审查面板（旧 lib/panel.js，v0.8.0 M1 只读 + M2 动作）的挂载与运行时开关。
 *
 * 契约：面板是独立子系统，任何失败都只降级（warn），绝不影响审查主流程（INV-WP-1）。
 * 契约见 docs/design/webpanel-plan.md。
 */
import { createWebpanel, isLoopbackHost } from '../webpanel/server.js'
import { registerSandboxModeProvider } from '../client/host-api.js'
import { createPanelStore } from '../webpanel/store.js'

/** 从 DSH 的 WebAuthRequest 或普通 HTTP 请求取 Host（兼容 Headers 对象与普通对象）。 */
function headerHostOf(request: any): string | undefined {
  const headers = request?.headers
  if (headers === null || typeof headers !== 'object') return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get('host')
    return typeof value === 'string' ? value : undefined
  }
  const value = headers.host
  return Array.isArray(value) ? value[0] : value
}

/** 面板运行时开关的入参与返回（`/auto-review panel [on|off]`）。 */
export interface PanelControlResult {
  ok: boolean
  changed: boolean
  reason?: string
  stopped?: boolean
  url?: string
}

export interface PanelInfo {
  enabled: boolean
  reason?: string
  url?: string
}

export interface PanelController {
  panelInfo: () => PanelInfo
  panelControlRuntime: (mode?: 'on' | 'off') => PanelControlResult
  dispose: () => void
}

/**
 * 创建面板控制器：完成初始化、挂载、运行时 on/off，并把 `/auto-review panel` 需要的两个入口交回。
 *
 * 依赖注入形状与旧 lib/panel.js 的 createPanelController 保持一致（module-map：不改变 DI 形状）。
 */
export function createPanelController({
  ctx,
  config,
  logger,
  log,
  ledger,
  track,
  storeRef,
  resolveSandboxMode,
  syncAllowedDirs,
  services,
}: {
  ctx: any
  config: any
  logger: any
  log: any
  ledger: any
  track: (dispose: () => void) => void
  storeRef: { value: any }
  resolveSandboxMode: (sessionId: string) => string | null
  syncAllowedDirs?: (sessionId: string) => Promise<void>
  services?: any
}): PanelController {
  let panel: any
  /** 面板状态：url 有值 = 已挂载；reason 解释未挂载原因；server 记住宿主 webServer 供 on/off 复用。 */
  const panelState: { url?: string; reason?: string; server?: any; mounted: boolean } = {
    url: undefined,
    reason: undefined,
    server: undefined,
    mounted: false,
  }
  /** 已注册面板路由的卸装函数（运行时 off 用）。 */
  let panelUnmount: (() => void) | undefined
  /** 客户端通道的沙箱档位解析器注销函数（模式跟随沙箱；dispose 时清理）。 */
  let unregisterSandboxModeProvider: (() => void) | undefined
  /** 运行时开关（on/off）；未初始化时只报原因。 */
  let panelControlRuntime: (mode?: 'on' | 'off') => PanelControlResult = () => ({
    ok: false,
    changed: false,
    reason: '人工审查面板未初始化',
  })
  if (config.webpanel?.enabled === false) {
    panelState.reason = '人工审查面板已在配置里关闭（webpanel.enabled=false）'
    // 运行时开关在总开关关闭时也给出准确原因：off 幂等成功，on 明确拒绝并指向配置。
    panelControlRuntime = (mode) => (mode === 'off'
      ? { ok: true, changed: false, reason: '人工审查面板本就没运行（配置已关闭）' }
      : {
          ok: false,
          changed: false,
          reason: '配置里已关闭面板（webpanel.enabled=false）：请把配置改为 true 并重载，运行时不能越过总开关',
        })
  } else {
    try {
      storeRef.value = createPanelStore({ config, logger })
      panel = createWebpanel({ config, logger, log, ledger, store: storeRef.value, ctx, syncAllowedDirs, services })
      // 2026-12-17 模式跟随沙箱：webpanel/server 只把 config 传给 client API，拿不到 ctx，
      // 所以由这里注册权威解析器（按同一 config 引用查回）：会话不存在/取不到沙箱服务 → null，绝不猜测。
      unregisterSandboxModeProvider = registerSandboxModeProvider(config, resolveSandboxMode)
    } catch (error: any) {
      panel = undefined
      panelState.reason = `人工审查面板初始化失败（已跳过，不影响审查）：${error?.message ?? error}`
      logger.warn('[wjm-review] 面板初始化失败（已跳过，不影响审查）', error)
    }
  }

  /** `/auto-review panel` 读取的信息；未挂载时给出原因。 */
  function panelInfo(): PanelInfo {
    if (panelState.mounted !== true) {
      return { enabled: false, reason: panelState.reason ?? '人工审查面板未挂载' }
    }
    return { enabled: true, url: panelState.url }
  }

  if (panel !== undefined) {
    /** 面板访问地址（不带任何凭据参数，刷新/直达地址均可用）。 */
    const panelUrl = (server: any) => {
      const rawHost = typeof server?.host === 'string' && server.host !== '' ? server.host : undefined
      const rawPort = server?.port ?? server?.actualPort ?? server?.listeningPort
      const listenHost = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : (rawHost ?? '127.0.0.1')
      const hostPart = listenHost.includes(':') ? `[${listenHost}]` : listenHost
      return rawPort === undefined
        ? `http://${hostPart}${panel.prefix}/`
        : `http://${hostPart}:${rawPort}${panel.prefix}/`
    }
    /** 真正注册到宿主 webServer（可被「服务晚到」的 inject 回调再次调用；幂等）。 */
    const mountPanel = (server: any): boolean | undefined => {
      if (panelState.mounted === true) return true
      if (server === undefined || server === null) {
        panelState.reason = '当前宿主没有 webServer 服务，无法挂载人工审查面板'
        logger.warn('[wjm-review] 宿主没有 webServer 服务，跳过面板注册（审查功能不受影响）')
        return
      }
      if (typeof server.register !== 'function') {
        panelState.reason = '宿主 webServer 没有 register()，跳过面板挂载'
        logger.warn('[wjm-review] 宿主 webServer 缺少 register()，跳过面板注册')
        return
      }
      const host = typeof server.host === 'string' && server.host !== '' ? server.host : undefined
      // 非回环监听（局域网/远程设备）仍挂载：回环请求免登录不变，远程请求由 DSH 登录态（Peer）把关；
      // 未登录的远程请求由路由 auth 策略交给 DSH 返回 401 unauthorized，不再整块拒绝挂载。
      if (host !== undefined && isLoopbackHost(host) === false) {
        logger.info(`[wjm-review] 宿主 webServer 监听 ${host}：远程设备访问面板需先登录 DSH，回环请求仍免登录`)
      }
      if (host === undefined) {
        logger.warn('[wjm-review] 宿主未提供 webServer.host，按回环处理（Host 校验仍然生效）')
      }
      const dispose: any = server.register({
        kind: 'prefix',
        path: panel.prefix,
        // DSH 路由 auth 默认 required：新设备（无 DSH 登录 Cookie）直接打开面板会 401 unauthorized。
        // 回环 Host 维持 v0.8.2 的免登录直达；其他 Host 交给 DSH 登录态（Peer）认证。
        auth: (request: any) => (isLoopbackHost(headerHostOf(request)) === false ? 'required' : 'anonymous'),
        handler: (req: any, res: any, peer: any) => panel.handleRequest(req, res, peer),
      })
      panelUnmount = typeof dispose === 'function' ? dispose : () => dispose?.dispose?.()
      panelState.server = server
      panelState.mounted = true
      panelState.reason = undefined
      panelState.url = panelUrl(server)
      logger.info(`[wjm-review] 人工审查面板已挂载：${panelState.url}（回环免登录；远程设备需先登录 DSH）`)
      return true
    }
    /** 运行时开关：幂等；只切运行时状态，持久化靠配置 webpanel.enabled。 */
    panelControlRuntime = (mode) => {
      if (mode === 'off') {
        if (panelState.mounted !== true) {
          return { ok: true, changed: false, reason: panelState.reason ?? '人工审查面板当前未运行' }
        }
        const previousUrl = panelState.url
        panelState.mounted = false
        panelState.url = undefined
        panelState.reason = '人工审查面板已在运行时关闭（/auto-review panel off）'
        try {
          panelUnmount?.()
        } catch (error) {
          logger.debug('卸载面板路由出错（已忽略）', error)
        }
        panelUnmount = undefined
        logger.info('[wjm-review] 人工审查面板已停止（运行时）；持久关闭请设 webpanel.enabled=false')
        return { ok: true, changed: true, stopped: true, url: previousUrl }
      }
      // on
      if (panelState.mounted === true) return { ok: true, changed: false, url: panelState.url }
      if (config.webpanel?.enabled === false) {
        return {
          ok: false,
          changed: false,
          reason: '配置里已关闭面板（webpanel.enabled=false）：请把配置改为 true 并重载，运行时不能越过总开关',
        }
      }
      if (panelState.server === undefined) {
        try {
          panelState.server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
        } catch (error) {
          logger.debug('[auto-review] ctx.get(webServer) 不可用', error)
        }
      }
      const ok = mountPanel(panelState.server)
      if (ok !== true) {
        return { ok: false, changed: false, reason: panelState.reason ?? '当前宿主没有 webServer 服务，无法开启面板' }
      }
      logger.info(`[wjm-review] 人工审查面板已开启（运行时）：${panelState.url}`)
      return { ok: true, changed: true, url: panelState.url }
    }
    try {
      let server: any
      try {
        server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
      } catch (error) {
        logger.debug('[auto-review] ctx.get(webServer) 不可用，稍后按服务缺失处理', error)
        server = undefined
      }
      if (server !== undefined && server !== null) {
        mountPanel(server)
      } else if (typeof ctx.inject === 'function') {
        // 服务尚未就绪（宿主稍后才挂 webServer）：等它出现再挂；失败只 warn。
        try {
          track(ctx.inject(['webServer'], (host: any) => {
            try {
              mountPanel(host?.webServer ?? host)
            } catch (error) {
              logger.warn('[wjm-review] 延迟注册面板失败（已跳过，不影响审查）', error)
            }
          }))
        } catch (error) {
          panelState.reason = '当前宿主没有 webServer 服务，无法挂载人工审查面板'
          logger.warn('[wjm-review] 宿主不支持延迟注入 webServer，跳过面板注册（审查功能不受影响）', error)
        }
      } else {
        panelState.reason = '当前宿主没有 webServer 服务，无法挂载人工审查面板'
        logger.warn('[wjm-review] 宿主没有 webServer 服务，跳过面板注册（审查功能不受影响）')
      }
    } catch (error: any) {
      panelState.reason = `人工审查面板注册失败（已跳过，不影响审查）：${error?.message ?? error}`
      logger.warn('[wjm-review] 面板注册失败（已跳过，不影响审查）', error)
    }
  }

  return {
    panelInfo,
    panelControlRuntime,
    /** 插件卸载：卸下路由并注销沙箱档位解析器（幂等，失败不外抛）。 */
    dispose: () => {
      try {
        if (panelState.mounted === true) {
          panelState.mounted = false
          panelState.url = undefined
          panelUnmount?.()
        }
      } catch {
        /* 卸载面板路由失败不影响插件卸载 */
      }
      panelUnmount = undefined
      try {
        unregisterSandboxModeProvider?.()
      } catch {
        /* 注销失败不影响卸载 */
      }
      unregisterSandboxModeProvider = undefined
    },
  }
}
