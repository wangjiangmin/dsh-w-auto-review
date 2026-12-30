# 审计日志

> 落盘布局、保留策略、字段定义与查询方式。
>
> 代码：`src/audit/record.ts`（字段与品牌前缀）、`src/audit/log.ts`（切分、写入、清理）。判定顺序见 [architecture.md](architecture.md)，Web 侧读取见 [contract.md](contract.md)。

## 四、审计日志

**存储布局（v0.2.5 起）**：按「日期目录 + 会话文件」两级切分，路径 `logDir/YYYY-MM-DD/<session_id>.jsonl`：

```
~/.dsh/logs/wjm-auto-review/
├── 2026-12-04/
│   ├── 3f1c9a2e-....jsonl     ← 会话 A 当天的全部审计
│   └── 9b0d4c71-....jsonl     ← 会话 B
└── 2026-12-05/
    └── ...
```

- 每行一个 JSON 对象，追加写、单写队列串行（并发调用不会交错半行）。
- 会话 id 只作为文件名并做白名单清洗：非法字符改写成 `_h<sha256 前 16 位>`，不可能写出目录外。
- 旧版 `<dir>/YYYY-MM-DD.jsonl` 仍可读（`/auto-review log`、`tailDate` 都会合并），并按年龄清理。

**保留策略**（两条可独立开关，`0` 表示不限；写入每 200 条及插件卸载时执行）：

| 配置 | 默认 | 作用 |
|---|---|---|
| `logKeepDays` | `30` | 删除早于最近 N 天（含今天）的日期目录 |
| `logMaxTotalBytes` | `209715200`（200 MiB） | 总量超限时从**最旧**的日期目录开始删，**今天的不删** |

**字段**（方案 §15.4）：

| 字段 | 说明 |
|---|---|
| `ts` | ISO 8601 时间戳 |
| `sid` | 会话 id（同时决定文件名） |
| `scope` | `main` \| `subagent` |
| `tool` | 工具名（如 `ops_write_file`） |
| `decision` | 最终决策：`allow` / `deny` / `ask` |
| `source` | 判定来源：`ai` / `cache` / `rules` / `exhausted` / `review-failure` / `sandbox`（沙箱对齐降级，2026-12-16 起） |
| `ms` | 本次 AI 审查耗时 |
| `argsSha` | 工具参数的 16 位哈希（同参数去重与缓存关联的权威标识） |
| `args` | 可读摘要：shell 取命令行、写类取 `路径 (+N chars)`、搜索取 `模式 @ 路径`；已脱敏，受 `logArgsMaxChars` 限制 |
| `context` | **完整送审上下文**（实际发给 review 模型的 payload 文本），受 `auditContextMaxChars` 限制；`auditContext:false` 时不写 |
| `contextTruncated` | 上下文被截断时为 `true` |
| `rule` / `ruleId` | 规则命中：`whitelist:read`、`blacklist:builtin#N`、`blacklist:user`、`blacklist:sensitive-path` |
| `outside` | 涉及的工作区外绝对路径（最多 8 条） |
| `reason` | 判定理由（allow 与 deny 都应有一句，受 `reasonMaxChars` 限制） |
| `fromCache` | 复用缓存判定时为 `true` |
| `promptHash` | 系统提示词指纹 |
| `retried` | 为 `true` 表示本次判定经过重试（成功/失败行都会写，v0.8.5 起失败行也写） |
| `attemptErrors` | **失败行专有**（v0.8.5）：逐次尝试摘要 `[{attempt, code, detail}]`，`detail` 截断 300 字 |
| `usage` | 审查模型用量 `{promptTokens, completionTokens, totalTokens}`；provider 不回 usage 时三者均为 `null` |
| `sandboxMode` | **2026-12-16 权限对齐**：本次判定所依据的 DSH 沙箱档位（`read-only` / `workspace-write` / `danger-full-access`）；`sandboxAlignment:false`、宿主无 `sandboxPolicy` 服务或解析失败时为 `null`（**绝不猜档位**） |
| `modeSource` | **v0.9.2 模式跟随权限**：本行 `mode` 的来源——`session`（会话显式覆盖）/ `sandbox`（跟随沙箱档位推导）/ `global`（全局配置）；会话尚未推导过时为 `null`。字段恒定存在（成功行与失败行都有），便于统计「有多少判定是按档位推导出来的」 |
| `sandbox` | **在沙箱对齐改写、标注或沙箱层无法判定时出现**。拦截形状：`{ mode, effect: 'write'\|'delete', wouldReject: 'read-only'\|'outside-write', outside?: string[] }`（`wouldReject` 说明「插件会 allow 但沙箱一定拒」的具体原因）；未知观察形状：`{ mode, effect: 'unknown', outside?: string[], note }`（**没有** `wouldReject`，不是拒绝结论，表示沙箱层不据此拦截、已把档位与候选越界路径交给 AI/后续层继续判断） |
| `reviewerReads` | **v0.9.0（t4）**：审查员实际读取的路径 `[{path, bytes}]`（按读取先后；`read`/`grep` 各计一次，`glob` 只列名不读正文故不计）。`reviewerTools:false` 或整场没用工具时**该键不出现**（保持旧日志形态） |
| `reviewerToolRounds` | **v0.9.0（t4）**：工具轮次数（整数）；同一条件下缺省不写 |
| `reviewerToolLimitHit` | **v0.9.0（t4）**：是否因「轮次用尽 / 累计 20 次调用 / 单次 64 KB / 总耗时」触顶而被迫收尾；`true` 时按 fail-closed 收尾（仍要读 ⇒ `deny`，`reason` 写明用掉多少额度） |

### 审查员只读工具（v0.9.0 / t4）

审查模型原先只能凭文件名与预览猜脚本在做什么；开启 `reviewerTools` 后它可以先读再判：

```json
{"decision":"tool","calls":[
  {"tool":"read","path":"deploy.sh","offset":1,"limit":200},
  {"tool":"grep","path":"deploy.sh","pattern":"curl\\s+http"},
  {"tool":"glob","pattern":"*.sh"}
]}
```

- **协议**：与 `probe` 同构的文本 JSON 通道（不依赖 provider 的原生 function calling），结果以
  `<tool-results>` 回灌为下一轮 user 消息；轮次与 `probe` 共用同一份 `messages`、重试与总预算。
- **边界**：只读；路径限「会话工作区 + `reviewerReadAllowPaths`」；`~/.ssh`、`.env`、`*.pem/*.key`
  等凭据类路径一律拒读并留痕；单次输出 ≤ 64 KB；累计 ≤ 20 次调用。
- **配置**：`reviewerTools`（默认 `false`）、`reviewerToolRounds`（默认 `3`，1–10）、
  `reviewerReadAllowPaths`（默认 `[]`）。关闭时行为与此前完全一致，模型若仍请求工具则按 fail-closed `deny`。
- **失败路径**：审查请求最终失败时，已读证据随错误上抛为 `reviewerToolUse`，由 index 写进失败行的
  `reviewerReads` / `reviewerToolRounds` / `reviewerToolLimitHit`（失败也能回答「它读了什么、为什么还没结论」）。

`source` 为 `sandbox` 的行表示「判定被沙箱对齐降级/标注」：沙箱档位会让这次调用**必然失败**时，插件不再给出 allow
（`decision=deny`），`reason` 写明档位与出路，形如
`沙箱只读（sandboxMode=read-only），执行必被拒：本次是写入类调用……` 或
`沙箱将拒绝（sandboxMode=workspace-write）：写入目标在工作区外（…）……`；转人工（`ask`）时 `reason` 末尾另附
`（沙箱只读，执行必被拒）` / `（目标在工作区外，沙箱将拒绝）`。详见 `docs/design/improvements-1217.md`。

`source` 为 `review-failure` 的行表示「审查没走完」，其 `reason` 形如
`审查失败：reviewer 以 error 结束，不是正常 stop（EMPTY_RESPONSE: model returned a completed response with no content）……`——
v0.8.5 起错误信息会带出 provider 的 `failure.code` 与 `failure.message`；若此前有失败尝试，`reason` 末尾另附
`；前序尝试：[request-failed] socket hang up / …`，`attemptErrors` 给出同样的结构化明细。

**错误码（`src/review/errors.ts` 的 `ReviewError.code`）**：`timeout` / `request-failed` / `empty-response`（v0.8.5 新增）/
`bad-output` / `aborted` / `stream-failed`。前三种参与自动重试（`reviewRetries`，上限 2）；`empty-response`
对应 provider 的 `EMPTY_RESPONSE`（finish=stop 但零内容块），重试时 temperature 递增 `0 → 0.3 → 0.6`，
避免 `temperature:0` 复现同一份空输出。

`context` 是「事后确认审查到底看到了什么」的关键：工具参数、工作区根、越界路径、最近对话都在里面。

**近期对话的取材（v0.2.7）**：默认 `contextMode: 'dialog'`，`recentTurns` 只包含用户消息与 AI 的文本回复（含触发本次调用的那句「我打算怎么做」），**不含**工具调用块与工具输出。理由：审查要判断的是意图与影响面，几十条命令输出既占预算又容易把模型带偏；需要旧行为时把 `contextMode` 设为 `full`。

**定位符（v0.8.4 起，面板列表「标识符」列）**：面板每一行显示 `#i`，点击即复制完整定位符 `<YYYY-MM-DD>/<sid>#<i>`（详情抽屉里也有同样可点的定位符按钮）。`i` 是**该会话文件内解析成功的行序（0 基）**，与 `readEntries` 的序一致；据此可直接定位到 `logDir/<date>/<sid>.jsonl` 的第 `i` 条：
把定位符贴给 AI（或自己执行 `node -e` 读取）即可精确取回该条审计，不必再靠时间戳猜是哪一条。
（旧版单文件 `<date>.jsonl` 里一天多会话合并存放，此时 `i` 是该文件的行序；新布局按会话分文件，一一对应。）

**查询**：
- `/auto-review log [n]`：最近 n 条（跨日期、跨会话按时间合并，默认 10）
- `/auto-review log <YYYY-MM-DD>`：指定日期
- `/auto-review log <session_id>`：指定会话（跨日期）

**后续计划（未实现）**：审计日志加密 + 仅插件面板解密查看。落盘内容用插件持有的密钥加密（AES-GCM），
`/auto-review` 命令与面板用同一密钥解密；密钥存 `~/.dsh` 之外的路径并支持轮换。见方案 §15.4「M2.5」。
