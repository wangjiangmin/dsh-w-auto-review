# 开发期热重载（不重启 DSH 换插件代码）

> 目标：改完源码后让 DSH 立即用新代码运行插件，**不重启桌面端**。
> 结论先说（本机实测结论，TS 化后仍适用）：DSH 自带 HMR（`@deepseek-ai/dsh-hmr`）**能**把改过的插件模块换成磁盘上的新代码，但**「保存源文件就自动重载」在本机并未生效**；可靠触发方式是**改动 profile 补丁的内容**（§5），约 1 秒后重载。纯「禁用→启用插件」不会换代码，原因见 §4。
>
> 本项目是 TypeScript：监视对象是**构建产物 `dist/**`**，不是 `src/**`——先 `pnpm build`（或 `pnpm build --watch`）再触发重载。

## 1. 一次性配置

profile 补丁 `~/.dsh/profiles/<profile>/cordis.patch.yml` 末尾：

```yaml
# dev hot reload: 监听插件构建产物（base 必须是相对 profile 目录的路径，绝对路径会让 hmr 初始化失败）
- id: hmr
  config:
    base: "../../../Documents/deepseek-harness/dsh-plugin-workspace/dsh-w-auto-review"
    root:
      - dist
```

要点（都是实测踩出来的）：

| 点 | 说明 |
|---|---|
| `base` 必须是**相对 profile 目录**的路径 | `dsh-hmr` 用 `new URL(config.base, ctx.baseUrl)` 解析；写成 `C:/...` 会得到非 `file:` URL，`fileURLToPath` 抛 `ERR_INVALID_URL_SCHEME`，**整个 hmr 服务初始化失败**，此后连 profile 补丁改动都不再触发重载（表现为「改什么都不重载」） |
| `root` 收窄到 `dist` | `root` 是目录列表，不是 glob。指向整个插件目录会让 `docs/`、`test/` 的写入（例如测试临时脚本）也触发重载 |
| 改了这段配置 | 必须重启一次 DSH 才生效；hmr 服务自身重启失败时不会自我恢复 |
| 客户端半个插件 | `dist/client/client.js` 与 `/api/plugin/*` 分派是**宿主启动时**读入的，HMR 换不了——改客户端要重启一次桌面端 |

## 2. 日常用法（已验证的那条路）

```text
改 src/**.ts  →  pnpm build（产物落 dist/**）  →  保存
              →  改一下 profile 补丁内容（§5 那一行 printf）
              →  约 1 秒后插件以磁盘上的新代码重挂载
```

实测过：只保存源码文件时探针文件没有任何新行（文件监视没命中）；紧接着往 profile 补丁追加一行注释，同一份探针代码在 1 秒后写出新行——即「重组触发重载」可靠，「保存源码触发重载」在本机不可用。推测与插件经 `node_modules/<包名>` 符号链接加载有关：监视到的是仓库真实路径，而 loader 里记录的模块文件 URL 走的是链接路径，两边对不上。

判定是否真的重载（任选其一）：

- `%LOCALAPPDATA%\Temp\wjm-auto-review-boot.log` 末尾出现新的 `apply:start hash=...`（hash 变化说明配置/代码确实换了；注意**跑测试也会写这个文件**，`logDir=` 指向 `wjm-panel-server-*` 的是测试）。
- `~/.dsh/logs/wjm-auto-review/` 下审计日志继续增长，说明新实例在工作。
- `/auto-review status` 有输出、面板能打开。

插件侧的热重载幂等：`src/index.ts` 的 `apply()` 用模块级 `WeakMap` 记录每棵树上的旧实例，重挂载时先 `dispose()`（监听器与命令只有一份，不会「双倍审查」），配置未变则复用会话级状态（配额、判定缓存、路由覆盖不丢）。

## 3. 重载失败的后果

- 语法错误 / 顶层抛错 → 新实例挂载失败，插件停用（等价于没装），**旧实例已被 dispose，不会自动回滚**；修好文件后**还要再触发一次重载**（§5）才恢复，光保存文件不会自愈。
- 需要立刻恢复而又不想再改文件：删掉 profile 补丁末尾那行注释或改任意一个字符触发重组，或重启 DSH。
- 这也是代码规范禁止**顶层副作用**的原因（见 [../design/architecture-baseline.md](../design/architecture-baseline.md) §3）：顶层一抛错就是整插件停用。

## 4. 为什么「插件禁用→启用」不算重载

`cordis-plugin-loader` 把 ESM 模块缓存在 `loadCache`（键是文件 URL），条目 disable 只是 `fiber.dispose()`，再 enable 走 `EntryTree.import()` 拿到的仍是同一份已缓存命名空间。换代码必须走 Node 内部模块接口去驱逐缓存并重新导入——这正是 `dsh-hmr` 的 `partialReload()` 做的事。

同理，`plugin_manager` 的 enable/disable、`dsh-web` 的前端刷新都只影响「是否运行」和「页面」层面，不影响已加载模块的代码。

## 5. 可靠触发方式

hmr 健康时，改动 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的**内容**（不是 `touch`，它比较的是文件内容）会触发一次 profile 重组，重组按「已加载文件与磁盘不一致」替换插件模块：

```bash
printf '\n' >> ~/.dsh/profiles/desktop/cordis.patch.yml   # 约 1 秒后插件以磁盘代码重载
```

该手段只在 hmr 服务正常运行时有意义；hmr 起来失败（§1 表格）后只能重启 DSH 恢复。改完记得把注释行删掉（或从备份还原），避免补丁里越积越多触发注释；还原本身也会再触发一次重载，属正常。

## 6. 与测试的关系

自动化测试不经宿主、不受热重载影响：`pnpm test`（实际执行 `node scripts/run-tests.mjs`，它自行枚举 `test/*.test.mjs` 并带 `--experimental-test-isolation=none` 单进程执行；口径与原因见 [../reference/testing.md](../reference/testing.md)）。测试 import 的是 `dist/**`，所以**跑测试前必须先 `pnpm build`**。
