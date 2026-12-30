/**
 * host-api.ts — 宿主侧 API 工厂与路由（自 `lib/client/host-api.js` 迁出；路由表与端点形状不变）。
 *
 * 浏览器客户端要读写配置，但 Node 侧的东西（profile 补丁、会话设置文件、图标资源、宿主服务）
 * 不能出现在浏览器包里。DSH 的 webpanel 请求处理在宿主进程内，因此这里由
 * `src/webpanel/server.ts` 注入依赖，把 `<prefix>/api/plugin/*` 交给本文件的 `handle`：
 *
 *   GET  `<prefix>/api/plugin/state?sessionId=`        全局 + 会话级状态（含三态徽标）
 *   POST `<prefix>/api/plugin/session-settings`        写会话级覆盖（热生效）
 *   POST `<prefix>/api/plugin/session-reset`           清空会话级覆盖
 *   GET  `<prefix>/api/plugin/global`                  全局配置视图（可改项 + 只读项）
 *   POST `<prefix>/api/plugin/global`                  写 profile 补丁（备份 + 触发重组）
 *   GET/POST `<prefix>/api/plugin/webpanel`            人工审查面板运行时开关
 *   GET  `<prefix>/api/plugin/icon/<state>`            徽标 png（无鉴权：宿主自己 fetch）
 *   GET  `<prefix>/api/plugin/update`                  本插件版本与可用更新
 *   POST `<prefix>/api/plugin/update`                  通过官方通道更新到指定版本
 *   GET  `<prefix>/api/plugin/tools`                   环境工具清单（工具规则自动读取）
 *   GET/POST `<prefix>/api/plugin/services`            后台服务快照与起停
 *
 * 拆分说明：编排按端点域拆到 `host-update.ts` / `host-panel.ts` / `host-session.ts`，
 * 共享依赖在下面的 `scope` 里集中构造；本文件只保留依赖解析、图标读取与路由。
 * 旧包名 / 路由等历史标识见 `host-api-types.ts` 头注释。
 *
 * 与旧 `handle` 的一处形式差异（行为不变）：旧代码在若干 405 分支多传了第 5 个参数
 * `{ allow: 'GET, HEAD, POST' }`，而 `fail(status, code, message, detail)` 只收四个参数，
 * 该参数一直被静默丢弃——迁移后不再传（错误 envelope 完全相同）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { locateProfilePatch } from './global-config.js'
import { resolveRuntimeFile, readRuntime } from './panel-runtime.js'
import { READONLY_FIELDS } from './session-settings.js'
import { fail, ICON_FILES } from './host-support.js'
import { createHostUpdate } from './host-update.js'
import { createHostPanel } from './host-panel.js'
import { createHostSession } from './host-session.js'
import type {
  ApiFailure,
  ApiFile,
  ApiSuccess,
  ClientApiOptions,
  HandleInput,
  HandleResult,
  HostApiScope,
} from './host-api-types.js'

// 供测试与宿主按旧路径导入（旧 `host-api.js` 直接对外暴露这几个符号）。
export { registerSandboxModeProvider, sandboxModeOf, ICON_FILES, PLUGIN_NAME, badgeLabel, expandHomePath, allowedServicesOf, readonlySnapshot, modeCards, pick, text, fail, STALE_OVERRIDE_KEYS } from './host-support.js'
export type {
  ApiError,
  ApiFailure,
  ApiSuccess,
  ClientApiOptions,
  GlobalDescription,
  HandleInput,
  HandleResult,
  HostApiScope,
  PanelLanguage,
  ServicesDescription,
  StateDescription,
  UpdateCheckResult,
} from './host-api-types.js'

/** 包根（编译产物在 dist/client/，向上两级即包根，与旧实现同形）。 */
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * 创建宿主侧 API。
 * @param options 注入依赖（全部可选，缺省走真实文件系统与宿主服务）
 * @returns `{ handle, describeState, describeGlobal, describeUpdate, applyUpdate }`
 */
export function createClientApi({
  config,
  logger,
  ctx,
  now = () => Date.now(),
  pluginRoot = PLUGIN_ROOT,
  version = '0.0.0',
  settingsFile,
  prefix = '/wjm-review',
  patchFile,
  env = process.env,
  backupDir,
  runtimeFile,
  origin: originOf = () => '',
  gitRunner,
  syncAllowedDirs,
  services,
  checkGitUpdate,
}: ClientApiOptions = {}) {
  /** 会话设置文件的显式覆盖（每次现算，测试可覆盖）。 */
  const options = () => (typeof settingsFile === 'function' ? { file: settingsFile() } : {})

  /** 运行时开关文件位置（每次现算，测试可覆盖）。 */
  const runtimePath = () => (typeof runtimeFile === 'string' && runtimeFile !== '' ? runtimeFile : resolveRuntimeFile({ env }))

  const scope: HostApiScope = {
    config,
    logger,
    ctx,
    pluginRoot,
    version,
    prefix,
    now,
    env,
    options,
    readonlyFields: READONLY_FIELDS,
    runtimePath,
    runtimeState: () => readRuntime({ file: runtimePath() }),
    /** profile 补丁位置：显式指定优先，否则按「含本插件 id + base 指向本插件」定位。 */
    resolvePatch: () => {
      // 与旧实现一致：函数形态的返回值原样透传（测试注入的对象形态）。
      if (typeof patchFile === 'function') return patchFile() as { file?: string; reason?: string }
      if (typeof patchFile === 'string' && patchFile !== '') return { file: patchFile }
      return locateProfilePatch({ env, pluginRoot })
    },
    /**
     * 面板完整地址：优先宿主实际监听地址（`webServer.origin`，桌面端页面 origin 是
     * `dsh-app://app`，浏览器端拼不出能点的地址），取不到才退回本次请求的 origin。
     */
    panelBaseUrl: (requestOrigin?: string) => {
      let base = ''
      try {
        const value = originOf()
        if (typeof value === 'string') base = value
      } catch {
        base = ''
      }
      if (base === '' && typeof requestOrigin === 'string') base = requestOrigin
      if (base === '') return null
      return `${base.replace(/\/+$/u, '')}${prefix}/`
    },
    gitRunner,
    syncAllowedDirs,
    services,
    backupDir,
    checkGitUpdate,
  }

  const update = createHostUpdate(scope)
  const panel = createHostPanel(scope)
  const session = createHostSession(scope, panel)

  /**
   * 路由入口。
   * @param input `{ rest, method, searchParams, body, origin }`
   * @returns 成功 `{data}` / 失败 `{error}` / 图标 `{file}`；update 的 GET、POST 返回 Promise
   */
  function handle({ rest, method = 'GET', searchParams, body, origin }: HandleInput = {}): HandleResult {
    const suffix = String(rest ?? '').replace(/^\/api\/plugin/u, '').replace(/^\//u, '')
    const [route] = suffix.split('/')
    const upper = String(method).toUpperCase()

    if (route === 'icon') {
      if (upper !== 'GET' && upper !== 'HEAD') return fail(405, 'method_not_allowed', '图标只支持 GET/HEAD')
      const name = suffix.slice('icon/'.length)
      const file = ICON_FILES[name]
      if (file === undefined) return fail(404, 'not_found', `未知图标：${name === '' ? '(空)' : name}`)
      try {
        const buffer = fs.readFileSync(path.join(pluginRoot, 'assets', 'icons', file))
        return { file: { type: 'image/png', buffer } } as ApiFile
      } catch (error) {
        logger?.warn?.(`[wjm-review] 徽标图标缺失：${file}（${(error as Error)?.message ?? error}）`)
        return fail(500, 'icon_missing', '徽标图标资源缺失（assets/icons）')
      }
    }

    if (route === 'state') {
      if (upper !== 'GET' && upper !== 'HEAD') return fail(405, 'method_not_allowed', '状态端点只支持 GET/HEAD')
      const sessionId = searchParams?.get?.('sessionId') ?? searchParams?.get?.('session') ?? undefined
      return { data: session.describeState(sessionId, origin) } as ApiSuccess
    }

    if (route === 'tools') {
      if (upper !== 'GET' && upper !== 'HEAD') return fail(405, 'method_not_allowed', '工具清单只支持 GET/HEAD')
      return { data: panel.describeTools() } as ApiSuccess
    }

    if (route === 'services') {
      if (upper === 'GET' || upper === 'HEAD') {
        const sessionId = searchParams?.get?.('sessionId') ?? searchParams?.get?.('session') ?? undefined
        return { data: panel.describeServices(sessionId) } as ApiSuccess
      }
      if (upper !== 'POST') return fail(405, 'method_not_allowed', '该端点只支持 GET/HEAD/POST')
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return fail(400, 'bad_request', '请求体必须是 JSON 对象')
      }
      if (scope.services === undefined || scope.services === null) return fail(503, 'services_unavailable', '后台服务管理器不可用')
      return panel.postServices(body, origin) as ApiSuccess
    }

    if (route === 'session-settings' || route === 'session-reset') {
      if (upper !== 'POST') return fail(405, 'method_not_allowed', '该端点只支持 POST')
      if (route === 'session-settings') {
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return fail(400, 'bad_request', '请求体必须是 JSON 对象')
        }
        return session.patchSession(body, origin) as ApiSuccess
      }
      return session.resetSession(body, origin) as ApiSuccess
    }

    if (route === 'global') {
      if (upper === 'GET' || upper === 'HEAD') return { data: panel.describeGlobal(origin) } as ApiSuccess
      if (upper !== 'POST') return fail(405, 'method_not_allowed', '该端点只支持 GET/HEAD/POST')
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return fail(400, 'bad_request', '请求体必须是 JSON 对象')
      }
      return panel.saveGlobal(body, origin) as ApiSuccess
    }

    if (route === 'webpanel') {
      if (upper === 'GET' || upper === 'HEAD') return { data: panel.describeGlobal(origin) } as ApiSuccess
      if (upper !== 'POST') return fail(405, 'method_not_allowed', '该端点只支持 GET/HEAD/POST')
      // 旧实现把「是 JSON 对象」和「enabled 是 boolean」合成一条文案，这里交给 setWebpanel 统一判。
      return panel.setWebpanel(body, origin) as ApiSuccess
    }

    if (route === 'update') {
      if (upper === 'GET' || upper === 'HEAD') {
        const force = searchParams?.get?.('force') === '1'
        return Promise.resolve(update.describeUpdate(force)).then((data) => ({ data }))
      }
      if (upper !== 'POST') return fail(405, 'method_not_allowed', '该端点只支持 GET/HEAD/POST')
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return fail(400, 'bad_request', '请求体必须是 { version: "x.y.z" }')
      }
      const target = typeof body.version === 'string' ? body.version.trim() : ''
      if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(target)) {
        return fail(400, 'bad_request', 'version 必须是 x.y.z 形式')
      }
      return Promise.resolve(update.applyUpdate(target)).then((applied) => (
        applied.ok !== true
          ? fail(applied.status, applied.code, applied.message, applied.detail) as ApiFailure
          : { data: applied.data } as ApiSuccess
      ))
    }

    return fail(404, 'not_found', `未知的插件 API 路径：${suffix === '' ? '(空)' : suffix}`)
  }

  return {
    handle,
    describeState: session.describeState,
    describeGlobal: panel.describeGlobal,
    describeUpdate: update.describeUpdate,
    applyUpdate: update.applyUpdate,
  }
}
