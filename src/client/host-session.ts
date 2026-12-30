/**
 * host-session.ts — 会话半（自 `lib/client/host-api.js` 的 `describeState` / 会话端点迁出）。
 *
 * 覆盖三个端点：
 *   GET  `<prefix>/api/plugin/state?sessionId=`      全局 + 会话级状态（含三态徽标）
 *   POST `<prefix>/api/plugin/session-settings`      写会话级覆盖（热生效）
 *   POST `<prefix>/api/plugin/session-reset`         清空会话级覆盖 + 全库退役键清理
 *
 * 与旧实现一致的两个细节：
 * 1. 退役键（`reviewFailure` / `reviewRetries`）不参与「本会话有效配置」，但要如实告诉面板
 *    「旧覆盖会被清掉」，否则用户改全局后行为不变会莫名其妙；
 * 2. 白名单保存 / 重置后的宿主同步回调是**尽力而为**：拒绝与异常都只记日志，不影响本次写入结果。
 */
  import { badgeState, clearOverride, effectiveConfig, getOverride, normalizeOverride, normalizeSandboxMode, readSettings, sessionKeyFrom, setOverride, validatePatch, HOT_KEYS } from './session-settings.js'
  import { allowedServicesOf, badgeLabel, fail, readonlySnapshot, sandboxModeOf, STALE_OVERRIDE_KEYS, text } from './host-support.js'
import { languageOf, type HostPanelImpl } from './host-panel.js'
import { PLUGIN_ID } from './global-config-schema.js'
import type { ApiFailure, ApiSuccess, HostApiScope, HostSessionApi, StateDescription } from './host-api-types.js'

/** 会话设置写入后的宿主同步（尽力而为，异常只记日志）。 */
function syncDirs(scope: HostApiScope, sessionKey: string): void {
  try {
    const pending = typeof scope.syncAllowedDirs === 'function' ? scope.syncAllowedDirs(sessionKey) : undefined
    if (pending !== null && typeof (pending as Promise<void>)?.catch === 'function') {
      (pending as Promise<void>).catch((error) => scope.logger?.warn?.('[wjm-review] 同步目录白名单到沙箱失败（已忽略）', error))
    }
  } catch (error) {
    scope.logger?.warn?.('[wjm-review] 同步目录白名单到沙箱失败（已忽略）', error)
  }
}

/**
 * 创建会话半。
 * @param scope 工厂共享依赖
 * @param panel 全局 / 面板半（复用 globalSnapshot / hotSnapshot / describeServices）
 */
export function createHostSession(scope: HostApiScope, panel: HostPanelImpl): HostSessionApi {
  const { config, logger, now } = scope

  /** 组装一份完整状态（会话面板一次请求拿到全部渲染所需数据）。 */
  function describeState(rawSessionId?: string, requestOrigin?: string): StateDescription {
    const sessionKey = sessionKeyFrom(rawSessionId)
    const overrideRaw = getOverride(sessionKey, scope.options())
    const normalized = overrideRaw === undefined ? undefined : normalizeOverride(overrideRaw)
    // v0.9.5：会话级只退役 reviewFailure/reviewRetries（它们按模式在全局分表配置）。
    // mode 仍可被会话覆盖（三态按钮），旧数据里出现的 reviewFailure/reviewRetries 要
    //   · 不参与「本会话有效配置」（effectiveConfig 只合并 HOT_KEYS）；
    //   · 仍能如实告诉用户「旧覆盖会被清掉」，否则用户改全局后行为不变会莫名其妙。
    const stale = normalized === undefined
      ? []
      : STALE_OVERRIDE_KEYS.filter((key) => normalized[key] !== undefined)
    const override = normalized === undefined
      ? undefined
      : (() => {
        const rest = { ...normalized }
        for (const key of STALE_OVERRIDE_KEYS) delete rest[key]
        return Object.keys(rest).length === 0 ? undefined : rest
      })()
    const sandboxMode = sandboxModeOf(config, sessionKey)
    const effective = effectiveConfig(config, sessionKey, { ...scope.options(), sandboxMode })
    const language = languageOf(effective)
    const badge = badgeState(effective, undefined)
    const modeSource = (effective as { modeSource?: string } | null)?.modeSource ?? 'global'
    const settings = readSettings(scope.options())
    return {
      // plugin.name 是 profile 补丁里的行 id（`w-auto-review`），面板测试按它断言。
      plugin: { name: PLUGIN_ID, version: scope.version },
      now: now(),
      language,
      sessionId: sessionKey ?? null,
      inherited: override === undefined,
      override: override === undefined ? null : override,
      staleOverride: stale,
      effective: {
        enabled: effective?.enabled === true,
        mode: badge.mode,
        modeSource,
        sandboxMode: normalizeSandboxMode(effective?.sandboxMode),
        reviewFailure: effective?.reviewFailure === 'deny' ? 'deny' : 'ask',
        reviewRetries: Number.isInteger(effective?.reviewRetries) ? effective.reviewRetries : 1,
        language: languageOf(effective),
        allowedDirsEnabled: effective?.allowedDirsEnabled !== false,
        allowedDirs: Array.isArray(effective?.allowedDirs)
          ? (effective.allowedDirs as unknown[]).filter((item) => typeof item === 'string' && (item as string).trim() !== '')
          : [],
        allowedServicesEnabled: effective?.allowedServicesEnabled === true,
        allowedServices: allowedServicesOf(effective),
      },
      global: panel.globalSnapshot(),
      badge: {
        state: badge.state,
        enabled: badge.enabled,
        mode: badge.mode,
        label: text(badgeLabel(badge, modeSource, effective?.sandboxMode), language),
        icon: `/api/plugin/icon/${badge.state}`,
      },
      hot: panel.hotSnapshot(language, effective ?? {}),
      panelBaseUrl: scope.panelBaseUrl(requestOrigin),
      readonly: readonlySnapshot(scope.readonlyFields, config, language, scope.panelBaseUrl(requestOrigin)),
      sessionsStored: Object.keys(settings.sessions).length,
      updatedAt: settings.updatedAt,
    }
  }

  /** 写会话级覆盖；成功后回整份状态，面板不必再发一次 GET。 */
  function patchSession(body: any, origin?: string): ApiSuccess<StateDescription> | ApiFailure {
    const sessionKey = sessionKeyFrom(body?.sessionId)
    if (sessionKey === undefined) return fail(400, 'bad_request', '缺少 sessionId（会话级设置必须绑定会话）')
    const checked = validatePatch(body?.patch)
    if (checked.ok === false) {
      return fail(400, 'invalid_setting', '会话级设置取值不合法', checked.errors)
    }
    if (Object.keys(checked.value).length === 0) {
      return fail(400, 'invalid_setting', 'patch 里没有任何可覆盖的键', { allowed: HOT_KEYS })
    }
    const written = setOverride(sessionKey, checked.value, { ...scope.options(), now })
    if (written.ok === false) return fail(400, 'invalid_setting', '会话级设置取值不合法', written.errors)
    logger?.info?.(`[wjm-review] 会话级设置已更新：${sessionKey} → ${JSON.stringify(checked.value)}`)
    syncDirs(scope, sessionKey)
    return { data: describeState(sessionKey, origin) }
  }

  /** 重置 / 清账 = 清空本会话覆盖，并从所有会话里删掉退役键。 */
  function resetSession(body: any, origin?: string): ApiSuccess<StateDescription> | ApiFailure {
    const sessionKey = sessionKeyFrom(body?.sessionId)
    if (sessionKey === undefined) return fail(400, 'bad_request', '缺少 sessionId')
    // v0.9.4：旧版把沙箱推导出的 mode 写成了字面值，留在覆盖里会永久压住全局设置，
    // 所以重置时顺手做全库退役键清理（dropRetired）。
    const cleared = clearOverride(sessionKey, { ...scope.options(), now, dropRetired: true })
    if (cleared.ok === false) return fail(400, 'bad_request', '清空会话级设置失败', cleared.errors)
    logger?.info?.(`[wjm-review] 会话级设置已重置：${sessionKey}（removed=${cleared.removed}，退役键清理 ${cleared.retired?.removed ?? 0} 个）`)
    syncDirs(scope, sessionKey)
    return { data: describeState(sessionKey, origin) }
  }

  return { describeState, patchSession, resetSession }
}
