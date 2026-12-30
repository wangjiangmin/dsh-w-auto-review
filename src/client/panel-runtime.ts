// src/client/panel-runtime.ts —— 人工审查 Web 面板的运行时开关（自旧 lib/client/panel-runtime.js 1:1 迁移）
//
// 与 `webpanel.enabled` 的分工：
//   · `webpanel.enabled`（配置文件 / profile 补丁）= **kill switch**：false 时插件启动
//     阶段就不挂载路由，改它必须重启 DSH（面板里只读展示）。
//   · 本模块 = **运行时开关**：路由仍然挂着，但除 `/api/plugin/*`（客户端通道，三态徽标
//     和设置面板靠它）以外的页面与 API 一律 503，并给一张说明页。它读的是磁盘文件、
//     每次请求现读，所以保存即生效、重启后仍保留，且随时能从右侧设置面板改回来。
//
// 只做「读/写一个很小的 JSON + 原子替换」，不依赖宿主生命周期，便于单测。
// v1.0.0 兼容约束：默认文件仍在 `wjm-auto-review` 目录、环境变量仍叫 WJM_*——
// 这些是**运行时数据标识**，随数据保留（见 docs/reference/module-map.md §三）。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** 运行时开关文件的读结果（fail-open：读不到/损坏一律视为开启）。 */
export interface PanelRuntimeState {
  enabled: boolean
  updatedAt: number | null
  reason?: string
  file: string | null
}

/** 默认存储文件（插件自己的 state 目录，不写 cordis.patch.yml）。 */
export function defaultRuntimeFile(home: string = homedir()): string {
  return path.join(home, '.dsh', 'storages', 'wjm-auto-review', 'panel-runtime.json')
}

/** 解析运行时文件位置：环境变量优先（测试/多实例用）。 */
export function resolveRuntimeFile({ env = process.env, home = homedir() }: { env?: NodeJS.ProcessEnv; home?: string } = {}): string {
  const explicit = env.WJM_PANEL_RUNTIME_FILE ?? env.WJM_RUNTIME_FILE
  if (typeof explicit === 'string' && explicit !== '') return explicit
  return defaultRuntimeFile(home)
}

/**
 * 读取运行时状态。文件缺失/损坏一律按「开启」处理（fail-open：面板不可用比面板活着更糟）。
 */
export function readRuntime({ file }: { file?: string } = {}): PanelRuntimeState {
  if (typeof file !== 'string' || file === '' || existsSync(file) === false) {
    return { enabled: true, updatedAt: null, reason: '未设置运行时开关（默认开启）', file: file ?? null }
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { enabled?: unknown; updatedAt?: unknown; reason?: unknown } | null
    return {
      enabled: parsed?.enabled !== false,
      updatedAt: Number.isInteger(parsed?.updatedAt) ? (parsed!.updatedAt as number) : null,
      file,
      ...(parsed?.reason === undefined ? {} : { reason: String(parsed.reason) }),
    }
  } catch (error) {
    return { enabled: true, updatedAt: null, reason: `运行时开关文件损坏，按开启处理：${(error as Error)?.message ?? error}`, file }
  }
}

/**
 * 写入运行时状态（原子替换 + 自动建目录）。
 */
export function writeRuntime({ file, enabled, now = () => Date.now(), reason }: { file?: string; enabled?: boolean; now?: () => number; reason?: string } = {}): { ok: boolean; enabled: boolean; file?: string; reason?: string } {
  if (typeof file !== 'string' || file === '') return { ok: false, enabled: enabled !== false, reason: '没有可写的运行时开关路径' }
  const payload = { enabled: enabled !== false, updatedAt: now(), ...(reason === undefined ? {} : { reason }) }
  const tmp = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try {
      writeFileSync(tmp, '', 'utf8')
    } catch {
      // 忽略：清理临时文件失败不改变写入失败的结论
    }
    return { ok: false, enabled: payload.enabled, reason: `写入运行时开关失败：${(error as Error)?.message ?? error}` }
  }
  return { ok: true, enabled: payload.enabled, file }
}

/**
 * 请求入口的闸门判定：只有「运行时开关」参与；`/api/plugin/` 前缀永远放行，
 * 否则用户关掉面板后再也打不开（徽标/设置面板就是靠它）。
 */
export function gate({ rest, runtimeFile, env = process.env }: { rest?: string; runtimeFile?: string; env?: NodeJS.ProcessEnv } = {}): { serve: boolean; enabled: boolean; reason?: string } {
  const file = typeof runtimeFile === 'string' && runtimeFile !== '' ? runtimeFile : resolveRuntimeFile({ env })
  const state = readRuntime({ file })
  if (state.enabled === true) return { serve: true, enabled: true }
  if (String(rest ?? '').startsWith('/api/plugin/')) return { serve: true, enabled: false }
  return { serve: false, enabled: false, reason: state.reason ?? '人工审查面板已在运行时关闭' }
}
