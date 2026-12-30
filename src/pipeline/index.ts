/**
 * src/pipeline/index.ts —— 判定编排层入口（t1 基线 module-map §2 指定的目录入口）。
 *
 * 只做再导出，不含逻辑。装配方（src/index.ts）直连各步骤文件也可以；本 barrel 让
 * `pipeline/` 对外只有一个入口名，与 module-map §3 的行为契约文档保持一致。
 *
 * 步骤文件：
 * - `./tool-execute.js` ← lib/index.js handler 判定链（§3 顺序契约）
 * - `./converge.js`     ← lib/index.js decide/decideCore/settle/reviewFailed 收敛
 * - `./audit.js`        ← lib/index.js 审批票据 + 目录白名单→沙箱可写根 + approval/decided 审计
 * - `./request.js`      ← lib/index.js approval/request 提权兜底监听
 * - `./sandbox.js`      ← lib/index.js 沙箱档位对齐（allowedDirs / sandboxAdjustment）
 * - `./support.js`      ← lib/index.js 常量与小工具（bootTrace / elevation / quota 解析等）
 * - `./types.js`        ← 判定链共享类型
 */
export { createReviewPipeline } from './tool-execute.js'
export { createConvergence } from './converge.js'
export { createAuditWiring, auditUsageOf, bounceMetaOf, shortText } from './audit.js'
export type { ApprovalLogLike, AuditWiringDeps } from './audit.js'
export { registerApprovalListeners } from './request.js'
export {
  SANDBOX_MODES,
  allowedDirsOf,
  normalizePathForCompare,
  sandboxAdjustmentOf,
  sandboxModeOf,
  sandboxPolicyOf,
} from './sandbox.js'
export type { SandboxPolicySnapshot } from './sandbox.js'
export {
  PLUGIN_NAME,
  PLUGIN_ROOT,
  PLUGIN_VERSION,
  bootTrace,
  selfProtectedPathsOf,
} from './support.js'
export type { PipelineDeps, PipelineLogger, PipelineState, SettleDecision } from './types.js'
