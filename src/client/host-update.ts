/**
 * host-update.ts — 插件更新半（自 `lib/client/host-api.js` 的 `describeUpdate` / `applyUpdate` 迁出）。
 *
 * v0.9.14 官方 registry 通道；v0.9.21 补上 GitHub 固定 commit（git）安装的更新链路。
 * 插件详情页的「检查更新 / 更新到 x」按钮走这里：宿主侧调用 DSH 的 `pluginManager`，
 * 由它按官方流程卸旧装新、失败回滚；本模块只做参数校验、60 秒缓存与结果归一。
 *
 * git 副本：DSH 要求传入固定到完整 commit 的新 spec，这里负责查远端（tag / HEAD 的
 * `package.json`）并生成 spec，安装仍由 `pluginManager.updateBundle` 执行。
 *
 * 为什么不直接 `import { checkGitUpdate } from '../host/git-update.js'`：那是 t7 的模块，
 * 增量迁移期可能尚未落盘，静态 import 会让客户端半在 typecheck / 运行时都硬失败。
 * 故用变量说明符在**调用时**解析（缺失时归一成 `git-update-unavailable`，面板只显示版本），
 * 并保留 `options.checkGitUpdate` 注入口给测试。
 */
import { PLUGIN_NAME } from './host-support.js'
import type {
  BundleEntry,
  CheckGitUpdate,
  GitUpdateTarget,
  HostApiScope,
  HostUpdateApi,
  PluginManagerLike,
  UpdateCheckResult,
  UpdateApplyResult,
} from './host-api-types.js'

/** 更新检查结果缓存时长（毫秒）。 */
const UPDATE_CACHE_MS = 60_000

/** 版本清单里可安装的候选：未标不兼容、未标废弃的第一个（清单按新→旧排）。 */
function pickCandidate(versions: unknown): string | null {
  const list = Array.isArray(versions) ? versions : []
  const candidate = list.find(
    (item) => item !== null && typeof item === 'object'
      && (item as { incompatible?: unknown }).incompatible === undefined
      && (item as { deprecated?: unknown }).deprecated !== true,
  ) as { version?: unknown } | undefined
  return typeof candidate?.version === 'string' ? candidate.version : null
}

/** 运行时解析宿主编排层的 git 更新实现（t7 模块）。 */
async function resolveGitUpdate(fallback?: CheckGitUpdate): Promise<CheckGitUpdate> {
  if (typeof fallback === 'function') return fallback
  const specifier = '../integrations/git-update.js'
  const loaded = await import(specifier) as { checkGitUpdate?: CheckGitUpdate }
  if (typeof loaded?.checkGitUpdate !== 'function') {
    throw new Error('git-update-unavailable')
  }
  return loaded.checkGitUpdate
}

/**
 * 创建更新半。缓存（60 秒）与 git 目标都是**每次 createClientApi 一份**，与旧实现一致。
 * @param scope 工厂共享依赖
 */
export function createHostUpdate(scope: HostApiScope): HostUpdateApi {
  const { config, logger, now, version } = scope
  /** 最近一次 `describeUpdate` 的结果缓存。 */
  let updateCache: { at: number; value: UpdateCheckResult } | null = null
  /** git 副本的目标（固定 commit 的 spec）。 */
  let gitUpdateTarget: GitUpdateTarget | null = null

  /** 取宿主 pluginManager（可选服务；缺席时面板只显示版本，不提供按钮）。 */
  function pluginManagerOf(): PluginManagerLike | null {
    try {
      const service = scope.ctx?.get?.('pluginManager')
      return service !== null && typeof service === 'object' ? service as PluginManagerLike : null
    } catch {
      return null
    }
  }

  /**
   * 读本插件的版本与可用更新。
   * @param force 跳过缓存（用户点「检查更新」）
   */
  async function describeUpdate(force = false): Promise<UpdateCheckResult> {
    const stamp = now()
    if (force !== true && updateCache !== null && stamp - updateCache.at < UPDATE_CACHE_MS) return updateCache.value
    const base: UpdateCheckResult = {
      available: false, configured: 'auto', checked: false, current: version,
      latest: null, latestCommit: null, updateKind: null, source: null, error: null, checkedAt: stamp,
    }
    const configured = config?.updateCheck === 'manual' ? 'manual' : 'auto'
    base.configured = configured
    const manager = pluginManagerOf()
    if (manager === null) return { ...base, error: 'plugin-manager-unavailable' }
    // manual：只在用户点「检查更新」（force）时才联网，打开详情页不发任何请求。
    if (configured === 'manual' && force !== true) return { ...base, available: true }
    let value: UpdateCheckResult = { ...base, available: true, checked: true }
    try {
      const bundles = await manager.listBundles?.()
      const self: BundleEntry | undefined = Array.isArray(bundles)
        ? (bundles as BundleEntry[]).find((item) => item?.name === PLUGIN_NAME)
        : undefined
      if (self === undefined) {
        value = { ...value, error: 'not-installed-bundle' }
      } else {
        value.current = typeof self.version === 'string' ? self.version : version
        value.source = typeof self.source === 'string' ? self.source : null
        value.updateKind = self.update === 'registry' || self.update === 'git' ? self.update : 'local'
        if (value.updateKind === 'registry' && typeof manager.listVersions === 'function') {
          const listed = await manager.listVersions(PLUGIN_NAME)
          if (listed?.status === 'listed') {
            value.latest = pickCandidate(listed.versions)
          } else {
            value.error = typeof listed?.reason === 'string' ? listed.reason : 'version-list-unavailable'
          }
        } else if (value.updateKind === 'git') {
          if (value.source === null) {
            value.error = 'missing-install-source'
          } else {
            try {
              const check = await resolveGitUpdate(scope.checkGitUpdate)
              const checked = await check({
                source: value.source,
                installedVersion: value.current,
                run: scope.gitRunner,
              })
              value.latest = checked.latest ?? null
              value.latestCommit = checked.latestCommit ?? null
              gitUpdateTarget = checked.available === true && typeof checked.spec === 'string' && checked.spec !== ''
                ? {
                  source: value.source,
                  version: String(checked.latest ?? ''),
                  commit: checked.latestCommit ?? null,
                  spec: checked.spec,
                  at: stamp,
                }
                : null
            } catch (error) {
              gitUpdateTarget = null
              value.error = String((error as Error)?.message ?? error)
            }
          }
        }
      }
    } catch (error) {
      value.error = String((error as Error)?.message ?? error)
    }
    updateCache = { at: stamp, value }
    return value
  }

  /**
   * 通过官方通道把本插件更新到指定版本。
   * @param targetVersion 目标版本（x.y.z）
   */
  async function applyUpdate(targetVersion: string): Promise<UpdateApplyResult> {
    const manager = pluginManagerOf()
    if (manager === null) {
      return {
        ok: false,
        status: 409,
        code: 'plugin_manager_unavailable',
        message: '宿主没有 pluginManager：当前版本无法自助更新，请到「插件」页或系统终端更新',
      }
    }
    // 官方通道：registry 副本按版本更新；git 副本需要固定到完整 commit 的目标 spec；
    // 本地目录副本没有远端版本。git 的新 spec 由本模块查询远端后生成，安装仍走官方通道。
    const installed = await manager.listBundles?.().catch(() => [])
    const entry: BundleEntry | undefined = Array.isArray(installed)
      ? (installed as BundleEntry[]).find((item) => item?.name === PLUGIN_NAME)
      : undefined
    const updateKind = entry?.update === 'registry' || entry?.update === 'git' ? entry.update : null
    if (updateKind === null) {
      const hint = '该副本是本地目录（link）安装，官方通道不提供版本更新：请在系统终端更新源目录后重启 DSH'
      return { ok: false, status: 409, code: 'not_updatable', message: hint }
    }
    const requestId = `wjm-review-update-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const updateOptions: Record<string, unknown> = { requestId }
    if (updateKind === 'git') {
      const source = typeof entry!.source === 'string' ? entry!.source : ''
      const installedVersion = typeof entry!.version === 'string' && entry!.version !== '' ? entry!.version : version
      const stamp = now()
      let target = gitUpdateTarget
      const cached = target !== null && target.source === source && stamp - target.at < UPDATE_CACHE_MS
      if (!cached || target!.version !== targetVersion) {
        try {
          const check = await resolveGitUpdate(scope.checkGitUpdate)
          const checked = await check({ source, installedVersion, run: scope.gitRunner })
          target = checked.available === true && typeof checked.spec === 'string' && checked.spec !== ''
            ? {
              source,
              version: String(checked.latest ?? ''),
              commit: checked.latestCommit ?? null,
              spec: checked.spec,
              at: stamp,
            }
            : null
          gitUpdateTarget = target
        } catch (error) {
          return { ok: false, status: 502, code: 'git_update_check_failed', message: String((error as Error)?.message ?? error) }
        }
      }
      if (target === null || target.version !== targetVersion) {
        return {
          ok: false,
          status: 409,
          code: 'update_target_changed',
          message: `目标版本 ${targetVersion} 已不是最新可用版本，请重新检查更新`,
        }
      }
      updateOptions.spec = target.spec
      logger?.info?.(`[wjm-review] git 更新目标：${target.version} @ ${String(target.commit ?? '').slice(0, 12)}`)
    }
    logger?.info?.(`[wjm-review] 插件更新开始：${targetVersion}（requestId=${requestId}）`)
    const started = Date.now()
    try {
      const result = await manager.updateBundle?.(PLUGIN_NAME, targetVersion, updateOptions)
      const application = result?.result?.application ?? 'unknown'
      const restartReason = result?.result?.restartReason
      const failed = result?.result?.error
      logger?.info?.(
        `[wjm-review] 插件更新结束：${targetVersion} → ${application}（${Date.now() - started}ms${failed !== undefined ? `，error=${failed?.code ?? 'unknown'}` : ''}）`,
      )
      updateCache = null
      gitUpdateTarget = null
      return {
        ok: true,
        data: {
          from: result?.from ?? null,
          to: result?.to ?? null,
          step: result?.step ?? null,
          application,
          restartReason: typeof restartReason === 'string' ? restartReason : null,
          changed: result?.result?.changed === true,
          error: failed === undefined ? null : { code: failed?.code ?? 'unknown', diagnostic: failed?.diagnostic ?? null },
        },
      }
    } catch (error) {
      logger?.warn?.(`[wjm-review] 插件更新失败：${targetVersion}（${(error as Error)?.message ?? error}）`)
      return { ok: false, status: 500, code: 'update_failed', message: String((error as Error)?.message ?? error) }
    }
  }

  return { describeUpdate, applyUpdate }
}
