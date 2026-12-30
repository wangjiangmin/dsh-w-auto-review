/**
 * src/pipeline/types.ts —— 判定链的共享类型（自 tool-execute.ts 拆出，形态不变）。
 *
 * `PipelineState` 是 state/index.ts createState 返回面的结构刻画（宿主侧为 any 的薄壳，
 * 这里只声明判定链实际用到的方法）；`SettleDecision` 是 review() 返回面的子集。
 */

/** 判定链用到的宿主状态机（state/index.ts createState 的返回面）。 */
export interface PipelineState {
  isExempt: (sessionId: string) => boolean
  consume: (exec: any) => boolean
  refund: (exec: any) => void
  cached: (exec: any, session: any, scope: any) => any
  remember: (exec: any, decision: any, session?: any, scope?: any) => void
  note: (session: any, kind: 'allow' | 'deny' | 'ask') => void
  uncount: (session: any, kind: 'allow' | 'deny' | 'ask') => void
  noteRepeat?: (exec: any, signature: string) => void
  exhaustedReason: (config: any) => string
  forget: (session: any) => void
  hydrate: (saved: any) => void
  snapshot: () => any
}

export interface PipelineLogger {
  debug: (...a: any[]) => void
  info: (...a: any[]) => void
  warn: (...a: any[]) => void
}

export interface PipelineDeps {
  ctx: any
  /** 已合并默认值的全局配置（规则层/AST 读全局，判定收敛读会话合并 cfg——与旧版一致）。 */
  config: any
  logger: PipelineLogger
  state: PipelineState
  /** 自主续跑护栏（state/autonomy createAutonomy 返回面）。 */
  autonomy: any
  /** 脚本档案（ledger/index createScriptLedger 返回面；enabled=false 时只读不写）。 */
  ledger: any
  /** 回收站解析结果（trash/index resolveTrash；关闭时不注册 wjm_delete，但规则层仍用）。 */
  trash: any
  /** 面板信任规则（webpanel/trust createTrustRules）。 */
  trustRules: { enabled: boolean, match: (toolName?: string, argsHashFull?: string) => Promise<boolean> }
  /** 会话合并配置（integrations/session-settings）。 */
  effectiveConfigOf: (session: any) => Promise<any>
  /** 审计记录器（audit/record createAuditRecorder 的 audit）。 */
  audit: (exec: any, session: any, row: Record<string, any>) => void
  /** 工作区外删除票据登记（pipeline/audit）。 */
  markDeleteApproval: (event: any) => void
  /** 目录白名单 → 沙箱可写根同步（pipeline/audit）。 */
  syncAllowedDirs: (session: any, dirs: string[]) => void
}

/** settle 收到的 AI/缓存判定（review() 的返回面子集）。 */
export interface SettleDecision {
  decision: 'allow' | 'deny' | 'ask'
  reason?: string
  bypass?: boolean
  unresolvedScripts?: Array<{ path?: string }>
  scriptsReviewed?: Array<{ path?: string, sha256: string, size?: number }>
  scriptContextMismatch?: boolean
  attempts?: number
  probeRounds?: number
  probeSignals?: any[]
  reviewerReads?: string[]
  reviewerToolRounds?: number
  reviewerToolLimitHit?: boolean
  context?: string
}
