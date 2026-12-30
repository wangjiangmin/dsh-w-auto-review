/**
 * src/shared/types.ts —— 基础层公共类型（迁移自旧 lib/*.js 的 JSDoc typedef）。
 *
 * 只放「跨模块复用」的结构类型；宿主对象（Cordis ctx / session / exec）故意保持宽松，
 * 因为宿主类型不在本插件的编译范围内（基线 ADR-004：strict:false 的渐进迁移口径）。
 * 无运行时导出、无副作用。
 */

/** 宿主 logger 的最小可用面（ctx.logger(name) 的返回值；缺方法时调用方自行兜底）。 */
export interface HostLoggerLike {
  debug?: (...args: any[]) => void
  info?: (...args: any[]) => void
  warn?: (...args: any[]) => void
  error?: (...args: any[]) => void
}

/** 三方日志包装：基础层只依赖这三个方法，测试可注入桩实现。 */
export interface LoggerLike {
  debug: (...args: any[]) => void
  info: (...args: any[]) => void
  warn: (...args: any[]) => void
}

/** 一次工具调用的最小读面（宿主 exec 对象）。 */
export interface ExecLike {
  id?: string
  name?: string
  arguments?: any
}

/** Cordis 会话对象的最小读面。 */
export interface SessionLike {
  id?: string
  isFinalized?: boolean
  header?: { origin?: string }
  model?: { provider?: string; model?: string }
}

/** 宿主「当前模型能不能用」探测的返回片段。 */
export interface AvailableModelLike {
  available?: boolean
  unavailable_reason?: string
}

/** 会话可用模型数组（state.routeOverride 的入参形状）。 */
export type AvailableModelsLike = Array<AvailableModelLike>

/** 会话级模型路由覆盖项（持久化到 stateFile，语义见 state/state.ts）。 */
export interface RouteOverrideRecord {
  provider: string
  model: string
  unavailableReason: string
  overrideProvider: string
  overrideModel: string
  updatedAt: string
}

/** 判定缓存的缓存上下文（缓存键的组成部分）。 */
export interface CacheContext {
  workspaceRoot: string
  policy: string
  sandbox: string
  allowedDirs?: string[]
  ast?: unknown
}

/** 判定缓存条目（v0.7.2 D7 起的形状；旧字段 verdict/reason 由读取侧兼容）。 */
export interface CacheEntry {
  sessionKey?: string
  tool?: string
  argsSha?: string
  allowed?: boolean
  reason?: string
  source?: string
  /** 'allow' | 'deny'；ask 永不入缓存。 */
  verdict?: string
  context?: CacheContext
  usage?: Record<string, unknown> | null
  createdAt: number
}

/** 审计日志写盘的一行（字段名是跨版本契约，禁止改名）。 */
export interface AuditRecord {
  sid?: string
  scope?: string
  tool?: string
  mode?: string | null
  argsSha?: string
  argsShaFull?: string
  scriptPaths?: string[]
  args?: unknown
  argsRaw?: unknown
  promptHash?: string
  sandboxMode?: string | null
  modeSource?: 'session' | 'sandbox' | 'global' | null
  context?: string
  contextTruncated?: boolean
  contextOriginalChars?: number
  ts?: string
  [key: string]: unknown
}

/** 脚本档案条目（~/.dsh/auto-review-wjm-scripts.json 的 scripts[sha256]）。 */
export interface ScriptLedgerEntry {
  path: string
  sha256: string
  size: number
  /** 'allow' | 'deny' | 'analysis'。 */
  decision: string
  source: string
  reason: string
  summary: string
  hits: number
  reviewedAt: string
  lastUsedAt: string
  analysis?: ScriptAnalysisRecord
  [key: string]: unknown
}

/** 归一化后的长脚本分析报告（过期时间由 ledger 写入）。 */
export interface ScriptAnalysis {
  purpose: string
  mechanism: string
  risks: string[]
  summary: string
  model?: string
}

/** 落到档案里的分析报告（含时间戳）。 */
export interface ScriptAnalysisRecord extends ScriptAnalysis {
  analyzedAt: string
  expiresAt: string
}

/** 配置对象（schemastery 校验 + withDefaults 补齐后的形状；跨模块按 any 读取，此处仅登记）。 */
export type ResolvedConfig = Record<string, any>

/** 会话级设置运行时（state/session-settings-runtime.ts）的返回契约。 */
export interface SessionSettingsRuntime {
  modeOf: (session: any) => string | null
  modeSourceOf: (session: any) => 'session' | 'sandbox' | 'global' | null
  effectiveConfigOf: (session: any) => Promise<any>
}

/** 审计记录器（audit/record.ts）的返回契约。 */
export interface AuditRecorder {
  audit: (exec: any, session: any, entry: Record<string, any>) => void
}
