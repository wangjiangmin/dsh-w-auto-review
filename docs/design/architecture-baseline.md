# 重构架构基线：dsh-wjm-auto-review v0.9.44 → dsh-w-auto-review v1.0.0（TypeScript）

> 状态：**基线 v1.0（design/t1 产出，队长确认后即为冻结基线）**。
> 依据：旧项目 `dsh-wjm-auto-review` 工作区当前状态（git `0c44c71` + 未提交的 v0.9.42–v0.9.44 改动，package.json version=0.9.44）。
> 旧行为逐项盘点见 [../reference/module-map.md](../reference/module-map.md)。
> 本文是各实施任务（t2–t10）的执行契约：接口与路径以本文为准，偏离走变更（向队长提 CHG）。

---

## 1. 重构目标与非目标

**目标**

1. 迁移为 TypeScript 项目，包名 `dsh-w-auto-review`，版本 `1.0.0`。
2. 按 DSH 插件规范分类存储代码与文档：`src/` 领域分层、`dist/` 构建产物、`test/`、`docs/`（guide/reference/design/changelog/verification）、`locale/`、`assets/`。
3. 拆分超大文件：旧 `lib/` 中 >900 行的 `rules.js`(3795)、`webpanel/page.js`(2689)、`review.js`(2589)、`index.js`(1977)、`client/client.js`(1950)、`ast/index.js`(958) 必须按 [../reference/module-map.md](../reference/module-map.md) 的拆分方案落到 ≤800 行的模块。
4. 功能完全兼容：判定行为、配置字段、审计格式、Web 面板 API、客户端通道、数据文件位置与 Windows / Linux / WSL2 兼容逻辑**全部保持**（详见 §5、§7）。
5. 文档与代码统一：文档只描述当前行为，历史过程产物不迁移（§6）。

**非目标（本期不做）**

- 不改变任何用户可见行为：不加功能、不删功能、不改默认值。
- 不做 TypeScript strict 全量收紧（见 ADR-004）。
- 不重命名历史兼容标识（工具名 `wjm_*`、`~/.dsh` 数据文件名、`/wjm-review` 路由等，见 §5）。
- 不重写算法：规则正则、AST 规则表、提示词按字符级迁移，漂移是首要风险（RISK-001）。

---

## 2. 目标目录规范

```
dsh-w-auto-review/
├── src/                      # TypeScript 源码（领域分层，见下）；不保留 lib/
│   ├── index.ts              # 插件入口：export const name='w-auto-review'、inject、Config；装配 apply
│   ├── shared/               # 基础：无状态工具/类型/信号（signals、paths、text、hashing、describe-call、languages、types 共 7 文件；tool-context 已归 integrations/）
│   ├── config/               # Config schema + DEFAULTS（defaults.ts 同文件放 schema 与 DEFAULTS；index.ts 为读取入口）
│   ├── state/                # 会话状态/配额/缓存（三者同在 state.ts）/store + 自治 autonomy + 无人监管 unsupervised（入口 index.ts）
│   ├── audit/                # 审计日志、审计记录、送审上下文序列化
│   ├── ledger/               # 脚本记录表（内容哈希 → 结论/分析报告）：ledger.ts 实现 + index.ts barrel
│   ├── tools/                # 模型可调用工具：wjm_delete / wjm_service / wjm_request_dir + 服务管理器
│   ├── recycle/              # 回收站内化实现（Windows/POSIX/macOS），入口 index.ts
│   ├── trash/                # shell 删除解析与回收站路径判定（analyzeDelete/pathInside），入口 index.ts
│   ├── rules/                # 规则层（classify 各阶段、只读白名单、远端感知、逐段判定…）
│   ├── ast/                  # tree-sitter 引擎、结构抽取、规则表、统计
│   ├── review/               # AI 审查：路由/payload/verdict/探测/上下文窗口/长脚本分析/remote-shell
│   ├── pipeline/             # 判定编排链（§module-map 3 的顺序契约），入口 index.ts
│   ├── commands/             # /auto-review 子命令，入口 index.ts（由 dist/commands/index.js 导入）
│   ├── doctor.ts             # 九项自检（单文件，顶层）
│   ├── integrations/         # 与宿主/其它插件的接线：panel 挂载、git-update、session-settings 解析、tool-context
│   ├── webpanel/             # Web 面板：server/api/store/trust/titles/tool-calls + api/（按端点 10 文件，入口 api/index.ts，兼容层 api.ts）+ page/（page/model.ts = 纯函数汇总出口、page/model/ 8 文件、entry.ts = 浏览器入口）+ static/（page.html、page.css、page-advanced.css）
│   └── client/               # 客户端：loader.ts（esbuild 入口）/index.ts（出口）/app.ts + ui/（徽标、会话面板、全局设置、自更新等 10 文件）+ 宿主侧 host-api/host-panel/host-session/host-support/host-update/global-config(+schema/+patch)/panel-runtime/session-settings
├── dist/                     # 构建产物（宿主半 tsc 逐文件 + 浏览器半 bundle，见 §3）；files 段为 10 项（dist、docs、!docs/**/tmp、locale/*.json、cordis.patch.yml、icon.svg、install.mjs、README.md、assets），由 structure 测试 deepEqual 断言
├── test/                     # node:test 用例（*.test.mjs），import 一律指 ../dist/**.js，不 import src
├── docs/                     # 文档（分类规范见 §6）
├── locale/                   # en.json / zh.json（DSH bundle 本地化，随包发布）
├── assets/                   # icons（wjm-default/off/unsupervised.png，文件名保留）
├── scripts/                  # 构建与开发辅助脚本（audit 探针脚本不迁移，见 §6）
├── cordis.patch.yml          # bundle 行：- insert: - id: w-auto-review
├── icon.svg
├── package.json  tsconfig.json  scripts/build.mjs  install.mjs
├── pnpm-workspace.yaml       # nodeLinker: hoisted（保留，见 §7 兼容矩阵）
└── .gitattributes            # 仓库内一律 LF（保留）
```

> **宿主编排没有 `src/host/` 目录**（队长裁定）：入口与装配在根 `src/index.ts`，判定链在 `src/pipeline/`，子命令在 `src/commands/`，自检是顶层 `src/doctor.ts`，接线在 `src/integrations/`，自治与无人监管在 `src/state/{autonomy,unsupervised}.ts`。历史文档若出现 `src/host/**` 一律按上表改写。

硬性结构约束（由 t10 的结构测试把门）：

- `src/**/*.ts` 每个文件 ≤900 行（目标 ≤800，见 §4）；不存在 `src/**/index.ts` 转发空壳之外的循环依赖。**结构测试实际按 800 行判失败**（注释保留「目标 800 / 硬上限 900」的口径说明），落盘后 src 下最长文件为 `client/ui/global-settings.ts` 714 行，全部达标。
- 源码目录**不得**出现 `lib/`；运行时不引用任何 `src/`、`test/` 路径。
- `test/` 只允许 `import '../dist/…'`（结构测试正则检查 `from '../`）。
- 静态页面资源落点 `src/webpanel/static/`（`.html/.css` 由结构测试白名单放行，**不受行数门禁**）：`page.html` 构建期逐字节复制到 `dist/webpanel/`；css 按 `page.css` + 全部 `page-advanced.css`/`page-*.css` 的**文件名顺序拼接**成单个 `dist/webpanel/page.css`（页面只允许一个 css link，结构测试断言拼接结果与 link 集合）。`server.js` 的 `staticDir = dirname(import.meta.url)` 语义不变（现读磁盘，改前端刷新即生效）。
- 行数门禁**只约束 `src/**.ts`**：`test/` 下迁移过来的对账测试有 5 个 >800 行（最长 1763 行），不拆分——拆分会削弱「用例名集合逐条对账」的行为等价闸门（见 [../reference/testing.md](../reference/testing.md) §4）。

---

## 3. 构建与加载链路（ADR）

见 §9 ADR-001/002/003 的决策与代价。要点：

| 产物 | 生成方式 | 说明 |
|---|---|---|
| `dist/**.js`（宿主半） | `tsc` 逐文件编译，`module/moduleResolution: NodeNext` | dist 目录与 src 一一对应；cordis 从 `main: ./dist/index.js` 挂载；DSH HMR 按模块文件路径换盘上代码，逐文件产物保持旧「改一个模块只重换该模块」的热重载粒度 |
| `dist/client/client.js` | `esbuild` 单文件 **CJS 工厂**（`format: cjs`，用 `banner`/`footer` 套 DSH ClientModuleRegistry 约定） | 浏览器半：`window.__ModuleLoader__.load({ id: '<package.json name>', factory })`——`id` 由构建脚本读 `package.json` 的 `name`（`CLIENT_ID = PKG.name`），不硬编码；外部化清单 `ALWAYS_EXTERNAL = ['react','react-dom','react/jsx-runtime','web-tree-sitter','@vscode/tree-sitter-wasm']`，运行时由宿主提供，绝不把依赖打进浏览器包；两个 job 共用 `platform: 'browser'`、`target: ['es2022']`、`charset: 'utf8'`（中文文案不转 `\uXXXX`，测试按中文字面量断言）；`dsh.client.inject` 与 `exports["./client"]` 声明不变（client-bundle.test 闸门） |
| `dist/webpanel/page.js` | `esbuild` 打包 `src/webpanel/page/`（入口 `entry.ts`，候选亦认 `main.ts`/`index.ts`）→ 单文件 ESM（不套 loader 外壳：入口自己判断 `document` 存在才引导 DOM，以便在 Node 里直接 import 断言） | 页面保持「零构建、零外链、零依赖、只用 textContent」约束（INV-WP-6）；纯函数层必须继续导出（`page/model.ts` 汇总出口），供 node --test 断言 |
| `dist/webpanel/page.html` `page.css` | 源在 `src/webpanel/static/`：html 逐字节复制；css 由 `page.css` + 全部 `page-*.css` 按文件名顺序**拼接**成单个 `dist/webpanel/page.css` | server 按请求现读磁盘（v0.8.4 语义：改前端刷新即生效）。页面只允许一个 css link，所以拆分出的 `page-advanced.css` 不单独服务；结构测试逐字节断言拼接结果与 link 集合 |
| `locale/`、`assets/`、`icon.svg`、`cordis.patch.yml` | 不编译，原样随包发布 | `exports` 的 `.` 与 `./client` 改指 `dist/`；`assets/icons/*.png` 由 host-api 按插件根下 `assets/icons` 读取（文件名保留 `wjm-*`） |
| AST wasm | **不进任何产物** | `web-tree-sitter` 与 `@vscode/tree-sitter-wasm/wasm/*.wasm` 由宿主半运行时按 `node_modules` 解析路径加载（`require.resolve`），两个依赖版本必须钉死 |

`package.json` 关键声明（t2 落地）：

```jsonc
{
  "name": "dsh-w-auto-review",
  "version": "1.0.0",
  "type": "module",
  "main": "./dist/index.js",
  "exports": {
    ".": "./dist/index.js",
    "./client": "./dist/client/client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "immediately": true,
      "inject": ["@deepseek-ai/dsh-client-ui-conversation", "@deepseek-ai/dsh-client-ui-sidebar"] },
    "compatibility": { "dshReleases": { "0.2.2-rc.5": "compatible" } }
  },
  "engines": { "node": ">=22" }
}
```

依赖不新增：`@deepseek-ai/cosmokit`、`@deepseek-ai/schemastery`、`@vscode/tree-sitter-wasm@^0.3.1`、`web-tree-sitter@0.25.10`（版本必须钉死，wasm 行为随版本漂移）。新增 devDependencies 仅 `typescript`、`esbuild`、`@types/node`。

---

## 4. 代码规范

1. **文件规模**：每个 TS 文件目标 ≤800 行，**硬上限 900 行**（结构测试按换行计）。**落地的结构测试按 800 行即判失败**（口径写死在 `test/structure.test.mjs`，比本条更严，以免「留着 850 行继续长」）；落盘后 `src/` 最长文件是 `client/ui/global-settings.ts` 714 行，全部达标。拆不动的（如规则表常量）拆成独立数据模块。门禁只统计 `src/**/*.ts`：`.html/.css` 走白名单放行，`test/` 不受限（见 §2）。
2. **函数规模**：单函数尽量 ≤150 行；超出时按阶段/职责拆函数（旧 `classify`、`apply`、`buildPayload` 已有阶段化先例，照此办理）。
3. **类型**：导出的公共 API（跨模块 import 的函数/类/常量）必须有显式参数与返回类型；模块内部私有函数允许推断。共享形状集中在各领域 `types.ts`。
4. **模块系统**：ESM + `module/moduleResolution: NodeNext`；**源码 import 一律写 `.js` 后缀**（TS 文件、指向 tsc 产物），与 DSH 宿主 cordis 的纯 ESM 加载方式一致。
5. **`strict: false` 的渐进迁移理由**：46107 行（`lib/` 28269 + `test/` 17838）运行了 40+ 个版本的 JS 直译 TS，一次性开 strict 会产生数千个 `possibly undefined` 报错，逼出大量无依据的 `!` 断言——这比错误本身更危险。策略：本次以「行为等价」为唯一目标收编类型；后续按目录逐个打开 `noImplicitAny` → `strictNullChecks`（登记为遗留事项，不在 1.0.0 范围）。
6. **禁用**：`enum`、`namespace`（DSH 插件生态按纯 ESM tree-shake 约定；常量联合类型 + `as const` 对象替代，旧代码本就全是字符串联合）。禁止 `@ts-ignore`，确需压制用 `@ts-expect-error` + 中文原因。
7. **注释与文档语言**：注释、JSDoc、提交说明、文档一律中文；标识符保持英文。文件头保留旧项目风格的职责块注释（说明归属领域与契约出处）。
8. **禁止**在模块顶层做副作用（旧 `index.js` 约定：「无顶层副作用，apply 内部才注册监听与命令」）；客户端 loader 入口例外（`window.__ModuleLoader__.load` 本身即入口）。

---

## 5. 兼容性决策：改什么、留什么

### 5.1 本次变更的标识（新增面）

| 项 | 旧值 | 新值 | 影响 |
|---|---|---|---|
| npm 包名 | `dsh-wjm-auto-review` | `dsh-w-auto-review` | bundle 登记名、更新通道、`host-api` 内 `PLUGIN_NAME` 常量同步 |
| 版本 | 0.9.44 | **1.0.0** | changelog 开新篇 |
| cordis 行 id | `wjm-auto-review` | `w-auto-review` | `cordis.patch.yml` `- insert:` 行与 `src/index.ts` `export const name` 必须同值；**profile 里按旧 id 写的覆盖块会失效**，迁移步骤写入 guide/install（RISK-005） |
| 客户端 loader id | `dsh-wjm-auto-review` | `dsh-w-auto-review` | `window.__ModuleLoader__.load({ id })`；旧缓存条目由 DSH 按新包名重新注册 |
| `package.json` `files` | lib+docs+… | dist+docs+locale+assets+… | 发布产物 |

### 5.2 保留的历史兼容标识（**不得改名**，均需在文档中注明为历史兼容标识）

| 类别 | 标识 | 出处 |
|---|---|---|
| 模型工具名 | `wjm_delete`、`wjm_service`、`wjm_request_dir` | 会话历史、AGENTS 提示、审计数据都按名字关联 |
| Web 路由 | `/wjm-review`（`webpanel.routePrefix` 默认值）、`/api/*`、`/api/plugin/*` 全部端点 | 用户书签、客户端 resolvePrefix、文档 |
| 配置默认值 | `stateFile=~/.dsh/auto-review-wjm.json`、`logDir=~/.dsh/logs/wjm-auto-review`、`scriptLedger.file=~/.dsh/auto-review-wjm-scripts.json`、`webpanel.actionLog=~/.dsh/wjm-review-panel.jsonl`、服务定义 `~/.dsh/auto-review-wjm-services.json` | 已有用户数据，改路径=数据丢失 |
| 存储目录 | `~/.dsh/storages/wjm-auto-review/session-settings.json`、`panel-runtime.json` | 会话覆盖/面板运行时状态 |
| 环境变量 | `WJM_PANEL_RUNTIME_FILE`、`WJM_RUNTIME_FILE`、`WJM_REVIEW_SESSION_SETTINGS_FILE` | 测试与多实例通道 |
| 浏览器侧 | `window.__WJM_REVIEW_PREFIX__`、`localStorage['wjm-review.prefix']` | 前缀注入约定 |
| 图标文件名 | `assets/icons/wjm-default.png`、`wjm-off.png`、`wjm-unsupervised.png` | `ICON_FILES` 常量与 `/api/plugin/icon/<state>` |
| 审计品牌前缀 | `[auto-review] `（`BRAND`） | 面板解析与用户脚本 |
| 审计定位符 | `<YYYY-MM-DD>/<sid>#<i>` | 用户已养成的「贴定位符」工作流 |
| 判定/审计字段 | 审计行 JSON 字段名（`argsRaw`、`scripts`、`sandbox.original`、`modeSource`…）全部不变 | 面板、`scripts/audit` 分析、外部脚本 |

> 文档统一口径：`wjm` 前缀是项目旧名 `dsh-wjm-auto-review` 的缩写，作为**历史兼容标识**永久保留；新文档首次出现处加此说明。

---

## 6. 文档分类规范

```
docs/
├── README.md          # 总索引 + 分类规范（本文件所在体系）
├── guide/             # 使用者：安装、配置字段、命令、策略、面板/徽标、脚本档案、诊断、开发热重载
├── reference/         # 开发者/排查者：架构与判定顺序、模块地图、配置契约、模块契约、审计日志、威胁模型、平台兼容、测试、迁移说明
├── design/            # 设计基线：本文件（+ 后续仍然有效的新活设计）
├── changelog/         # 新版说明（v1.0.0）+ 旧历史归档说明（v0.x 不进新仓库，指回旧仓库）
└── verification/      # 本次重构的独立验收报告（t13）
```

规则：

1. **不迁移的过程产物**：`docs/reports/`、`docs/reviews/`（含 `tmp/` 80+ 个探针脚本与日志）、`docs/verification/tmp/`、`docs/verification/scripts/`、`docs/design/v0.7.*` 系列、`docs/想法.md`、`docs/改进点.md`、`docs/使用中发现的问题.md`、`docs/design/improvements-1217.md`、`tmp-verify/`——全部留在旧仓库，新仓库不复制。
2. **旧设计稿同样不迁移**（`webpanel-plan.md` 69 KB、`context-window-redesign-v0.2.md` 44 KB、`ast-upgrade.md` 30 KB、`autonomy.md` 10 KB、`overview.md` 88 KB、`context-window-redesign.md`、`context-linear-example.json`）：它们记的是 v0.7–v0.9 **已经落地**的方案推演，通篇以 `lib/**` 路径与「待落地」口径书写——迁进来就同时存在两份「当前设计」且互相冲突。其结论已由 [../reference/architecture.md](../reference/architecture.md)、[../reference/config-contract.md](../reference/config-contract.md)、[../reference/contract.md](../reference/contract.md) 承接；推演原文留在旧仓库 `dsh-wjm-auto-review/docs/design/`。新仓库 `design/` 只收本次重构基线与后续仍然有效的新设计。
   - **唯一例外**：`context-window-example-v0.2.json` **必须迁移**——它不是设计稿而是 `test/context-golden.test.mjs` 读取的 golden 夹具（路径写死在测试里），内容逐字节不得改动（RISK-001 闸门）。`design/images/badge-icons-transparent.png` 也迁移：它是 `guide/client.md` 里三态图标出处的配图（旧项目里是中文文件名，迁入时改 ASCII 名）。
3. **changelog**：新仓库 `changelog/` 只放 `README.md`（规范 + 归档指路）与 `v1.0.0.md`（重构说明）。v0.2–v0.9.44 的 64 个历史文件留在旧仓库 `docs/changelog/`。
4. **guide 页以读者意图重排**（与旧 9 页的映射见 [../reference/module-map.md](../reference/module-map.md) §4：旧 `client-badge.md` + `client-settings-panel.md` 合并为 `client.md`，新增 `quickstart.md` / `policies.md` / `delete-and-recycle.md` / `service-management.md` / `panel.md`）；文档描述当前行为，与代码冲突时先修 guide 再提代码 CHG。
5. 文件名用 ASCII 小写连字符；旧 `docs/reference/审查流程图-v2.md` → `reference/review-flow.md`（v1 `审查流程图.md` 不迁），旧 `docs/权限架构图.drawio.svg`（旧项目放在 docs 根）→ `reference/diagrams/permission-architecture.drawio.svg`，旧 `docs/images/AI审查插件-三图标-…-透明背景.png` → `design/images/badge-icons-transparent.png`。
6. 所有文档相对链接与本地图片引用必须可解析——已由 `test/structure.test.mjs` 把「docs 链接可解析」变成 CI 断言（不只是 t12 的人工检查项）。

---

## 7. Windows / Linux / WSL2 兼容矩阵与验证点

| # | 维度 | 行为（迁移后必须保持） | 代码位置（新） | 验证点 |
|---|---|---|---|---|
| C1 | 路径分隔符 | 判定层同时接受 `\` 与 `/`；`path.win32`/`path.posix` 显式选择（platform 参数注入） | `shared/paths.ts`、`trash/index.ts` | 单测含双分隔符用例；`rules-wsl.test.mjs` 全绿 |
| C2 | UNC `\\wsl.localhost\`、`\\wsl$\` | `wslUncPathOf` 把 Linux 目标转 UNC（供 DSH 沙箱与面板显示），`parseWslUncPath` 反向解析；两种前缀都识别 | `review/wsl.ts`、`commands/status.ts` 的 `absoluteScriptPath` | `test/rules-wsl.test.mjs`、`scripts-wsl.test.mjs`；WSL2 实测 `\\wsl.localhost\arch\...` 脚本读取 |
| C3 | MSYS 盘符 | `cd /c/Users/...` → `C:\Users\...`，累积 `cd` 解析脚本路径（v0.9.9） | `commands/status.ts`（absoluteScriptPath）、`review/script-refs.ts` | 用例：相对路径 + 多层 cd 后 `scriptRefs` 不误报 missing |
| C4 | 回收站 | Windows 内联 PowerShell + Shell API（**不落盘脚本**，v0.9.35）；Linux FreeDesktop/XDG；macOS `~/.Trash`；失败拒绝、绝不回退永久删除 | `recycle/index.ts` + `recycle/limits.ts` + `recycle/windows.ts`/`posix.ts` | Windows 真实回收站多文件冒烟；Linux XDG 目录断言；`trash.test.mjs`、`delete-tool.test.mjs` |
| C5 | shell 方言 | bash/pwsh/cmd 工具名映射语言；逐段判定只拆 `;`/换行/`&&`/`||`；PowerShell 转义引号切分（v0.9.1 修复）不回潮 | `rules/shell-segmented.ts`、`rules/shell-lex.ts`（切分与不确定度）、`rules/shell-readonly.ts`（isDeleteOnlyShell）、`trash/index.ts`（splitTopLevel） | `segmented-shell.test.mjs`、`trash.test.mjs` 回归用例 |
| C6 | CRLF/LF | 仓库内一律 LF（`.gitattributes` 保留）；运行时解析脚本/文本按内容不受换行影响（BOM/CRLF 混排不因转译改变） | `.gitattributes`、各解析函数 | 迁移 diff 检查：解析函数不得引入 `\r` 相关改动 |
| C7 | 大小写 | Windows 路径比较大小写不敏感、Linux 敏感——所有 `pathInside`/包含判断继续按 platform 分支 | `trash/index.ts`（`pathInside`）、`rules/paths.ts`（withinAnyRoot/normalizePosixPath/posixRootOfUnc） | 用例覆盖大小写混写路径 |
| C8 | 安装链路 | `pnpm-workspace.yaml` 保持 `nodeLinker: hoisted`（Windows 无符号链接权限时 `link:` 安装报 `ERR_PNPM_EPERM`，README 实测） | 根目录 | 全新目录 `pnpm install` 无符号链接 |
| C9 | 测试沙箱 | 测试必须能跑在 DSH workspace-write 沙箱：`node --test --experimental-test-isolation=none`（spawn 子进程否则 EPERM） | `test/` | `pnpm test` 在 DSH 会话内全绿 |
| C10 | 会话日志 zstd | 面板 M5「显示工具调用」读 `session.v4.jsonl(.zstd)`（Node 22 `zlib` 能力） | `webpanel/tool-calls.ts` | `webpanel-toolcalls.test.mjs` |
| C11 | homedir | 一律 `os.homedir()`/`expandHome`，不读 `$HOME` 字面量；Windows `USERPROFILE` 正确展开 `~/.dsh/...`；`%TEMP%`/`%LOCALAPPDATA%\Temp`/`/tmp`/`/var/tmp`/`/dev/null` 都在默认 `trustedPaths` | `shared/paths.ts`（`expandHome`） | `expandHome` 用例；doctor 输出路径断言 |
| C12 | WSL 脚本正文读取 | 工作区在 WSL（UNC）而宿主是 Windows 时 `fs` 直读可能因 9P 失败 → `wsl.exe -d <发行版> -- cat <Linux 路径>` 兜底；两种读法都失败再用 `wsl.exe … test -f` 判存在性，存在则记 `unresolvedScripts`（`unreadable`）按失败策略兜底，**不静默当空脚本** | `review/script-refs.ts`（`wslFallback: auto`） | `script-refs` 的 wslFallback 用例 |
| C13 | 进程与信号 | 停止服务按 `uid` 记录的 pid 关闭，不 `taskkill /T` 乱杀；插件重启后按 pid 存活刷新状态；POSIX 下不等价假设 `SIGTERM` 一定生效（有 `stopCommand` 优先用它） | `tools/services.ts`、`tools/service.ts` | 服务用例只断言状态机，不依赖真实进程 |
| C14 | 面板地址 | `url` 由宿主从请求 `Host` 头派生（含端口与前缀），不是浏览器 `location` → 反向代理/端口转发下也是用户实际地址 | `client/host-api.ts` | `host-api` 的 origin 派生用例 |

> 本矩阵与面向用户展开的 [../reference/platform-compatibility.md](../reference/platform-compatibility.md) 保持同一编号（C1–C14）；新增维度时两处一起加行。

**发布前验证矩阵**（t10/t13）：Windows 原生 Node ≥22 全量测试 + WSL2 (Ubuntu) 全量测试 + Linux 路径单测；Windows 真实回收站冒烟与面板回环访问为人工门控项。

---

## 8. 风险清单

| ID | 风险 | 等级 | 触发条件 | 缓解/拦截 | 责任 |
|---|---|---|---|---|---|
| RISK-001 | **行为漂移**：正则/白名单/提示词在转译中被「顺手优化」 | S0 | 任何 rules/review/ast 文件的非机械改动 | 逐字符迁移 + 以旧项目 `test/rules*.test.mjs`、`pipeline.test.mjs`（100 项）、`context-golden`（golden 上下文对拍）为闸门；golden 文件不许改期望值 | rules/review + t13 抽查 diff |
| RISK-002 | **测试被削弱**：为过构建删用例/改断言/skip | S0 | t10 迁移 64 个测试文件时 | 基线清点：61 个 test 文件、`node --test` 通过数 ≥ 旧项目当前值（迁移前先跑旧项目全量作为基线）；t12/t13 对比 test 名清单，只允许「改 import 路径」类 diff | builder；t13 复算 |
| RISK-003 | **bundle 差异**：client/page esbuild 产物运行时行为与旧单文件不一致（loader id、顶层 this、React require、CSP） | S1 | 客户端/面板构建改动 | `client-bundle/registration/page` 测试按 DSH ClientModuleRegistry 同规则断言；产物在 DSH 里人工开面板走查 M1–M7/D1–D8 | client/webpanel + 队长人工门控 |
| RISK-004 | **未安装验证**：只测不装，装进 profile 才暴露资源/路由/更新链问题 | S1 | 交付前 | 本团队**无权安装插件**（协作约束）：t2–t10 只做 `install.mjs --apply` 前的 dry-run 级校验 + 结构测试；真实安装验证列为交付后用户动作，写入 verification 报告的「未验证项」 | design 在报告中如实标注 |
| RISK-005 | cordis 行 id 改名致 profile 旧覆盖块失效、双插件并存审查双跑 | S1 | 用户同时装了新旧包 | install.mjs 清理旧 `- id: wjm-auto-review` 块（沿用清 `auto-review` 旧块的逻辑）；guide/install 写明「装新卸旧」步骤与回滚（RB-001） | builder |
| RISK-006 | `strict:false` 掩盖 undefined 回归 | S2 | 转译漏标类型 | 公共 API 强制显式类型（§4.3）+ 全量测试；遗留事项登记后续收紧 | 各 owner |
| RISK-007 | 热重载流程变化：HMR 换的是 `dist/**`，改 `src` 不先构建则「改了没生效」 | S2 | 开发期 | dev 脚本 `pnpm dev` = tsc --watch + esbuild --watch；`guide/dev-hot-reload.md` 重写为新流程 | builder + design |
| RISK-008 | 更新链断裂：`PLUGIN_NAME`、git-update spec、registry 名不同步 | S2 | 改包名漏改常量 | `git-update.test.mjs` + `client-update.test.mjs` 以新包名断言；host-api 详情面板显示新包名 | host/client |
| RISK-009 | 行数/结构闸门误伤（page.css、常量表） | S3 | 结构测试口径 | 闸门只统计 `src/**/*.ts`；css/html 豁免但在 t12 检查注释完整 | builder |

**回滚预案 RB-001**：新项目全程在独立目录开发，旧项目不动；任何阶段出问题 = 停用新目录、旧插件照常可用。发布后回滚 = profile bundles 换回 `dsh-wjm-auto-review` + 恢复备份的 cordis.patch.yml（install.mjs 已有备份机制，迁移复用）。

---

## 9. 架构决策记录（ADR）

- **ADR-001 宿主侧用 tsc 逐文件编译到 dist，不用单 bundle**。备选：esbuild 打一个 index.js。代价：产物多、要拷贝静态资源。理由：64 个测试深导入 37 个模块，逐文件产物路径 1:1 最省改造；DSH HMR 按文件路径替换模块（旧 lib 就是多文件热换）；可逆性好（后续想 bundle 只改构建脚本）。
- **ADR-002 客户端与面板页面用 esbuild 单文件 bundle**。理由：浏览器半受 DSH ClientModuleRegistry 与严格 CSP 约束，必须零依赖单文件 + `window.__ModuleLoader__.load` 约定；面板页「零外链」是安全边界（threat-model）不可放弃。代价：source map 需随包关闭或内联调试用。
- **ADR-003 测试保持 `test/*.test.mjs`（JS），import dist**。备选：测试也转 TS（tsx/vitest）。代价：测试无类型提示。理由：`node:test` 直跑 dist 是**零新依赖**且能验证真实发布产物；64 个文件转 TS 的机械改动本身就是 RISK-001/002 的暴露面。
- **ADR-004 `strict:false` 渐进迁移**：见 §4.5。
- **ADR-005 目录按领域分层、`src/client` 保留宿主侧半（host-api 等）**。备选：把 host-api/global-config 挪到 `integrations/`。理由：这组文件是「客户端通道的宿主端」，与徽标/弹层强内聚且由 client owner（t9）统一负责，避免跨 owner 拆文件；`webpanel/server` 与 `integrations/panel.ts` 通过 import 消费（现状见 `src/integrations/panel.ts`），依赖方向 client 不反向依赖宿主编排层（`index.ts`/`pipeline`/`integrations`）。
- **ADR-006 历史标识全保留**：见 §5.2 表；改名收益小、数据兼容成本高。

---

## 10. 对下游任务的硬约束（摘要）

| 任务 | 关键约束（详见 [../reference/module-map.md](../reference/module-map.md) 对应行） |
|---|---|
| t2 scaffold | `exports`/`dsh`/`engines` 按 §3；tsconfig NodeNext + strict:false；pnpm hoisted；.gitattributes LF；esbuild 两个 browser target |
| t3/t6 foundation | `state.js` 令牌桶/缓存判定语义零改动；recycle 三平台分支逐字符迁移；工具名/描述文案（中文）原文保留 |
| t4 rules | 拆分不得改变 classify 阶段顺序；`whitelist:*`/`ask:*`/`deny:*` 规则 id 字符串不变 |
| t5 review | SYSTEM_PROMPT、注入特征、WSL UNC、探测硬限（64KB/20 次等）不变；context-window golden 测试必须先迁先绿 |
| t7 host | `export const name = 'w-auto-review'`、inject 六项不变；判定顺序（module-map §3）不得增删；`/auto-review` 子命令集合与帮助文案不变 |
| t8 webpanel | API 形状、错误码（400/401/403/404/405/409/415/500）、安全头、回环/DSH 鉴权边界不变 |
| t9 client | loader id `dsh-w-auto-review`；slot 名（`conversation.session.header.actions`、`sidebar.panellist`、`shell.overlay`、`plugins.detail.*`）不变 |
| t10 test | 先跑旧项目全量记录基线（文件数/用例数），迁移后逐项对账；新增结构测试（行数、import dist、无 lib/、无 enum/namespace） |
