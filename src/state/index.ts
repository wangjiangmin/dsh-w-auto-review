/**
 * src/state/index.ts —— 状态层入口（旧 lib/state.js 的对外落点）。
 *
 * 分文件依据 t1 基线 module-map §2.1：
 * - `./state.js`        ← lib/state.js（会话状态机：配额令牌桶、判定缓存、路由覆盖、计数）
 * - `./store.js`        ← lib/store.js（loadSaved / saveSaved 原子写）
 * - `./autonomy.js`     ← lib/autonomy.js（自主模式护栏）
 * - `./unsupervised.js` ← lib/unsupervised.js（无人监管判定与搁置标记）
 *
 * 本文件只做再导出，不含逻辑；旧代码 `import { createState } from './state.js'` 的调用点
 * 迁移后一律 import 本入口（或 `./state.js` 直连），导出名完全一致。
 */

export {
  createState,
} from './state.js'
export type {
  AiDecision,
  CacheEntry,
  Counters,
  CacheScope,
  CounterKind,
  DecisionKind,
  PendingMark,
  RepeatMark,
  Route,
  RouteWithSource,
  SessionEntry,
  SessionStats,
  StateMachine,
  StateSnapshot,
} from './state.js'

export { loadSaved, saveSaved } from './store.js'
export type { SaveOptions } from './store.js'

export {
  createAutonomy,
  lastUserObjective,
  limitsOf,
} from './autonomy.js'
export type { AutonomyController, AutonomyLimits, GoalView } from './autonomy.js'

export {
  planUnsupervised,
  shelveMarker,
  unsupervisedActive,
} from './unsupervised.js'
export type { UnsupervisedPlan, UnsupervisedPlanInput } from './unsupervised.js'
