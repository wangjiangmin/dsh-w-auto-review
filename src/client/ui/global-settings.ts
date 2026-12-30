/**
 * ui/global-settings.ts — 全局设置面板（自 `lib/client/client.js` 迁移）。
 *
 * v0.9.5 起只挂在插件自己的模态 / `main` 主面板里（`SettingsOverlay` 与
 * `AutoReviewPage` 共用同一份）：不再注册 `plugins.bundle.config`，
 * 设置与插件介绍/详情面板彻底分开。
 */

import { h, useCallback, useEffect, useState } from './react.js'
import { label } from './prefix.js'
import { getJson, postPatch } from './api.js'
import { readonlyValue } from './badge.js'

/** 配置分组（顺序即渲染顺序）。introZh/En 是分组说明段。 */
export interface SettingGroup {
  id: string
  zh: string
  en: string
  introZh?: string
  introEn?: string
}

/** 全局设置分组（宿主 items[].group 对号入座）。 */
export const GROUPS: SettingGroup[] = [
  { id: 'mode', zh: '模式与语言', en: 'Mode & language' },
  { id: 'judge', zh: '判定策略', en: 'Verdict policy' },
  {
    id: 'tools',
    zh: '工具规则',
    en: 'Tool rules',
    introZh: '逐工具选择处置：直接放行（不审查、不耗额度）、按规则判断（默认）、交 AI 判断。列表自动读取当前环境的工具，支持搜索；不在列表里的工具按「按规则判断」处理。',
    introEn: 'Per-tool action: allow (no review), rules (default), or ai (always review). The list is read from the live environment; unknown tools follow "rules".',
  },
  {
    id: 'trash',
    zh: '删除与回收站',
    en: 'Deletion & recycle bin',
    introZh: '删除类命令（rm / Remove-Item / del 等）与永久删除工具会被规则层直接拒绝，并引导模型改用内置 wjm_delete 工具移入系统回收站（可恢复，不依赖脚本、不改写命令）；关闭后恢复旧的「工作区内删除直接放行」行为。',
    introEn: 'Shell delete commands (rm / Remove-Item / del, etc.) and permanent-delete tools are refused and directed to the built-in wjm_delete tool, which moves targets to the system recycle bin (recoverable, no scripts, no command rewriting). Turning this off restores the old in-workspace allow behavior.',
  },
  { id: 'ast', zh: 'AST 预检', en: 'AST pre-check' },
  { id: 'reviewer', zh: 'reviewer 模型', en: 'Reviewer model' },
  { id: 'scriptAnalysis', zh: '长脚本分析', en: 'Long script analysis' },
  { id: 'log', zh: '审计日志', en: 'Audit log' },
  { id: 'webpanel', zh: '审查面板', en: 'Review panel' },
  { id: 'update', zh: '更新', en: 'Updates' },
  { id: 'advanced', zh: '高级设置', en: 'Advanced' },
]

/** 「按模式分开配置」的键前缀（后端白名单里的 reviewProfiles.* 四项）。 */
export const PROFILE_PREFIX = 'reviewProfiles.'

/** 两张策略卡：各自的失败处置与重试次数独立保存。 */
export const PROFILE_MODES = [
  {
    id: 'default',
    zh: '默认模式', en: 'Default mode',
    hintZh: '需要人工确认时交给人；无人可问时按「失败处置」执行',
    hintEn: 'Asks a human; applies “on failure” when nobody can answer',
  },
  {
    id: 'unsupervised',
    zh: '无人值守模式', en: 'Unattended mode',
    hintZh: '机器自行打回/脚本化/搁置，会话不中断',
    hintEn: 'Machine rejects, scriptifies or shelves; the session keeps running',
  },
]

/** 拉全局配置（GET /api/plugin/global）。 */
export function fetchGlobal(): Promise<any> {
  return getJson('/api/plugin/global')
}

/** 只发改动过的白名单项（点号键，宿主侧校验+落盘）。 */
export function diffGlobal(state: any, draft: Record<string, any>): Record<string, any> {
  const patch: Record<string, any> = {}
  for (const item of state?.items ?? []) {
    if (Object.hasOwn(draft, item.key) === false) continue
    if (draft[item.key] !== item.value) patch[item.key] = draft[item.key]
  }
  return patch
}

/** 白名单项（宿主 global 接口的 items 元素）。 */
interface ConfigItem {
  key: string
  group?: string
  type?: string
  label?: { zh?: string; en?: string }
  hint?: { zh?: string; en?: string }
  values?: string[]
  value?: any
}

/** 右侧全局设置面板（全局配置 + 人工审查面板开关/地址）。 */
export function GlobalSettingsPanel({ useTabInfo }: { useTabInfo?: unknown } = {}) {
  const [state, setState] = useState<any>(null)
  const [draft, setDraft] = useState<Record<string, any>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; groupId?: string; text: string } | null>(null)
  // 工具规则区（v0.9.20）：环境工具清单 + 搜索词，随面板一起加载。
  const [toolsList, setToolsList] = useState<any[] | null>(null)
  const [toolsError, setToolsError] = useState<string | null>(null)
  const [toolsQuery, setToolsQuery] = useState('')
  const [servicesData, setServicesData] = useState<any>(null)
  const [servicesDraft, setServicesDraft] = useState<any[]>([])
  const [servicesError, setServicesError] = useState<string | null>(null)
  const [servicesBusy, setServicesBusy] = useState(false)
  // 框架注入的 hook：tab 身份（本面板不需要读，只用于无 hook 时的降级判断）。
  void useTabInfo

  const refresh = useCallback(async () => {
    try {
      const next = await fetchGlobal()
      setState(next)
      setDraft({})
      setError(null)
      return next
    } catch (cause: any) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return null
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** 读取环境工具清单（工具规则区；失败只提示，不影响其它设置）。 */
  const loadTools = useCallback(async () => {
    try {
      const data = await getJson('/api/plugin/tools')
      setToolsList(Array.isArray(data?.tools) ? data.tools : [])
      setToolsError(null)
    } catch (cause: any) {
      setToolsError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  useEffect(() => {
    void loadTools()
  }, [loadTools])

  const loadServices = useCallback(async () => {
    try {
      const data = await getJson('/api/plugin/services')
      setServicesData(data)
      setServicesDraft(Array.isArray(data?.definitions) ? data.definitions.map((item: any) => ({ ...item })) : [])
      setServicesError(null)
    } catch (cause: any) {
      setServicesError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  useEffect(() => {
    void loadServices()
  }, [loadServices])

  const language = state?.language ?? 'zh'
  const items: ConfigItem[] = state?.items ?? []
  /** 指定键里有多少项与已保存值不同（不传 = 全部）。 */
  const dirtyKeys = (keys?: string[]) => {
    if (state === null) return []
    const changed = Object.keys(diffGlobal(state, draft))
    return keys === undefined ? changed : changed.filter((key) => keys.includes(key))
  }
  /** 撤销指定键的草稿（其余未保存的改动保留）。 */
  const revertKeys = (keys: string[]) => {
    setDraft((previous) => {
      const next = { ...previous }
      for (const key of keys) delete next[key]
      return next
    })
  }

  /**
   * 保存：`keys` 不传 = 保存全部改动；传一个键数组 = 只保存该模块（分组）
   * 的改动（分组保存按钮用）。只清掉已写入的那些草稿，其它模块没保存的改动保留。
   */
  const apply = useCallback(async (keys?: string[], groupId?: string) => {
    const changedAll = diffGlobal(state ?? { items: [] }, draft)
    const patch = keys === undefined
      ? changedAll
      : Object.fromEntries(Object.entries(changedAll).filter(([key]) => keys.includes(key)))
    if (Object.keys(patch).length === 0) return
    setBusy(true)
    setNotice(null)
    try {
      const next = await postPatch('/api/plugin/global', { patch })
      setState(next)
      setDraft((previous) => {
        const rest = { ...previous }
        for (const key of Object.keys(patch)) delete rest[key]
        return rest
      })
      const changed = Array.isArray(next.changed) ? next.changed : []
      const hot = next.hotReloadPending === false
        ? ''
        : ` · ${label('DSH 将自动重载插件（约 1 秒）；1–2 秒后仍未生效请重启 DSH', 'DSH reloads the plugin (~1s); restart DSH if it has not taken effect after a moment', next.language ?? language)}`
      setNotice({
        kind: 'ok',
        groupId,
        text: changed.length === 0
          ? label('值与现有配置相同，未写入', 'Same as the current configuration; nothing written', next.language ?? language)
          : `${label('已写入', 'Saved', next.language ?? language)} ${changed.join(', ')}${next.backup === undefined || next.backup === null ? '' : ` · ${label('备份', 'backup', next.language ?? language)} ${next.backup}`}${hot}`,
      })
    } catch (cause: any) {
      setNotice({ kind: 'error', groupId, text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setBusy(false)
    }
  }, [state, draft, language])

  const updateService = (index: number, key: string, value: string) => {
    setServicesDraft((previous) => previous.map((item, i) => (i === index ? { ...item, [key]: value } : item)))
  }
  const addService = () => {
    setServicesDraft((previous) => [...previous, { id: '', name: '', command: '', cwd: '', stopCommand: '', description: '' }])
  }
  const removeService = (index: number) => {
    setServicesDraft((previous) => previous.filter((_, i) => i !== index))
  }
  const saveServices = useCallback(async () => {
    setServicesBusy(true)
    setNotice(null)
    try {
      const data = await postPatch('/api/plugin/services', { action: 'save-definitions', definitions: servicesDraft })
      setServicesData(data)
      setServicesDraft(Array.isArray(data?.definitions) ? data.definitions.map((item: any) => ({ ...item })) : [])
      setNotice({ kind: 'ok', text: label('服务定义已保存', 'Service definitions saved', data?.language ?? language) })
    } catch (cause: any) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setServicesBusy(false)
    }
  }, [servicesDraft, language])
  const startService = useCallback(async (serviceId: string) => {
    setServicesBusy(true)
    setNotice(null)
    try {
      const data = await postPatch('/api/plugin/services', { action: 'start', service: serviceId })
      setServicesData(data)
      setNotice({ kind: 'ok', text: label(`服务已启动：${serviceId}`, `Service started: ${serviceId}`, data?.language ?? language) })
    } catch (cause: any) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setServicesBusy(false)
    }
  }, [language])
  const stopService = useCallback(async (uid: string) => {
    setServicesBusy(true)
    setNotice(null)
    try {
      const data = await postPatch('/api/plugin/services', { action: 'stop', uid })
      setServicesData(data)
      setNotice({ kind: 'ok', text: label(`服务已关闭：${uid}`, `Service stopped: ${uid}`, data?.language ?? language) })
    } catch (cause: any) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setServicesBusy(false)
    }
  }, [language])

  const togglePanel = useCallback(async (enabled: boolean) => {
    setBusy(true)
    setNotice(null)
    try {
      const next = await postPatch('/api/plugin/webpanel', { enabled })
      setState(next)
      setDraft({})
      setNotice({
        kind: 'ok',
        text: enabled
          ? label('人工审查面板已开启（立即生效）', 'Review panel enabled (takes effect immediately)', next.language ?? language)
          : label('人工审查面板已停用（页面与业务 API 返回 503，徽标/设置仍可用）', 'Review panel switched off (pages and business APIs answer 503; badge/settings keep working)', next.language ?? language),
      })
    } catch (cause: any) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setBusy(false)
    }
  }, [language])

  const copyUrl = useCallback(async (url: string) => {
    try {
      await window.navigator?.clipboard?.writeText?.(url)
      setNotice({ kind: 'ok', text: label('访问地址已复制', 'Panel address copied', language) })
    } catch {
      // 剪贴板不可用（非 https、权限策略、老浏览器）：退回“选中−提示”，不让用户卡住
      try {
        window.prompt?.(label('复制下面这个地址', 'Copy this address', language), url)
        setNotice({ kind: 'ok', text: label('已打开复制框，请手动复制', 'Copy dialog opened; copy it manually', language) })
      } catch {
        setNotice({ kind: 'error', text: label('复制失败，请手动选中地址', 'Copy failed; select the address manually', language) })
      }
    }
  }, [language])

  const valueOf = (item: ConfigItem) => (Object.hasOwn(draft, item.key) ? draft[item.key] : item.value)
  const setValue = (key: string, value: any) => setDraft((previous) => ({ ...previous, [key]: value }))

  function control(item: ConfigItem) {
    const value = valueOf(item)
    if (item.type === 'boolean') {
      return h('select', {
        className: 'wjm-panel-control',
        value: value === true ? 'true' : 'false',
        onChange: (event: any) => setValue(item.key, event.target.value === 'true'),
      },
        h('option', { value: 'true' }, label('开', 'On', language)),
        h('option', { value: 'false' }, label('关', 'Off', language)),
      )
    }
    if (item.type === 'enum') {
      return h('select', {
        className: 'wjm-panel-control',
        value: String(value ?? ''),
        onChange: (event: any) => setValue(item.key, event.target.value),
      }, (item.values ?? []).map((option) => h('option', { value: option, key: option }, option)))
    }
    if (item.type === 'list') {
      const text = Array.isArray(value) ? value.join('\n') : String(value ?? '')
      return h('textarea', {
        className: 'wjm-panel-control wjm-panel-textarea',
        rows: 4,
        spellcheck: false,
        value: text,
        onChange: (event: any) => setValue(item.key, event.target.value.split(/\r?\n/u).map((line: string) => line.trim()).filter((line: string) => line !== '')),
      })
    }
    if (item.type === 'json') {
      const text = value === null || value === undefined
        ? '{}'
        : (typeof value === 'string' ? value : JSON.stringify(value, null, 2))
      return h('textarea', {
        className: 'wjm-panel-control wjm-panel-textarea',
        rows: 6,
        spellcheck: false,
        value: text,
        onChange: (event: any) => {
          const raw = event.target.value
          let parsed: any
          try {
            parsed = JSON.parse(raw)
          } catch {
            parsed = raw
          }
          setValue(item.key, parsed)
        },
      })
    }
    if (item.type === 'int') {
      const [min, max] = Array.isArray(item.values) ? item.values : [undefined, undefined]
      return h('input', {
        className: 'wjm-panel-control wjm-panel-number',
        type: 'number',
        min,
        max,
        value: value === null || value === undefined ? '' : String(value),
        onChange: (event: any) => {
          const raw = event.target.value
          setValue(item.key, raw === '' ? null : Number(raw))
        },
      })
    }
    return h('input', {
      className: 'wjm-panel-control',
      type: 'text',
      value: value === null || value === undefined ? '' : String(value),
      onChange: (event: any) => setValue(item.key, event.target.value),
    })
  }

  const head = h('div', { className: 'wjm-panel-head' },
    h('div', null,
      h('div', { className: 'wjm-panel-title' }, label('AI 审查插件 · 全局设置', 'AI review plugin · global settings', language)),
      h('div', { className: 'wjm-panel-sub' }, label(
        '每个模块可单独保存（不必拉到页面底部）；保存后写 profile 补丁并触发一次插件重载（约 1 秒），重载会重置内存态（信任账本、限流计数）',
        'Each section saves on its own (no need to scroll to the bottom); saving writes the profile patch and reloads the plugin once (~1s), which resets in-memory state (trust ledger, rate limits)',
        language,
      )),
    ),
    h('button', {
      type: 'button',
      className: 'wjm-review-secondary',
      disabled: busy,
      onClick: () => { void refresh(); void loadServices() },
    }, label('刷新', 'Refresh', language)),
  )

  if (error !== null) {
    return h('div', { className: 'wjm-panel' }, head,
      h('div', { className: 'wjm-review-error' }, label('全局配置不可用', 'Global settings unavailable', language), `：${error}`),
      h('div', { className: 'wjm-panel-foot' }, label('宿主侧只监听回环地址；请确认 DSH Web 与插件版本一致', 'The host listens on loopback only; make sure DSH Web and the plugin versions match', language)),
    )
  }

  if (state === null) {
    return h('div', { className: 'wjm-panel' }, head,
      h('div', { className: 'wjm-review-muted' }, label('读取中…', 'Loading…', language)))
  }

  // 按模式分开配置的四个键不进平铺列表，改成两张策略卡（见 renderProfileCards）。
  const profileItems = items.filter((item) => item.key.startsWith(PROFILE_PREFIX))

  /** 「默认模式 / 无人值守模式」两张策略卡：失败处置与重试次数按模式分开配。 */
  function renderProfileCards() {
    if (profileItems.length === 0) return null
    return h('div', { className: 'wjm-profile-cards' }, PROFILE_MODES.map((mode) => {
      const fields = profileItems.filter((item) => item.key.startsWith(`${PROFILE_PREFIX}${mode.id}.`))
      return h('div', { className: 'wjm-profile-card', key: mode.id },
        h('div', { className: 'wjm-profile-head' },
          h('span', { className: 'wjm-profile-title' }, label(mode.zh, mode.en, language)),
          h('small', null, label(mode.hintZh, mode.hintEn, language)),
        ),
        fields.map((item) => {
          // 卡片内去掉 label 的模式前缀（「默认模式 · 失败处置」→「失败处置」）。
          const zh = String(item.label?.zh ?? item.key).replace(/^.*? · /u, '')
          const en = String(item.label?.en ?? item.key).replace(/^.*? · /u, '')
          return h('div', { className: 'wjm-panel-row', key: item.key },
            h('div', { className: 'wjm-panel-label' },
              h('span', null, label(zh, en, language)),
              h('small', { title: item.key }, label(item.hint?.zh ?? '', item.hint?.en ?? '', language)),
            ),
            h('div', { className: 'wjm-panel-value' }, control(item)),
          )
        }),
      )
    }))
  }

  /**
   * 工具规则区（v0.9.20，用户 2026-12-22）：环境工具清单（可搜索）+ 逐工具处置。
   * 数据来自宿主 tools 服务（GET /api/plugin/tools），规则存 toolRules，随设置一起保存。
   */
  function renderTools() {
    const item = items.find((one) => one.key === 'toolRules')
    const stored = Object.hasOwn(draft, 'toolRules')
      ? draft.toolRules
      : (item !== undefined && item.value !== null && typeof item.value === 'object' ? item.value : {})
    const rules = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
    const keyword = toolsQuery.trim().toLowerCase()
    const rows = (toolsList ?? []).filter((tool: any) => keyword === ''
      || tool.name.toLowerCase().includes(keyword)
      || String(tool.description ?? '').toLowerCase().includes(keyword))
    const setRule = (name: string, rule: string) => setValue('toolRules', { ...rules, [name]: rule })
    return h('div', { className: 'wjm-tools' },
      h('div', { className: 'wjm-tools-bar' },
        h('input', {
          className: 'wjm-panel-control wjm-tools-search',
          type: 'search',
          placeholder: label('搜索工具名或说明…', 'Search tool name or description…', language),
          value: toolsQuery,
          onChange: (event: any) => setToolsQuery(event.target.value),
        }),
        h('span', { className: 'wjm-review-muted' },
          toolsError !== null
            ? label(`工具清单读取失败：${toolsError}`, `Tool list unavailable: ${toolsError}`, language)
            : label(`共 ${(toolsList ?? []).length} 个工具`, `${(toolsList ?? []).length} tools`, language)),
      ),
      toolsList === null
        ? h('div', { className: 'wjm-review-muted' }, label('读取工具清单…', 'Loading tools…', language))
        : rows.length === 0
          ? h('div', { className: 'wjm-review-muted' }, keyword === '' && (toolsList ?? []).length === 0
            ? label('没有读取到环境工具：请重启 DSH 以加载新版插件（或确认 tools 服务可用）。',
              'No tools were read from the environment: restart DSH to load the updated plugin (or check that the tools service is available).', language)
            : label('没有匹配的工具', 'No matching tool', language))
          : h('div', { className: 'wjm-tools-list' }, rows.map((tool: any) => h('div', { className: 'wjm-tools-row', key: tool.name },
            h('div', { className: 'wjm-tools-name' },
              h('code', null, tool.name),
              h('small', { title: tool.description }, String(tool.description ?? '').slice(0, 120)),
            ),
            h('select', {
              className: 'wjm-panel-control wjm-tools-rule',
              value: typeof rules[tool.name] === 'string' ? rules[tool.name] : 'rules',
              onChange: (event: any) => setRule(tool.name, event.target.value),
            },
              h('option', { value: 'allow' }, label('直接放行', 'Allow', language)),
              h('option', { value: 'rules' }, label('按规则判断', 'Rules', language)),
              h('option', { value: 'ai' }, label('交 AI 判断', 'AI', language)),
            ),
          ))),
      h('div', { className: 'wjm-review-muted' },
        label('规则保存在 toolRules（保存设置时一并写入）；「直接放行」不消耗审查额度，敏感路径仍会被规则层拒绝。',
          'Rules are stored in toolRules and saved with the settings; "Allow" skips review but sensitive paths are still rejected.', language)),
    )
  }

  /**
   * 后台服务区（v0.9.28）：全局维护服务定义（id/名称/启动命令/工作目录/停止命令/说明），
   * 展示插件托管服务的运行记录（uid/状态/pid/会话）并提供关闭按钮。
   */
  function renderServices() {
    const defs = Array.isArray(servicesDraft) ? servicesDraft : []
    const records = Array.isArray(servicesData?.records) ? servicesData.records : []
    const fieldLabels: Record<string, [string, string]> = {
      id: ['服务 id（小写字母/数字/下划线/点/横线）', 'Service id (lowercase letters/digits/_ . -)'],
      name: ['显示名称', 'Display name'],
      command: ['启动命令', 'Start command'],
      cwd: ['工作目录（可空）', 'Working directory (optional)'],
      stopCommand: ['停止命令（可空）', 'Stop command (optional)'],
      description: ['说明（可空）', 'Description (optional)'],
    }
    return h('div', { className: 'wjm-services' },
      servicesError !== null
        ? h('div', { className: 'wjm-review-error' }, label(`服务状态读取失败：${servicesError}`, `Services unavailable: ${servicesError}`, language))
        : null,
      servicesData !== null && servicesData.available === false
        ? h('div', { className: 'wjm-review-muted' }, label('后台服务管理器不可用', 'Service manager unavailable', language))
        : null,
      h('div', { className: 'wjm-service-bar' },
        h('button', {
          type: 'button',
          className: 'wjm-review-secondary',
          disabled: servicesBusy,
          onClick: addService,
        }, label('新增服务', 'Add service', language)),
        h('button', {
          type: 'button',
          className: 'wjm-review-primary',
          disabled: servicesBusy,
          onClick: () => void saveServices(),
        }, label('保存服务定义', 'Save service definitions', language)),
      ),
      defs.length === 0
        ? h('div', { className: 'wjm-review-muted' },
          label('还没有服务定义；新增后填写 id 与启动命令即可。', 'No services defined yet; add one with an id and start command.', language))
        : h('div', { className: 'wjm-service-list' },
          defs.map((item: any, index: number) => h('div', { className: 'wjm-service-card', key: `${item.id || 'new'}-${index}` },
            h('div', { className: 'wjm-service-fields' },
              ['id', 'name', 'command', 'cwd', 'stopCommand', 'description'].map((field) => h('input', {
                key: field,
                className: 'wjm-panel-control wjm-service-input',
                type: 'text',
                value: typeof item[field] === 'string' ? item[field] : '',
                placeholder: label(fieldLabels[field][0], fieldLabels[field][1], language),
                disabled: servicesBusy,
                onChange: (event: any) => updateService(index, field, event.target.value),
              })),
            ),
            h('div', { className: 'wjm-service-actions' },
              h('button', {
                type: 'button',
                className: 'wjm-review-secondary',
                disabled: servicesBusy || typeof item.id !== 'string' || item.id.trim() === '',
                onClick: () => void startService(item.id.trim().toLowerCase()),
              }, label('启动', 'Start', language)),
              h('button', {
                type: 'button',
                className: 'wjm-review-secondary',
                disabled: servicesBusy,
                onClick: () => removeService(index),
              }, label('删除定义', 'Remove', language)),
            ),
          ))),
      h('div', { className: 'wjm-service-records' },
        h('div', { className: 'wjm-review-group-title' }, label('运行记录（uid）', 'Run records (uid)', language)),
        records.length === 0
          ? h('div', { className: 'wjm-review-muted' }, label('还没有通过插件启动的服务记录', 'No plugin-started service records yet', language))
          : h('ul', { className: 'wjm-dir-list' },
            records.map((record: any) => h('li', { key: record.uid, className: 'wjm-dir-item' },
              h('span', { className: 'wjm-review-value' },
                `${record.name ?? record.serviceId} (${record.serviceId}) · uid=${record.uid} · ${record.status}${record.pid ? ` · pid=${record.pid}` : ''}${record.sessionId ? ` · 会话 ${record.sessionId}` : ''}`),
              record.status === 'running'
                ? h('button', {
                    type: 'button',
                    className: 'wjm-review-secondary',
                    disabled: servicesBusy,
                    onClick: () => void stopService(record.uid),
                  }, label('关闭', 'Stop', language))
                : null,
            ))),
      ),
    )
  }

  /** 每个模块（分组）自己的保存/撤销栏：改完本组即可就地保存，不必拉到页面底部。 */
  function renderGroupActions(groupId: string, keys: string[]) {
    const pending = dirtyKeys(keys)
    return h('div', { className: 'wjm-panel-actions wjm-panel-actions-group', key: 'group-actions' },
      h('span', { className: 'wjm-panel-actions-hint' }, pending.length > 0
        ? label(`本模块有 ${pending.length} 项未保存`, `${pending.length} unsaved change(s) in this section`, language)
        : label('本模块已保存', 'This section is saved', language)),
      h('button', {
        type: 'button',
        className: 'wjm-review-secondary',
        disabled: busy || pending.length === 0,
        onClick: () => { revertKeys(keys); setNotice(null) },
      }, label('撤销本组', 'Revert section', language)),
      h('button', {
        type: 'button',
        className: 'wjm-review-primary',
        disabled: busy || pending.length === 0,
        onClick: () => void apply(keys, groupId),
      }, label('保存本组', 'Save section', language)),
    )
  }

  const body: any[] = []
  for (const group of GROUPS) {
    const groupItems = items.filter((item) => item.group === group.id && item.key.startsWith(PROFILE_PREFIX) === false && item.key !== 'toolRules')
    // 本模块要保存的键：平铺项 + 「模式与语言」里的策略卡 + 「工具规则」区（toolRules 存在 advanced 里）。
    const groupKeys = [
      ...groupItems.map((item) => item.key),
      ...(group.id === 'mode' ? profileItems.map((item) => item.key) : []),
      ...(group.id === 'tools' ? ['toolRules'] : []),
    ]
    if (groupItems.length === 0) {
      // 「模式与语言」组只剩 enabled/模式跟随/语言时也要显示标题，策略卡跟着这一组走。
      if (group.id !== 'mode' && group.id !== 'tools') continue
      if (group.id === 'mode' && profileItems.length === 0) continue
    }
    body.push(h('section', { className: 'wjm-panel-group', key: group.id },
      h('div', { className: 'wjm-panel-group-head' },
        h('div', { className: 'wjm-review-group-title' }, label(group.zh, group.en, language)),
        group.introZh === undefined || group.introZh === null
          ? null
          : h('p', { className: 'wjm-group-intro' }, label(group.introZh, group.introEn, language)),
      ),
      groupItems.map((item) => h('div', { className: 'wjm-panel-row', key: item.key },
        h('div', { className: 'wjm-panel-label' },
          h('span', null, label(item.label?.zh ?? item.key, item.label?.en ?? item.key, language)),
          h('small', { title: item.key }, label(item.hint?.zh ?? '', item.hint?.en ?? '', language)),
        ),
        h('div', { className: 'wjm-panel-value' }, control(item)),
      )),
      group.id === 'tools' ? renderTools() : null,
      group.id === 'mode' ? renderProfileCards() : null,
      groupKeys.length === 0 ? null : renderGroupActions(group.id, groupKeys),
      notice !== null && notice.groupId === group.id
        ? h('div', { className: notice.kind === 'ok' ? 'wjm-review-ok' : 'wjm-review-error', key: 'notice' }, notice.text)
        : null,
    ))
  }

  body.push(h('section', { className: 'wjm-panel-group', key: 'services' },
    h('div', { className: 'wjm-panel-group-head' },
      h('div', { className: 'wjm-review-group-title' }, label('后台服务（全局）', 'Background services (global)', language)),
      h('p', { className: 'wjm-group-intro' },
        label('这里定义的服务由插件托管启动，会话需在「本会话服务授权」里勾选后才能启动/关闭；每次启动都会生成 uid 并记录状态，可在下方查看与关闭。',
          'Services defined here are started by the plugin; a session can only start/stop the ones enabled in its session service access. Each start gets a uid and is recorded below.', language)),
    ),
    renderServices(),
  ))

  const wp = state.webpanel ?? {}
  body.push(h('section', { className: 'wjm-panel-group', key: 'panel' },
    h('div', { className: 'wjm-review-group-title' }, label('人工审查面板', 'Human review panel', language)),
    h('div', { className: 'wjm-panel-row' },
      h('div', { className: 'wjm-panel-label' },
        h('span', null, label('运行时开关', 'Runtime switch', language)),
        h('small', null, label('立即生效（重启后保持）；不影响徽标与设置面板', 'Immediate and persistent across restarts; badge/settings keep working', language)),
      ),
      h('div', { className: 'wjm-panel-value' },
        h('button', {
          type: 'button',
          className: wp.runtimeEnabled === false ? 'wjm-review-primary' : 'wjm-review-secondary',
          disabled: busy,
          onClick: () => void togglePanel(wp.runtimeEnabled === false),
        }, wp.runtimeEnabled === false
          ? label('开启面板', 'Enable panel', language)
          : label('停用面板', 'Disable panel', language)),
      ),
    ),
    h('div', { className: 'wjm-panel-row' },
      h('div', { className: 'wjm-panel-label' },
        h('span', null, label('访问地址', 'Address', language)),
        h('small', null, wp.configEnabled === false
          ? label('webpanel.enabled=false（配置 kill switch）：需重启 DSH', 'webpanel.enabled=false (config kill switch): needs a DSH restart', language)
          : (wp.runtimeEnabled === false
            ? label('面板已停用，地址暂不可用', 'Panel is switched off; the address is unavailable', language)
            : label('仅在回环地址可用，无需 token', 'Loopback only, no token required', language))),
      ),
      h('div', { className: 'wjm-panel-url' },
        wp.url === null || wp.url === undefined
          ? h('code', null, '—')
          : h('a', { href: wp.url, target: '_blank', rel: 'noreferrer' }, wp.url),
        wp.url === null || wp.url === undefined || wp.runtimeEnabled === false || wp.configEnabled === false
          ? null
          : h('button', { type: 'button', className: 'wjm-review-secondary', onClick: () => void copyUrl(wp.url) }, label('复制', 'Copy', language)),
      ),
    ),
    wp.restartHint === null || wp.restartHint === undefined ? null : h('div', { className: 'wjm-review-error' }, wp.restartHint),
  ))

  // v0.9.11：原来的「只读（危险项或改动需重启）」拆成两块——规则清单与路径变成
  // 上面的「高级设置」组可编辑；这里只剩真正需要重启 DSH 才生效的项。
  if ((state.readonly ?? []).length > 0) {
    body.push(h('section', { className: 'wjm-panel-group', key: 'readonly' },
      h('div', { className: 'wjm-review-group-title' }, label('需重启（改动后重启 DSH 生效）', 'Needs restart (takes effect after a DSH restart)', language)),
      state.readonly.map((item: ConfigItem) => h('div', { className: 'wjm-panel-row wjm-row-block', key: item.key },
          h('div', { className: 'wjm-panel-label' },
            h('span', null, `${label(item.label?.zh ?? item.key, item.label?.en ?? item.key, language)}`),
            h('small', null, item.key),
          ),
          h('code', { className: 'wjm-review-value', title: readonlyValue(item) }, readonlyValue(item)),
        )),
    ))
  }

  // 底部不再有全局保存按钮：每个模块自带「保存本组」，改完就地提交。
  // 只有不属于任何模块的提示（面板开关、后台服务、复制地址等）才落在底部。
  if (notice !== null && (notice.groupId === undefined || notice.groupId === null)) {
    body.push(h('div', { className: notice.kind === 'ok' ? 'wjm-review-ok' : 'wjm-review-error', key: 'notice' }, notice.text))
  }

  return h('div', { className: 'wjm-panel' }, head, body,
    h('div', { className: 'wjm-panel-foot' },
      `${label('补丁', 'patch', language)} ${state.patchFile ?? '—'}${state.patchFound === true ? '' : `（${state.patchReason ?? label('未找到本插件条目', 'plugin entry not found', language)}）`}`,
    ),
  )
}
