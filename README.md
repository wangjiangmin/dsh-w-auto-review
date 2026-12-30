# dsh-w-auto-review

DeepSeek Harness（DSH）插件：在每次**有副作用**的工具调用真正执行前，先过一层审查（规则层 + 可选 tree-sitter 结构判定 + 审查模型），按判定结果**放行 / 拒绝 / 弹审批**；无人监管模式下把 `ask` 转成「打回改写 / 脚本化 / 搁置」，让会话继续自主工作。

本项目是 `dsh-wjm-auto-review`（v0.2–v0.9.44，JavaScript）的 **TypeScript 重构版**。功能与 v0.9.44 等价；判定行为、配置字段、审计格式、Web 面板 API、数据文件位置与 Windows / Linux / WSL2 兼容逻辑全部保持。

> 定位是**策略级审查**，不是操作系统级沙箱。边界见 [docs/reference/threat-model.md](docs/reference/threat-model.md)。

> 关于 `wjm` 前缀：它是旧项目名 `dsh-wjm-auto-review` 的缩写，作为**历史兼容标识**永久保留——模型工具名 `wjm_delete` / `wjm_service` / `wjm_request_dir`、Web 路由 `/wjm-review`、`~/.dsh` 下的数据文件名、`WJM_*` 环境变量都不改名（理由见 [docs/changelog/v1.0.0.md](docs/changelog/v1.0.0.md)）。

## 当前版本

**1.0.0**（TypeScript 重构发布；重构说明与兼容边界见 [docs/changelog/v1.0.0.md](docs/changelog/v1.0.0.md)，迁移与回滚见 [docs/reference/migration-v1.md](docs/reference/migration-v1.md)）。

## 能力概览

| 能力 | 说明 |
|---|---|
| 只读与常规操作直通 | 只读工具 / 只读 shell / 工作区内写入 / 受控文件操作 / 对外连通性探测直接放行，不白付模型调用 |
| 规则层兜底 | 危险正则、个人敏感目录（凭据/密钥/浏览器数据）一律拒绝；`~/.ssh/config`、`known_hosts` 只读放行 |
| 逐段判定 | 顶层 `;`、换行、`&&`、`\|\|` 拼接的 shell 命令按段判定：全部通过才放行；任一段拒绝指出段号与替代写法 |
| 远端命令感知 | `ssh`/`scp`/`rsync` 主机之后的载荷按远端判定：远端只读诊断放行，远端不可恢复动作默认模式弹授权、无人值守搁置 |
| 删除只走回收站 | 工作区/白名单内的 shell 删除命令与永久删除工具一律拒绝并引导调用内置 `wjm_delete`（Windows Shell API / XDG / `~/.Trash`，失败拒绝、绝不回退永久删除）；工作区外删除送 AI 审查 |
| 目录授权申请 `wjm_request_dir` | 模型申请把工作区外目录加入本会话白名单，须用户问答卡片明确允许；同步 DSH 沙箱可写根 |
| 后台服务管理 `wjm_service` | 全局定义后台服务，会话白名单授权，模型 list/start/stop/status，带 uid/pid/日志审计 |
| AST L1 | bash / PowerShell / Python / JS / TS 结构判定（tree-sitter wasm，共 60 条规则）：deny 级打回并给出可复核说明，其余作为信号随原文送 AI |
| AI 审查 | 完整上下文（参数、工作区、越界路径、最近对话、AST 事实）；输出 `allow`/`deny`/`ask`（拿不准交人工确认）；失败即拒或交人工（按 `reviewFailure`/`reviewProfiles`）；审查员可选 read/grep/glob 只读工具（`reviewerTools`，默认关） |
| 脚本档案 | 按内容哈希复用脚本审阅结论（`scriptLedger`）；≥10 KB 长脚本先派只读子会话做只读分析（`scriptAnalysis`），报告复用并续期 |
| 两种模式 | `default`：减少人工审核量；`unsupervised`：全程不弹审批，`ask` 转打回/脚本化/搁置；模式可由沙箱档位推导（`modeFollowsSandbox`） |
| 权限对齐 | 宿主 `sandboxMode` 纳入判定与审计；DSH 提权审批可按 `elevationPolicy` 由规则或审查模型兜底 |
| 会话徽标与设置 | 会话顶部三态徽标（关闭/默认/无人值守）+ 会话级覆盖 + 目录白名单；左侧栏「自动审核」全局设置面板（写 profile 补丁，自动备份） |
| 人工审查面板 | 回环 `/wjm-review/`：统计 / 筛选 / 详情 / CSV 导出 / 跟随最新 / 定位符工作流；动作 approve / revoke / trust / mark 写动作账本 |
| 审计日志 | `~/.dsh/logs/wjm-auto-review/<日期>/<会话>.jsonl`，记录完整送审上下文与脚本核验结论，按时间与体积自动清理 |
| 平台兼容 | Windows / Linux / WSL2：UNC `\\wsl.localhost`、MSYS 盘符、三平台回收站、CRLF、大小写差异全部有对应用例 |

## 安装与启用

前提：Node ≥ 22；包内发布的是构建产物 `dist/`，源码 `src/` 不随包发布。

**方式 A：插件管理器（推荐）**

设置 → 插件 → 本地目录 / 输入路径 → 填本项目 checkout 的绝对路径（或 git 地址）→ 安装后重启 DSH。已在装状态下管理器返回 `already-installed`，**升级前先卸载再安装**。

**方式 B：手工链接（边改边调试）**

```bash
pnpm install          # pnpm-workspace.yaml 已固定 nodeLinker: hoisted（Windows 符号链接权限）
pnpm build            # tsc 逐文件 → dist/；esbuild → dist/client/client.js、dist/webpanel/page.js
node install.mjs          # dry-run：只打印安装计划
node install.mjs --apply  # 备份 → 依赖 + bundle 登记 → 清理旧插件行 → pnpm install
```

装新卸旧（重要）：旧包 `dsh-wjm-auto-review` 的 cordis 行 id 是 `wjm-auto-review`，本项目是 `w-auto-review`。**两者同时启用会双跑审查**。`install.mjs --apply` 会清理 profile 补丁里的旧 `- id:` 块；手工安装时请自行删除旧行并把包名加进 profile 的 `dsh.profile.bundles`。完整步骤与 EPERM 排错见 [docs/guide/install.md](docs/guide/install.md)。

验证：设置 → 插件页出现「自动审核」行；`/auto-review status` 有输出；`/auto-review doctor` 全绿。

## 使用

```bash
/auto-review status              # 开关、模式与来源、沙箱档位、审批策略、路由、配额、统计
/auto-review doctor              # 九项自检（监听/inject/llm/route/AST/状态文件/日志目录/日志保留/回收站）
/auto-review auto on|off|stat    # 自主模式（无人监管 + goal 续跑 + 熔断护栏）
/auto-review model [<p>/<m>|reset]  # 本会话审查路由
/auto-review log [n|<日期>|<sid>] # 审计
/auto-review panel [on|off]      # Web 面板状态/地址/运行时开关
/auto-review ledger | approve <path> | revoke <path|sha256>   # 脚本档案
/auto-review ast | aststat [days] # AST 语言能力 / AST 影子统计
/auto-review help                # 全部子命令
```

- 全部命令与说明：[docs/guide/commands.md](docs/guide/commands.md)
- 什么放行、什么送审、两种模式：[docs/guide/policies.md](docs/guide/policies.md)
- 配置字段全表：[docs/guide/configuration.md](docs/guide/configuration.md)
- 安装细节：[docs/guide/install.md](docs/guide/install.md)；命令不生效：[docs/guide/troubleshooting.md](docs/guide/troubleshooting.md)

**审查总开关只由宿主「插件管理」控制**：AI 与命令层都不能关闭全局审查，`/auto-review on|off` 会明确拒绝。会话级的停用走会话顶部徽标（`off` 态）或 `POST <prefix>/api/plugin/session-settings`。

## 目录结构（v1.0.0 起）

```
dsh-w-auto-review/
├── src/          # TypeScript 源码（领域分层：shared/config/state/audit/ledger/tools/
│                 #   recycle/trash/rules/ast/review/pipeline/commands/integrations/
│                 #   webpanel/client + 顶层 index.ts、doctor.ts；没有 src/host/）
├── dist/         # 构建产物（tsc 逐文件 + esbuild 单文件包）；npm files 只含 dist
├── test/         # node:test 用例（*.test.mjs，import 一律指 ../dist）
├── docs/         # 文档：guide / reference / design / changelog / verification
├── locale/       # en.json / zh.json
├── assets/       # icons（wjm-*.png，文件名保留为历史兼容标识）
├── cordis.patch.yml   # bundle 行：- insert: - id: w-auto-review
└── package.json  tsconfig.json  scripts/build.mjs  install.mjs
```

## Windows / Linux / WSL2 说明

- **Windows**：原生 Node ≥ 22。回收站走内联 PowerShell + Shell API（不落盘脚本）；安装链路固定 `nodeLinker: hoisted` 规避无符号链接权限的 `ERR_PNPM_EPERM`。
- **Linux**：回收站按 FreeDesktop/XDG 规范；`~/.local/share/Trash` 在 `trustedPaths` 默认值内。
- **WSL2**：WSL 会话的工作区根在 Windows 侧是 UNC（`\\wsl.localhost\<发行版>\home\…`，旧别名 `\\wsl$\` 同样识别）；脚本正文经 UNC 读不到时用 `wsl.exe -d <发行版> -- cat` 兜底；MSYS 盘符（`/c/Users/...`）解析为 `C:\Users\...`。
- 兼容矩阵 C1–C14 与验证点：[docs/design/architecture-baseline.md](docs/design/architecture-baseline.md) §7；面向用户的展开见 [docs/reference/platform-compatibility.md](docs/reference/platform-compatibility.md)。

## 安全与隐私（需要你知道的默认值）

- **审计日志默认记录送审上下文**（`auditContext: true`，上限 `auditContextMaxChars: 65536`）：内容是送给审查模型的 payload，可能含近期对话片段与被审命令/脚本原文。涉密环境设 `auditContext: false`。
- **三条放行例外都很窄**：`~/.ssh/config` 只读（路径最后一段必须是 config）；可信脚本（路径归一化、整条命令无拼接）；信任主机只读 HTTP（仅 GET 类）。
- 判定边界是「策略级」，不是系统级沙箱：见 [docs/reference/threat-model.md](docs/reference/threat-model.md)。

## 测试与开发

```bash
pnpm build                # 先构建（测试 import dist，不 import src）
pnpm test                 # node scripts/run-tests.mjs（自行枚举 test/*.test.mjs，单进程执行）
```

`--experimental-test-isolation=none` 已写进 runner：DSH 的 workspace-write 沙箱禁止 test runner spawn 子进程（`EPERM`），而 shell glob 在 Node 24 下不展开会「0 用例也 exit 0」，所以入口是脚本而不是命令行。改 `src/**` 后必须先构建，DSH HMR 热换的是 `dist/**`：见 [docs/guide/dev-hot-reload.md](docs/guide/dev-hot-reload.md)。

## 文档

| 目录 | 内容 |
|---|---|
| [docs/guide/](docs/guide/README.md) | 使用者：安装、配置、命令、策略、客户端、面板、脚本档案、诊断、开发流程 |
| [docs/reference/](docs/reference/README.md) | 开发者/排查者：架构、模块地图、契约、审计格式、威胁模型、平台兼容、测试、迁移 |
| [docs/design/](docs/design/architecture-baseline.md) | 重构设计基线（目录规范 / ADR / 风险 / 兼容决策） |
| [docs/changelog/](docs/changelog/README.md) | v1.0.0 重构说明；v0.x 历史指回旧仓库 |
