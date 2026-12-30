# 安装与启用

> 面向：第一次装本插件、或要从旧包 `dsh-wjm-auto-review` 迁移过来的人。快速上手见 [quickstart.md](quickstart.md)，出问题时见 [troubleshooting.md](troubleshooting.md)，迁移与回滚总览见 [../reference/migration-v1.md](../reference/migration-v1.md)。

## 1. 三种安装方式

### A. 插件管理器（推荐）

设置 → 插件 → 本地目录 / 输入路径 → 填 checkout 的绝对路径（或 git 地址）→ 安装 → 重启 DSH。

- 已在装状态下管理器返回 `already-installed`，**升级前请先卸载再安装**。
- 更新走 DSH 官方 `pluginManager.updateBundle`；`update: 'git'` 的固定 commit 副本由插件自己查远端 HEAD/标签后带固定 commit 的 `spec` 更新（插件详情页有「检查更新 / 更新到 x.y.z」，`updateCheck: auto` 开页即查、60 秒缓存）。

### B. `install.mjs`

```bash
node install.mjs          # dry-run：只打印计划
node install.mjs --apply  # 备份 → 依赖 + bundle 登记 → 清理旧插件行 → pnpm install → 提示重启
```

它会：备份要改的 profile 文件；把包写进 profile 的 `dsh.profile.bundles`；写入/替换 `- id: w-auto-review` 行；**删除**旧的 `- id: wjm-auto-review` 与更早的 `- id: auto-review` 行（避免双跑审查）；跑 `pnpm install`。

### C. 手工链接（边改边调试）

```bash
pnpm install && pnpm build
# 把包目录加入 profile 的 dsh.profile.bundles，并确保有 dsh.bundle.patch
```

配合 HMR 热换 `dist/**`，见 [dev-hot-reload.md](dev-hot-reload.md)。

## 2. bundle 生效的两个条件（DSH 规范）

第三方 bundle **必须同时**满足：

1. 写进 profile 的 `dsh.profile.bundles` 清单；
2. 包内提供 `dsh.bundle.patch`（本包由 `package.json` 的 `dsh.bundle.patch` 指向 `./cordis.patch.yml`）。

只在 `cordis.patch.yml` 里写 `- id: w-auto-review` 而没进 `bundles` 清单，会被**静默忽略**——插件不加载且没有报错。这是「装了但 `/auto-review` 不存在」最常见的原因。

## 3. 装新卸旧（1.0.0 迁移必做）

| 标识 | 旧包 | 本包 |
|---|---|---|
| npm 包名 | `dsh-wjm-auto-review` | `dsh-w-auto-review` |
| cordis 行 id / 插件 `name` | `wjm-auto-review` | `w-auto-review` |
| 客户端 loader id | `dsh-wjm-auto-review` | `dsh-w-auto-review` |

- **两者同时启用 = 每个工具调用被审两遍**（两份判定、两份审计、两份模型开销）。装新版前先卸载旧包，或确认 profile 里只剩一行 `- id:`。
- profile 里**按旧 id 写的配置覆盖块会失效**：把 `config:` 段搬到新的 `- id: w-auto-review` 块下（配置字段名与默认值一字未改，直接搬即可）。
- 数据文件不用动：`~/.dsh/auto-review-wjm.json`、`~/.dsh/logs/wjm-auto-review/`、`~/.dsh/auto-review-wjm-scripts.json`、`~/.dsh/wjm-review-panel.jsonl`、`~/.dsh/storages/wjm-auto-review/` 全部沿用（`wjm` 是旧项目名缩写，作为历史兼容标识保留，改名等于让用户丢数据）。

## 4. Windows 的两个安装坑

1. **`ERR_PNPM_EPERM`（symlink）**：默认 isolated 布局在 Windows 无符号链接权限时装不上。本仓库的 `pnpm-workspace.yaml` 已固定 `nodeLinker: hoisted`，重新 `pnpm install` 即可；**不要**改回 isolated。旧 checkout 里若还留着 `@deepseek-ai/dsh-*` 的 peer 依赖，先删 `node_modules` 再装。
2. **Junction 挡住 `rename`**：如果 `~/.dsh/local-plugins/<包名>` 是指向源码目录的 junction/符号链接，安装脚本的原子替换（临时文件 + `rename`）会失败。先用 `Move-Item` 把那个链接挪走，再重装。

## 5. 验证装好了

```bash
/auto-review status   # 输出开关、模式与来源、沙箱档位、审批策略、审查路由、配额、统计
/auto-review doctor   # 自检：监听已注册 / inject 完整 / llm 可用 / 路由可解析 / AST 引擎 / 状态文件与日志目录可写 …
```

界面侧：设置 → 插件页出现「自动审核」行；左侧栏出现「自动审核」入口；会话顶部出现三态徽标；`http://127.0.0.1:<端口>/wjm-review/` 能打开面板（无需 token）。

## 6. 卸载

1. 插件管理器里卸载（或从 profile 的 `bundles` 与 `cordis.patch.yml` 删掉本包行）。
2. 重启 DSH。
3. 数据文件默认**保留**（审计是排查与追责材料）。要彻底清理，手工删除第 3 节列出的 `~/.dsh` 路径即可；建议先打包备份 `~/.dsh/logs/wjm-auto-review/`。
