/**
 * src/config/index.ts —— 配置层入口（schema/DEFAULTS 的再导出 + 三个配置工具函数）。
 *
 * 迁移来源：
 * - `lib/config.js`（507 行）的 z.object schema 与 DEFAULTS → `./defaults.js`（字段名、默认值、
 *   中文 description 逐字不变，DEFAULTS 仍 deepFreeze）；
 * - `lib/index.js:677-693` 的 `withDefaults()`、`lib/index.js:727` 的 configHash 计算、
 *   `lib/index.js:195-219` 的 `selfProtectedPathsOf()`：这三处都在 apply 开头被使用，
 *   按 t1 基线（module-map §2.1）归入配置层，供 `src/index.ts` 与 commands 复用。
 *
 * 行为兼容要点：
 * - `withDefaults` 只做「深合并 + 补齐」，**不做部分采纳**：宿主已用 Config 校验成完整对象时
 *   等价于深拷贝一份；测试与冷启动传部分配置时按普通对象逐层合并（数组与标量直接覆盖）。
 * - 不修改入参、不修改 DEFAULTS（先 structuredClone 再合并）。
 * - `selfProtectedPathsOf` 的根是本包根目录，与旧 `dirname(import.meta.dirname)` 等价；
 *   任一定位失败一律降级为「少保护一项」，绝不抛错。
 */

import { resolve } from 'node:path'
import { hashArgs } from '../shared/hashing.js'
import { expandHome } from '../shared/paths.js'
import { defaultBackupDir, locateProfilePatch } from '../client/global-config.js'
import { DEFAULTS } from './defaults.js'

export {
  Config,
  DEFAULTS,
  DEFAULT_ALLOWED_OUTSIDE_READ_PATHS,
  DEFAULT_MNEMON_READ_TOOLS,
  DEFAULT_SENSITIVE_READ_PATTERNS,
  sensitiveReadPatternsFallback,
} from './defaults.js'
export type { ConfigValidation } from './defaults.js'

/**
 * 本包根目录（自保护清单的根）。
 *
 * 运行时位置：`<pkgRoot>/dist/config/index.js` → 上两级即包根；
 * 与旧 `lib/index.js` 里 `dirname(import.meta.dirname)` 得到同一个「插件自身目录」。
 */
export const PLUGIN_ROOT: string = resolve(import.meta.dirname, '..', '..')

/**
 * 深合并默认值：宿主通常已经用 Config 校验成完整对象，但测试与冷启动可能给部分配置。
 * 只合并普通对象（contextBudget / reviewer / prompt 等），数组与标量直接覆盖。
 *
 * @param config 用户配置（可能缺字段）
 * @returns 补齐后的新对象（不修改入参、不修改 DEFAULTS）
 */
export function withDefaults(config?: any): Record<string, any> {
  const merge = (base: any, patch: any): any => {
    const target = { ...base }
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return target
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      const baseValue = base[key]
      const bothPlain =
        baseValue !== null && typeof baseValue === 'object' && !Array.isArray(baseValue)
        && value !== null && typeof value === 'object' && !Array.isArray(value)
      target[key] = bothPlain ? merge(baseValue, value) : value
    }
    return target
  }
  return merge(structuredClone(DEFAULTS), config)
}

/**
 * 配置指纹：任一配置字段变化都会改变它（热重载判断 + 审计行的 configHash）。
 * 与旧 `hashArgs(config, config.hashBudgetBytes)`（lib/index.js:727）同参同值。
 */
export function configHash(config: any): string {
  return hashArgs(config, config?.hashBudgetBytes)
}

/**
 * 自保护路径清单：会话改动这些位置时，默认/无人值守模式禁止（除非开发模式）。
 * 覆盖插件代码、profile 补丁、备份、状态/账本/日志——改哪一处都会让后续审查失真。
 *
 * @param config 已补齐的配置（读取 stateFile / scriptLedger.file / logDir）
 * @param pluginRoot 包根（默认本模块推导出的 PLUGIN_ROOT；测试可注入）
 */
export function selfProtectedPathsOf(config: any, pluginRoot: string = PLUGIN_ROOT): string[] {
  const paths: string[] = [pluginRoot]
  try {
    const located = locateProfilePatch({ pluginRoot })
    if (typeof located?.file === 'string' && located.file !== '') paths.push(located.file)
  } catch {
    // 定位不到补丁就只保护插件目录本身
  }
  try {
    paths.push(defaultBackupDir())
  } catch {
    // 备份目录不可得时忽略
  }
  for (const value of [config?.stateFile, config?.scriptLedger?.file, config?.logDir]) {
    if (typeof value !== 'string' || value === '') continue
    try {
      const expanded = expandHome(value)
      if (expanded !== '') paths.push(expanded)
    } catch {
      // 忽略单个路径的展开失败
    }
  }
  return paths
}
