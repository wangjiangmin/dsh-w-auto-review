# 命令与自检

> `/auto-review` 全部子命令与 `doctor` 的九项检查。全部命令在任意会话里执行，`status` / `log` / `doctor` / `ast` / `aststat` / `ledger` 只读。

## 1. 子命令一览

| 命令 | 作用 |
|---|---|
| `/auto-review status` | 开关、**模式与来源（`session`/`sandbox`/`global`）、沙箱档位、是否跟随权限**、本会话生效的审批策略、审查路由（含来源）、配额剩余、本会话审查统计、今日审计条数 |
| `/auto-review doctor` | **九项自检**（见 §2），永不抛错；全绿输出 `success`，有问题输出 `error` 并逐项给「修复：…」 |
| `/auto-review auto on\|off\|stat` | 自主续跑：创建/暂停宿主 goal（也接受中文 `开启`/`关闭`/`状态` 与 `start`/`stop`/`status`）。**不是审查开关**，护栏见 [policies.md](policies.md) |
| `/auto-review model` | 显示当前审查路由、会话级覆盖（含来源）与用法 |
| `/auto-review model <provider>/<model>` | 设置**本会话**审查路由（只存内存，不写 profile） |
| `/auto-review model reset` | 清除会话级覆盖，回退 profile / 会话路由 |
| `/auto-review log [n]` | 最近 n 条审计（默认 20，`n` 取 1..500） |
| `/auto-review log <YYYY-MM-DD>` | 指定日期的审计（默认最多 50 条） |
| `/auto-review log <session_id>` | 指定会话的审计 |
| `/auto-review ast` | 当前 AST 模式与打回阈值（`mode`/`denyOn`）、各语言规则条数、语言能力表（哪些能解析、哪些无 grammar 被跳过） |
| `/auto-review aststat [days]` | AST 统计：「想放行 / 想拒绝 / 灰区」与实际判定的一致性（默认 7 天），用来决定收紧还是放宽 `ast.denyOn`、能否开 `ast.mode: gate` |
| `/auto-review ledger [n]` | 列出脚本档案（默认最近 20 条），见 [script-ledger.md](script-ledger.md) |
| `/auto-review approve <path> [--note 说明]` | 人工签发脚本：内容不变时下次直接放行，不再送审全文 |
| `/auto-review revoke <path\|sha256>` | 撤销某脚本的档案（下次执行重新审查） |
| `/auto-review panel [on\|off]` | 查看面板状态与访问地址；`on`/`off` 运行时开关（回环免登录；远程设备需先登录 DSH）。只管面板，不影响审查 |
| `/auto-review help`（或 `?`） | 列出全部子命令与说明 |

命令解析兼容两种形态：宿主的 `rawInput` 是「去掉命令名之后的参数」，也支持带命令名本身的裸调用。`model` 成功后会写入 `stateFile`；写入失败只在日志 warn，不影响当前会话立即生效。

## 2. `doctor` 的九项检查

| id | 检查什么 |
|---|---|
| `listener` | `tools/pre-execute` 监听已注册（prepend 语义生效） |
| `inject` | 客户端注入声明完整（`dsh.client` 可解析、席位存在） |
| `llm` | `ctx.llm` 可用（审查模型的调用面在） |
| `route` | 审查路由可解析（`reviewer.provider`/`model` 或会话模型能定位到一个模型） |
| `ast` | AST 引擎可加载（tree-sitter wasm 就绪，语言能力表非空） |
| `state-file` | `stateFile` 的父目录可写（状态与配额快照能落盘） |
| `log-dir` | 审计日志目录可创建、可写 |
| `log-retention` | 保留策略能执行（能枚举日期目录、无异常） |
| `trash` | 回收站可用（Windows Shell API / FreeDesktop `trash-put` / macOS `~/.Trash` 至少一条路径可用） |

头行按实际通过数渲染（`自检通过（9/9）`），不会因新增检查项而显示错数字。任何一项失败都不抛错，只输出该项的 `detail` 与 `fix`。

## 3. 没有的东西（有意为之）

- **没有 `/auto-review on|off`**：审查开关只能由宿主「插件管理」控制（禁用/启用插件即卸载/重挂载）。执行 `on`/`off` 会得到明确的拒绝文案——AI 与命令层都不得自行关闭审查，这是插件自身的安全边界。
- **没有会话级开关命令**：会话级的停用走会话顶部徽标的「关闭」态或 `POST <prefix>/api/plugin/session-settings`，见 [client.md](client.md)。
- **`panel on|off` 与审查无关**：它只切 Web 面板；关闭时页面与业务 API 返回 503，设置通道仍可用。

## 4. 相关界面入口

| 想看什么 | 用什么 |
|---|---|
| 审计列表 / 详情 / 导出 / 跟随最新 | Web 面板 `<prefix>/`，见 [panel.md](panel.md) |
| 本会话模式、目录白名单、服务授权 | 会话顶部三态徽标弹层，见 [client.md](client.md) |
| 全局配置、工具规则、后台服务定义、更新 | 左侧栏「自动审核」设置面板，见 [client.md](client.md) |
| 审计行的完整字段 | [../reference/audit-log.md](../reference/audit-log.md) |
