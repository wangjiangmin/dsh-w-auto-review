// src/client/global-config.ts —— 全局配置的对外门面（barrel）+ 面板装配 readGlobalState
//
// v1.0.0 拆分说明：旧 lib/client/global-config.js（719 行）按职责一拆为三——
//   · global-config-schema.ts：白名单 SPEC / 只读项 READONLY / 行 id
//   · global-config-patch.ts：校验、YAML 行级手术、补丁定位、原子写
//   · 本文件：readGlobalState（右侧面板的全局视图装配）+ 旧导出名的完整转发
// 测试与服务端仍按 `dist/client/global-config.js` 导入，旧导出名一个不少。

import { readFileSync } from 'node:fs'

import type { Bilingual } from './session-settings.js'
import { PLUGIN_ID, READONLY, SPEC } from './global-config-schema.js'
import { readConfigFromPatch } from './global-config-patch.js'

export { PLUGIN_ID, READONLY, SPEC } from './global-config-schema.js'
export type { GlobalKeySpec, ReadonlySpec } from './global-config-schema.js'
export {
  applyPatchToText,
  defaultBackupDir,
  expandPatch,
  locateConfigNode,
  locatePluginBlock,
  locateProfilePatch,
  parseScalar,
  formatScalar,
  readConfigFromPatch,
  saveGlobalConfig,
  setInBlock,
  statSyncSafe,
  validatePatch,
} from './global-config-patch.js'
export type {
  ConfigPatchCheck,
  ConfigValidationIssue,
  PatchApplyResult,
  PatchLocateResult,
  PatchReadResult,
  SaveGlobalConfigResult,
} from './global-config-patch.js'

/** 面板项（白名单键的当前值 + 元数据）。 */
export interface GlobalConfigItem {
  key: string
  group: string
  type: string
  values: readonly string[] | readonly [number | undefined, number | undefined] | undefined
  label: Bilingual
  hint: Bilingual
  value: unknown
  source: 'patch' | 'config'
}

/** 只读项的装配结果。 */
export interface GlobalReadonlyItem {
  key: string
  reason: string
  label: Bilingual
  hint: Bilingual
  value: unknown
}

/** 「默认模式 / 无人值守模式」两张卡。 */
export interface GlobalProfileCard {
  id: string
  title: Bilingual
  hint: Bilingual
  fields: { reviewFailure: unknown; reviewRetries: unknown }
}

/** readGlobalState 的返回（GET /api/plugin/global 的 data.global 半边）。 */
export interface GlobalState {
  patchFile: string | null
  patchFound: boolean
  patchReason?: string
  items: GlobalConfigItem[]
  readonly: GlobalReadonlyItem[]
  profiles: GlobalProfileCard[]
}

const B = (zh: string, en: string): Bilingual => ({ zh, en })

/**
 * 组装右侧面板需要的全局视图：白名单当前值（补丁优先，回退宿主 config）+ 只读项 + 补丁位置。
 */
export function readGlobalState({ config, patchFile, reason, pluginId = PLUGIN_ID }: { config?: unknown; patchFile?: string; reason?: string; pluginId?: string } = {}): GlobalState {
  const fromPatch: Record<string, unknown> = {}
  let patchFound = false
  let patchReason = reason
  if (typeof patchFile === 'string' && patchFile !== '') {
    try {
      const parsed = readConfigFromPatch(readFileSync(patchFile, 'utf8'), pluginId)
      patchFound = parsed.found === true
      patchReason = parsed.reason ?? patchReason
      Object.assign(fromPatch, parsed.values ?? {})
    } catch (error) {
      patchReason = `读 profile 补丁失败：${(error as Error)?.message ?? error}`
    }
  }
  const pickConfig = (dotted: string): unknown => {
    let cursor: unknown = config
    for (const part of dotted.split('.')) {
      if (cursor === null || typeof cursor !== 'object') return undefined
      cursor = (cursor as Record<string, unknown>)[part]
    }
    return cursor
  }
  const items: GlobalConfigItem[] = Object.entries(SPEC).map(([key, spec]) => {
    const value = fromPatch[key] !== undefined ? fromPatch[key] : pickConfig(key)
    return {
      key,
      group: spec.group,
      type: spec.type,
      values: spec.values ?? (spec.type === 'int' ? [spec.min, spec.max] : undefined),
      label: spec.label,
      hint: spec.hint,
      value: value === undefined ? null : value,
      source: fromPatch[key] !== undefined ? 'patch' : 'config',
    }
  })
  const readonly: GlobalReadonlyItem[] = READONLY.map((item) => {
    const value = fromPatch[item.key] !== undefined ? fromPatch[item.key] : pickConfig(item.key)
    return { key: item.key, reason: item.reason, label: item.label, hint: item.hint, value: value === undefined ? null : value }
  })
  // 「默认模式 / 无人值守模式」各自一套判定参数：面板以两张卡呈现，值同样补丁优先。
  const valueOf = (key: string): unknown => {
    const item = items.find((one) => one.key === key)
    return item === undefined ? null : item.value
  }
  const profiles: GlobalProfileCard[] = [
    { id: 'default', title: B('默认模式', 'Default mode'), hint: B('需要人工确认时交给人；无人可问时按失败处置执行', 'Asks a human when confirmation is needed') },
    { id: 'unsupervised', title: B('无人值守模式', 'Unattended mode'), hint: B('机器自行打回/脚本化/搁置，会话不中断', 'Machine rejects, scriptifies or shelves; the session keeps running') },
  ].map((profile) => ({
    ...profile,
    fields: {
      reviewFailure: valueOf(`reviewProfiles.${profile.id}.reviewFailure`),
      reviewRetries: valueOf(`reviewProfiles.${profile.id}.reviewRetries`),
    },
  }))
  return { patchFile: patchFile ?? null, patchFound, patchReason: patchFound ? undefined : patchReason, items, readonly, profiles }
}
