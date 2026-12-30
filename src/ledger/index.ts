/**
 * src/ledger/index.ts —— 脚本档案入口（旧 lib/ledger.js 的对外落点，module-map §2.1）。
 *
 * 实现全部在 `./ledger.js`（`fileSha256` / `normalizeScriptAnalysis` / `analysisTtlMsOf` /
 * `createScriptLedger`）；本文件只做再导出，不含逻辑。
 * 档案磁盘路径与格式不变：`~/.dsh/auto-review-wjm-scripts.json`，`maxEntries=500`。
 */

export {
  analysisTtlMsOf,
  createScriptLedger,
  expandHome,
  fileSha256,
  normalizeScriptAnalysis,
} from './ledger.js'
export type {
  LedgerAnalysisInput,
  LedgerEntry,
  LedgerRecordInput,
  ScriptAnalysis,
  ScriptLedger,
  StoredScriptAnalysis,
} from './ledger.js'
