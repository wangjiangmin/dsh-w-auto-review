# 配置契约（字段 / 类型 / 默认值 / 消费方 / 联动）

> 本页是**机器可读口径**：字段名、类型、默认值、由哪个模块消费、与哪些字段联动。字段的用途与调参建议见 [../guide/configuration.md](../guide/configuration.md)。权威代码：`src/config/defaults.ts`（schemastery schema 与默认值常量同文件）+ `src/config/index.ts`（读取、校验与回退逻辑）。
>
> 三条全局规则：① 未知字段被忽略且不报错（向后兼容优先）；② 校验失败保留上一次有效配置并 `warn`；③ `sensitiveReadPatterns` 置空会**回退默认清单**并 `warn`（空值等于放弃凭据保护，不给静默生效）。

图例：**消费方** = 主要读取该字段的模块（`src/` 下路径，去掉扩展名）；**面板** = 是否可在设置面板改（`会话` = 也可作会话级覆盖）。

## 1. 顶层开关

| 字段 | 类型 | 默认 | 消费方 | 面板 | 联动 |
|---|---|---|---|---|---|
| `enabled` | boolean | `true` | `pipeline` | ✅ 会话 | `false` 时全部直通，其余判定字段不生效 |
| `mode` | `'default'`\|`'unsupervised'` | `'default'` | `pipeline`、`state/unsupervised` | ✅ 会话 | 被会话覆盖 > `modeFollowsSandbox` 推导 > 全局；决定取哪个 `reviewProfiles` 子表 |
| `modeFollowsSandbox` | boolean | `true` | `client/session-settings`（`SANDBOX_MODE_TO_PLUGIN_MODE`） | ✅ | 映射 `read-only→off`、`workspace-write→default`、`danger-full-access→unsupervised`；档位未知回落 `mode` |
| `language` | `'zh'`\|`'en'` | `'zh'` | `shared/text`、`commands`、`client` | ✅ 会话 | 影响拒绝理由/提示文案语言，不影响判定 |
| `development` | boolean | `false` | `rules/self-protect` | ✅ | `true` 放开插件自身目录的写/删自保护 |
| `updateCheck` | `'auto'`\|`'manual'` | `'auto'` | `webpanel/api`（update 端点） | ✅ | `auto` 开页即查（60 秒缓存）；`manual` 只手动查 |

## 2. 判定与失败处置

| 字段 | 类型 | 默认 | 消费方 | 面板 | 联动 |
|---|---|---|---|---|---|
| `aiDenyAction` | `'ask'`\|`'deny'` | `'deny'` | `pipeline` | ✅ | 仅决定 AI 明确 `deny` 的落地；AI 输出 `ask` 默认交人工确认；审批策略 `never` 或无人值守时 `ask` 自动转 `deny` |
| `reviewFailure` | `'deny'`\|`'ask'` | `'ask'` | `review`、`pipeline` | ✅ | 顶层旧键；被 `reviewProfiles.<mode>.reviewFailure` 覆盖 |
| `reviewRetries` | natural | `1` | `review` | ✅ | 实际最多重试 2 次（温度 0→0.3→0.6）；同上被分表覆盖 |
| `reviewProfiles.default.*` / `.unsupervised.*` | 子对象（同上两键） | `{}` | `client/session-settings`（`applyModeProfile`） | ✅ | 按最终生效 `mode` 取值；子项缺省回落顶层 |
| `maxReviewsPerMinute` | natural | `10` | `state/state`（令牌桶） | ✅ | 规则层直通不计额度；耗尽行为按 `mode` 分岔 |
| `quotaWaitMs` | number(ms) | `65000` | `pipeline` | ✅ | 仅 `unsupervised` 生效：等待令牌回填的最长时间 |
| `trustedTools` | string[] | `[]` | `rules/match` | ✅ | `*` 结尾前缀匹配；**排在敏感路径硬拒绝之后** |
| `toolRules` | map<tool, `'allow'`\|`'rules'`\|`'ai'`> | `{}` | `rules/match`、`pipeline/tool-execute` | ✅ | `allow` 仍先跑硬拒绝/授权，只跳过其余放行与 AI |
| `elevationPolicy` | `'next'`\|`'rules'`\|`'ai'` | `'rules'` | `pipeline/support`（`elevationPolicyOf`；提权票据接线无独立 integrations 文件） | ✅ | 作用于 `approval/request`（`sandbox_permissions` 提权票据） |
| `sandboxAlignment` | boolean | `true` | `pipeline/sandbox` | ✅ | `false` 时审计 `sandboxMode` 为 `null`，判定缓存不再按档位隔离 |
| `injectionGuard` | boolean | `true` | `review/prompt`（`injectionFlags`） | ✅ | 命中已知注入特征 → 降级人工确认 |
| `reviewSubagents` | boolean | `true` | `pipeline` | ✅ | `false` 时子代理调用直接放行（早于规则层） |
| `reviewWorkspaceWrites` | boolean | `false` | `rules/stages` | — | 删除与执行不受此键影响，始终审查 |
| `remoteShellAware` | boolean | `true` | `rules/remote`、`rules/index` | ✅ | `false` 回退「整条按本地判定」 |
| `unresolvedScript` | `'ask'`\|`'deny'`\|`'allow'` | `'ask'` | `pipeline` | — | 作用于 `unresolvedScripts` 非空时 |

## 3. 审查模型与提示词

| 字段 | 类型 | 默认 | 消费方 | 面板 | 联动 |
|---|---|---|---|---|---|
| `reviewer.provider` / `reviewer.model` | string | `""` | `review/route` | ✅ | 留空跟随会话模型；`/auto-review model` 是**内存级**会话覆盖，优先级更高 |
| `reviewer.maxLatencyMs` | 5000–600000 | `30000` | `review` | ✅ | 命中长脚本分析时按 `scriptAnalysis` 放宽 |
| `reviewer.probe.enabled` | boolean | `true` | `review/probe` | — | 探测在插件进程内读文件系统，不执行命令 |
| `reviewer.probe.maxRounds` / `maxPerRound` / `maxBytes` / `roundBytes` / `timeoutMs` | natural | `2` / `4` / `8192` / `24576` / `4000` | `review/probe` | — | 轮次用尽仍返回 `probe` → `deny` |
| `reviewer.probe.allowedProbeRoots` | string[] | `[]` | `review/probe` | — | 追加到「工作区 + 非敏感」默认允许根 |
| `reviewerTools` | boolean | `false` | `review/runner` | ✅ | 开启后审查模型可用 read/grep/glob 只读工具 |
| `reviewerToolRounds` | 1–10 | `3` | `review/runner` | ✅ | 另有硬限：累计 20 次 / 单次 64 KB / 总耗时 |
| `reviewerReadAllowPaths` | string[] | `[]` | `review/runner` | ✅ | 凭据类路径即使在此列表内也拒读 |
| `prompt.text` / `prompt.file` / `prompt.append` | string | `""` | `review/prompt` | — | 替换 / 从文件读 / 追加；参与 `promptHash` |
| `projectContext` | string | `""` | `review/prompt` | — | 原样追加进系统提示词，不参与 `promptHash` 之外的缓存键 |

## 4. 送审上下文与裁剪

| 字段 | 类型 | 默认 | 消费方 | 联动 |
|---|---|---|---|---|
| `contextMode` | `'dialog'`\|`'full'` | `'dialog'` | —（**已废弃**，无人读取） | 承旧遗留：v0.7.x 起 `full` 与 `dialog` 产出**一致**（`test/context-window.test.mjs` 有对等断言）。工具调用块由 `contextBudget.toolCalls` 控制，不受本键影响 |
| `contextBudget.messages` / `dialogChars` / `toolChars` / `toolCalls` / `maxChars` | natural | `10` / `16000` / `4000` / `10` / `24000` | `review/context-window` | 超预算按字段优先级收缩，落盘侧另有 `auditContextMaxChars` |
| `contextMessageMaxChars` | natural | `1200` | `review/context-window` | 单条消息裁剪 |
| `contextCodeBlockMaxLines` | natural | `20` | `review/context-window` | 代码块保留行数 |
| `argumentsBudgetBytes` | natural | `65536` | `review/payload` | 序列化预算；与 `hashBudgetBytes` 独立 |
| `scriptPreviewBytes` / `scriptPreviewCount` | natural | `16384` / `5` | `review/script-previews` | 与 `scriptAnalysis.maxBytes` 不同用途 |
| `contextIntent` / `contextIntentMaxChars` | boolean / natural | `true` / `600` | `review/payload` | 旧 `minDeclaredIntentChars` 已废弃（意图判断交给 AI） |
| `reasonMaxChars` | natural | `4000` | `audit/record` | 判定理由落盘上限 |
| `hashBudgetBytes` | natural | `32768` | `shared/hashing` | 与缓存键、`argsSha` 相关 |
| `cacheKeyMode` | `'tool-args'`\|`'tool-args-ast'` | `'tool-args-ast'` | `state/state` | `ast` 模式把 AST 事实纳入键 |
| `cacheTtlMs` / `cacheLimit` | natural | `600000` / `1024` | `state/state` | 缓存另按沙箱档位隔离 |

## 5. 规则层信任面（改动等于改审查强度，面板只读）

| 字段 | 类型 | 默认 | 消费方 | 联动 |
|---|---|---|---|---|
| `dangerousPatterns` | string[]（正则源） | `[]` | `rules/match` | 与内置清单合并；**只降噪，不是安全边界**；无面板写入口 |
| `trustedPaths` | string[] | 14 项（见 guide §5） | `rules/paths` | 命中即视同工作区内；含临时目录、回收站、`~/.dsh/{logs,backups}`、`~/.cache` |
| `trustedScripts` | string[] | `[]` | `rules/trust` | 必须与 `trustedInterpreters` 组合才放行；整条命令不得有拼接 |
| `trustedInterpreters` | string[] | `[]` | `rules/trust` | 同上 |
| `trustedHosts` | string[] | `localhost,127.0.0.1,::1,*.local,*.test` | `rules/network` | 只放 GET 类只读 |
| `trustedHostReadStrict` | boolean | `true` | `rules/network` | `false` 放宽到带请求体的请求 |
| `outsideReadAutoAllow` | boolean | `true` | `rules/sensitive` | 只影响**只读**；写/删/执行不变 |
| `allowedOutsideReadPaths` | string[] | `~/.dsh/logs`、`~/.dsh/profiles`、`~/.dsh/storages`、`~/AppData/Local/Temp` | `rules/sensitive` | 与 `sensitiveReadPatterns` 取「先敏感后放行」 |
| `sensitiveReadPatterns` | string[] | 12 项 | `rules/sensitive` | 置空回退默认并 `warn`；命中优先于所有放行例外 |
| `mnemonReadTools` | string[] | 5 个只读工具名 | `rules/payload` | 写入类 mnemon 工具不在内 |
| `mnemonResultAutoAllow` | boolean | `false` | `rules/payload`、`rules/stages` | 默认不放行写入类结果 |
| `scanMode` / `scanExtraTextTools` | `'structured'`\|`'all-text'` / string[] | `'structured'` / `[]` | `rules/payload` | `all-text` 不参与逐段短路 |

## 6. AST

| 字段 | 类型 | 默认 | 消费方 | 联动 |
|---|---|---|---|---|
| `ast.enabled` | boolean | `true` | `pipeline/tool-execute`（门控） | `false` 时完全不解析；`doctor` 与 `/auto-review ast` 会说明本层已关 |
| `ast.mode` | `'signal'`\|`'shadow'`\|`'gate'` | `'signal'`（**本包 bundle 补丁显式写 `gate`**） | `pipeline/support`（`astModeOf`）、`pipeline/tool-execute` | `gate` 额外允许只读跳过 AI；**只读项**（面板标注需重启）。`signal` 是 schema 默认值，实际安装生效的是补丁里的 `gate`——`/auto-review ast` 与 `doctor` 显示的是合并后的值 |
| `ast.denyOn` | `'deny'`\|`'warning'` | `'deny'` | `pipeline/support`（`astDenyOn`） | `warning` 让 review/warn 级也打回 |
| `ast.shadow` | boolean | `true`（**已废弃**） | `pipeline/support`（`astModeOf`） | 仅为旧配置兼容：`false` 仍被解释成 `mode: gate` |
| `ast.language` | `'auto'`\|具体语言 | `'auto'` | `shared/languages`（经 `pipeline/support` 的 `astLanguageOf`） | 按工具名选语法 |
| `ast.maxScriptBytes` | natural | `65536` | `pipeline/support`（送解前门控） | 超过不解析（`ast.skipped`）；`ast/analyze` 本身刻意忽略该键 |
| `ast.timeoutMs` | natural | `3000` | `pipeline/support` → `ast/analyze` | 超时降级为原判定（记 `ast.timeout` 信号送 AI，不静默放行） |
| `ast.idleUnloadMinutes` | natural | `120` | —（**承旧遗留**：schema 有、代码无人读） | 旧项目同样无消费者。语法 wasm 由 `ast/engine` 常驻，不做空闲释放；写与不写行为一致，保留只为配置面兼容 |
| `ast.readonlyAutoAllow` | boolean | `true` | `pipeline/tool-execute` | `gate` 模式恒启用只读直通；本键只决定 **`signal` 模式**下是否也直通（v0.7.2 D5） |
| `ast.denyRules` | string[] | `[]` | —（**承旧遗留**：schema 有、代码无人读） | 与 `idleUnloadMinutes` 同：旧项目声明过但未接线，额外规则 id 不会参与打回 |

## 7. 脚本档案与长脚本分析

| 字段 | 类型 | 默认 | 消费方 | 联动 |
|---|---|---|---|---|
| `scriptLedger.enabled` | boolean | `true` | `ledger/ledger`、`pipeline/converge` | 建档只在 `decision=allow`；`false` 时只读不写 |
| `scriptLedger.bypassReview` | boolean | `true` | `review/payload`（`ledgerBypassOf`）→ `review/runner` | 仅当命令是「纯执行该脚本」（无管道/串联/命令替换，且无未解析脚本）时跳过 AI 审查 |
| `scriptLedger.file` | string | `~/.dsh/auto-review-wjm-scripts.json` | `ledger/ledger`（路径展开在 `pipeline/support`） | 历史兼容路径 |
| `scriptLedger.maxEntries` | natural | `500` | `ledger/ledger` | LRU 淘汰 |
| `scriptAnalysis.enabled` | boolean | `true` | `review/script-analysis` | 关闭后长脚本直接按正文预览送审 |
| `scriptAnalysis.minBytes` / `maxBytes` / `maxScripts` | natural | `10240` / `262144` / `3` | `review/script-analysis` | 只对带 `sha256` 的 `referencedScripts` 生效 |
| `scriptAnalysis.ttlHours` | natural | `720` | `ledger/ledger` | 复用命中时刷新过期时间 |
| `scriptAnalysis.baseMs` / `perKbMs` / `maxMs` | natural | `30000` / `200` / `180000` | `pipeline` | 审查超时 = `baseMs + ceil(KB)×perKbMs`，封顶 `maxMs`；覆盖 `reviewer.maxLatencyMs` |
| `scriptAnalysis.provider` | string | `'spawn'` | `review/script-analysis` | 传给 `subagents.startActivation` |
| `scriptAnalysis.agentPreset` | string | `'reviewer-readonly'` | `review/script-analysis` | 预设不存在时分析失败但**不阻断**审查 |
| `scriptRefs.executeOnly` | boolean | `true` | `review/script-refs` | `false` 时登记全部脚本候选 |
| `scriptRefs.wslFallback` | `'auto'`\|`'off'` | `'auto'` | `review/script-previews` | UNC 读不到时 `wsl.exe -- cat` 兜底（见 [platform-compatibility.md](platform-compatibility.md) C12） |

## 8. 删除与回收站

| 字段 | 类型 | 默认 | 消费方 | 面板 | 联动 |
|---|---|---|---|---|---|
| `trash.enabled` | boolean | `true` | `rules/delete-only`、`rules/file-op`、`tools/delete` | ✅ | `false` 恢复 v0.6.x 行为（区外删除直通、永久删除工具放行） |
| `trash.maxBytes` | natural | `1073741824` | `recycle/*`、`tools/delete` | — | 单次删除体积上限；工具参数 `maxBytes` 可覆盖单目标 |
| `trash.maxEntries` | natural | `5000` | `recycle/*` | ✅ | 单次删除条目上限 |

## 9. 审计与状态

| 字段 | 类型 | 默认 | 消费方 | 面板 | 联动 |
|---|---|---|---|---|---|
| `logDir` | string | `~/.dsh/logs/wjm-auto-review` | `audit/log` | —（只读项，需重启） | 改动会让历史审计「看不见」 |
| `logKeepDays` | natural | `30` | `audit/log` | ✅ | `0`=不限 |
| `logMaxTotalBytes` | natural | `209715200` | `audit/log` | — | 从最旧日期目录删，今天不删；`0`=不限 |
| `logArgsMaxChars` | natural | `240` | `audit/record` | — | 打码摘要 `args` 的长度 |
| `auditArgsMaxChars` | natural | `0` | `audit/record` | ✅ | `argsRaw` 上限，`0`=不截断 |
| `auditContext` | boolean | `true` | `audit/record` | ✅ | `false` 不写 `context`（涉密环境必关） |
| `auditContextMaxChars` | natural | `65536` | `audit/record` | — | 超出按字段结构化收缩并写 `contextTruncated` |
| `auditUsage` | boolean | `true` | `audit/record` | — | provider 不回 usage 时三字段写 `null` |
| `auditBounce` | boolean | `true` | `pipeline` | — | 记录宿主取消等反弹事件（`source: abort`） |
| `stateFile` | string | `~/.dsh/auto-review-wjm.json` | `state/store` | —（只读项） | 原子写：备份 + 临时文件 + rename |

## 10. Web 面板与自主模式

| 字段 | 类型 | 默认 | 消费方 | 联动 |
|---|---|---|---|---|
| `webpanel.enabled` | boolean | `true` | `webpanel/server` | **只读项**（不挂路由需重启）；运行时开关另有 `panel-runtime.json` |
| `webpanel.routePrefix` | string | `/wjm-review` | `webpanel/server`、`client/host-api` | **只读项**；须 `/` 开头、无尾斜杠 |
| `webpanel.actionLog` | string | `~/.dsh/wjm-review-panel.jsonl` | `webpanel/store` | append-only，≤20000 行 |
| `webpanel.pageSize` / `maxLimit` / `exportMaxRows` | natural | `30` / `200` / `5000` | `webpanel/api` | `limit` 超 `maxLimit` 被夹取 |
| `webpanel.followPollMs` | ≥1000 | `5000` | `webpanel/page` | — |
| `webpanel.contextPreviewChars` | natural | `4096` | `webpanel/api` | 详情预览；`context=full` 时不受限 |
| `webpanel.summaryDays` | natural | `30` | `webpanel/api` | summary 回看天数 |
| `webpanel.trust.enabled` | boolean | `false` | `webpanel/trust` | 面板签发的信任规则是否参与判定 |
| `webpanel.tokenFile` | string | — | **无**（已废弃） | 仅为旧配置兼容保留，不读不写 |
| `autonomy.objective` | string | `""` | `state/autonomy` | 空则取最近一条用户消息 |
| `autonomy.maxGoalRounds` | natural | `40` | `state/autonomy` | 传给宿主 goal |
| `autonomy.maxTotalReviews` | natural | `2000` | `state/autonomy` | `0`=不限；超限熔断 |
| `autonomy.maxConsecutiveDenials` | natural | `3` | `state/autonomy` | 连续拒绝熔断 |
| `autonomy.maxWallClockMinutes` | natural | `120` | `state/autonomy` | `0`=不限 |
| `autonomy.scriptReasonTag` | string | `AUTO-REVIEW-REASON` | `state/unsupervised` | 大小写不敏感；脚本化处置要求写在首部 |
| `autonomy.unsupervised` | boolean | `false` | **无**（已并入 `mode`） | 保留兼容 |

## 11. 会话级覆盖（与全局契约的差异）

`src/client/session-settings.ts` 的 `HOT_KEYS` 是会话级**唯一**可覆盖集合：`enabled`、`mode`、`language`、`allowedDirsEnabled`、`allowedDirs`（≤32 条绝对路径）、`allowedServicesEnabled`、`allowedServices`（≤64 个服务 id）。

- 其余字段会话级写入返回 `400`；`READONLY_FIELDS`（`webpanel.routePrefix`、`webpanel.enabled`、`logDir`、`stateFile`、`ast.mode`）只展示并标注「需重启」。
- `RETIRED_HOT_KEYS` = `reviewFailure`、`reviewRetries`：旧数据里的值以 `staleOverride` 提示、不参与生效，`POST /api/plugin/session-reset` 时清理。
- 两个会话级专属键（不在全局 schema 里）：`allowedDirs*` 与 `allowedServices*`，分别驱动「会话目录白名单 → `sandboxPolicy.registerWritableRoot`」与「`wjm_service` 会话白名单」。
- 合并语义：`effectiveConfig(config, sessionKey)` 只覆盖热键；**无覆盖时返回原 config 同一引用**（零拷贝，便于判定「无覆盖」）。

## 12. 已废弃键

| 键 | 替代 | 处理 |
|---|---|---|
| `minDeclaredIntentChars` | 意图判断交给 AI | 忽略 |
| `ast.shadow` | `ast.mode` | 兼容：`false` 解释为 `mode: 'gate'` |
| `webpanel.tokenFile` | 面板改为回环 Host + 同源校验 | 不读不写 |
| `autonomy.unsupervised` | 顶层 `mode` | 忽略 |

以下键**不在 schema 里**，写了也不会被解析（与上面的「保留但忽略」不同，它们已从配置面移除）：

| 键 | 移除版本 | 现状与出路 |
|---|---|---|
| `whitelistHintAfter` | v0.9.20 | 白名单提示弹框整体移除：常用工具不再弹「要不要加入白名单」。`DEFAULTS` 无此键，`test/repeat-hint.test.mjs` 断言其为 `undefined`。逐工具处置走 `toolRules` / `trustedTools` |
