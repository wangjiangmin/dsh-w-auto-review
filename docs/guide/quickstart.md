# 快速开始

> 目标：从「装好」到「看懂第一次审查」。安装细节与排错见 [install.md](install.md)、[troubleshooting.md](troubleshooting.md)。

## 1. 前置条件

| 项 | 要求 |
|---|---|
| Node.js | ≥ 22（测试与运行都用它） |
| DSH | 0.2.2-rc.5（`package.json` 的 `dsh.compatibility` 声明口径） |
| 平台 | Windows 原生 / Linux / WSL2（工作区在 Windows 侧为 UNC，见 [../reference/platform-compatibility.md](../reference/platform-compatibility.md)） |
| 审查模型 | 会话默认模型即可；也可用 `reviewer.provider` / `reviewer.model` 固定一个便宜快的模型 |

包内发布的是构建产物 `dist/`。从源码 checkout 安装前先构建：

```bash
pnpm install && pnpm build
```

## 2. 安装

推荐用插件管理器（设置 → 插件 → 本地目录），填 checkout 的绝对路径。已在装状态下先卸载再安装。

或用脚本（会先 dry-run 打印计划）：

```bash
node install.mjs          # 只看计划，不写任何东西
node install.mjs --apply  # 备份 → 依赖 + bundle 登记 → 清理旧插件行 → pnpm install
```

**装新卸旧**：本包的 cordis 行 id 是 `w-auto-review`，旧包 `dsh-wjm-auto-review` 是 `wjm-auto-review`。两者同时启用会**双跑审查**（每个工具调用审两遍）。`install.mjs --apply` 会清理 profile 补丁里的旧 `- id:` 行；手工安装请自行删除旧行，并把 `dsh-w-auto-review` 加进 profile 的 `dsh.profile.bundles`（第三方 bundle 必须同时有 `dsh.bundle.patch`，只写 `- id:` 会被静默忽略）。

重启 DSH 后验证：

```bash
/auto-review status   # 有输出 = 插件已加载
/auto-review doctor   # 自检全绿 = 监听、路由、目录都可用
```

## 3. 第一次审查会发生什么

1. 你在会话里让 AI 做一个**有副作用**的动作（写文件、跑命令、删文件……）。
2. 插件在 `tools/pre-execute` 之前介入：先过**规则层**（只读、工作区内写、危险正则、敏感路径……）。规则层能定的直接放行或拒绝，不花模型调用。
3. 规则层拿不准的（越界写、未知工具、复杂 shell……）→ 构造送审上下文交给**审查模型**，返回 `allow` / `deny` / `ask`（AI 自己拿不准时输出 `ask`，交人工确认）。
4. `deny` 按 `aiDenyAction` 落地（默认 `deny` 直接打回；`ask` 弹审批；`unsupervised` 模式转打回并给替代做法）；AI 的 `ask` 默认交人工确认（审批策略 `never` 或无人值守时转 `deny`）；审查失败按 `reviewFailure`（默认 `ask`，先重试 `reviewRetries` 次）。
5. 每一次判定都落一行审计：`~/.dsh/logs/wjm-auto-review/<日期>/<会话>.jsonl`。

只读操作（读文件、`ls`、`grep`、只读 shell 命令）和工作区内的写入**默认不送审**——这是刻意的，避免每次都付一次模型延迟。哪些放行、哪些送审见 [policies.md](policies.md)。

## 4. 三件马上用得上的事

**看审计并精确定位一条**

```bash
/auto-review log 20          # 最近 20 条
```

Web 面板（默认已开）：`http://127.0.0.1:<端口>/wjm-review/`。列表每行的 `#i` 点击即复制定位符 `<YYYY-MM-DD>/<会话>#<i>`，把它贴给 AI，AI 就能精确读到那一条审计（不必再描述「大概几点那条」）。面板用法见 [panel.md](panel.md)。

**临时把某个会话关掉**

会话顶部三态徽标（关闭 / 默认 / 无人值守）或：

```bash
/auto-review off    # 只影响本会话；全局开关仍只由宿主「插件管理」控制
/auto-review on
```

**换个便宜的审查模型**

```bash
/auto-review model deepseek/deepseek-chat   # 本会话审查路由
/auto-review model reset
```

## 5. 想收紧或放宽

- 全局配置在 profile 补丁 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `- id: w-auto-review` 块 `config:` 下；左侧栏「自动审核」设置面板可改「安全且热生效」的那一撮（写补丁前自动备份，非法值 400 不落盘）。
- 全字段与默认值：[configuration.md](configuration.md)；契约与联动项：[../reference/config-contract.md](../reference/config-contract.md)。
- 涉密环境第一件事：`auditContext: false`（默认会把送给审查模型的 payload 落盘，含近期对话片段）。
