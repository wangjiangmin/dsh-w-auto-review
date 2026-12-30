# 配置

> 全部配置字段的作用与默认值。默认值与 `src/config/defaults.ts` 一致（1.0.0 与 v0.9.44 一字未改）；字段/类型/消费方的机器可读口径见 [../reference/config-contract.md](../reference/config-contract.md)。
> 写在 profile 补丁 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `- id: w-auto-review` 块 `config:` 段下；改动需重载插件生效（「面板可改」列标 ✅ 的字段可以在设置面板里热改）。

## 1. 总开关与模式

| 字段 | 类型 | 默认 | 说明 | 面板 |
|---|---|---|---|---|
| `enabled` | bool | `true` | 全局总开关。`false` = 完全不介入，所有调用直通 | ✅ |
| `mode` | `default`\|`unsupervised` | `default` | 审查模式，见 [policies.md](policies.md) | ✅ |
| `language` | `zh`\|`en` | `zh` | 面向用户的文案语言 | ✅ |
| `modeFollowsSandbox` | bool | `true` | 会话无显式覆盖时由沙箱档位推导 `mode`：`read-only→off`、`workspace-write→default`、`danger-full-access→unsupervised`；档位未知回落全局 | ✅ |
| `development` | bool | `false` | 开发模式：放开自保护（允许会话改插件自己的目录），仅开发期开 | ✅ |
| `updateCheck` | `auto`\|`manual` | `auto` | 插件详情页是否开页即查更新（60 秒缓存） | ✅ |

## 2. 判定与失败处置

| 字段 | 类型 | 默认 | 说明 | 面板 |
|---|---|---|---|---|
| `aiDenyAction` | `ask`\|`deny` | `deny` | 审查模型明确判 `deny` 时：`deny`=直接拒绝（默认），`ask`=弹审批。模型无法确认时会输出 `ask`，默认直接交人工确认；审批策略为 `never` 或无人值守时 `ask` 自动转 `deny` | ✅ |
| `reviewFailure` | `deny`\|`ask` | `ask` | 审查过程本身失败（超时/路由不可用/输出不合法）时怎么落地（顶层旧键，被 `reviewProfiles` 覆盖） | ✅ |
| `reviewRetries` | 自然数 | `1` | 可恢复失败的自动重试次数（上限 2 次实际重试） | ✅ |
| `reviewProfiles.default.*` / `.unsupervised.*` | 子对象 | 空 | **按模式分表**的 `reviewFailure` / `reviewRetries`；按最终生效的 mode 取值，子项缺省回落顶层旧键 | ✅ |
| `maxReviewsPerMinute` | 自然数 | `10` | 每会话每分钟送审上限（令牌桶） | ✅ |
| `quotaWaitMs` | 毫秒 | `65000` | 无人值守配额耗尽时先等多久让令牌回填，等不到才打回 | ✅ |
| `trustedTools` | string[] | `[]` | 工具白名单：命中即放行、不耗配额（`*` 结尾前缀匹配）；仍排在敏感路径硬拒绝之后 | ✅ |
| `toolRules` | map | `{}` | 逐工具处置：`allow`（仍先跑规则层硬拒绝）/`rules`/`ai` | ✅ |
| `elevationPolicy` | `next`\|`rules`\|`ai` | `rules` | DSH 提权审批（`sandbox_permissions`）的兜底方式：规则层放行即答复 / 审查放行即答复 / 交回 DSH | ✅ |
| `sandboxAlignment` | bool | `true` | 权限对齐：把宿主沙箱档位纳入判定（`read-only` 下写不 allow、`workspace-write` 区外写提前 deny） | ✅ |
| `injectionGuard` | bool | `true` | 提示词注入特征识别，命中降级为人工确认 | ✅ |
| `reviewSubagents` | bool | `true` | 子代理的调用是否也审查 | ✅ |
| `reviewWorkspaceWrites` | bool | `false` | 工作区内的写/编辑是否仍送 AI（默认免审；删除与执行始终审查） | — |
| `remoteShellAware` | bool | `true` | `ssh`/`scp`/`rsync` 主机之后的载荷按远端判定，见 [policies.md](policies.md) | ✅ |
| `unresolvedScript` | `ask`\|`deny`\|`allow` | `ask` | 命令行引用的脚本正文读不到时怎么落地 | — |

## 3. 审查模型与提示词

| 字段 | 类型 | 默认 | 说明 | 面板 |
|---|---|---|---|---|
| `reviewer.provider` / `reviewer.model` | string | `""` | 固定审查路由；留空 = 跟随会话模型 | ✅ |
| `reviewer.maxLatencyMs` | 5000–600000 | `30000` | 单次审查超时 | ✅ |
| `reviewer.probe.enabled` | bool | `true` | 允许审查模型要一次只读探测（read/list/stat/grep，插件进程内读文件，不执行命令） | — |
| `reviewer.probe.maxRounds` | 自然数 | `2` | 探测轮次上限；用尽仍在 `probe` → deny | — |
| `reviewer.probe.maxPerRound` | 自然数 | `4` | 每轮最多几个探测 | — |
| `reviewer.probe.maxBytes` / `roundBytes` | 字节 | `8192` / `24576` | 单个探测 / 单轮累计输出上限 | — |
| `reviewer.probe.timeoutMs` | 毫秒 | `4000` | 单个探测超时 | — |
| `reviewer.probe.allowedProbeRoots` | string[] | `[]` | 额外允许探测的目录根 | — |
| `reviewerTools` | bool | `false` | 审查模型可用 read/grep/glob 只读工具读脚本正文再判 | ✅ |
| `reviewerToolRounds` | 1–10 | `3` | 审查员工具轮次（另有累计 20 次 / 单次 64 KB / 总耗时硬限） | ✅ |
| `reviewerReadAllowPaths` | string[] | `[]` | 审查员额外可读目录（凭据类路径仍拒读） | ✅ |
| `prompt.text` / `prompt.file` / `prompt.append` | string | `""` | 系统提示词替换 / 从文件读 / 追加团队约定 | — |
| `projectContext` | string | `""` | 项目背景说明，随送审上下文下发 | — |

## 4. 送审上下文与裁剪

| 字段 | 默认 | 说明 |
|---|---|---|
| `contextMode` | `dialog` | **已废弃**：v0.7.x 起 `full` 与 `dialog` 产出一致，本键无人读取。要控制工具调用块请用 `contextBudget.toolCalls` |
| `contextBudget.messages` / `dialogChars` / `toolChars` / `toolCalls` / `maxChars` | `10` / `16000` / `4000` / `10` / `24000` | 上下文窗口预算（轮数、对话字符、工具字符、本轮工具调用条数、总字符） |
| `contextMessageMaxChars` | `1200` | 单条消息裁剪上限 |
| `contextCodeBlockMaxLines` | `20` | 消息内代码块保留行数 |
| `argumentsBudgetBytes` | `65536` | 工具参数序列化预算 |
| `scriptPreviewBytes` / `scriptPreviewCount` | `16384` / `5` | 脚本正文预览大小 / 条数 |
| `contextIntent` / `contextIntentMaxChars` | `true` / `600` | 是否提取「AI 声明的意图」段及其长度上限 |
| `reasonMaxChars` | `4000` | 判定理由落盘上限 |
| `hashBudgetBytes` | `32768` | 计算参数哈希前的序列化上限 |
| `cacheKeyMode` | `tool-args-ast` | 判定缓存键的构成方式 |
| `cacheTtlMs` / `cacheLimit` | `600000` / `1024` | 判定缓存 TTL 与 LRU 上限 |

## 5. 规则层的信任面（改动等于改审查强度，设置面板只读）

| 字段 | 默认 | 说明 |
|---|---|---|
| `dangerousPatterns` | `[]` | 追加危险正则（启发式降噪，**不是安全边界**） |
| `trustedPaths` | 见下 | 视同工作区内的可信目录：`%TEMP%`、`%TMP%`、`%LOCALAPPDATA%\Temp`、`C:\$Recycle.Bin`、`~/.dsh/logs`、`~/.dsh/backups`、`~/.dsh/auto-review-wjm.json`、`/tmp`、`/var/tmp`、`/dev/null`、`~/.local/share/Trash`、`~/.Trash`、`~/.cache` |
| `trustedScripts` | `[]` | 可信脚本声明（配合 `trustedInterpreters` 放行） |
| `trustedInterpreters` | `[]` | 可信解释器 |
| `trustedHosts` | `localhost,127.0.0.1,::1,*.local,*.test` | 信任主机（只放行 GET 类只读 HTTP） |
| `trustedHostReadStrict` | `true` | 信任主机只读的严格模式（拒绝带请求体/上传） |
| `outsideReadAutoAllow` | `true` | 越界**只读**自动放行（写/删/执行仍走原判定） |
| `allowedOutsideReadPaths` | `~/.dsh/logs`、`~/.dsh/profiles`、`~/.dsh/storages`、`~/AppData/Local/Temp` | 越界只读自动放行的目录 |
| `sensitiveReadPatterns` | `.ssh` `.aws` `.gnupg` `id_rsa` `id_ed25519` `*.pem` `*.key` `.env` `.dsh/secrets` `credentials` `.npmrc` `.netrc` | 命中即不得自动放行；置空会回退默认并 warn |
| `mnemonReadTools` | 5 个只读 mnemon 工具 | 可直接直通的 mnemon 只读工具（写入类不在内） |
| `mnemonResultAutoAllow` | `false` | mnemon 写入类结果是否自动放行（默认不） |
| `scanMode` / `scanExtraTextTools` | `structured` / `[]` | 参数扫描方式 / 额外当文本扫描的工具 |

## 6. AST 结构判定

| 字段 | 默认 | 说明 |
|---|---|---|
| `ast.enabled` | `true` | 是否做结构判定（bash / PowerShell / Python / JS / TS，共 60 条规则） |
| `ast.mode` | `signal`（**本包安装后实际是 `gate`**） | `signal`=deny 级打回、其余作信号；`shadow`=只落 `astShadow` 不打回；`gate`=额外允许只读命令跳过 AI。`signal` 是 schema 默认值；随包发布的 bundle 补丁显式写 `mode: gate`（离线回放 1927 行审计、AST 误放行 0 例的依据），所以装完就是 `gate`。`/auto-review ast` 显示的是合并后的生效值 |
| `ast.denyOn` | `deny` | `deny`=只有 deny 级打回；`warning`=deny 与 review 级都打回 |
| `ast.shadow` | `true` | 已废弃，`false` 仍被解释成 `gate`（兼容旧配置） |
| `ast.language` | `auto` | 按工具名选语法 |
| `ast.maxScriptBytes` | `65536` | 超过此大小不解析 |
| `ast.timeoutMs` | `3000` | 解析超时 |
| `ast.idleUnloadMinutes` | `120` | **承旧遗留**：schema 里有这个键但代码无人读取（旧项目同样如此），语法 wasm 不做空闲释放 |
| `ast.readonlyAutoAllow` | `true` | **`signal` 模式**下只读证据也可直通（v0.7.2 D5）；`gate` 模式恒直通，不受本键影响 |
| `ast.denyRules` | `[]` | **承旧遗留**：schema 里有但代码无人读取，写了不会追加打回规则 |
| `ast.denyRules` | `[]` | 指定额外参与打回的规则 id |

## 7. 脚本档案与长脚本分析

| 字段 | 默认 | 说明 |
|---|---|---|
| `scriptLedger.enabled` | `true` | 按内容哈希复用脚本审阅结论，见 [script-ledger.md](script-ledger.md) |
| `scriptLedger.bypassReview` | `true` | 命中已批准结论时跳过 AI 审查 |
| `scriptLedger.file` | `~/.dsh/auto-review-wjm-scripts.json` | 档案文件（历史兼容路径） |
| `scriptLedger.maxEntries` | `500` | 条目上限 |
| `scriptAnalysis.enabled` | `true` | ≥`minBytes` 的长脚本执行前派只读子会话做快速分析 |
| `scriptAnalysis.minBytes` | `10240` | 触发大小（10 KB） |
| `scriptAnalysis.maxBytes` | `262144` | 送分析的正文上限 |
| `scriptAnalysis.maxScripts` | `3` | 单次审查最多同时分析几个脚本 |
| `scriptAnalysis.ttlHours` | `720` | 报告保留小时数（30 天）；复用命中时刷新 |
| `scriptAnalysis.baseMs` / `perKbMs` / `maxMs` | `30000` / `200` / `180000` | 审查超时放宽：`baseMs + ceil(KB)×perKbMs`，封顶 `maxMs` |
| `scriptAnalysis.provider` | `spawn` | 分析子会话的 subagent provider |
| `scriptAnalysis.agentPreset` | `reviewer-readonly` | 只读预设名 |
| `scriptRefs.executeOnly` | `true` | 只登记可执行脚本引用 |
| `scriptRefs.wslFallback` | `auto` | WSL 脚本经 UNC 读不到时用 `wsl.exe -- cat` 兜底 |

## 8. 删除与回收站

| 字段 | 默认 | 说明 | 面板 |
|---|---|---|---|
| `trash.enabled` | `true` | 开启时工作区/白名单内的 shell 删除命令与永久删除工具一律拒绝并引导 `wjm_delete`；关闭恢复旧的放行行为 | ✅ |
| `trash.maxBytes` | `1073741824` | 单次删除体积上限（1 GiB） | — |
| `trash.maxEntries` | `5000` | 单次删除条目上限 | ✅ |

详见 [delete-and-recycle.md](delete-and-recycle.md)。

## 9. 审计日志

| 字段 | 默认 | 说明 | 面板 |
|---|---|---|---|
| `logDir` | `~/.dsh/logs/wjm-auto-review` | 日志目录（历史兼容路径） | — |
| `logKeepDays` | `30` | 保留天数（0=不限） | ✅ |
| `logMaxTotalBytes` | `209715200` | 总量上限（200 MiB），从最旧日期目录删，今天不删 | — |
| `logArgsMaxChars` | `240` | 打码摘要长度上限 | — |
| `auditArgsMaxChars` | `0` | `argsRaw` 上限（0=不截断） | ✅ |
| `auditContext` | `true` | **是否把送给审查模型的 payload 落盘**（含近期对话、命令/脚本原文）。涉密环境设 `false` | ✅ |
| `auditContextMaxChars` | `65536` | 上下文落盘上限，超出按字段结构化收缩并标 `contextTruncated` | — |
| `auditUsage` | `true` | 记录审查模型 token 用量 | — |
| `auditBounce` | `true` | 记录宿主取消等反弹事件 | — |
| `stateFile` | `~/.dsh/auto-review-wjm.json` | 状态文件（开关、配额快照） | — |

## 10. Web 面板与自主模式

| 字段 | 默认 | 说明 |
|---|---|---|
| `webpanel.enabled` | `true` | 面板 kill switch；运行时用 `/auto-review panel on\|off` |
| `webpanel.routePrefix` | `/wjm-review` | 路由前缀（历史兼容标识）；`/` 开头无尾斜杠 |
| `webpanel.actionLog` | `~/.dsh/wjm-review-panel.jsonl` | 动作账本（append-only） |
| `webpanel.pageSize` / `maxLimit` / `exportMaxRows` | `30` / `200` / `5000` | 页长 / limit 上限 / 导出上限 |
| `webpanel.followPollMs` | `5000` | 「跟随最新」轮询间隔（≥1000） |
| `webpanel.contextPreviewChars` | `4096` | 详情 context 预览长度 |
| `webpanel.summaryDays` | `30` | summary 回看天数 |
| `webpanel.trust.enabled` | `false` | 面板签发的信任规则是否生效 |
| `webpanel.tokenFile` | 已废弃 | 仅为旧配置兼容保留，不读不写 |
| `autonomy.objective` | `""` | 自主模式默认目标；空则取最近一条用户消息 |
| `autonomy.maxGoalRounds` | `40` | 传给宿主 goal 的轮数上限 |
| `autonomy.maxTotalReviews` | `2000` | 自主期间审查总次数上限（0=不限），超限熔断 |
| `autonomy.maxConsecutiveDenials` | `3` | 连续拒绝熔断阈值 |
| `autonomy.maxWallClockMinutes` | `120` | 墙钟上限（0=不限） |
| `autonomy.scriptReasonTag` | `AUTO-REVIEW-REASON` | 必要越界脚本首部的理由标记 |
| `autonomy.unsupervised` | `false` | 已并入顶层 `mode`，保留兼容 |

## 11. 已废弃但可安全保留的键

`minDeclaredIntentChars`（意图判断已交给 AI）、`ast.shadow`（改用 `ast.mode`）、`webpanel.tokenFile`（面板不再做 token 鉴权）、`autonomy.unsupervised`（改用 `mode`）。旧配置里留着无害，宿主不会报错。

另有一类**「在 schema 里但代码无人读取」**的键，写了也不会生效，与上面「有 schema、语义已转移」不同：`contextMode`、`ast.idleUnloadMinutes`、`ast.denyRules`。它们从旧项目原样带过来，为了配置面兼容（`Config()` 校验不报未知字段）而保留，逐条现状见 [../reference/config-contract.md](../reference/config-contract.md)。

`whitelistHintAfter` 不属于以上任何一类——该功能自 v0.9.20 起整体移除，配置 schema 与默认值里都没有它（`src/config/defaults.ts` 无此键，`test/repeat-hint.test.mjs` 断言其为 `undefined`）。常用工具不再弹「要不要加入白名单」；逐工具处置请在设置面板「工具规则」分组（`toolRules`）或 `trustedTools` 里显式配置。
