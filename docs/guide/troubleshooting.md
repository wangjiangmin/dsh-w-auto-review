# 故障排查

> 插件没加载、`/auto-review` 不生效、审查行为不符合预期时的排查顺序。安装口径见 [install.md](install.md)，字段口径见 [../reference/audit-log.md](../reference/audit-log.md)。

## 1. 三十秒定位表

| 现象 | 最可能的原因 | 怎么办 |
|---|---|---|
| `/auto-review` 变成普通消息 | 包没进 profile 的 `dsh.profile.bundles`，或缺 `dsh.bundle.patch` → **静默忽略** | 见 [install.md](install.md) §2；再看 `boot.log`（§2） |
| 装了新版后每个调用像被审两遍 | 旧包 `dsh-wjm-auto-review`（行 id `wjm-auto-review`）还启用着 | 卸载旧包 / 删掉 profile 里旧的 `- id:` 行 |
| 命令在宿主已注册但界面里输不进去 | 客户端命令列表问题（宿主侧已注册成功） | 重启 DSH 桌面端一次（`dsh.client` 是启动时读入的） |
| 面板地址打不开（503） | 运行时开关关了 | `/auto-review panel on`；配置层 `webpanel.enabled: false` 则需重载插件 |
| 远程设备打开面板 401 | 非回环 Host 需 DSH 登录态 | 先登录 DSH；回环访问仍免登录 |
| 改配置不生效 | 改的不是同一个 `- id: w-auto-review` 块的 `config:` 顶层键 | 用设置面板改（非法值 400 不落盘），或核对补丁块 |
| 每次调用都像被拒 | 审查模型路由不可解析 / 超时 | `/auto-review doctor` 看 `route`、`llm` 两项；`/auto-review model <p>/<m>` 换一个模型 |
| 删除命令老被拒 | `trash.enabled` 开启（默认） | 这是预期：改用 `wjm_delete`，见 [delete-and-recycle.md](delete-and-recycle.md) |
| 只读命令也送审 | 命令里有 `>`、`$()`、反引号、`-delete/-exec`，或写法无法静态解析 | 见 [policies.md](policies.md) §1 的只读判定口径；`/auto-review log` 看命中了哪条 |

## 2. 诊断：`/auto-review` 命令不生效时

插件启动时会往 `~/.dsh/logs/wjm-auto-review/boot.log` 写几行诊断（不依赖宿主日志）：

```
apply:start hash=… enabled=true logDir=…
command:service object register=function
command:registered ok name=auto-review desc=…
```

- 只有 `apply:start`、没有后面两行 → 该次挂载在「注册命令」之前就中断了；
- `command:service undefined` → 宿主没有向插件暴露 `commands` 服务；
- `command:register-failed …` → 注册被拒（常见原因：另一个插件已注册同名 `/auto-review`），随后的 stack 会写在下一行；
- 若三行齐全但输入 `/auto-review status` 仍变成普通消息，说明是**客户端命令列表**的问题（此时命令在宿主侧已注册）。

`boot.log` 只追加、不轮转，排查完可直接删除重建。

## 3. `/auto-review doctor` 九项

`listener` / `inject` / `llm` / `route` / `ast` / `state-file` / `log-dir` / `log-retention` / `trash`，逐项含义与修复建议见 [commands.md](commands.md) §2。doctor 永不抛错，失败项会给出 `修复：…`。

## 4. 审查行为不符合预期时怎么取证

1. `/auto-review log 20` 或面板找到那条记录，看 `decision` / `source` / `rule` / `reason` —— `source` 直接说明是谁判的（`rules` / `ai` / `cache` / `exhausted` / `review-failure` / `sandbox` / `abort`）。
2. 复制定位符 `<YYYY-MM-DD>/<sid>#<i>` 贴给 AI，让它精确读那一条（含完整送审上下文 `context`）。
3. 觉得「这类调用太吵」→ 用面板/命令把工具加进 `trustedTools`，或用 `toolRules` 指定逐工具处置；觉得「太松」→ 加 `dangerousPatterns`（注意它只是降噪启发式，不是安全边界）。
4. 怀疑沙箱对齐参与 → 看审计的 `sandboxMode` 与 `sandbox{…}`（被改写时 `sandbox.original` 保留原判定）。
5. 怀疑是 AST 打回 → `/auto-review aststat 7` 看一致性，再决定调 `ast.denyOn` / `ast.mode`。

## 5. 重装与彻底清理

- 升级失败：`install.mjs --apply` 会先备份 profile 补丁；回滚直接用备份覆盖 `cordis.patch.yml`。
- Windows `ERR_PNPM_EPERM`（symlink）：本仓库 `pnpm-workspace.yaml` 已固定 `nodeLinker: hoisted`，删 `node_modules` 重装；不要改回 isolated。
- `rename` 失败：`~/.dsh/local-plugins/<包名>` 若是指向源码的 junction，先 `Move-Item` 挪走再装。
- 彻底清理数据：审计与状态文件默认保留（是排查材料），手工删除前建议先备份 `~/.dsh/logs/wjm-auto-review/`。路径清单见 [../reference/migration-v1.md](../reference/migration-v1.md)。

## 热加载与旧会话

**热加载**：插件支持在同一宿主进程里被反复挂载/卸载，不需要重启 DSH 就能加载新代码。

- `apply()` 用模块级 `WeakMap` 记录当前 ctx 上的挂载实例；再次挂载（宿主重载、`plugin_manager`
  disable→enable、未来 HMR）会先卸载旧实例——监听器与命令都只有一份，不会出现「双倍审查」。
- 配置未变时复用旧状态（会话级配额、判定缓存、`会话审查路由覆盖都不丢）；配置变了按新配置重建。
- `/auto-review` 命令被别的插件占用时只 `warn`，不再让整个插件启动失败。
- 实测：`plugin_manager` 对 `include:wjm-auto-review` 关闭再开启后，新代码立即生效（新加的只读工具
  直通规则马上起作用），旧会话继续被审查。

**旧会话**：审查是宿主级 waterfall，不按会话注册，所以插件加载**之前**创建的会话同样会被审查；
会话级状态（配额窗口、缓存、模型覆盖）首次用到时惰性创建。

**当前没有拿到的是**：宿主侧没有「文件变更自动重载插件」的 watcher（`dsh-plugin` 无该能力），
改代码后要触发一次重挂载（重启、或在插件管理里 disable→enable）才会生效。
