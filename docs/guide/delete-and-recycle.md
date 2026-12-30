# 删除与回收站

> 为什么删除必须走回收站、`wjm_delete` 怎么用、失败了会怎样。代码：`src/trash/index.ts`（识别与范围）、`src/recycle/`（跨平台移入回收站：index/limits/windows/posix）、`src/tools/delete.ts`（工具注册）。

## 1. 为什么收口

`ops_remove` / `remove` 这类工具是**永久删除**，实测造成过误删（一个会话把仓库里 5 个文件删掉，git 只报成工作区修改）。只靠提示词约束不成立，所以删除路径由**规则层强制收口**：

1. **唯一删除入口是插件工具 `wjm_delete`**。规则层直接放行（`whitelist:delete-tool`），不送审查模型、不消耗配额。
2. **不改写 shell 删除命令**。`trash.enabled` 开启时，`rm`/`del`/`Remove-Item`/`rmdir` 等删除命令与 `ops_remove`/`ops_move` 等永久删除工具一律 `deny`（`trash:require-recycle`），理由里提示改用 `wjm_delete`——**不送 AI、不 ask、不回落 allow**。
3. **绝不回退永久删除**：任何失败都拒绝，不会「那我先给你删了」。
4. `trash.enabled: false` 是唯一回到旧行为的开关：关闭后恢复「工作区删除直通、`ops_remove` 放行」。

> 该功能与审查模式无关：默认模式与无人监管模式共用，只由 `trash.enabled` 控制。设置面板「删除与回收站」组可改 `enabled` / `maxEntries`（保存即生效）；`maxBytes` 是 1 GiB 体积上限，只在配置文件里改。

## 2. `wjm_delete` 参数

| 参数 | 含义 |
|---|---|
| `paths`（必填） | 要删除的路径数组，绝对或相对会话工作区，支持一次多个（批量移入回收站） |
| `maxBytes` | 单个目标体积上限的覆盖值（不传用全局 `trash.maxBytes`） |

## 3. 范围与护栏

| 情况 | 结果 |
|---|---|
| 路径在会话工作区或**会话目录白名单**（v0.9.22）内 | 直接执行移入回收站 |
| 路径在工作区外 | 先送 AI 审查，**批准后才执行**；`ask:delete-outside` 之外的形态不静默放行 |
| 工作区根 / 白名单根自身 / 磁盘根 / 家目录本身 | 拒绝（词法归一后比较：去尾分隔符、Windows 转小写） |
| 多候选且不存在的路径、通配、`..`、变量、复合命令 | 拒绝并说明（不做「猜一个」的删除） |
| 单次体积超 `trash.maxBytes`（默认 1 GiB）、目标数超 `trash.maxEntries`（默认 5000） | 拒绝 |
| 网络路径（含 UNC） | 拒绝（回收站语义在网络共享上不可靠） |
| reparse point（符号链接/junction） | **只删链接本身**，不顺着删目标 |
| 目标在工作区外的 shell 删除命令 | 规则层返回 `review` 交 AI 决定（不再无条件拒绝） |

`trash.enabled` 开启时，回收站调用本身也被**结构化校验**：只认改写产物形状或「脚本唯一执行体 + 全名参数」，注释里、字符串里、`;` 追加的语句、`-a` 缩写一律不算。

## 4. 三平台怎么移入回收站

| 平台 | 实现 | 依赖 |
|---|---|---|
| Windows | 内联 PowerShell 调用 Shell API `SHFileOperationW` + `FOF_ALLOWUNDO` | 无外部脚本（不落盘 `.ps1`，不依赖外置 `trash.ps1`） |
| Linux | 优先 `trash-put`（`trash-cli`），否则按 FreeDesktop 回收站规范移动 `~/.local/share/Trash/{files,info}` | 无 `trash-put` 时走规范实现 |
| WSL2 | 命令里的路径是 POSIX（`/home/…`），工作区根是 UNC（`\\wsl.localhost\…`）；规则层把 UNC 根映射回 POSIX 根再比较，所以 WSL 内的回收站删除不再误判「无法证明在工作区内」 | 见 [../reference/platform-compatibility.md](../reference/platform-compatibility.md) |
| macOS | 移入 `~/.Trash` | — |

判定「在不在范围内」用 `pathInside`，按 `process.platform` 选 `path.win32`/`path.posix` 口径（Windows 大小写不敏感、POSIX 敏感），不用字符串前缀比较。`trustedPaths` 默认包含 `C:\$Recycle.Bin`、`~/.local/share/Trash`、`~/.Trash`，所以回收站本身的写入不会再被审查拦截。

## 5. 失败时会看到什么

- 拒绝文案包含：目标路径、拒绝原因（`trash:require-recycle` / `trash:rewrite-failed` / 超上限 / 网络路径 …）、以及**可执行的替代写法**（直接用 `wjm_delete` 并给出参数形状）。
- 审计行 `source: rules`、`decision: deny`，`rule` 写明命中的回收站规则；**不会**出现「已删除」的记录。
- 移入回收站中途失败（权限、跨卷、API 报错）→ 整体拒绝并在理由里带上失败摘要；**不会**回退成永久删除，也不会留下半删状态后继续。
- `/auto-review doctor` 的 `trash` 项检查本机至少一条回收站通道可用；不可用时它会直接报出来，而不是等到删除时才发现。

## 6. 想彻底删（不要回收站）

插件**不提供**永久删除通道。需要时可自行 `wjm_delete` 之后清空系统回收站，或临时把 `trash.enabled` 设为 `false`（此时恢复 v0.6.x 行为：工作区删除直通、`ops_remove` 放行）——改这个配置等同于放弃本条安全边界，请明确知晓。
