# Web 审查面板

> 本机回环的审计查看与动作面板。地址：`http://127.0.0.1:<DSH 端口>/wjm-review/`（`/wjm-review` 是历史兼容路由，见 [../reference/migration-v1.md](../reference/migration-v1.md)）。开关：`webpanel.enabled` 配置 + `/auto-review panel on|off` 运行时开关。HTTP 契约见 [../reference/contract.md](../reference/contract.md)。

## 1. 怎么打开

1. 确保面板开着：`/auto-review panel` 会打印当前状态与完整地址；关了用 `/auto-review panel on`。
2. 浏览器打开该地址即可，**本机回环不需要 token、不需要登录**。从远程设备访问时走 DSH 登录态（路由按 `Host` 动态选择鉴权：回环 `anonymous`，非回环 `required`；未登录返回 401/403）。
3. 运行时关闭面板时，页面与业务 API 返回 `503`，但设置通道（客户端设置面板走的 `/api/plugin/*`）保持可用。

## 2. 页面模块与编号

页面每个模块都带**可见编号**——反馈问题时直接报编号，不必描述位置。

| 编号 | 模块 |
|---|---|
| M1 | 顶栏（标题、跟随最新、导出、刷新） |
| M2 | 筛选（日期 / 会话 / 决策 / 来源 / 工具 / 关键词） |
| M3 | 统计明细 |
| M4 | 当日统计 |
| M5 | 审计记录列表（含「显示工具调用」勾选） |
| M6 | 详情抽屉 |
| M7 | 页面说明 |

详情抽屉 M6 内：**D1** 记录概要 / **D2** 工作区外路径 / **D3** 脚本核验（无核验记录时回退「识别到的脚本/路径」；含「长脚本只读分析」区块）/ **D4** 参数（原始，旧记录回退打码摘要）/ **D5** 判定理由 / **D6** 送审上下文 / **D7** AST 事实 / **D8** 关联信息。

送审上下文内：**C1** 摘要 / **C2** 参数 / **C3** 最近对话 / **C4** 本轮工具调用 / **C5** 审计收缩 / **C6** 其它字段。

## 3. 三个最常用的动作

**定位符**：列表每行行首的 `#i` 点击即复制 `<YYYY-MM-DD>/<sid>#<i>`（详情抽屉里也有同款按钮）。`i` 是该会话文件内解析成功的行序（0 基），直接对应 `~/.dsh/logs/wjm-auto-review/<date>/<sid>.jsonl` 的第 `i` 条。**把定位符贴给 AI，它就能精确读到那一条审计**，不必再描述「大概几点那条」。

**跟随最新**：勾选后按 `webpanel.followPollMs`（默认 5 秒）轮询增量合并，摘要由前端现算，不会被轮询冲成「（无摘要）」。

**显示工具调用**（M5 勾选框）：读取插件三个工具（`wjm_delete`/`wjm_service`/`wjm_request_dir`）在会话日志里的实际调用与结果，与审计记录按时间统一排序分页，并随筛选与导出生效——用来核对「模型说它调了删除工具，实际调了没、返回什么」。

## 4. 动作按钮（会写账本，不落配置）

| 动作 | 作用 |
|---|---|
| `approve` | 给脚本建档（等价 `/auto-review approve`），内容不变时下次直接放行 |
| `revoke` | 撤销脚本档案 |
| `trust` / `trust-clear` | 给某个精确签名（`argsSha` 全量）签发一次性信任规则；只在 `webpanel.trust.enabled: true` 时参与判定 |
| `mark` / `mark-clear` | 给记录打人工标记（≤300 字），便于事后检索 |

每次动作追加一行到动作账本 `~/.dsh/wjm-review-panel.jsonl`（append-only，最多保留 20000 行）。**面板不直接改配置文件**：配置改动只在客户端设置面板里做（写 profile 补丁前自动备份）。

## 5. 导出

M1 的导出走 `GET <prefix>/api/export`，CSV 上限 `webpanel.exportMaxRows`（默认 5000 行），列顺序固定（`CSV_COLUMNS`）。导出的是审计原文（含 `argsRaw`），注意不要把含机密的审计 CSV 外发。

## 6. 安全边界（为什么敢免 token）

- 只读端点只接受 `GET`/`HEAD`，其余方法 `405`；静态资源按请求现读磁盘（改前端刷新即生效，不需重启）。
- 响应头固定 `no-store` / `no-referrer` / `X-Frame-Options: DENY` 与严格 CSP。
- 写端点额外要求：**同源 `Origin`** + `content-type: application/json` + body ≤64 KB，否则 `415`/`403`。
- Host 必须是回环地址（非回环需 DSH 已认证的 `Peer`）。
- 面板**没有**任何执行能力：不能跑命令、不能改代码、不能触发审查。它只读审计、写两个账本。

## 7. 关掉它

`/auto-review panel off`（运行时，立即生效）或 `webpanel.enabled: false`（需重载插件）。关掉不影响审查本身——审查走 `tools/pre-execute` 监听，与面板无关。
