/**
 * ui/update.ts —— 插件详情页的更新入口（官方通道，自 `lib/client/client.js` 迁移）。
 *
 * 三个槽（`plugins.detail.badge` / `.actions` / `.section`）由插件管理页声明，
 * 任意插件可贡献；条目渲染时带 `subject`，只有本 bundle 的详情页才画控件。
 * 更新走 DSH 官方通道（宿主 pluginManager.updateBundle），插件不自己动文件系统。
 */

import { h, useCallback, useEffect, useState } from './react.js'
import { PREFIX, label, navigatorLanguage } from './prefix.js'
import { postPatch } from './api.js'

/** 本插件的 bundle 名（官方更新通道按它找 bundle；与 package.json name 一致）。 */
export const UPDATE_PLUGIN_NAME = 'dsh-w-auto-review'

/** 详情页三个条目共享一份查询结果，避免同一页面重复请求宿主。 */
const updateCache: { at: number; value: any; error: string | null } = { at: 0, value: null, error: null }
let updateInflight: Promise<any> | null = null

/** 只有本 bundle 的详情页才渲染更新控件。 */
export function isSelfBundle(subject: unknown): boolean {
  return subject !== null && typeof subject === 'object'
    && (subject as any).kind === 'bundle' && (subject as any).pkg?.name === UPDATE_PLUGIN_NAME
}

/** 读更新状态：`force` 跳过宿主 60 秒缓存；manual 模式不带 force 时宿主不联网。 */
export async function fetchUpdate(force = false): Promise<any> {
  const response = await fetch(`${PREFIX}/api/plugin/update${force ? '?force=1' : ''}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok !== true) throw new Error(payload?.error?.message ?? `HTTP ${response.status}`)
  return payload.data
}

/** 触发一次官方更新（POST 到宿主，由宿主调 pluginManager.updateBundle）。 */
export async function runUpdate(targetVersion: string): Promise<any> {
  return postPatch('/api/plugin/update', { version: targetVersion })
}

/** 取更新状态：60 秒内复用缓存，并发调用合并成一次请求。 */
export function loadUpdate(force = false): Promise<any> {
  if (!force && updateCache.value !== null && Date.now() - updateCache.at < 60_000) return Promise.resolve(updateCache.value)
  if (!force && updateInflight !== null) return updateInflight
  const promise = fetchUpdate(force)
    .then((info) => {
      updateCache.at = Date.now()
      updateCache.value = info
      updateCache.error = null
      return info
    })
    .finally(() => {
      updateInflight = null
    })
  if (!force) updateInflight = promise
  return promise
}

/** 页面内共享的更新状态钩子。 */
export function useUpdateInfo() {
  const [state, setState] = useState<any>(() => ({ loading: true, info: updateCache.value, error: updateCache.error }))
  const load = useCallback(async (force = false) => {
    setState((prev: any) => ({ ...prev, loading: true, error: null }))
    try {
      const info = await loadUpdate(force)
      setState({ loading: false, info, error: null })
    } catch (error: any) {
      const message = String(error?.message ?? error)
      updateCache.error = message
      setState({ loading: false, info: null, error: message })
    }
  }, [])
  // auto：挂载即查（宿主缓存 60 秒）；manual：只在点按钮时查。
  useEffect(() => {
    let alive = true
    loadUpdate(false)
      .then((info) => {
        if (alive) setState({ loading: false, info, error: null })
      })
      .catch((error: any) => {
        if (alive) setState({ loading: false, info: null, error: String(error?.message ?? error) })
      })
    return () => {
      alive = false
    }
  }, [])
  return { ...state, load }
}

/** 有可用更新时的版本判断（x.y.z 数值比较）。 */
export function isNewer(latest: unknown, current: unknown): boolean {
  if (typeof latest !== 'string' || typeof current !== 'string') return false
  const parse = (value: string) => String(value).split(/[.+-]/u).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0)
  const a = parse(latest)
  const b = parse(current)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index]
  }
  return false
}

/** 详情页标题旁标签：有更新时显示「↑ 版本」。 */
export function UpdateBadge({ subject }: { subject?: any }) {
  const language = navigatorLanguage()
  const { info } = useUpdateInfo()
  if (!isSelfBundle(subject) || info === null || isNewer(info.latest, info.current) !== true) return null
  return h('span', { className: 'wjm-update-badge' }, `↑ ${label('可更新', 'update', language)} ${info.latest}`)
}

/** 详情页页头控件：检查更新 / 更新到最新。 */
export function UpdateAction({ subject }: { subject?: any }) {
  const zh = navigatorLanguage() !== 'en'
  const { info, loading, error, load } = useUpdateInfo()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<any>(null)
  if (!isSelfBundle(subject)) return null
  const updateAvailable = info !== null
    && (info.updateKind === 'registry' || info.updateKind === 'git')
    && isNewer(info.latest, info.current) === true
  const blockedHint = info === null || info.updateKind === 'registry' || info.updateKind === 'git'
    ? null
    : (zh ? '本地目录安装：官方通道不提供版本更新，请更新源目录后重启 DSH' : 'Local directory install: update the source directory and restart DSH')
  const onCheck = () => load(true)
  const onUpdate = async () => {
    if (info?.latest === null || info?.latest === undefined) return
    setBusy(true)
    setResult(null)
    try {
      const applied = await runUpdate(info.latest)
      setResult({ ok: true, data: applied })
      updateCache.value = null
    } catch (failure: any) {
      setResult({ ok: false, message: String(failure?.message ?? failure) })
    } finally {
      setBusy(false)
    }
  }
  return h('div', { className: 'wjm-update-actions' },
    h('button', {
      type: 'button',
      className: 'wjm-btn',
      disabled: loading === true || busy === true,
      onClick: onCheck,
    }, loading === true ? (zh ? '检查中…' : 'Checking…') : (zh ? '检查更新' : 'Check for updates')),
    updateAvailable === true
      ? h('button', {
        type: 'button',
        className: 'wjm-btn wjm-btn-primary',
        disabled: busy === true,
        onClick: onUpdate,
      }, busy === true ? (zh ? '更新中…' : 'Updating…') : (zh ? `更新到 ${info.latest}` : `Update to ${info.latest}`))
      : null,
    blockedHint !== null ? h('span', { className: 'wjm-update-hint' }, blockedHint) : null,
    error !== null && error !== undefined ? h('span', { className: 'wjm-update-error' }, error) : null,
    result !== null && result.ok === false ? h('span', { className: 'wjm-update-error' }, result.message) : null,
    result !== null && result.ok === true
      ? h('span', { className: 'wjm-update-note' },
        result.data?.application === 'restart-required'
          ? (zh ? '已装好，重启 DSH 生效' : 'Installed; restart DSH to apply')
          : (zh ? '已更新，本页马上重载' : 'Updated; this page reloads shortly'))
      : null)
}

/** 详情页内容下方区块：版本、来源与上次检查时间。 */
export function UpdateSection({ subject }: { subject?: any }) {
  const zh = navigatorLanguage() !== 'en'
  const { info, error } = useUpdateInfo()
  if (!isSelfBundle(subject)) return null
  const rows: Array<[string, unknown]> = [
    [zh ? '当前版本' : 'Current', info?.current ?? subject?.pkg?.version ?? '—'],
    [zh ? '最新版本' : 'Latest', info?.latest ?? '—'],
    [zh ? '更新来源' : 'Source', info?.updateKind === 'registry' ? 'npm registry' : info?.updateKind === 'git' ? 'git' : (info?.updateKind === 'local' ? (zh ? '本地目录（link）' : 'local directory (link)') : (info?.source ?? '—'))],
    ...(info?.updateKind === 'git' && typeof info?.latestCommit === 'string' && info.latestCommit !== ''
      ? [[zh ? '目标提交' : 'Target commit', info.latestCommit.slice(0, 12)] as [string, unknown]]
      : []),
  ]
  return h('div', { className: 'wjm-update-section' },
    h('div', { className: 'wjm-update-title' }, zh ? '更新' : 'Updates'),
    h('dl', { className: 'wjm-update-rows' }, rows.map(([name, value]) => h('div', { key: name, className: 'wjm-update-row' },
      h('dt', null, name), h('dd', null, String(value))))),
    h('p', { className: 'wjm-update-hint' }, zh
      ? '更新走 DSH 官方通道（pluginManager.updateBundle）：装好后按提示重载或重启，失败会自动回滚。'
      : 'Updates use the official DSH channel (pluginManager.updateBundle); reload or restart after install, and a failure rolls back.'),
    info?.updateKind === 'git'
      ? h('p', { className: 'wjm-update-hint' }, zh
        ? 'git 固定提交安装：会查询远端最新的 vX.Y.Z 标签或默认分支 package.json 版本，再以新 commit 的固定 spec 走官方通道重装。'
        : 'Pinned git install: checks remote vX.Y.Z tags or the default branch package.json version, then reinstalls through the official channel with a new pinned commit spec.')
      : null,
    error !== null && error !== undefined ? h('p', { className: 'wjm-update-error' }, error) : null)
}
