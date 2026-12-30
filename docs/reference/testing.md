# 测试与构建

> 怎么跑、跑什么、为什么这么跑。规模数字见本页末「当前规模」。

## 1. 命令

| 命令 | 实际执行 | 作用 |
|---|---|---|
| `pnpm build` | `node scripts/build.mjs` | 构建全部产物：宿主半 `tsc` 逐文件、客户端与面板页 `esbuild`、静态资源复制与样式拼接 |
| `pnpm dev` | `node scripts/build.mjs --watch` | 同上，监听模式 |
| `pnpm typecheck` | `tsc --noEmit` | 只做类型检查不落盘 |
| `pnpm test` | `node scripts/run-tests.mjs` | 唯一测试入口：自行枚举 `test/*.test.mjs` 后单进程执行（§2） |

**跑测试前必须先 `pnpm build`**：测试 import 的是 `dist/**`（构建产物），不是 `src/**`。这是刻意的——测试要验证「真正会被加载的那份代码」，而不是源码的另一种编译结果。

## 2. 为什么测试入口是 `scripts/run-tests.mjs`

`pnpm test` 不写 `node --test …`，而是走一个 runner。它把两个实测踩过的坑固定在脚本里，任何 shell 下口径都一致：

1. **shell glob 不可靠 → 假绿**。`node --test "test/*.test.mjs"` 在 Node 24 下带引号的 glob 不展开，**0 个用例仍然 exit 0**。runner 自己用 `readdirSync` 枚举 `test/*.test.mjs`（按文件名排序保证顺序稳定）后把具体文件清单交给 `node --test`；**枚举为空即失败退出**，不产生空跑的 exit 0。
2. **沙箱禁止派生子进程**。在 DSH 的 `workspace-write` 沙箱里，`node --test` 的默认隔离模式要为每个测试文件 spawn 子进程，而沙箱禁止命名管道 → `EPERM`，整个测试跑不起来（**不是测试失败，是跑不了**）。runner 里硬编码 `--experimental-test-isolation=none`，三平台同一口径。

被信号杀死时 runner 也按失败退出（`res.status ?? 1`），同样不给 exit 0 假绿留口子。

代价是所有测试文件共享一个进程 → **测试文件之间不得依赖模块级可变态**；需要隔离的桩一律用 `test/_fake.mjs` 提供的共享假件工厂（每个用例自己 new 一份），不要用模块顶层的单例。

开发期筛选（runner 自带参数）：

```bash
node scripts/run-tests.mjs webpanel        # 只跑路径包含该子串的测试文件
node scripts/run-tests.mjs --root <dir>    # 指定项目根（runner 自测「失败传播」用）
```

## 3. 测试的硬约束（迁移期与之后都适用）

1. **`test/_fake.mjs`、`test/_context-golden.mjs`、`test/_webpanel.mjs` 是共享桩，不要改语义**。要新桩就新增文件。
2. 迁移到 TS 时**只允许改 import 路径**（`../lib/x.js` → `../dist/x.js`），不改断言、不删用例、不放宽期望值。任何「测试跑不过所以改测试」都必须先在团队里说明并留证据——这是本仓库对「测试被削弱」这条风险（RISK-002，见 [../design/architecture-baseline.md](../design/architecture-baseline.md) §7）的硬防线。例外只有一类：断言「旧文件的字面文本形态」的用例（如 `client-bundle`、`webpanel-page`、`client-registration` 里对 `lib/**` 路径与旧文件名的文本断言），迁移后必须改成断言**新的**产物形态，语义不变。
3. `test/structure.test.mjs` 是**结构闸门**：断言 `src/` 目录规范（全 `.ts`，静态资源白名单除外）、单文件 ≤800 行、无 `enum`/`namespace`/`@ts-ignore`、模块依赖方向（[architecture.md](architecture.md) §2 的单向依赖）、`dsh.client` 结构、`package.json` 的 `exports`/`files`/`dsh.*`、静态资源与样式的构建拼接。它不 import 业务代码，纯读文件；未构建时相关用例 `t.skip` 降级，`pnpm build` 之后是全量断言。
4. 涉及 HTTP 的用例用临时目录 + 随机端口，跑完必须关掉 listener（否则并发/复跑会端口占用）。
5. 不要写依赖真实进程、真实回收站、真实网络、真实日期的用例：Windows/Linux/WSL2 三平台都要能同一套口径跑绿。

## 4. 用例分组（62 个 `.test.mjs` + 3 个共享桩）

62 = 旧项目 v0.9.44 的 61 个测试文件逐个迁移（内容只改 import 路径）+ 新增 `structure`。三个下划线前缀文件是共享桩，不是测试文件，runner 不枚举它们。

| 组 | 文件（示例） | 盯什么 |
|---|---|---|
| 规则层 | `rules`、`rules-wsl`、`rules-remote`、`segmented-shell`、`net-probe`、`ssh-config`、`outside`、`parse-uncertain`、`remote-shell`、`repeat-hint`、`languages` | 放行/拒绝/送审的分类正确，WSL 与远端口径不回归 |
| 审查层 | `review`、`review-ext`、`probe`、`verdict`、`intent`、`signals`、`context-window`、`context-golden`、`context-webpanel` | 路由、payload 构造与裁剪、判定解析、探测轮次、注入特征 |
| 状态与配置 | `config`、`state`、`store`、`session-mode`、`settings-trash` | schema 校验、默认值、令牌桶、缓存隔离、按模式分表 |
| 管道与生命周期 | `pipeline`、`reload`、`doctor`、`command` | 判定顺序、热重载幂等、九项自检、命令解析 |
| 删除与回收站 | `trash`、`delete-tool`、`dir-tool`、`services` | 删除收口、范围护栏、服务状态机 |
| AST | `ast`、`ast-rules`、`aststat` | 解析与 60 条规则、统计口径 |
| 脚本档案 | `ledger`、`scripts`、`scripts-wsl`、`script-analysis` | 哈希复用、WSL 兜底、长脚本分析 |
| 审计与日志 | `audit`、`log`、`context-audit` | 字段完整性、切分、保留策略 |
| 自主模式 | `autonomy`、`unsupervised` | 前提校验、护栏熔断、三种处置 |
| 客户端 | `client-badge`、`client-bundle`、`client-registration`、`client-state-sync`、`client-session-settings`、`client-host-api`、`client-global`、`client-update` | 装配结构、图标、状态总线、会话存储契约、端点编排 |
| 面板 | `webpanel-server`、`webpanel-api`、`webpanel-page`、`webpanel-store`、`webpanel-titles`、`webpanel-toolcalls`、`webpanel-trust`、`context-webpanel` | 安全闸门、只读与动作端点、账本、导出 |
| 更新 | `git-update` | git 固定 commit 解析与版本比较 |
| 结构 | `structure` | §3 第 3 条的全部机械断言（不 import 业务代码） |

**行数门禁不适用于 `test/`**：`test/pipeline.test.mjs`(1763)、`webpanel-page.test.mjs`(1472)、`review-ext.test.mjs`(1215)、`rules.test.mjs`(1115)、`webpanel-api.test.mjs`(828) 都超过 800 行。门禁的目的是约束**运行时加载的模块**（可维护性与加载粒度），测试文件由 runner 枚举、不进 `dist/`；为过门禁去拆用例文件，正是 §3 第 2 条禁止的「动测试」。

## 5. 构建链路与产物

| 产物 | 工具 | 口径 |
|---|---|---|
| `dist/**/*.js`（宿主半） | `tsc`（`tsconfig.json`） | NodeNext 逐文件 ESM，**不打包**：保留目录结构，与 cordis 加载和 DSH HMR「按模块文件路径换盘上代码」的粒度一致（ADR-001） |
| `dist/client/client.js` | `esbuild` | 单文件 **CJS + DSH loader 外壳**：`format: 'cjs'`，`banner`/`footer` 套上 `window.__ModuleLoader__.load('dsh-w-auto-review', …)` 工厂（对齐宿主官方 wrapper），`react`/`react-dom`/宿主 SDK 全部 `external`，由 `dsh.client` 声明注入 |
| `dist/webpanel/page.js` | `esbuild` | 单文件 **ESM**，无 banner/footer：入口自己判断 `document` 存在才引导 DOM，因此可以在 Node 里直接 `import` 断言纯函数层 |
| `dist/webpanel/page.html` | 逐字节复制 | 来自 `src/webpanel/static/page.html`（面板按请求现读磁盘，改完刷新即见） |
| `dist/webpanel/page.css` | **顺序拼接** | `src/webpanel/static/page.css` + `src/webpanel/static/page-advanced.css` 逐字节拼接成**一份**。`page.html` 只引用 `./page.css`（WP-B7 禁止第二个 `<link>`/`@import`），源侧拆两份只是为了过 §4 的行数门禁；`page-advanced.css` **不单独复制、不对外服务** |
| `locale/*.json`、`assets/**`、`icon.svg`、`cordis.patch.yml` | 拷贝/原样 | **不编译**：locale 走 `exports` 暴露，图标是二进制 |

两个 esbuild job 共用 `platform: 'browser'`、`bundle: true`、`charset: 'utf8'`（中文文案不转义成 `\uXXXX`，产物可直接 grep 对账）、`legalComments: 'none'`。`tsconfig.json` 关键项：`target ES2022`、`module/moduleResolution NodeNext`、`lib ["ES2023","DOM"]`、`rootDir src`、`outDir dist`、`strict false`（理由见 [../design/architecture-baseline.md](../design/architecture-baseline.md) 的 ADR-004）、`sourceMap false`、`forceConsistentCasingInFileNames true`。源码内相对 import 一律带 `.js` 后缀（NodeNext 要求，产物即真路径）。

## 6. 平台相关验证

Windows / Linux / WSL2 的验证点（`nodeLinker: hoisted`、`.gitattributes` 强制 LF、UNC/MSYS 路径、回收站三平台、GBK 控制台）见 [platform-compatibility.md](platform-compatibility.md)。`structure.test.mjs` 里跟文档/文本有关的三条断言：`docs/**` 相对链接与本地图片引用全部可解析、`package.json`/`tsconfig.json`/`cordis.patch.yml`/`scripts/build.mjs`/`locale/*.json` 无 UTF-8 BOM、`src/` 无非 `.ts` 文件（静态资源白名单除外）。

## 7. 当前规模

| 项目 | 测试文件 | 用例数 | 结果 |
|---|---|---|---|
| 旧项目 v0.9.44（迁移前基线） | 61 | 793 | 793 通过 / 0 失败（Node v24.x） |
| 本项目 1.0.0（`pnpm build` 后 `pnpm test`） | 62（61 迁移 + `structure`） | 890 | **890 通过 / 0 失败 / 0 跳过** |

890 − 793 = 97 个新增用例，全部来自 `structure.test.mjs` 的结构断言与迁移期补的边界用例；旧用例数只增不减。新增文件也让「未构建时 skip」成为可见信号：`pnpm test` 在未 `pnpm build` 时会有 skip（§3 第 3 条），全绿口径以 `pnpm build && pnpm test` 为准。独立验收账目见 [../verification/README.md](../verification/README.md)。
