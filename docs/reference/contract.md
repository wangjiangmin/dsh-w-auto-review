# 接口契约（Web API / 审计格式 / 工具 schema）

> 状态：已按 1.0.0 最终实现逐条复核（端点、错误码、审计字段、工具 schema 均以 `src/` 现状为准）。
> 判定顺序的行为契约在 [module-map.md](module-map.md) §3；配置字段在 [config-contract.md](config-contract.md)。
> 本文所有端点均在 `webpanel.routePrefix`（默认 `/wjm-review`，历史兼容标识）之下。

## 1. Web 面板端点

### 1.1 只读 API（只接受 `GET`/`HEAD`，其余 405）

| 路径 | 查询参数 | 返回 |
|---|---|---|
| `<prefix>/` | — | 单页 HTML（`page.html`，按请求现读磁盘） |
| `<prefix>/api/summary` | `?days=`（默认 `webpanel.summaryDays`） | 统计卡 + 日期/会话列表（只列有数据的日期） |
| `<prefix>/api/entries` | `?date=`、`?sid=`、`?q=`、`?decision=`、`?offset=`、`?limit=`（默认 `webpanel.pageSize`，上限 `webpanel.maxLimit`） | 审计行列表（含现算摘要） |
| `<prefix>/api/entry` | `?date=<YYYY-MM-DD>&sid=<会话>&i=<行序>`；`?context=full` | 单条详情（v0.9.40 起默认直接给完整上下文） |
| `<prefix>/api/ledger` | `?limit=` | 脚本档案条目 |
| `<prefix>/api/export` | `?format=csv`（RFC4180）或 `json` | 导出（上限 `webpanel.exportMaxRows`） |
| `<prefix>/api/plugin/tools` | — | 工具清单（全局 `tools.getAll()` + 各在线 agent 作用域合并），供「工具规则」编辑 |
| `<prefix>/api/plugin/state` | — | 本会话徽标状态（`state`、`prefix`、`sessionSettings`、`services`） |
| `<prefix>/api/plugin/icon/<state>` | `off\|default\|unsupervised` | 徽标 PNG（`assets/icons/wjm-<state>.png`） |
| `<prefix>/api/plugin/update` | GET 查询 / POST 触发 | 更新检查与执行（60 秒缓存；`update:'git'` 副本不伪造 registry 版本） |
| `<prefix>/api/plugin/webpanel` | — | 面板运行时开关状态（`runtimeEnabled` + 配置总开关 `configEnabled`；配置 `webpanel.enabled=false` 时给出「需重启才出现地址」的说明文案） |
| `<prefix>/api/plugin/services` | `?sessionId=`（可空） | 后台服务快照：`definitions`（定义清单）+ `records`（运行记录，只暴露 publicRecord 字段，不回传命令原文） |

### 1.2 写端点（`POST`，`Content-Type: application/json`，请求体 ≤ 64 KB）

| 路径 | body | 用途 |
|---|---|---|
| `<prefix>/api/action` | `{action, ...}`，`action ∈ approve / revoke / trust / trust-clear / mark / mark-clear` | 面板动作，写追加式账本 `webpanel.actionLog`（默认 `~/.dsh/wjm-review-panel.jsonl`） |
| `<prefix>/api/plugin/global` | `{"patch": {"<SPEC 白名单键>": 值, …}}` | 写 profile 补丁的全局配置（点号键如 `reviewProfiles.default.reviewFailure`） |
| `<prefix>/api/plugin/session-settings` | 会话级热键子集 | 写会话覆盖（`/api/plugin/session-reset` 为同通道清除语义） |
| `<prefix>/api/plugin/webpanel` | `{"enabled": true\|false}` | 运行时开/停面板（写 `~/.dsh/storages/wjm-auto-review/panel-runtime.json`）；配置总开关为 `false` 时返回 409 `killed_by_config`，运行时不得越过配置 |
| `<prefix>/api/plugin/services` | `{"action":"save-definitions","definitions":[…]}` / `{"action":"start","service":"<id>","sessionId"?}` / `{"action":"stop","uid":"<记录>","sessionId"?}` | 保存服务定义（仅全局）、启动、停止。带 `sessionId` 的 start/stop 要过会话服务白名单 `allowedServices`；全局请求不过白名单 |

`trust`/`trust-clear` 的匹配键是 64 位完整参数哈希 `argsShaFull`；`mark-*` 的键是定位符 `<日期>/<sid>#<i>`。规则层 `deny` **永不被 trust 覆盖**；`webpanel.trust.enabled` 默认 `false`。

### 1.3 安全边界与错误码

- 回环 `Host`（`localhost` / `127.0.0.0/8` / `::1`）免登录直达；非回环请求必须经 DSH 路由鉴权并已登录（路由 `auth` 按 Host 动态选 `anonymous`/`required`），无 DSH 已认证 `Peer` 时 403。
- `POST /api/action` 额外要求同源 `Origin`（有 Origin 时须与 Host 同源）。
- 响应头：`no-store`、`no-referrer`、`X-Frame-Options: DENY`、严格 CSP；页面 JS/CSS 零外链。
- 面板关闭（`webpanel.enabled=false` 或 `/auto-review panel off`）时页面与业务 API 返回 503，`/api/plugin/*` 设置通道仍可用。

| 码 | 含义 |
|---|---|
| 400 | 参数/提取失败（含 `need_path`）、非法配置键（附 `key` 与 `allowed`） |
| 401 | DSH 未登录（非回环请求经 DSH 路由鉴权） |
| 403 | 未认证的非回环 Host / 跨源 POST |
| 404 | 资源不存在 |
| 405 | 方法不允许（只读端点只接受 GET/HEAD） |
| 409 | 冲突（重复建档 / 撤销 / 信任；更新目标过期） |
| 415 | Content-Type 非 JSON |
| 500 | 内部错误 |

## 2. 审计日志格式

落盘：`<logDir>/<YYYY-MM-DD>/<session_id>.jsonl`（默认 `~/.dsh/logs/wjm-auto-review`），一行一 JSON，追加写 + 单写队列；旧版 `<date>.jsonl` 兼容读取。**定位符** `<YYYY-MM-DD>/<sid>#<i>`，`i` 是该会话文件内解析成功的行序（0 基）。会话名清洗：`[A-Za-z0-9._-]{1,60}` 直接用，否则 `_h<sha256 前 16 位>`；无 sid → `_unknown`。

字段名是外部消费面（面板、`scripts/audit`、用户脚本），**1.0.0 全部保持不变**：

| 组 | 字段 |
|---|---|
| 基本 | `ts` `sid` `scope`(main/subagent) `tool` `decision`(allow/deny/ask) `source`(ai/cache/rules/exhausted/review-failure/sandbox) `ms` `mode` `modeSource`(session/sandbox/global) `sandboxMode` |
| 参数 | `args`（脱敏摘要，≤`logArgsMaxChars`）、`argsRaw`（原始参数，≤`auditArgsMaxChars`，默认不截断）、`argsSha`（16 位）/`argsShaFull`（64 位） |
| 判定 | `reason`（≤`reasonMaxChars`）、`rule`/`ruleId`（`whitelist:read`、`whitelist:segmented-shell`、`blacklist:builtin#N`、`blacklist:user`、`blacklist:sensitive-path`、`ask:remote-destructive` …）、`fromCache`、`retried`、`attemptErrors` |
| 上下文 | `context`（完整送审 payload，≤`auditContextMaxChars`，`auditContext:false` 时不写）、`contextTruncated`、`promptHash`、`usage`、`outside`（≤8 条） |
| 沙箱 | `sandboxMode`、`sandbox{mode,effect:'write'\|'delete'\|'unknown',wouldReject?,outside?,note?}`、`sandbox.original`（沙箱覆写时保留原结论，v0.9.43）；`effect:'unknown'` 是观察记录，无 `wouldReject`，表示沙箱层无法静态判定、不据此拦截，信息随送审 payload 交 AI |
| 脚本核验（v0.9.43） | `scripts[{path,sha256,size,reasonFlags}]`、`trustedScripts`、`unresolvedScripts`、`scriptRefs[{path,kind:file\|missing\|glob\|dir\|inline}]`、`analysis`（scriptAnalysis 复用/失败） |
| AST | `ast.facts`（打回时）、`astShadow`（shadow 模式）、`facts.calls`/`facts.modules` |
| 审查员工具（仅用过时写） | `reviewerReads[{path,bytes}]`、`reviewerToolRounds`、`reviewerToolLimitHit` |
| 探测 | `probes`（op 序列）、`probeFailures`、`probeBudgetExhausted` |
| 自主模式 | `mode:'autonomy'`、`goalId`、`round`、`autonomyEvent`(start/halt/stop/digest)、deny 的 `guidance` |
| 审批 | `type:'approval'` 行：`callId`/工具/结论/理由 |
| 品牌 | 面板解析依赖前缀 `[auto-review] `（`BRAND`） |

清理：`logKeepDays`（含今天保留 N 天）与 `logMaxTotalBytes`（从最旧目录删，今天永不删）；只删严格日期命名的目录/旧单文件。

## 3. 模型可调用工具（名称与描述为历史兼容标识，保持中文原文）

### 3.1 `wjm_delete` —— 删除到回收站（插件工具，可恢复）

参数：`paths`（string[]，多路径：同批去重、父目录覆盖子项只提交一次）。行为口径（v0.9.36 强制口径）：Windows / Linux / macOS 三平台；工作区与目录白名单内**每次删除都必须用本工具**；禁止 shell 删除命令与永久删除工具；根目录、家目录本身、工作区/白名单根目录拒绝；超过 `trash.maxBytes` / `trash.maxEntries` 拒绝；失败拒绝且**绝不回退永久删除**。工作区外路径带越界目标送 AI 审查，批准后执行时一次性消费审批票据。本工具在规则层直通（不耗审查配额、不被自身拦截）。

### 3.2 `wjm_service` —— 后台服务管理（按全局定义与会话白名单）

参数：`action`（`list`/`start`/`stop`/`status`）+ `id`（服务 id）等。定义来自 `~/.dsh/auto-review-wjm-services.json`；会话按 `allowedServicesEnabled`/`allowedServices` 白名单授权；每次启动记录 `uid`、pid、会话、状态与日志。

### 3.3 `wjm_request_dir` —— 目录授权申请（用户确认后加入本会话白名单）

参数：`path`（要授权的绝对路径）+ 说明。必须经用户问答卡片明确允许后才写入会话覆盖（启用 `allowedDirsEnabled` 并追加目录，上限 32 条）并同步 DSH 沙箱可写根；拒绝/取消不落盘；工作区内目录、已生效目录、插件关闭、无会话/子代理、满 32 条上限直接返回不询问。

### 3.4 模型输出协议（审查模型侧，非宿主工具）

审查模型只输出严格 JSON：`{"decision":"allow|deny|ask|probe|tool","reason":"…"}`；`allow` 放行、`deny` 明确拒绝、`ask` 表示模型无法确认安全而交人工、`probe` 必须带 `probes[]`（只读：read/list/stat/grep），`tool`（`reviewerTools` 开启时）带 `calls[]`（read/grep/glob）。轮次用尽仍在 `probe` → `deny`。审查错误码（`ReviewError.code`）：`timeout` / `request-failed` / `empty-response` / `bad-output` / `aborted` / `stream-failed`；前三类参与重试（`reviewRetries` ≤ 2，`empty-response` 重试时 temperature 递增 `0 → 0.3 → 0.6`）。

## 4. 环境变量通道（测试与多实例，名称保留）

| 变量 | 作用 |
|---|---|
| `WJM_RUNTIME_FILE` | 运行时文件覆盖 |
| `WJM_PANEL_RUNTIME_FILE` | 面板运行时状态（挂载开关）覆盖 |
| `WJM_REVIEW_SESSION_SETTINGS_FILE` | 会话级设置文件覆盖（默认 `~/.dsh/storages/wjm-auto-review/session-settings.json`） |
| `WJM_REVIEW_SESSION_SETTINGS_MODULE` | 注入自定义会话设置模块（测试用） |
| `WJM_PROFILE_PATCH` | profile 补丁路径覆盖（写全局配置的目标文件） |
| `WJM_REVIEW_BACKUP_DIR` | 全局配置写补丁的备份目录覆盖（默认 `~/.dsh/backups/wjm-auto-review/`） |
| `WJM_RECYCLE_PAYLOAD_FILE` | 回收站调用载荷文件（Windows 内联 PowerShell 传参） |
| `window.__WJM_REVIEW_PREFIX__` / `localStorage['wjm-review.prefix']` | 页面路由前缀注入（浏览器侧） |
