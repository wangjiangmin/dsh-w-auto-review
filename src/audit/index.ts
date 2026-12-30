/**
 * src/audit/index.ts —— 审计层入口（旧 lib/log.js + lib/audit-record.js + lib/audit-context.js 的对外落点）。
 *
 * 三个实现文件各守其职，本文件只做再导出，不含逻辑：
 * - `./log.js`：`<dir>/YYYY-MM-DD/<session_id>.jsonl` 两级布局、按天/按量保留、tail/count/read。
 * - `./record.js`：审计行字段（BRAND、定位符、argsSha/argsShaFull/scriptPaths/sandboxMode/modeSource）。
 * - `./context.js`：`<tool-call-data>` 包裹的上下文序列化与预算收缩（面板与 commands log 共用其格式）。
 * 磁盘路径与行格式与旧实现完全兼容：默认 `~/.dsh/logs/wjm-auto-review`。
 */

// expandHome 旧版从 lib/log.js 导出，保留同名再导出（单一实现在 shared/paths.ts）。
export { createAuditLog, expandHome } from './log.js'
export type { AuditEntry, AuditLog, AuditLogger, AuditLogOptions, AuditLogStats } from './log.js'

export { BRAND, brand, createAuditRecorder, scriptAuditOf, scriptVerificationOf } from './record.js'
export type { AuditRecorderDeps } from './record.js'

export { parseAuditContext, previewAuditContext, serializeAuditContext, wrapAuditPayload } from './context.js'
export type { SerializedAuditContext } from './context.js'
