# 模块地图与旧→新文件映射（重构基线配套）

> 状态：基线 v1.1（2026-12-28 按队长路径裁定校正宿主侧布局：无 `src/host/**`；autonomy/unsupervised 归 `state/`；panel/git-update/session-settings/tool-context 归 `integrations/`）。与 [../design/architecture-baseline.md](../design/architecture-baseline.md) §2 同口径。
> v1.2（2026-12-29）：t2–t10 实施完成后按 `src/` 实际落盘结果逐行校正——拆分表的文件名、`config`/`state` 的内部切分、webpanel 与 client 的真实拆分、根文件口径均以现状为准。拆分方案里写过但未落地的名字（`config/schema.ts`、`state/quota.ts`、`rules/readonly.ts`、`ast/rules-table.ts`、`review/verdict.ts`、`webpanel/api/action.ts` 等）不再出现。
> 用途：t2–t10 各实施任务的**逐文件执行契约**。行的 owner 即该新文件的唯一写入者；跨 owner 改动走队长 CHG。**文中的 t2–t13 与 CHG 编号是重构执行期的历史标识，只用于溯源「这一行归谁、当时怎么定的」，不代表当前工作状态**；日常使用与排查请读 [../guide/README.md](../guide/README.md) 与同目录的契约页。
> 旧侧盘点口径：`dsh-wjm-auto-review` 工作区当前状态（含未提交的 v0.9.42–44 改动），行数为迁移时参考值。

---

## 1. 领域分层与 owner 总览

| 新目录（src/ 下） | owner / 任务 | 领域职责 | 旧来源 |
|---|---|---|---|
| `shared/` | foundation / t3 | 无状态工具：路径、文本、信号、语言表、调用描述、哈希（`describe-call/hashing/languages/paths/signals/text/types` 7 个文件） | signals、languages、各文件重复的 expandHome 与各文件重复的 describe/redact 片段 |
| `config/` | foundation / t3 | Config schema + DEFAULTS（`defaults.ts` 同一文件内放 zod schema 与 `DEFAULTS`，`index.ts` 为读取/校验入口） | config.js |
| `state/` | foundation / t3 | 会话状态与配额令牌桶与判定缓存（三者在 `state/state.ts` 一个文件里，未再切 `quota.ts`/`cache.ts`）+ `store.ts` + `autonomy.ts` + `unsupervised.ts`，入口 `state/index.ts` | state、store、autonomy、unsupervised |
| `audit/` | foundation / t3 | 审计日志、审计记录、送审上下文序列化 | log、audit-record、audit-context |
| `ledger/` | foundation / t3 | 脚本记录表（内容哈希→结论/分析） | ledger |
| `tools/` | foundation / t6 | wjm_delete / wjm_service / wjm_request_dir + 服务管理器 | delete-tool、service-tool、services、dir-tool |
| `recycle/` | foundation / t6 | 回收站内化（Win/POSIX/macOS），入口 `recycle/index.ts` | recycle |
| `trash/` | foundation / t6 | shell 删除解析与回收站路径判定，入口 `trash/index.ts` | trash |
| `rules/` | rules / t4 | 规则层判定 | rules.js（拆分） |
| `ast/` | rules / t4 | tree-sitter 引擎、结构抽取、规则表、统计 | ast/*、aststat |
| `review/` | review / t5 | AI 审查、上下文窗口、probe、script-analysis、remote-shell | review、context-window、probe、script-analysis、remote-shell |
| `pipeline/` | host / t7 | 判定编排链（§3 顺序契约），入口 `pipeline/index.ts`；共 8 个文件：`index / converge / request / tool-execute / support / sandbox / audit / types` | index.js 的判定段（`tool-execute` 同时承接旧 `cordis.on('tool.execute')` 的 AST 门控） |
| `commands/` | host / t7 | `/auto-review` 子命令，入口 `commands/index.ts`；状态类子命令拆在 `commands/status.ts` | commands |
| `doctor.ts` | host / t7 | 九项自检（单文件，顶层） | doctor |
| `integrations/` | host / t7 | 与宿主/其它插件的接线：`panel / git-update / session-settings / tool-context` 4 个文件 | panel、git-update、session-settings-runtime、tool-context |
| `webpanel/` | webpanel / t8 | 面板服务端与页面 | webpanel/* |
| `client/` | client / t9 | 客户端浏览器半 + 客户端通道宿主端 | client/* |

依赖方向（禁止反向 import）：`shared ← config ← state/audit/ledger ← rules/ast ← review ← host`；`tools/recycle ← host、webpanel`；`client ↔ webpanel` 仅允许 webpanel/server import client/host-api（现状保持）。

按 v1.1 布局展开：`shared ← config ← state/audit/ledger ← rules/ast ← review ← pipeline ← commands/index.ts`；根 `src/index.ts` 只做插件入口与装配，`integrations/` 由各消费方 import；`tools/recycle/trash ← pipeline、webpanel`；`client ↔ webpanel` 的实测跨边界 import 共四处，均在 `src/webpanel/server.ts`：`../client/host-api.js`、`../client/panel-runtime.js`、`../commands/index.js`、`../ledger/ledger.js`（后两条是面板复用宿主能力，属允许方向）。

---

## 2. 旧 lib 文件 → 新 src 文件逐文件映射

> 列说明：**拆分** = 需分解为多个新文件（§2.1 给方案）；owner 任务号见 §1。未标注拆分的文件为 1:1 直译（仅改 import 后缀、补类型）。

### 2.1 基础半（foundation）

| 旧文件（行数） | 新文件 | owner | 迁移要点 |
|---|---|---|---|
| lib/config.js (507) | src/config/defaults.ts（zod schema 与 `DEFAULTS` 同文件，561 行）+ src/config/index.ts（读取/校验/装配，105 行） | t3 | schema 与 DEFAULTS 未再分文件（561 行仍远低于 800 行闸门，拆开只增一次跨文件对照）；DEFAULTS 保持 deepFreeze；全部配置字段名/默认值/中文描述原文不变（字段契约表 [config-contract.md](config-contract.md) 由 t12 产出） |
| lib/state.js (738) | src/state/state.ts（会话状态 + 令牌桶 + 判定缓存，未再切 quota/cache）+ 入口 src/state/index.ts | t3 | 令牌桶 maxReviewsPerMinute/quotaWaitMs、cacheKeyMode(tool-args-ast)、cacheTtlMs/cacheLimit 判定语义零改动 |
| lib/store.js (211) | src/state/store.ts | t3 | loadSaved/saveSaved 原子写语义不变 |
| lib/session-settings-runtime.js (128) | src/integrations/session-settings.ts | t3 | 与 client/session-settings 的 HOT_KEYS 契约保持（owner 仍是 t3，落点在 integrations/，由 t7 统一维护目录约定） |
| lib/log.js (564) | src/audit/log.ts | t3 | 日志滚动/保留（logKeepDays/logMaxTotalBytes）与行格式不变；expandHome 改 import shared |
| lib/audit-record.js (257) | src/audit/record.ts | t3 | BRAND='[auto-review] '、定位符 `<日期>/<sid>#<i>`、argsRaw/scripts/sandbox.original/modeSource 字段名不变 |
| lib/audit-context.js (360) | src/audit/context.ts | t3 | parseAuditContext 解析格式与面板/commands log 联动，格式不变 |
| lib/ledger.js (358) | src/ledger/ledger.ts + barrel src/ledger/index.ts | t3 | fileSha256、normalizeScriptAnalysis、analysisTtlMsOf、~/.dsh/auto-review-wjm-scripts.json 路径与 maxEntries=500 不变 |
| lib/signals.js (118) | src/shared/signals.ts | t3 | LEVELS=['info','warn','high'] |
| lib/tool-context.js (48) | src/integrations/tool-context.ts | t3 | SHELL_TOOL_NAMES、SUBAGENT_ORIGIN、workspaceRootOf/cwdOf/isSubagentSession。**已落地去重**：迁移早期 shared/ 下曾有一份同名副本，现已删除，只剩 integrations/ 一份，消费方共 4 处 import（pipeline/support、pipeline/tool-execute、review/evidence、webpanel/api/context） |
| lib/languages.js (157) | src/shared/languages.ts | t3 | TOOL_LANGUAGE、SHELL_TOOLS、nestedInterpreterOf、RULE_LANGUAGES |
| （多文件重复）expandHome | src/shared/paths.ts（新建，汇总实现） | t3 | 单一实现；log/ledger/doctor 等改为 import，行为=原 doctor.expandHome。另含 isAbsoluteish |
| （rules.js 等重复）hashArgs/hashArgsFull/safeJson/toJsonText | src/shared/hashing.ts | t3 | 排序顶层键、head+长度摘要的哈希口径逐字不变（它是判定缓存 key 与账本 key 的来源）；DEFAULT_BUDGET_BYTES/HASH_HEAD_BYTES/HASH_HEX_LEN 一并入此 |
| （rules.js）describeCall/redactSecrets | src/shared/describe-call.ts | t3 | 审计摘要文案与密钥脱敏规则逐字不变（面板与审计行都断言它） |
| （context-window.js 等重复）trimMiddle/truncateHead/collapseWhitespace | src/shared/text.ts | t3 | 裁剪语义不变；review/context-window.ts 从这里 re-export，保持旧导出名可见 |
| （各文件 JSDoc typedef） | src/shared/types.ts | t3 | LoggerLike/ExecLike/SessionLike/CacheContext/AuditRecord/ResolvedConfig 等共享类型的单一来源 |
| lib/delete-tool.js (239) | src/tools/delete.ts | t6 | 工具名/中文 LABEL/描述原文保留 |
| lib/service-tool.js (234) | src/tools/service.ts | t6 | wjm_service |
| lib/services.js (430) | src/tools/services.ts | t6 | 服务定义文件 ~/.dsh/auto-review-wjm-services.json、MAX 上限、normalize/allowedFor 语义不变 |
| lib/dir-tool.js (321) | src/tools/dir.ts | t6 | wjm_request_dir、MAX_ALLOWED_DIRS=32 联动 client/session-settings |
| lib/recycle.js (470) | 拆分：src/recycle/index.ts（入口 38 行，recyclePaths）+ src/recycle/limits.ts（31：DEFAULT_MAX_BYTES/DEFAULT_MAX_ENTRIES/normalizeLimits/RecycleRefusal/RecycleOutcome）+ src/recycle/windows.ts(268) + src/recycle/posix.ts(212) | t6 | buildWindowsRecycleInvocation 内联 PowerShell（不落盘脚本）逐字符迁移；POSIX XDG/macOS ~/.Trash 分支不变；失败拒绝、绝不回退永久删除 |
| lib/trash.js (277) | src/trash/index.ts | t6 | resolveTrash/trashPathsOf/pathInside（大小写按 platform）/splitTopLevel/analyzeDelete |

### 2.2 规则与 AST（rules / t4）

| 旧文件 | 新文件 | 迁移要点 |
|---|---|---|
| lib/rules.js (3795) | 拆分 18 个模块（下表，实际落盘） | classify 的**阶段顺序与短路语义**是行为契约，见 §3；规则 id 字符串（whitelist:*/ask:*/deny:*）逐字不变 |
| lib/ast/engine.js (148) | src/ast/engine.ts | tree-sitter 初始化/wasm 加载路径（相对包根 node_modules）注意 dist 下相对路径重算 |
| lib/ast/structure.js (218) | src/ast/structure.ts | extract/commandNames |
| lib/ast/index.js (958) | 拆分：src/ast/analyze.ts（analyze 入口，383 行）+ src/ast/readonly.ts（只读判定）+ src/ast/rules/（按语言拆的规则表，见下） | 规则表按语言分文件（比单一 `rules-table.ts` 更好定位），`rules/index.ts` 只做 `RULES` 汇总（19 行） |
| lib/aststat.js (110) | src/ast/aststat.ts | collectAstStats/renderAstStats（`commands` 消费） |

rules.js 实际拆分（owner 均为 t4；括号内为落盘行数，均 ≤800）：

| 新文件（行数） | 承载导出 |
|---|---|
| src/rules/index.ts (132) | classify 编排 + 对外 re-export（含 `isReadOnlyShell`/`isDeleteOnlyShell` 的再导出，:115） |
| src/rules/basics.ts (102) | READ_TOOLS、WRITE_HINT、LITERAL_ONLY_HEADS、WHITELIST_LABEL、SHELL_TOOLS |
| src/rules/classify-registry.ts (26) | `ClassifyFn`、`registerClassify`、`classifySegment`（阶段可注册，避免 index 里的巨型 if 链） |
| src/rules/shell-lex.ts (413) | headWordOf、stripQuotedLiterals、shellCommandOf、scanShell、shellSegments、shellParseUncertainty、shellWords、commandBase、stripHeredocBodies、lightShellTokens、hasShellChaining |
| src/rules/shell-readonly.ts (589) | READ_ONLY_HEADS/QUERY_HEADS/DELETE_HEADS 等表 + `isReadOnlyShell`(:425)、`isReadOnlyShellOf`(:434)、`isDeleteOnlyShell`(:521)、inlineCode/heredoc 可执行性、`isReadOnlySedSegment` |
| src/rules/shell-segmented.ts (173) | v0.9.42 逐段判定 `classifySegmentedShell`（只拆 `;`/换行/`&&`/`||`，PowerShell 转义引号切分 v0.9.1 语义）+ segmentedShellOf、clipSegment、segmentFixSuggestion |
| src/rules/stages.ts (462) | 分类阶段实现：classifyTrustedTool、classifySensitiveFirst、classifyAllText、classifyWhitelist、classifyDangerous、classifyParseUncertain、classifyShellWhitelist、classifyShellFallback（`reviewWorkspaceWrites`、`mnemonResultAutoAllow` 在此消费） |
| src/rules/match.ts (102) | scriptPathOf、compileUserPatterns（dangerousPatterns）、toolMatchesWhitelist、toolRuleOf（trustedTools/toolRules） |
| src/rules/dangerous.ts (120) | BUILTIN_DANGEROUS、firstDangerousHit、dangerousDeny |
| src/rules/paths.ts (279) | SHELL_TOOL_NAMES、flavorOf、pathsInText、collectAbsolutePaths、normalizePath、workspaceRootsFor、withinAnyRoot、outsideWorkspaceOf、withinAllowedRoot、`isTrustedPath`(trustedPaths)、posixRootOfUnc、normalizePosixPath |
| src/rules/sensitive.ts (365) | effectiveSensitiveReadPatterns、matchesSensitiveReadPattern、isAllowedOutsideReadPath(allowedOutsideReadPaths)、sensitiveReadHitOf、hardSensitiveShellHit、outsideReadOnlyAllowed、grep/netrc 类判定 |
| src/rules/network.ts (273) | isNetworkProbeShell、analyzeHttpCommand、httpReadTargets、matchesTrustedHost（trustedHosts/trustedHostReadStrict）、HTTP_* 选项表 |
| src/rules/self-protect.ts (218) | classifySelfProtection + git/package 子命令表（自我保护写判定） |
| src/rules/file-op.ts (116) | BENIGN_FS_HEADS、isScopedFileOp、moveOverwrites |
| src/rules/payload.ts (107) | isTextPayloadTool、executableScanText（scanMode/scanExtraTextTools）、isMnemonReadTool(mnemonReadTools)、hasPathLikeText、NON_SHELL_INLINE_CODE、MNEMON_WRITE_TOOLS |
| src/rules/remote.ts (139) | remoteReadOnlyOf、remoteRiskOf、classifyRemote/classifyRemoteDestructive（remoteShellAware 联动）+ REMOTE_* 表 |
| src/rules/trust.ts (95) | isTrustedInterpreter(trustedInterpreters)、isTrustedScriptPath(trustedScripts)、trustedScriptExec、interpreterBaseOf |
| src/rules/delete-only.ts (266) | 删除类 shell 的回收站改写支撑：trashOnOf(trash.enabled)、deleteCwdOf、outsideDeleteTargetsOf、unrecycledDeleteDetail、trashDenyReason、trashCommandHint、shellDeletePlatformOf |

AST 规则表落点（`src/ast/rules/`，owner t4）：`bash.ts`(BASH_RULES 254)、`powershell.ts`(POWERSHELL_RULES 167)、`javascript.ts`、`python.ts`(各 48)、`predicates.ts`(218：READONLY_BASH/READONLY_PS/SENSITIVE_WRITE/CREDENTIAL_PATH/ROOT_TARGET/NETWORK_TOOLS/DOCKER_READONLY/KUBECTL_READONLY 等谓词)、`types.ts`(AstRule/AstRuleDecision/AstRuleContext)、`index.ts`(19：RULES 汇总)。

删除类判定 `isDeleteOnlyShell` **最终落在 `src/rules/shell-readonly.ts:521`，不在 `src/trash/`**——它依赖规则层的逐段只读判定，放进 trash 会让 `recycle/trash` 反向依赖 `rules`，违反 §1 的依赖方向（落盘注释同口径）。消费方：`rules/stages.ts:23/424`、`pipeline/sandbox.ts:8/142/149`。`trash/index.ts` 只保留 resolveTrash/trashPathsOf/pathInside/splitTopLevel/analyzeDelete。远端 shell 切分（remote-shell）不属规则组，归 `src/review/remote-shell.ts`（t5）；规则层另有一份面向判定的 `rules/remote.ts`（两者用途不同，不合并）。

### 2.3 AI 审查（review / t5）

| 旧文件 | 新文件 | 迁移要点 |
|---|---|---|
| lib/review.js (2589) | 拆分 13 模块（下表，实际落盘） | SYSTEM_PROMPT、injectionFlags 注入特征、探测硬限（maxRounds 2 等）、payload 尺寸限（64KB/16KB 预览等）逐字迁移；context-golden 测试先迁先绿 |
| lib/context-window.js (483) | src/review/context-window.ts | DEFAULT_CONTEXT_BUDGET、trimMiddle、foldCodeBlocks、HUMAN_SOURCE_KINDS；budget/mode 默认值不变 |
| lib/probe.js (742) | 拆分：src/review/probe.ts（runProbes/PROBE_OPS）+ src/review/tool-calls.ts（runToolCalls/TOOL_OPS） | sensitiveReasonOf、decodeText、根限定 allowedProbeRoots 不变 |
| lib/script-analysis.js (460) | src/review/script-analysis.ts（486） | v0.9.44 新文件（未提交改动的一部分）：minBytes 10240/maxBytes 262144/ttl/预算 ms、`spawn` provider、AUTO-REVIEW-REASON 标签链路 |
| lib/remote-shell.js (330) | src/review/remote-shell.ts | splitRemoteShell/remotePayloadOf/localizeShellText（ssh 场景脚本引用） |

review 域实际落盘（owner 均为 t5；本目录共 19 个 `.ts`，全部 ≤800 行；`index.ts` 是**兼容出口**——旧 `lib/review.js`/`context-window.js`/`probe.js`/`script-analysis.js`/`remote-shell.js` 的全部导出符号都能从 `src/review/index.ts` 取到（编译后即 dist/review/index.js），域内实现细节也一并放开供单测直接驱动单环节）：

| 新文件（行数） | 承载导出 |
|---|---|
| src/review/index.ts (87) | 兼容 barrel（纯 re-export，无逻辑；类型 `ReviewErrorCode`/`ReviewErrorProbeFlag` 亦由此出口） |
| src/review/runner.ts (607) | `review()` 编排：路由→payload→调用→解析→重试/失败策略；`injectionGuard` 在 payload 构造前后各跑一次；`scriptLedger.bypassReview` 在此消费 |
| src/review/prompt.ts (227) | SYSTEM_PROMPT、INJECTION_PATTERNS、injectionFlags、renderPayload、resolveSystemPrompt、expandHomePath |
| src/review/decision.ts (300) | parseDecision、parseVerdict、parseToolDecision、parseDecisionOrProbe、parseFirstJsonObject、parseJsonPayload、stripCodeFence、clipText、hasReasonTagOf、PROBE_EMPTY_HINT（旧方案的 `verdict.ts` 未采用，解析与 reason 截断同文件更连贯） |
| src/review/errors.ts (41) | ReviewError + ReviewErrorCode/ReviewErrorProbeFlag 字面量联合类型 |
| src/review/route.ts (79) | resolveRoute、readHeaderConfig：reviewProfiles(default/unsupervised)、reviewer.provider/model/maxLatencyMs、reviewFailure/reviewRetries |
| src/review/payload.ts (321) | buildPayload、declaredIntentOf/intentHintOf/intentNoteOf（intent 注入，联动 contextIntent）、ledgerBypassOf（`scriptLedger.bypassReview` 的取值处） |
| src/review/limits.ts (51) | REVIEW_PURPOSE、DEFAULT_REASON_MAX_CHARS、DEFAULT_SCRIPT_PREVIEW_BYTES、DEFAULT_ARGS_BUDGET_BYTES、DEFAULT_MAX_LATENCY_MS、DEFAULT_REVIEW_RETRIES、EMPTY_RESPONSE_CODE、TRANSIENT_FAILURE_CODES/PATTERN、isTransientProviderFailure、RETRY_TEMPERATURES |
| src/review/evidence.ts (176) | decisionFromBlocks、renderToolRound/renderProbeRound、toRequestFailed、EMPTY_USAGE、normalizeUsage/usageOfAttempts、clampInt |
| src/review/assembler.ts (118) | MiniAssembler、createAssembler（多轮 tool/probe 的消息装配） |
| src/review/rules-loader.ts (69) | loadRules（外置规则文件加载） |
| src/review/script-refs.ts (510) | scriptBaseOf、findScriptRefs、referencedScriptsOf、shellTokens/stripHeredocs/splitCommandSegments 等词法件；`scriptRefs` 配置的 missing 处理（unresolvedScript=ask、executeOnly） |
| src/review/script-previews.ts (203) | collectScriptPreviews、resolveCwd、readPreviewHead（`scriptRefs.wslFallback` 在此消费） |
| src/review/wsl.ts (123) | wslUncPathOf、parseWslUncPath、wslUncCandidatesOf、wslDistroOf、runWsl/defaultWslCat/defaultWslExists、WSL_SCRIPT_MAX_BYTES：`\\wsl.localhost\` 与 `\\wsl$\` 双前缀（v0.9.x WSL 修复链）。旧散在 review.js/index.js，独立成文件便于跨平台单测 |

### 2.4 宿主编排（host / t7）

| 旧文件 | 新文件 | 迁移要点 |
|---|---|---|
| lib/index.js (1977) | 拆分：src/index.ts（薄入口 + 装配：name='w-auto-review'、inject 六项、Config re-export、apply 内注册监听/工具/命令/面板）+ **src/pipeline/ 8 个文件**（下表）+ src/integrations/ 4 个文件（下表） | 顶层无副作用约定保持；`export const name` 必须与 cordis 行 id 同值 w-auto-review。**无 `src/host/**`**（队长裁定） |
| lib/commands.js (641) | src/commands/index.ts(432) + src/commands/status.ts(256) | 子命令集合 help/status/on/off/auto/doctor/model/approve/ledger/revoke/panel/ast/aststat/log(+logs)/help(?,无参) 与中文帮助文案（HELP_TEXT 在 status.ts）不变；absoluteScriptPath 的 MSYS 盘符 + WSL UNC + 多层 cd 解析不变（status.ts）；由 `dist/commands/index.js` 导入 |
| lib/doctor.js (354) | src/doctor.ts | EXPECTED_INJECT 六项、九项检查、永不抛异常 |
| lib/panel.js (231) | src/integrations/panel.ts(271) | createPanelController 依赖注入形状不变；面板失败只降级（INV-WP-1） |
| lib/autonomy.js (327) | src/state/autonomy.ts(348) | objective/maxGoalRounds 40/maxTotalReviews 2000/maxConsecutiveDenials 3/maxWallClockMinutes 120、scriptReasonTag |
| lib/unsupervised.js (90) | src/state/unsupervised.ts(110) | shelveMarker、planUnsupervised、unsupervisedActive、图标态联动 |
| lib/git-update.js (417) | src/integrations/git-update.ts(449) | pinned source 解析/版本比较；PLUGIN_NAME 改 dsh-w-auto-review（RISK-008），测试同步 |

index.js 的判定段实际落到 `src/pipeline/`（owner t7；`index.ts` 为纯 barrel，装配方 `src/index.ts` 直连各步骤文件）：

| 新文件（行数） | 承载内容 |
|---|---|
| src/pipeline/index.ts (38) | barrel：createReviewPipeline / createConvergence / createAuditWiring / registerApprovalListeners / sandbox* / PLUGIN_NAME 等再导出，无逻辑 |
| src/pipeline/tool-execute.ts (541) | `createReviewPipeline`——旧 `cordis.on('tool.execute')` 的判定链（§3 顺序）+ AST 门控与只读直通（:315 `ast.enabled`、:367 signal+readonlyAutoAllow） |
| src/pipeline/converge.ts (314) | `createConvergence`——decide/decideCore/settle/reviewFailed 的收敛与写回（含 `enabled=false` 时账本只读不写 :166） |
| src/pipeline/audit.ts (236) | `createAuditWiring`、auditUsageOf、bounceMetaOf——审批票据 + 目录白名单→沙箱可写根 + approval/decided 审计 |
| src/pipeline/request.ts (58) | `registerApprovalListeners`——approval/request 提权兜底监听 |
| src/pipeline/sandbox.ts (297) | SANDBOX_MODES/SANDBOX_WRITE_TOOLS/SANDBOX_DELETE_TOOLS、sandboxModeOf/sandboxPolicyOf/sandboxEffectOf、sandboxOutsidePathsOf、`sandboxAdjustmentOf`（与 ast.mode 对齐）；消费 `isDeleteOnlyShell`/`isReadOnlyShell`（:8） |
| src/pipeline/support.ts (290) | PLUGIN_NAME/VERSION/ROOT、bootTrace、selfProtectedPathsOf、RUN_CODE_NAME、ASK_NEVER_SUFFIX、NO_REASON，以及 **astModeOf(:90)/astDenyOn/astBounceReason/astLanguageOf(:134)/astSignalsOf/astLayer(:199-202 传 maxScriptBytes/timeoutMs)/elevationRequestOf/ELEVATION_GRANTS**——AST 层的模式判定与门控参数在这里，`src/ast/` 不含模式判定 |
| src/pipeline/types.ts (70) | PipelineState/PipelineLogger/PipelineDeps/SettleDecision |

### 2.5 Web 面板（webpanel / t8）

| 旧文件 | 新文件 | 迁移要点 |
|---|---|---|
| lib/webpanel/server.js (615) | src/webpanel/server.ts | 单 kind:'prefix' 路由、回环/DSH 鉴权边界、安全头、同源+64KB 的 /api/action 校验、静态文件现读磁盘（staticDir=dist/webpanel）全部不变 |
| lib/webpanel/api.js (850) | 拆分：`src/webpanel/api/` 10 个文件（下表）+ 兼容层 `src/webpanel/api.ts`(9，让产物保留旧导入面 `dist/webpanel/api.js`) | 全部端点路径、查询参数、错误码（400/401/403/404/405/409/415/500）、CSV 列序不变 |
| lib/webpanel/store.js (217) | src/webpanel/store.ts | JSONL v1 记录形状 {v,ts,actor,action,target,note,origin} 与文件路径不变 |
| lib/webpanel/titles.js (54) | src/webpanel/titles.ts | projcache 读取 + 30s 缓存 |
| lib/webpanel/tool-calls.js (238) | src/webpanel/tool-calls.ts | session.v4.jsonl(.zstd) 读取、三个 wjm_* 工具名过滤 |
| lib/webpanel/trust.js (90) | src/webpanel/trust.ts | 信任键=工具名+64位 argsShaFull；trust 不覆盖 rules deny |
| lib/webpanel/page.js (2689) | 拆分 src/webpanel/page/ 11 文件 + `page/model/` 8 文件（下表）；`page/model.ts`(20) 为纯函数汇总出口、`page/index.ts`(9) 为公开面、`page/entry.ts`(35) 为浏览器引导（esbuild 入口 → `dist/webpanel/page.js`，无 DOM 时不引导） | 常量（ROW_HEIGHT、PAGE_SIZE、MAX_ROWS、POLL_INTERVAL_MS、CONTEXT_PREVIEW_LIMIT 等）经 `model/constants.ts` → `model.ts` 导出供结构断言；Node 侧 import `dist/webpanel/page/model.js` 与 `dist/webpanel/page.js` 均无副作用；只用 textContent、零外链约束不变 |
| lib/webpanel/page.html (109)、page.css (890) | **实际落点 `src/webpanel/static/`**：`page.html`、`page.css`、`page-advanced.css`（资源原样，不转译） | 构建把 html 逐字节复制、css 按 `page.css` + 全部 `page-*.css` 顺序拼接成单个 `dist/webpanel/page.css`（页面只允许一个 css link，故 `page-advanced.css` 不单独服务）；`test/structure.test.mjs` 断言拼接结果与 link 集合；行数闸门只统计 `.ts`，`.html/.css` 由 structure 的白名单放行 |

`src/webpanel/api/` 实际拆分（owner t8，按端点分组，每个 group 由 `create*Group(ctx)` 工厂暴露）：

| 新文件（行数） | 承载内容 |
|---|---|
| api/index.ts (94) | `createApi`：路由表装配 + method 分派 + 405/404 |
| api/context.ts (16) | `ApiContext`/`createApiContext`（依赖注入形状） |
| api/shared.ts (37) | MAX_CACHED_DAYS/DATE_RE/SESSION_RE/TOOL_RE/DECISIONS/SOURCES/Q_MAX/badRequest/extractPathFromArgs/positiveInt |
| api/validate.ts (153) | 查询参数与请求体校验组 |
| api/load.ts (270) | 审计行按日加载 + 缓存组 |
| api/dto.ts (150) | 行/详情 DTO 映射组 |
| api/summary.ts (63) | `/api/summary` |
| api/entries.ts (118) | `/api/entries` |
| api/ledger.ts (51) | `/api/ledger` |
| api/export.ts (74) | `CSV_COLUMNS`、csvCell、`/api/export` |
| （无 action.ts） | `/api/action` 的写在 `server.ts`（638 行）内联处理：同源 + 64KB 校验后转 `store.ts` 的 ACTIONS |

`src/webpanel/page/` 实际拆分（owner t8）：

| 新文件（行数） | 承载内容 |
|---|---|
| page/entry.ts (35) | 浏览器引导（esbuild 入口，唯一允许顶层访问 DOM 的文件） |
| page/index.ts (9) | 公开面：`export * from './model.js'` + `mount`（node 侧 import 安全） |
| page/model.ts (20) | 常量 + 全部纯函数的汇总出口（再导出 model/ 8 个文件 + renderContextText）；**测试只 import `dist/webpanel/page/model.js`** |
| page/model/constants.ts (101) | ROW_HEIGHT/OVERSCAN_ROWS/PAGE_SIZE/MAX_ROWS/MAX_PAGES/MAX_PAGE_LIMIT/MAX_LEDGER_LIMIT/POLL_INTERVAL_MS/FILTER_DEBOUNCE_MS/FOLLOW_DISTANCE_PX/CONTEXT_PREVIEW_LIMIT/FORBIDDEN_TEXT 等 |
| page/model/filters.ts (224) | splitList/isValidDate/pickAllowed/normalizeFilters/buildQueryString/normalizeLimit/buildEntriesPath/buildSummaryPath/buildEntryPath/buildLedgerPath/buildExportPath |
| page/model/table.ts (214) | toRowVM/toRowsVM/computeVisibleRange/planRender/createListState/appendPage/mergeFirstPage/shouldPoll |
| page/model/detail.ts (613) | toDetailVM/contextView/describeAst/usageText/parseContextPayload/scriptVerificationView/rawArgsText/errorT…（M1–M7、D1–D8 的数据视图） |
| page/model/stats.ts (144) | ratioText/statsCards/breakdowns/dateOptions/sessionDisplay/sessionOptions/toolOptions/resolveViewDate |
| page/model/format.ts (173) | decisionLabel/sourceLabel/modeLabel/isPinned/redactSecrets/clipText/formatClock/formatStamp/shortSummary |
| page/model/csv.ts (85) | csvEscape/csvHeader/csvCell/toCsv/exportFileName |
| page/model/util.ts (36) | text/num/numOrDash |
| page/app-state.ts (38) | state/app/dom/setDom/ui（模块级单例状态） |
| page/dom.ts (195) | collectDom/h/moduleTag/moduleHeading/moduleCaption/showBanner/clearBanner/toast/copyLocator/setListStatus/downloadText |
| page/net.ts (86) | REQUEST_CONTRACT/request/currentFilters/handleRequestError |
| page/reload.ts (190) | loadPage/fetchSummary/refreshSummary/bootstrap/exportAs/onFiltersChanged/reload/pollOnce |
| page/render-list.ts (181) | renderStats/fillSelect/renderDates/applySummary/renderList/buildRowNode |
| page/render-drawer.ts (320) | openDrawer/expandContext/closeDrawer/moveDrawer/renderToolCallDrawer/renderDrawer |
| page/render-context.ts (181) | longTextSection/prettyMaybe/CONTEXT_LABELS/renderContextText |
| page/mount.ts (87) | wireEvents/mount |

### 2.6 客户端（client / t9）

| 旧文件 | 新文件 | 迁移要点 |
|---|---|---|
| lib/client/client.js (1950) | 拆分：`src/client/loader.ts`(26，**esbuild 入口**，`CLIENT_ENTRY_CANDIDATES` 首选，产物 `dist/client/client.js`) + `src/client/index.ts`(14，公共出口，`export default` 指向 loader) + `src/client/app.ts`(132，`clientPlugin`/`ClientContext` 的 UI 装配) + `src/client/ui/` 11 文件（下表） | slot 名 conversation.session.header.actions、sidebar.panellist、shell.overlay、plugins.detail.badge/actions/section 不变；三态图标逻辑（off/unsupervised/default）不变。**loader 外壳由 build.mjs 的 banner/footer 套上**（`id` 取 `PKG.name`），源码不写 `window.__ModuleLoader__.load`；React 只在 loader.ts 里 `require('react')` 拿宿主那一份（react 是 esbuild external） |
| lib/client/host-api.js (887) | 拆分：`src/client/host-api.ts`(252，`createClientApi` 注册+state) + `src/client/host-support.ts`(217，ICON_FILES/PLUGIN_NAME/registerSandboxModeProvider/badgeLabel/readonlySnapshot/modeCards) + `src/client/host-session.ts`(138) + `src/client/host-panel.ts`(303，`createHostPanel`/serviceAllowedFor/languageOf) + `src/client/host-update.ts`(240，`createHostUpdate`) + `src/client/host-api-types.ts`(438，纯类型) | 端点形状 `<prefix>/api/plugin/*` 不变；PLUGIN_NAME='dsh-w-auto-review'；ICON_FILES 文件名保留 wjm-* |
| lib/client/global-config.js (719) | 拆分：`src/client/global-config.ts`(141，`readGlobalState` 与对外类型，产物 `dist/client/global-config.js`) + `global-config-schema.ts`(125，PLUGIN_ID/SPEC/READONLY) + `global-config-patch.ts`(608，expandPatch/validatePatch/locatePluginBlock/locateConfigNode/readConfigFromPatch/setIn…) | patch 文本定位/读写 cordis.patch.yml 的算法逐字符迁移；SPEC/READONLY 字段集不变；写入目标随包名变为新行 id |
| lib/client/panel-runtime.js (88) | src/client/panel-runtime.ts(91) | 默认路径 ~/.dsh/storages/wjm-auto-review/panel-runtime.json、WJM_PANEL_RUNTIME_FILE/WJM_RUNTIME_FILE、fail-open |
| lib/client/session-settings.js (585) | src/client/session-settings.ts(634) | HOT_KEYS/HOT_SCHEMA、MAX_ALLOWED_DIRS=32、SANDBOX_MODE_TO_PLUGIN_MODE、mode profile、retired keys 清理；文件路径/env 变量不变 |

`src/client/ui/` 实际拆分（owner t9，浏览器半，共 10 个文件）：

| 新文件（行数） | 承载内容 |
|---|---|
| ui/react.ts (98) | `initReact`/`reactReady` + h/useState/useEffect/useCallback/useMemo/useRef（宿主 React 的唯一入口，杜绝第二份 React） |
| ui/prefix.ts (94) | DEFAULT_PREFIX/PREFIX_STORAGE_KEY/resolvePrefix/PREFIX/STATES/stateMeta/label/navigatorLanguage（`__WJM_REVIEW_PREFIX__` + localStorage 解析） |
| ui/api.ts (88) | fetchState/postPatch/getJson + SessionStatePayload |
| ui/stores.ts (133) | overlayStore/closeOverlay/sessionStateStore/settingsStore/setGlobalSettingsOpener/requestGlobalSettings |
| ui/badge.ts (122) | ReviewBadge/BadgeIcon/readonlyValue/readonlyNode（三态图标） |
| ui/session-panel.ts (428) | SessionSettingsPanel/SessionSettingsOverlay/SettingsOverlay |
| ui/global-settings.ts (714) | GROUPS/GLOBAL 设置面板（`PROFILE_PREFIX`/`PROFILE_MODES`/fetchGlobal/diffGlobal） |
| ui/update.ts (193) | UPDATE_PLUGIN_NAME/isSelfBundle/fetchUpdate/runUpdate/loadUpdate/useUpdateInfo/isNewer/UpdateBadge/UpdateAction/UpdateSection（plugins.detail 自更新 UI） |
| ui/page.ts (40) | AutoReviewPanelIcon/AutoReviewPage |
| ui/styles.ts (194) | STYLE_ID/CSS（样式以 JS 常量注入，不引外部 css 文件） |

DOM 助手没有独立文件：`h` 在 `ui/react.ts`，元素构造内联在各组件（面板页才有独立 `page/dom.ts`，两套 UI 不共用）。

### 2.7 根文件与杂项

| 旧路径 | 新路径 | owner | 要点 |
|---|---|---|---|
| package.json | package.json | t2 | `name`/`version`/`main: ./dist/index.js`/`exports` 按基线 §3；`files` 落盘为 10 项（`dist`、`docs`、`!docs/**/tmp`、`locale/*.json`、`cordis.patch.yml`、`icon.svg`、`install.mjs`、`README.md`、`assets`）——`test/structure.test.mjs` 用 deepEqual 断言这个数组，改顺序即失败；`scripts` 只有 build/dev/typecheck/test 四条（**没有 verify**） |
| tsconfig.json | tsconfig.json（新建） | t2 | NodeNext、strict:false、**target ES2022**、`lib ["ES2023","DOM"]`、types node、outDir dist、rootDir src、include `src/**/*.ts`、sourceMap false、useUnknownInCatchVariables false、allowJs false |
| （无） | scripts/build.mjs | t2 | 三段：宿主半 tsc 进程内编译（带「emit 成功但 dist 为空 / .js 漏进 src」双检）→ esbuild 两个 job（client=CJS + loader banner/footer；page=ESM 无外壳）→ 静态资源（page.html 逐字节复制、css 按 `page.css`+`page-*.css` 拼接）。`CLIENT_ENTRY_CANDIDATES`（client 目录下 loader.ts → index.ts → client.ts 三候选，取第一个存在的）、`PAGE_ENTRY_CANDIDATES`（page 目录下 entry.ts → main.ts → index.ts 同理）；`id` 取 `PKG.name`；支持 `--host-only/--browser-only/--no-clean/--print-browser-commands`；`scripts/build-icons.py`、`ast-replay.mjs`、`ast-smoke.mjs` 同目录（旧 `tools/` 下的并入 scripts/） |
| install.mjs | install.mjs | t2 | 包名/行 id 改新值；沿用备份机制；新增清理旧 `- id: wjm-auto-review` 块（RISK-005） |
| pnpm-workspace.yaml | 同名 | t2 | 保留 nodeLinker: hoisted 及原因注释（C8） |
| .gitattributes | 同名 | t2 | `* text=auto eol=lf`（C6）；png/wasm binary 标记 |
| .gitignore | .gitignore | t2 | 不再含 tmp-verify；含 dist/（本地可重建、发布走 files） |
| cordis.patch.yml | cordis.patch.yml | t2 | `- insert:` id: w-auto-review / name: dsh-w-auto-review；config 默认值不变（enabled/language:zh/ast:{mode:gate,shadow:false}） |
| icon.svg、assets/icons/wjm-*.png | 同名同路径 | t2 | 原样拷贝（文件名保留） |
| locale/zh.json、en.json | 同名 | t2 | 原样拷贝；`meta.title` 改为「自动审核」（旧包是「自动审查」，差一字，见 [migration-v1.md](migration-v1.md) §2），工具名不变 |
| pnpm-lock.yaml | 重新生成 | t2 | 不拷贝旧锁 |
| 旧仓库 `scripts/switch-profile-to-link.mjs`、`scripts/audit/*` | **不迁移** | — | 过程性探针/一次性工具，留在旧仓库（docs 分类规范）。新仓库 `scripts/` 实际只有 build.mjs、run-tests.mjs、build-icons.py、ast-replay.mjs、ast-smoke.mjs、ps-tree.mjs 六个 |
| scripts/build-icons.py、tools/ast-replay.mjs、tools/ast-smoke.mjs、tools/ps-tree.mjs | scripts/ 下同名 | t2 拷贝、t13 验证可跑 | 仍有开发用途；ast 两脚本 import 改 dist 路径（t10 一并处理） |
| tmp-verify/、test 辅助 _context-golden.mjs | tmp-verify 不迁移；golden 数据文件（audit context）迁 test/fixtures/ | t10 | golden 期望值逐字不变（RISK-001 闸门） |

---

## 3. 判定顺序（`src/pipeline/index.ts` 的行为契约，自旧 reference/architecture.md 承接）

classify→审查的固定顺序，任何一环不得增删换位（t13 用 pipeline.test.mjs 对拍）：

1. 无 agent（非会话内调用）→ 放行
2. 审查者自身会话豁免（防自审死循环）
3. run_code 外壳工具（无 parent tool）→ 独立规则路径
4. 总开关 enabled=false → 放行
5. 子代理会话且 reviewSubagents=false → 放行
6. 规则层：allow 直放 / deny 直拒；**删除类 shell 只认改写为 wjm_delete 成功，失败记 trash:rewrite-failed 且不送 AI**
7. AST 层：`pipeline/support.ts` 的 `astModeOf`(:90) 决定模式（gate/shadow 直取；`ast.shadow===false` → gate；否则 signal）→ `astDenyOn` 决定是否打回 → `astLanguageOf`(:134) 定语言 → `astLayer`(:199-202) 传 maxScriptBytes/timeoutMs；只读直通仅在 **signal** 模式生效（`tool-execute.ts:367`，gate 恒直通）；`ast.mode` 与沙箱档位对齐由 `sandboxAdjustmentOf` 完成。**`ast.denyRules` 在代码里无人读取**（承旧遗留，见 [config-contract.md](config-contract.md)） |
8. 判定缓存命中（cacheKeyMode）→ 复用结论（allow/deny/ask；AI 的 ask 直接交人工，deny 按 aiDenyAction 落地）
9. 配额耗尽（maxReviewsPerMinute）→ 按 exhaustedReason 走 ask（approval policy=never 时 ask→deny）
10. AI 审查（context-window → 路由 → payload → probe/script-analysis → verdict）
11. 宿主取消（signal.aborted）→ 放行 + 退配额 + 审计 source=abort

autonomy/unsupervised 只改**模式来源**（modeSource）与 reviewProfiles 选择，不改上述顺序。

---

## 4. 文档映射（旧 docs/ → 新 docs/，owner=design）

### guide/（t11 重写为 v1 口径）

| 旧页 | 新页 | 处理 |
|---|---|---|
| guide/install.md | guide/install.md | 重写：pnpm link 流程、nodeLinker 说明、装新卸旧步骤（RISK-005） |
| guide/configuration.md | guide/configuration.md | 全字段表与默认值对齐 src/config/defaults.ts（t12 复核） |
| guide/commands.md | guide/commands.md | 子命令表 |
| guide/policies.md | guide/policies.md | 三态模式 + 自治 + 无人监管 |
| guide/client-badge.md + client-settings-panel.md | **合并** guide/client.md | 徽标与设置面板是同一功能面 |
| guide/script-ledger.md | guide/script-ledger.md | 含 script-analysis 账本关系 |
| guide/troubleshooting.md | guide/troubleshooting.md | doctor 输出样例更新为 w-auto-review |
| guide/dev-hot-reload.md | guide/dev-hot-reload.md | 重写为 dist 产物热换流程（RISK-007） |
| README.md 面板大节 | **新增** guide/panel.md | 路由/安全边界/定位符/M1–M7·D1–D8·C1–C6 使用向摘要；API 契约细节留在 reference/contract.md |
| （无对应旧页） | **新增** guide/quickstart.md | 三分钟上手：旧 README 的「快速开始」小节升级为独立页 |
| （无对应旧页，内容来自 README 删除/回收大节） | **新增** guide/delete-and-recycle.md | `wjm_delete` + 回收站 + `/auto-review revoke` 的单一入口页 |
| （无对应旧页，内容来自 README 服务管理大节） | **新增** guide/service-management.md | `wjm_service` 定义文件、四个动作、会话白名单 |

### reference/（t12 对齐代码）

| 旧页 | 新页 | 处理 |
|---|---|---|
| reference/architecture.md | reference/architecture.md | 重写：领域分层 + 判定顺序（§3 为准） |
| （新） | reference/module-map.md | 本文件 |
| （新） | reference/config-contract.md | 配置字段全契约（字段/类型/默认/消费方） |
| reference/contract.md | reference/contract.md | Web API/审计格式/工具 schema 契约 |
| reference/audit-log.md | reference/audit-log.md | 审计行格式、定位符、log 命令 |
| reference/threat-model.md | reference/threat-model.md | 威胁模型（迁移+校对，无新威胁面） |
| （新） | reference/platform-compatibility.md | §7 兼容矩阵 C1–C14 展开 |
| reference/testing.md | reference/testing.md | dist 导入约定、沙箱注意（C9）、结构测试口径 |
| （新） | reference/migration-v1.md | 0.9.x→1.0.0 迁移与回滚（RB-001） |
| reference/审查流程图-v2.md | reference/review-flow.md | 更名迁移；v1 不迁 |
| 权限架构图.drawio.svg | reference/diagrams/permission-architecture.drawio.svg | 移动 |
| images/AI审查插件-三图标-…-透明背景.png | design/images/badge-icons-transparent.png（更名，ASCII 名） | 唯一迁移的图片：`guide/client.md` 用它说明三态图标的来源（`scripts/build-icons.py` 的输入）。白底版不迁移（图标已随包在 `assets/icons/`，文档只需要出处图） |
| design/context-window-example-v0.2.json | design/context-window-example-v0.2.json | **原样迁移**（`test/context-golden.test.mjs` 的 golden 夹具，不是设计稿；内容逐字节不变） |

### 其余分类

- design/：**只有 architecture-baseline.md（本基线）+ context-window-example-v0.2.json（golden 夹具，非设计稿）+ images/badge-icons-transparent.png**。旧 `webpanel-plan.md`(981)、`context-window-redesign-v0.2.md`(434)、`autonomy.md`(117)、`ast-upgrade.md`(502)、`overview.md`、`context-window-redesign.md`(v1)、`context-linear-example.json`、`improvements-1217.md`、`v0.7.*` 全部**不迁移**——它们以 `lib/**` 路径与「待落地」口径书写 v0.7–v0.9 的方案推演，迁进来会出现两份互相冲突的「当前设计」；其结论由 architecture.md / config-contract.md / contract.md / audit-log.md 承接，原文留在旧仓库 `docs/design/`（理由详见基线 §6 规则 2）。
- changelog/：README.md（规范+归档指路）+ v1.0.0.md；v0.x 全部留在旧仓库。
- verification/：t13 验收报告一份。
- **不迁移清单**（整目录/文件）：reports/、reviews/（含 tmp/ 探针脚本与日志）、verification/tmp/、verification/scripts/、verification/m1/、verification 各旧版本报告、想法.md、改进点.md、使用中发现的问题.md、design/ 的旧设计稿（上一条）。旧仓库 git 历史即归档，新 docs 只描述当前行为；`package.json.files` 用 `!docs/**/tmp` 兜住「即使误建 tmp 也不进发布包」。

---

## 5. 测试映射（t10，builder）

- 64 个文件全部迁移：61 个 `*.test.mjs` + `_fake.mjs`/`_context-golden.mjs`/`_webpanel.mjs` 三个 helper；文件名不变。
- 唯一允许的机械改动：`import '../lib/<x>.js'` → `import '../dist/<x>.js'`（路径按 §2 映射表换目录）。断言、用例名、期望值不得改（RISK-002 闸门：迁移前后 `node --test` 用例名集合对账）。
- 新增 `test/structure.test.mjs`（229 行，落盘断言集）：src 下只允许 `.ts` + 白名单 `src/webpanel/static/*.{html,css}`；**每个 `.ts` >800 行即 violation**（注释写「目标 800/硬上限 900」，代码按 800 判）；无 enum/namespace/`@ts-ignore`；`files` 数组 deepEqual；静态资源存在性；顶层文本文件无 BOM；docs 相对链接与本地图片可解析；dist 与 src 对应关系（以浏览器半产物是否存在为 skip 信号，半程 `--host-only` 产物不误判）；`dist/webpanel/page.css` 必须逐字节等于 src static 下 `page.css` + 全部 `page-*.css` 的拼接，且 `page.html` 的 css link 恰为 `['./page.css']`。
- **行数门禁只约束 `src/**.ts`**：`test/` 有 5 个 >800 行的迁移测试（pipeline 1763、webpanel-page 1472、review-ext 1215、rules 1115、webpanel-api 828），不拆分——它们是行为对账的载体，拆分会削弱 RISK-002 闸门（口径见 [testing.md](testing.md) §4）。
- 现状：**62 个 `*.test.mjs`（61 迁移 + structure）+ 3 个共享桩**；`pnpm test` → `node scripts/run-tests.mjs`（枚举文件后显式传给 `node --test --experimental-test-isolation=none`，避免 Node 24 下带引号 glob 不展开导致的「0 用例仍 exit 0」假绿），全量口径 `pnpm build && pnpm test` = **890 通过 / 0 失败 / 0 skip**（旧包 793）。详见 [testing.md](testing.md)。
