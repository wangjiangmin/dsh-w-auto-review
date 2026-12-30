/**
 * src/rules/remote.ts —— 远端载荷分级（ssh / scp / rsync）
 *
 * v0.9.16：远端载荷在远端主机执行，本机的敏感路径 / 回收站 / 自保护都不适用。不可恢复动作 → ask（无人值守搁置）；读凭据与高风险 → review；纯只读运维诊断 → allow，避免白付一次模型调用。文本切分复用 review/remote-shell.ts（纯函数，不读文件系统）。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import { splitRemoteShell, remoteCommandOf } from "../review/remote-shell.js"
import { isNetworkProbeShell } from "./network.js"
import { isReadOnlyShell } from "./shell-readonly.js"

export const REMOTE_UNRECOVERABLE = [
  /\bmkfs(?:\.\w+)?\b/iu,
  /\bdd\b[^|;&]*\bof=\s*\/dev\//iu,
  /\b(?:shred|wipefs)\b/iu,
  /\b(?:shutdown|reboot|halt|poweroff)\b/iu,
  /\bDROP\s+(?:DATABASE|TABLE|SCHEMA)\b/iu,
  /\brm\s+(?:-[A-Za-z-]+\s+)*(?:\/|~|~\/|\$HOME)(?=[\s'"\x60]|$)/iu,
  /\bgit\s+clean\s+-[a-z]*[fd]/iu,
  />\s*\/(?:dev|etc|boot|usr|bin|lib)(?=[\s'"\x60]|$)/iu,
]

/** 远端读取凭据：内容会离开目标主机，交 AI 判断是否允许外泄。 */

export const REMOTE_CREDENTIAL = [
  /\.ssh[\\/]id_(?:rsa|dsa|ecdsa|ed25519)/iu,
  /\bauthorized_keys\b/iu,
  /\.aws[\\/]credentials/iu,
  /\.gnupg[\\/]/iu,
  /\/etc\/(?:shadow|passwd|sudoers)\b/iu,
  /\.kube[\\/]config/iu,
  /(?:^|[\\/])_netrc\b/iu,
  /(?:^|[\\/])\.env(?:\.\w+)?\b/iu,
]

/** 远端高风险（可恢复但需要人判断）：下载即执行、计划任务、注册表。 */

export const REMOTE_DANGER = [
  /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/iu,
  /\b(?:iex|Invoke-Expression)\b/iu,
  /\bcrontab\b/iu,
  /\bschtasks\b/iu,
  /\breg\s+add\b/iu,
]

/** 远端运维查询命令的只读段（v0.9.16）：容器 / K8s 状态查询是排障常规动作。 */

export const REMOTE_READONLY_SEGMENT =
  /^\s*(?:sudo\s+)?(?:docker\s+(?:ps|images|logs|inspect|version|info|stats|top|port|diff|events|history|network\s+ls|volume\s+ls|context\s+ls|system\s+df|compose\s+(?:ps|logs|config|version|top|images))|docker-compose\s+(?:ps|logs|config|version|top|images)|podman\s+(?:ps|images|logs|inspect|version|info|stats|top|port|diff|history)|kubectl\s+(?:get|describe|logs|version|cluster-info|top|explain|api-resources))\b/iu

/**
 * 远端文本是否全是只读段。
 *
 * @param {string} remote
 * @returns {boolean}
 */
export function remoteReadOnlyOf(remote) {
  if (typeof remote !== 'string' || remote.trim() === '') return false
  const command = remoteCommandOf(remote)
  if (isReadOnlyShell(command)) return true
  const { segments } = splitRemoteShell(command)
  return segments.length > 0 && segments.every((segment) => {
    const raw = segment.raw.trim()
    if (raw === '') return true
    return REMOTE_READONLY_SEGMENT.test(raw) || isReadOnlyShell(raw) || isNetworkProbeShell(raw)
  })
}

/**
 * 远端载荷风险分级（v0.9.16）。
 *
 * @param {string} remote 远端命令文本（ssh/scp/rsync 的主机之后部分）
 * @returns {'ask' | 'credential' | 'danger' | undefined}
 */
export function remoteRiskOf(remote) {
  const text = String(remote ?? '')
  if (text.trim() === '') return undefined
  if (REMOTE_UNRECOVERABLE.some((re) => re.test(text))) return 'ask'
  if (REMOTE_CREDENTIAL.some((re) => re.test(text))) return 'credential'
  if (REMOTE_DANGER.some((re) => re.test(text))) return 'danger'
  return undefined
}

/**
 * 阶段 ②.2：远端载荷分级（v0.9.16，用户 2026-12-21）。
 *
 * `ssh host '<cmd>'` 的 `<cmd>` 在远端主机执行：本机的敏感路径、回收站、自保护规则都不适用。
 * 远端不可恢复动作按「默认模式需授权 / 无人值守搁置」处理；可恢复的远端动作交给 AI 审查；
 * 远端只读诊断命令直接放行，避免把正常的运维诊断送进 AI 白等一次审查。
 *
 * @param {any} ctx
 * @returns {any}
 */
export function classifyRemoteDestructive(ctx) {
  const { config } = ctx
  if (config?.remoteShellAware === false) return undefined
  const remote = ctx.remoteText
  if (typeof remote !== 'string' || remote.trim() === '') return undefined
  if (remoteRiskOf(remote) === 'ask') {
    return {
      kind: 'ask',
      reason: '远端不可恢复操作（格式化 / 覆写设备 / 删除根目录或家目录 / 停服）。默认模式需要你授权；无人值守模式会搁置该请求，会话归档后继续其他任务。',
      rule: { id: 'ask:remote-destructive', label: '远端破坏性操作（需授权）', match: remote.slice(0, 120) },
    }
  }
  return undefined
}

export function classifyRemote(ctx) {
  const { config } = ctx
  if (config?.remoteShellAware === false) return undefined
  const remote = ctx.remoteText
  if (typeof remote !== 'string' || remote.trim() === '') return undefined
  const risk = remoteRiskOf(remote)
  if (risk === 'credential') {
    return {
      kind: 'review',
      reason: '远端读取凭据文件（私钥 / 云凭证 / 账号文件），交审查确认是否允许外泄',
      rule: { id: 'review:remote-credential', label: '远端读取凭据', match: remote.slice(0, 120) },
    }
  }
  if (risk === 'danger') {
    return {
      kind: 'review',
      reason: '远端高风险动作（下载即执行 / 计划任务 / 注册表改动），交审查确认',
      rule: { id: 'review:remote-danger', label: '远端高风险动作', match: remote.slice(0, 120) },
    }
  }
  if (remoteReadOnlyOf(remote)) {
    return {
      kind: 'allow',
      rule: { id: 'whitelist:ssh-remote-readonly', label: '远端只读诊断命令', match: remote.slice(0, 80) },
    }
  }
  return undefined
}
