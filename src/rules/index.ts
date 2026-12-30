/**
 * src/rules/index.ts —— 规则层判定入口 classify 与对外 barrel。
 *
 * classify 只做公共计算（越界路径、shell 命令文本、回收站开关、自保护入参），然后按固定顺序
 * 调用各阶段；**顺序与短路语义是行为契约**（见 docs/reference/architecture-baseline.md 的判定顺序）：
 * ⓪.前 自保护 → ⓪ 敏感优先 → ⓪.5 工具白名单 → ②′ all-text → ① 白名单 → ② 危险模式
 * → ②.2 远端不可恢复 → ②.3 远端载荷 → ②.5–②.7 shell 白名单 → ②.3′ 解析不确定 → ③ shell 兜底。
 * 阶段返回 undefined 表示「不拦，继续」；toolRules 为 `ai` 的工具跳过规则层放行；全部不拦交 AI 审查。
 *
 * 底部 barrel 保留旧 lib/rules.js 的**全部**导出名，review / host / webpanel / 测试仍按旧名 import；
 * 其中参数指纹与审计摘要（hashArgs / hashArgsFull / safeJson / describeCall / redactSecrets）的
 * 实现按基线依赖方向住在 shared/，这里 re-export，全插件只有一份口径。
 */

import { classifySegmentedShell } from './shell-segmented.js'
import { classifySelfProtection } from './self-protect.js'
import {
  classifyAllText,
  classifyDangerous,
  classifyParseUncertain,
  classifySensitiveFirst,
  classifyShellFallback,
  classifyShellWhitelist,
  classifyTrustedTool,
  classifyWhitelist,
} from './stages.js'
import { classifyRemote, classifyRemoteDestructive } from './remote.js'
import { isTrustedPath, outsideWorkspaceOf } from './paths.js'
import { SHELL_TOOLS } from './basics.js'
import { shellTextOf } from './shell-lex.js'
import { trashOnOf } from './delete-only.js'
import { toolRuleOf } from './match.js'
import { splitRemoteShell } from '../review/remote-shell.js'
import { registerClassify } from './classify-registry.js'

/**
 * 规则层判定入口（顺序即优先级，见 docs/reference/architecture.md「判定顺序」）。
 *
 * 只做公共计算（越界路径、shell 命令文本、回收站开关），然后按阶段顺序调用阶段函数：
 * ⓪ 敏感优先 → ②′ all-text → ① 白名单 → ② 危险模式 → ②.5–②.7 shell 白名单 → ③ shell 兜底。
 * 阶段返回 undefined 表示「不拦，继续」；全部不拦时交 AI 审查。
 * @param {{ name?: string, arguments?: any }} exec
 * @param {any} config
 * @param {{ workspaceRoot?: string, extraWorkspaceRoots?: string[], extraTrustedPaths?: string[], trash?: any }} [options]
 * @returns {any}
 */
export function classify(exec, config, options) {
  try {
    const name = typeof exec?.name === 'string' ? exec.name : undefined
    const args = exec?.arguments ?? {}
    const outsideAll = outsideWorkspaceOf(args, name, options?.workspaceRoot, options?.extraWorkspaceRoots)
    // 信任路径（临时目录/回收站/审计与备份目录）不算「越界」，见 isTrustedPath 的说明。
    const outside = outsideAll.filter((candidate) => !isTrustedPath(candidate, config, { extraTrustedPaths: options?.extraTrustedPaths }))
    const rawShellText = typeof name === 'string' && SHELL_TOOLS.has(name) ? String(shellTextOf(args) ?? '') : undefined
    // v0.9.16 远端感知（用户 2026-12-21）：`ssh <host> '<cmd>'` 的载荷在远端主机执行，
    // 规则层只判本地部分（host 之前的私钥参数、本地重定向等）；远端载荷交给 remoteRiskOf 分级。
    const remoteSplit = rawShellText !== undefined && config?.remoteShellAware !== false
      ? splitRemoteShell(rawShellText)
      : undefined
    /** @type {any} */
    const ctx = {
      name,
      args,
      config,
      options,
      outside,
      trashOn: trashOnOf(options),
      shellText: rawShellText,
      localShellText: remoteSplit?.localText,
      remoteText: remoteSplit?.remoteText ?? '',
      // 工作区根已知时才敢判定「工作区内」；未知时删除一律保守送审。
      workspaceKnown: typeof options?.workspaceRoot === 'string' && options.workspaceRoot.trim() !== '',
      // v0.9.11 自保护：受保护路径与插件根由宿主传入（见 lib/index.js）
      protectedPaths: Array.isArray(options?.protectedPaths) ? options.protectedPaths : [],
      pluginRoot: typeof options?.pluginRoot === 'string' ? options.pluginRoot : undefined,
    }
    for (const step of [
      classifySegmentedShell,
      classifySelfProtection,
      classifySensitiveFirst,
      classifyTrustedTool,
      classifyAllText,
      classifyWhitelist,
      classifyDangerous,
      classifyRemoteDestructive,
      classifyRemote,
      classifyShellWhitelist,
      classifyParseUncertain,
      classifyShellFallback,
    ]) {
      const decision = step(ctx)
      if (decision === undefined) continue
      // v0.9.20（用户 2026-12-22）：toolRules 设为 `ai` 的工具跳过规则层放行，只保留拒绝/提权判定。
      if (toolRuleOf(config, name) === 'ai' && decision.kind === 'allow') continue
      return decision
    }
    return outside.length === 0 ? { kind: 'review' } : { kind: 'review', outside }
  } catch {
    // 兜底：宁可比对失败走审查，也不能因为规则层异常而放行或中断管道。
    return { kind: 'review' }
  }
}

// 逐段判定（shell-segmented）要按段回调本模块的 classify。静态 import 会构成
// index ↔ shell-segmented 的模块环，这里在求值时把它注册进注册表，由那侧运行时回 CALL。
registerClassify(classify)

// ---------------------------------------------------------------------------
// 旧 lib/rules.js 导出名的 barrel（逐个可访问，禁止改名；测试直接按这些名字断言）
// ---------------------------------------------------------------------------

export { READ_TOOLS, WRITE_HINT, SHELL_TOOLS, WHITELIST_LABEL } from './basics.js'
export { outsideWorkspaceOf, isTrustedPath } from './paths.js'
export { shellParseUncertainty } from './shell-lex.js'
export { isReadOnlyShell, isDeleteOnlyShell } from './shell-readonly.js'
export {
  effectiveSensitiveReadPatterns,
  matchesSensitiveReadPattern,
  isAllowedOutsideReadPath,
  outsideReadOnlyAllowed,
} from './sensitive.js'
export { isTextPayloadTool, executableScanText, isMnemonReadTool, hasPathLikeText } from './payload.js'
export { isScopedFileOp } from './file-op.js'
export { isNetworkProbeShell, analyzeHttpCommand } from './network.js'
export { toolMatchesWhitelist, toolRuleOf, scriptPathOf, compileUserPatterns } from './match.js'
export { remoteRiskOf, remoteReadOnlyOf } from './remote.js'
export { trashCommandHint, trashDenyReason, outsideDeleteTargetsOf } from './delete-only.js'
export { analyzeDelete, isAbsoluteTarget, resolveTarget, trashPathsOf } from '../trash/index.js'
export { splitRemoteShell, remoteCommandOf } from '../review/remote-shell.js'
export { hashArgs, hashArgsFull, safeJson } from '../shared/hashing.js'
export { describeCall, redactSecrets } from '../shared/describe-call.js'
