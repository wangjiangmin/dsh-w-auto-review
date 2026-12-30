# 架构与判定顺序

> 运行时结构、模块分层、判定流水线与各层职责。逐文件的旧→新映射见 [module-map.md](module-map.md)，设计取舍与理由见 [../design/architecture-baseline.md](../design/architecture-baseline.md)。

## 1. 两个半插件

本包是一个 DSH bundle，内含**两个运行在不同进程/环境**的半个插件：

| 半边 | 运行环境 | 入口 | 构建 |
|---|---|---|---|
| 宿主半 | Node.js（DSH 主进程） | `dist/index.js`（源码 `src/index.ts`） | `tsc` 逐文件输出 NodeNext ESM，**不打包**，保留 `dist/**` 目录结构 |
| 客户端半 | 浏览器（DSH Web） | `dist/client/client.js` | `esbuild` 单文件 **CJS 工厂**：banner/footer 套上 DSH ClientModuleRegistry 约定的 `window.__ModuleLoader__.load({ id, factory })`，`id` 取 `package.json` 的 `name`；`react`/`react-dom`/`web-tree-sitter`/`@vscode/tree-sitter-wasm` 一律外部化（运行时由宿主提供，绝不打进浏览器包）；由 `package.json` 的 `dsh.client` 声明 `platform: web` / `immediately` / `inject` |

另有一段纯前端资源 `dist/webpanel/page.js`（`esbuild` ESM）+ `page.html` + `page.css`，由宿主半的面板路由按请求现读磁盘直出（改前端刷新即生效，不需重启）。

```
DSH 主进程（Node）                     浏览器                        磁盘
  src/index.ts ──监听 tools/pre-execute   src/client/ (loader 入口) ←→ src/webpanel/server.ts
      │  判定流水线                          （同源回环 HTTP）        （挂在宿主 webServer 前缀 /wjm-review）
      ├── src/rules/**  规则层                                      ~/.dsh/logs/wjm-auto-review/**（审计）
      ├── src/ast/**    结构判定                                    ~/.dsh/auto-review-wjm*.json（状态/档案/服务）
      ├── src/review/** AI 审查                                     ~/.dsh/storages/wjm-auto-review/**（会话设置/运行时开关）
      └── src/audit/**  落盘
```

## 2. 模块分层与依赖方向

依赖**单向**，禁止反向 import（由 `test/structure.test.mjs` 断言）：

```
shared ← config ← state / audit / ledger ← rules / ast ← review ← host(index · pipeline · commands · doctor · integrations)
                        tools / recycle ← host、webpanel
                        client ↔ webpanel   （仅允许 webpanel/server import client/host-api）
```

| 领域 | 职责 | 关键不变量 |
|---|---|---|
| `src/shared/` | 路径与平台工具（`path.win32`/`posix` 选择、UNC/WSL 互转、`expandHome`）、文本裁剪、错误码 | 无状态、无副作用 |
| `src/config/` | `schema.ts`（schemastery 校验）+ `defaults.ts`（默认值） | 默认值与文档 [../guide/configuration.md](../guide/configuration.md) 一一对应 |
| `src/state/` | 会话级状态：开关、令牌桶、判定缓存（LRU + TTL，按沙箱档位隔离）、路由覆盖、审查者豁免 | 状态文件原子写（备份 + 临时文件 + rename） |
| `src/audit/` | 审计记录与日志（单写队列、按日期/会话两级切分、保留策略、品牌前缀 `[auto-review] `） | 永不抛错；写失败只 warn |
| `src/ledger/` | 脚本档案（按 `sha256(全文)` 复用结论）与长脚本分析报告存储 | 只在 `decision=allow` 时建档；`analysis` 不参与信任放行 |
| `src/rules/` | 规则层：只读白名单、危险正则、敏感路径、删除识别、逐段判定、远端感知 | 能静态定论的**必须**定论，不推给模型 |
| `src/ast/` | tree-sitter 结构判定（bash / powershell / python / js / ts，60 条规则） | 任何失败降级为原判定；wasm 空闲释放 |
| `src/review/` | 审查层：路由解析、payload 构造与裁剪、模型调用与流式组装、判定 JSON 解析、探测轮次、注入特征 | 判定失败按 `reviewFailure` 收敛，绝不静默放行 |
| `src/tools/` `src/recycle/` | `wjm_delete` / `wjm_service` / `wjm_request_dir` 三个工具与跨平台回收站 | 失败即拒绝，绝不回退永久删除 |
| `src/index.ts` `src/pipeline/` `src/commands/` `src/doctor.ts` `src/integrations/` | 入口与装配监听在根 `index.ts`；`pipeline`（判定编排）、`commands`（`/auto-review`）、顶层 `doctor`（九项自检）；`integrations`（panel 挂载 / git-update / session-settings 合并 / tool-context），自治与无人监管在 `state/autonomy.ts`、`state/unsupervised.ts`。**没有 `src/host/` 目录** | 只有根入口与 pipeline 能注册监听、命令、路由、工具 |
| `src/webpanel/` | `server`（前缀路由与安全闸门）、`api`（只读与动作端点）、`store`（动作账本）、`trust`、`titles`、`tool-calls`、`page` | 面板无执行能力；`/api/plugin/*` 恒放行 |
| `src/client/` | 徽标、会话弹层、设置模态、`host-api`（端点编排）、`session-settings`（会话级存储与合并） | 不直读磁盘，只走同源回环 HTTP |

## 3. 判定顺序（行为契约）

入口是 `tools/pre-execute` 的 **prepend** 监听（`src/pipeline/index.ts`）。顺序即语义，改动必须同步更新本表：

```
无 agent                              → 放行
审查者会话豁免                        → 放行（避免自审死循环）
run_code 外壳（无 parent）            → 放行
开关关闭                              → 放行
子代理且 reviewSubagents=false        → 放行
逐段判定 classifySegmentedShell       → `;`/换行/`&&`/`||` 的简单段逐段走同一套规则
规则层 allow → 放行；deny → 拒绝
  ├─ 删除类：只有「改写成回收站调用成功」才 allow；
  │   未改写成功（相对路径/通配/引号/../变量/复合命令/rewrite:false/越界）→ deny + 回收站命令
  │   （`trash:rewrite-failed`：不送 AI、不 ask、不回落 allow）
  └─ 回收站调用按结构化校验：只认改写产物形状或「脚本唯一执行体 + 全名参数」，
      注释/字符串/`;` 追加语句/`-a` 缩写一律不算
AST（按 ast.mode）→ deny 级可打回；review/warning 级只作信号随命令原文与 astFacts 送 AI；AST 不可用/超长时补 `ast.unavailable`、语言不支持时 `ast.skipped`，均不短路
缓存命中 → 复用 AI 判定（allow/deny/ask；deny 按 aiDenyAction 收敛，缓存键含沙箱档位，TTL 内复用）
配额耗尽 → ask（exhaustedReason；无人值守先等 quotaWaitMs）
长脚本（≥scriptAnalysis.minBytes）→ 先只读子会话分析，报告进入送审上下文，超时按大小放宽
AI 审查 → allow/deny/ask → allow 放行、ask 交人工、deny 按 aiDenyAction 收敛；失败 → 重试 reviewRetries 后按 reviewFailure 收敛
宿主取消（signal.aborted）→ 放行 + 退配额 + 审计 source=abort（不算判定）
```

`ask` 落地前还会看会话的审批策略：**策略为 `never` 时把 ask 转成 deny**，否则必然被自动拒绝。

`ask` 在无人监管模式下转三种机器可读处置（打回 / 脚本化 / 搁置），见 [../guide/policies.md](../guide/policies.md) §6。

## 4. 沙箱对齐与模式推导

- `sandboxAlignment`（默认开）：把宿主 `sandboxPolicy` 的档位纳入判定——`read-only` 下写/删除不 allow；`workspace-write` 下区外写提前 deny（会扣除 `additionalWritableRoots`）；`danger-full-access` 不改写。审计写 `sandboxMode`，被改写时 `sandbox{ original: {decision, source, reason} }` 保留原结论。**档位解析失败时绝不猜档位**（写 `null`）。判定缓存按档位隔离。
- **分层 unknown（2026-12-29）**：各层判不了时不硬选 allow/deny，而是标注未知并把已知事实交给上层。沙箱层只对**确定**的写/删除做对齐拦截；无法静态确认文件系统效果的调用（未知命令头、`eval`/控制流/无法解析的 shell、`scp`/`sftp`/`rsync` 远端搬运等）不再猜成写，也不因此 deny，而是写 `sandbox.effect:'unknown'` 观察记录（含档位与候选越界路径）随 payload 交 AI 判断。规则层 `review`/`ask:parse-uncertain` 强制送审时补 `rules.undetermined` 信号；AST 层不可用/超长补 `ast.unavailable`、语言不支持用 `ast.skipped`。
- `modeFollowsSandbox`（默认开）：会话无显式覆盖时 `mode` 由档位推导（`read-only→off`、`workspace-write→default`、`danger-full-access→unsupervised`），档位未知回落全局；来源写进 `modeSource`。
- `sandbox_permissions` 为合法档位时按**请求档位**解析策略，不用会话当前档位在审批前把放行降级成 deny；提权审批按 `elevationPolicy`（`rules`/`ai`/`next`）兜底。

## 5. 会话级配置合并

`effectiveConfig(config, sessionKey)`（`src/client/session-settings.ts`）是宿主热路径的**唯一入口**：只覆盖热键白名单（`enabled`/`mode`/`language`/`allowedDirs*`/`allowedServices*`），无覆盖时返回**原 config 同一引用**。存储每次调用现读盘、无进程内缓存，所以客户端保存后下一次审查立即生效。

## 6. 生命周期

- `apply()` 用模块级 `WeakMap` 记录每棵 ctx 树上的挂载实例；重挂载先 `dispose()` 旧实例 → 监听器、命令、路由只有一份，**不会双倍审查**。
- 配置未变时复用会话级状态（配额、缓存、路由覆盖不丢）；配置变了按新配置重建。
- 审查是宿主级 waterfall、不按会话注册，所以插件加载**之前**创建的会话同样被审查；会话级状态首次用到时惰性创建。
- `/auto-review` 命令被别的插件占用时只 `warn`，不让整个插件启动失败。
- 所有副作用（监听、路由、样式、样式表、wasm）都在 `apply()` 内注册、`dispose()` 内释放；**禁止顶层副作用**——顶层抛错等于整插件停用。

## 7. 数据与配置文件

| 路径 | 内容 | 写入方式 |
|---|---|---|
| `~/.dsh/logs/wjm-auto-review/<日期>/<会话>.jsonl` | 审计（一行一判定）+ `boot.log` | 单写队列追加 |
| `~/.dsh/auto-review-wjm.json` | 状态与配额快照 | 备份 + 临时文件 + rename |
| `~/.dsh/auto-review-wjm-scripts.json` | 脚本档案 + 长脚本分析报告 | 同上 |
| `~/.dsh/auto-review-wjm-services.json` | 后台服务定义与运行记录 | 同上 |
| `~/.dsh/wjm-review-panel.jsonl` | 面板动作账本（append-only，≤20000 行） | 追加 |
| `~/.dsh/storages/wjm-auto-review/session-settings.json` | 会话级覆盖 | 同上 |
| `~/.dsh/storages/wjm-auto-review/panel-runtime.json` | 面板运行时开关 | 同上 |
| `~/.dsh/backups/wjm-auto-review/` | 写 profile 补丁前的备份 | — |

路径里的 `wjm` 与工具名 `wjm_*`、路由 `/wjm-review`、`WJM_*` 环境变量都是**历史兼容标识**，改名等于让用户丢数据；理由与清单见 [migration-v1.md](migration-v1.md)。

## 8. 配置写入的唯一路径

设置面板的写入走「校验 → 备份 profile 补丁 → 在**同一个 `- id: w-auto-review` 块内的 `config:` 顶层键**定点替换 → 返回 `changed` 与 `backup`」。补丁块找不到时返回 `patchFound: false` 并拒绝写入——宁可报错也不猜用户意图。端点只接受白名单字段，不提供任意键写入；`dangerousPatterns` 等危险项连写入口都没有。
