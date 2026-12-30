# 1.0.0 迁移：包名、标识与历史兼容

> 从 `dsh-wjm-auto-review`（v0.9.44）到 `dsh-w-auto-review`（1.0.0）改了什么标识、哪些**必须**保持不变、以及怎么迁回。安装步骤见 [../guide/install.md](../guide/install.md)。

## 1. 改了的标识

| 项 | 旧 | 新 | 影响 |
|---|---|---|---|
| npm 包名 / bundle 名 | `dsh-wjm-auto-review` | `dsh-w-auto-review` | 安装目录、`~/.dsh/local-plugins/<名>`、`exports` 路径 |
| 版本 | `0.9.44` | `1.0.0` | TS 重构 + 目录规范化的基线版本 |
| cordis 行 id / 插件 `name` | `wjm-auto-review` | `w-auto-review` | **profile 补丁里按旧 id 写的覆盖块失效**，需搬移 |
| 客户端 loader id | `dsh-wjm-auto-review` | `dsh-w-auto-review` | 宿主启动时读入，需重启一次 |
| 源码布局 | `lib/**/*.js`（含 3795 行的 `rules.js`） | `src/**`（16 个领域目录 + 顶层 `index.ts`/`doctor.ts`）→ 构建产物 `dist/**` | 只影响开发者；运行时入口是 `dist/index.js` |
| 文档布局 | `docs/{guide,reference,design,changelog,reports,reviews,tmp,verification}` | `docs/{guide,reference,design,changelog,verification}` | `reports/`、`reviews/`（含 `tmp/`）等过程产物不迁移 |

**装新卸旧是硬要求**：两个包的 cordis 行 id 不同，同时启用 = 每个工具调用被审两遍（两份判定、两份审计、两份模型开销）。

## 2. 保持不变的历史兼容标识（及为什么）

下面这些都**故意**保留 `wjm` / `auto-review` 字样。它们对用户可见的代价是「名字不一致」，收益是**零数据迁移、零行为漂移**。改名等于让用户丢审计、丢档案、丢会话设置。

| 类别 | 保留的标识 | 保留理由 |
|---|---|---|
| 工具名 | `wjm_delete`、`wjm_service`、`wjm_request_dir` | 工具名进审计历史、进提示词、进用户已保存的 `trustedTools`/`toolRules`；改名会让既有白名单静默失效 |
| Web 路由 | `/wjm-review`（含 `webpanel.routePrefix` 默认值） | 用户书签、面板地址展示、客户端 `resolvePrefix()` 三方都以此为准 |
| 数据文件 | `~/.dsh/auto-review-wjm.json`、`~/.dsh/auto-review-wjm-scripts.json`、`~/.dsh/auto-review-wjm-services.json`、`~/.dsh/wjm-review-panel.jsonl` | 改名 = 丢状态/档案/账本 |
| 目录 | `~/.dsh/logs/wjm-auto-review/`（审计 + `boot.log`）、`~/.dsh/storages/wjm-auto-review/`（会话设置 + 面板运行时开关）、`~/.dsh/backups/wjm-auto-review/` | 审计是历史追责材料，必须原地可读；定位符 `<日期>/<sid>#<i>` 依赖路径不变 |
| 环境变量 | `WJM_REVIEW_SESSION_SETTINGS_FILE`、`WJM_*` 调试变量 | 用户/脚本可能已设置 |
| 前端全局 | `window.__WJM_REVIEW_PREFIX__`、`localStorage['wjm-review.prefix']` | 已打开的页面与已存的偏好 |
| 资源 | `assets/icons/wjm-{off,default,unsupervised}.png` | 与 loader id 无关，纯资源命名 |
| 文案品牌 | 面向用户文案前缀 `[auto-review] ` | 用户已熟悉；命令名 `/auto-review` 也不变 |
| 中文显示名 | `locale/zh.json` 的 `meta.title` = 自动审核 | v0.9.11 起的口径，本版沿用；改名会让侧栏与面板标题对不上历史记录 |
| 命令 | `/auto-review`（全部子命令） | 同上 |
| 审计字段名 | `ts`/`sid`/`scope`/`decision`/`source`/`argsSha`/… | 历史 JSONL 必须与新 JSONL 同 schema，面板才能混读 |

`wjm` 是旧项目名（作者名缩写）的残留。它出现在**数据与标识层**，不出现在**包名与文档叙述**里；文档提到它时都应说明「历史兼容标识」。

**「自动审核」与「自动审查」两套词并存**（承旧，本版按现状固化，不做统一）：侧栏入口、面板标题、插件标题（`meta.title`）用「自动审核」；命令帮助、`doctor` 自检输出、拦截提示与配额文案沿用「自动审查」。两者指同一个东西，看到不同说法不是 bug。文档叙述统一用「自动审核」指插件、用「审查」指动作（一次判定过程）。

## 3. 迁移步骤

### 3.1 装新

1. 备份 profile 补丁：`~/.dsh/profiles/<profile>/cordis.patch.yml`（复制一份带日期的副本）。
2. `node install.mjs` 看 dry-run 计划，确认无误后 `node install.mjs --apply`。它做四件事：备份 → 把包写进 `dsh.profile.bundles` 并写 `- id: w-auto-review` 行 → **删除**旧的 `- id: wjm-auto-review`（与更早的 `- id: auto-review`）→ `pnpm install`。
3. 手工安装的话：加 `bundles` 条目 + 保证包内有 `dsh.bundle.patch`（第三方 bundle 缺任一条会被**静默忽略**），并删掉旧 `- id:` 行。
4. 重启 DSH（`dsh.client` 与 `dsh.bundle.patch` 都是启动时读入）。

### 3.2 搬配置

把旧 `- id: wjm-auto-review` 块下的 `config:` 整段搬到新的 `- id: w-auto-review` 块下——**字段名与默认值一字未改**，直接搬即可。搬完用左侧栏设置面板打开一次，确认没有「未知字段」告警，然后 `/auto-review doctor` 应九项全绿。

已废弃但可安全保留的键（**在 schema 里**，留着无害、宿主不报错）：`minDeclaredIntentChars`、`ast.shadow`、`webpanel.tokenFile`、`autonomy.unsupervised`。含义见 [../guide/configuration.md](../guide/configuration.md) §11。

`whitelistHintAfter` 不在这份清单里——它 v0.9.20 就整体移除了（schema 与默认值都没有这个键），从旧配置块整段搬过来时直接删掉即可。要达到类似效果用 `toolRules`（按工具指定 `allow`/`rules`/`ai`）或 `trustedTools`。

### 3.3 不用动的东西

`~/.dsh` 下所有 `wjm` 数据文件与目录**原地沿用**：审计、状态、脚本档案、服务定义、面板账本、会话设置、备份。新包直接读旧数据，无需转换。

## 4. 行为变化（只这些）

1.0.0 是**行为保持（behavior-preserving）**的重构：判定顺序、规则口径、提示词、默认值、审计字段全部与 v0.9.44 一致。差异只有三处，且都不是策略变化：

1. **入口与产物**：`lib/index.js` → `dist/index.js`（`tsc` 逐文件 ESM）；客户端与面板页改由 `esbuild` 打包。
2. **文件切分**：单文件 ≤800 行（硬上限 900）、单函数尽量 ≤150 行；`lib/rules.js`（3795 行）拆成 `src/rules/*`，`lib/webpanel/page.js`（2689 行）拆成页面模块。逐文件映射见 [module-map.md](module-map.md)。
3. **文档结构**：按 DSH 插件规范重新分类（`guide` / `reference` / `design` / `changelog` / `verification`），过程产物不入库。

如果实测发现任何**行为差异**（同一输入不同判定、审计字段缺失、面板字段错位），那按缺陷处理，不当作「重构的正常变化」。验收记录见 [../verification/](README.md)。

## 5. 回滚

1. 卸载本包（或从 `bundles` 与 `cordis.patch.yml` 删掉 `- id: w-auto-review`）。
2. 把备份的 profile 补丁覆盖回去（旧行 id `wjm-auto-review` 及其 `config:` 段就回来了）。
3. 重装旧包 `dsh-wjm-auto-review`（旧数据从头到尾没动过，因此回滚不丢任何历史）。
4. 重启 DSH。

回滚窗口内新写的审计与档案，旧包可以直接读（同 schema、同路径）。
