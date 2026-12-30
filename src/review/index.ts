/**
 * src/review/index.ts —— 审查域的兼容出口。
 *
 * 旧 `lib/review.js`（2589 行）、`lib/context-window.js`（483 行）、`lib/probe.js`（742 行）、
 * `lib/script-analysis.js`（460 行）、`lib/remote-shell.js` 已按职责拆到本目录的十七个模块里，
 * 但对外口径不变：**旧文件的全部导出符号都能从本文件取到**（下方「旧导出符号」分组即清单）。
 * 域内实现细节也一并放开，便于单测直接驱动单个环节（解析、探测、裁剪）而不必造整条链路。
 *
 * 迁移纪律：判定链路的运行时行为、中文文案、错误码与阈值以旧实现为唯一口径，
 * 不要顺手「优化」——它们同时是审计面板与测试的断言目标。
 */

// ---------------------------------------------------------------- 类型出口
export type { ReviewErrorCode, ReviewErrorProbeFlag } from './errors.js';

// ------------------------------------------------ 旧 lib/review.js 的导出符号
export { ReviewError } from './errors.js';
export { SYSTEM_PROMPT, injectionFlags } from './prompt.js';
export { parseDecision, parseVerdict, hasReasonTagOf } from './decision.js';
export { resolveRoute } from './route.js';
export { wslUncPathOf, parseWslUncPath } from './wsl.js';
export { scriptBaseOf, findScriptRefs, referencedScriptsOf } from './script-refs.js';
export { collectScriptPreviews } from './script-previews.js';
export { buildPayload, declaredIntentOf, intentHintOf, intentNoteOf } from './payload.js';
export { review } from './runner.js';

// ---------------------------------------- 旧 lib/context-window.js 的导出符号
export {
    DEFAULT_CONTEXT_BUDGET,
    DEFAULT_CONTEXT_MESSAGE_MAX_CHARS,
    DEFAULT_CONTEXT_CODE_BLOCK_MAX_LINES,
    HUMAN_SOURCE_KINDS,
    isHumanSource,
    messageText,
    resolveContextBudget,
    trimMiddle,
    foldCodeBlocks,
    buildContextWindow,
} from './context-window.js';

// -------------------------------------------------- 旧 lib/probe.js 的导出符号
export {
    PROBE_OPS,
    PROBE_OP_ALIASES,
    normalizeProbeOp,
    setProbeRoots,
    sensitiveReasonOf,
    decodeText,
    runProbes,
    probeCapabilities,
} from './probe.js';
// 旧 probe.js 同时导出工具白名单与执行器；拆分后它们住在 tool-calls.ts，旧名字在此保持不变。
export { TOOL_OPS, TOOL_ALIASES, normalizeToolName, runToolCalls } from './tool-calls.js';

// ----------------------------------------- 旧 lib/script-analysis.js 的导出符号
export {
    scriptAnalysisBudgetMs,
    buildAnalysisPrompt,
    parseAnalysisReply,
    presetUnavailable,
    analyzeLongScripts,
    scriptAnalysesForReport,
} from './script-analysis.js';

// -------------------------------------------- 旧 lib/remote-shell.js 的导出符号
export {
    splitRemoteShell,
    remotePayloadOf,
    remoteCommandOf,
    localizeShellText,
} from './remote-shell.js';

// -------------------------------------------------- 拆分后放开的实现细节出口
export { DEFAULT_ARGS_BUDGET_BYTES, DEFAULT_MAX_LATENCY_MS, DEFAULT_REASON_MAX_CHARS, DEFAULT_REVIEW_RETRIES, DEFAULT_SCRIPT_PREVIEW_BYTES, EMPTY_RESPONSE_CODE, RETRY_TEMPERATURES, REVIEW_PURPOSE, isTransientProviderFailure } from './limits.js';
export { MiniAssembler, createAssembler } from './assembler.js';
export { INJECTION_PATTERNS, expandHomePath, renderPayload, resolveSystemPrompt } from './prompt.js';
export { clipText, parseFirstJsonObject, parseJsonPayload, parseToolDecision, parseDecisionOrProbe, PROBE_EMPTY_HINT, stripCodeFence } from './decision.js';
export { readHeaderConfig } from './route.js';
export { loadRules } from './rules-loader.js';
export { EMPTY_USAGE, clampInt, decisionFromBlocks, normalizeUsage, renderProbeRound, renderToolRound, toRequestFailed, usageOfAttempts } from './evidence.js';
export { ledgerBypassOf } from './payload.js';
export { resolveCwd, readPreviewHead } from './script-previews.js';
export { DEFAULT_MAX_BYTES, DEFAULT_MAX_PER_ROUND, DEFAULT_ROUND_BYTES, DEFAULT_TIMEOUT_MS, GREP_TIMEOUT_MS, PATTERN_MAX_CHARS, absoluteOf, grepMatches, insideRoot, outsideReason, readHead, rootsOf, runOne } from './probe.js';
export { baseBareOf, isScriptToken, shellTokens, splitCommandSegments, stripHeredocs, PATH_LIKE_RE, SCRIPT_DECLARATION_RE, SCRIPT_EXTS, INTERPRETERS, SHELL_KEYWORDS } from './script-refs.js';
export { summarizeArgs, summarizeRawArgs } from './context-window.js';
export { FALLBACK_BUDGET } from './script-analysis.js';
export { wslDistroOf, wslUncCandidatesOf, runWsl, defaultWslCat, defaultWslExists, WSL_SCRIPT_MAX_BYTES } from './wsl.js';
