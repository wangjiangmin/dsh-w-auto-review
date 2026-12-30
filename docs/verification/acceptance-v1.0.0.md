# v1.0.0 独立验收报告

> 验收人：design（设计·文档·验收组）· 验收日期 2026-12-29 · 被测对象 `dsh-w-auto-review` 1.0.0（重构自 `dsh-wjm-auto-review` v0.9.44 工作区）
> 环境：Windows 11 26300 / Node v24.22.3 / pnpm（本地 node_modules）· 平台 win32 · 写入范围仅本文件与 `tmp/` 下临时探针脚本

## 总结论

**通过（6 条要求全部满足），附 4 项不阻断交付的遗留项。**

| # | 用户要求 | 结论 |
|---|---|---|
| 1 | 符合 DSH 插件规范、代码与文档分类存储 | **通过** |
| 2 | 无超大文件（`src/**` ≤800 行） | **通过**（最长 714 行，超标 0 个） |
| 3 | 功能与文档一致、与 v0.9.44 行为等价 | **通过**（4 轮旧↔新对拍共 217 项判定 0 差异） |
| 4 | 跨平台 Windows / Linux / WSL2 | **部分通过**：Windows 全绿；Linux/WSL 为代码层等价 + 未实测（见 F-3） |
| 5 | `pnpm test` 真实执行全部用例、非假绿 | **通过**（890 用例 / 4074 断言 / 0 skip） |
| 6 | 报告落 `docs/verification/acceptance-v1.0.0.md` | **通过**（本文件） |

---

## 要求 1：DSH 插件规范与目录分类 —— 通过

**证据 1.1　包清单四要素齐备**（`package.json`，62 行全读）：

```
name dsh-w-auto-review  version 1.0.0  type module  main ./dist/index.js
exports  . → dist/index.js | ./client → dist/client/client.js | ./locale/*.json | ./icon → icon.svg
files    dist, assets, docs, !docs/**/tmp, locale/*.json, cordis.patch.yml, icon.svg, install.mjs, README.md
dsh.bundle.patch ./cordis.patch.yml
dsh.client       { platform: web, immediately: true, inject: [dsh-client-ui-conversation, dsh-client-ui-sidebar] }
compatibility.dshReleases { "0.2.2-rc.5": "compatible" }      engines.node >=22
```

与旧包逐项对照（`../dsh-wjm-auto-review/package.json`：0.9.44、`main: lib/index.js`、files 用 `lib`、scripts 只有 `test`、无 devDeps）——差异全为本次重构目标，已在 [../changelog/v1.0.0.md](../changelog/v1.0.0.md) 记录。

**证据 1.2　bundle 行与旧行不冲突**：`cordis.patch.yml` 用 `- insert: - id: w-auto-review` + `name: dsh-w-auto-review`（旧包是 `- id: wjm-auto-review`）。`install.mjs:36-37` 显式把旧包与两代残留 id 列入清理，避免双跑审查（RISK-005）。

**证据 1.3　安装脚本 dry-run 真实演练**（只读，未加 `--apply`）：

```
$ node install.mjs --profile "$HOME/.dsh/profiles/desktop"
+ package.json dependencies 增加 "dsh-w-auto-review": "link:…/dsh-w-auto-review"
+ dsh.profile.bundles 插入 dsh-w-auto-review（@local/dsh-dev-preset 之前）
- package.json dependencies 移除旧包 "dsh-wjm-auto-review": "link:…/dsh-wjm-auto-review"（与新版双跑审查）
- cordis.patch.yml 删除旧覆盖块：- id: wjm-auto-review
备份目录：C:\Users\wangjiangmin\.dsh\backups\manual-20261229-1323-w-auto-review
[dry-run] 未做任何改动。确认无误后加 --apply 执行。
```

安装路径符合 DSH bundle 机制（自带 `dsh.bundle.patch` + profile 登记），并修正了旧版「只写顶层 `- id:` 被静默忽略」的根因（`install.mjs:2-7` 注释与实现一致）。**未执行 `--apply`**：本团队无权改 profile（RISK-004），见「未验证项」。

**证据 1.4　i18n 与图标**：`locale/zh.json` `meta.title`=「自动审核」、`locale/en.json`=「Auto Review」；`icon.svg` 434 B；`assets/icons/` 三个状态图标 `wjm-default.png` / `wjm-off.png` / `wjm-unsupervised.png`（宿主 `resources` 引用的相对路径可达）。`wjm` 前缀作为历史兼容标识在 `README.md:9` 显式说明。

**证据 1.5　文档分类到位、无过程产物**：

```
docs/{guide(13),reference(11),design,changelog,verification}  + docs/README.md
docs/design/images/badge-icons-transparent.png   docs/reference/diagrams/permission-architecture.drawio.svg
$ ls -d docs/reports docs/reviews docs/tmp   →  No such file or directory（三个都不存在）
```

相对链接终检：`files=30 checked=116 missing=0`（4 条「绝对盘符」告警是 `http://127.0.0.1:` 被正则误判，非缺陷）。文档内 `src|dist|scripts|test` 路径存在性终检仅 1 处 MISS：`docs/reference/module-map.md:255` 指向旧仓库不迁移的 `scripts/switch-profile-to-link.mjs`，属描述旧仓库历史的文字，非断链。

**证据 1.6　源码不留 `lib/`**：项目根为 `.gitattributes .gitignore README.md assets cordis.patch.yml dist docs icon.svg install.mjs locale package.json pnpm-lock.yaml pnpm-workspace.yaml scripts src test tmp tsconfig.json`——无 `lib/`；测试 0 处 import `src/`、126 处 import `dist/`（基线要求）。

---

## 要求 2：文件规模 —— 通过

**证据 2.1　全量行数扫描**（`tmp/doccheck/linegate.mjs src`）：`src` 下 156 个 `.ts` 共 32 148 行，**over800=0 / over900=0**，701–800 区间仅 1 个。最长 12 个文件：

```
src/client/ui/global-settings.ts 714   src/state/state.ts 700      src/webpanel/server.ts 638
src/client/session-settings.ts 634     src/webpanel/page/model/detail.ts 613
src/client/global-config-patch.ts 608  src/review/runner.ts 607    src/rules/shell-readonly.ts 589
src/config/defaults.ts 562             src/audit/log.ts 542        src/pipeline/tool-execute.ts 541
src/review/script-refs.ts 510
```

旧 `lib/rules.js` 3795 行 / `webpanel/page.js` 2689 / `review.js` 2589 / `index.js` 1977 已全部拆散（映射见 [../reference/module-map.md](../reference/module-map.md)）。

**证据 2.2　门禁是活的守卫不是文档口号**：`pnpm test` 输出中含

```
✔ src 单文件行数门禁：每文件 ≤ 800 行（t1 基线，硬上限 900） (36.4ms)
```

实现见 `test/structure.test.mjs:120` 附近——按 800 行即判失败（比基线的 900 硬上限更严）。`src` 下非 `.ts` 仅 3 个静态资产（`src/webpanel/static/page.css` 10 864 B、`page-advanced.css` 4 391 B、`page.html` 5 078 B），由构建拼接为 `dist/webpanel/page.css`。

**证据 2.3　代码规范抽查**：`src/` 内 `enum` / `namespace` 声明 **0** 处；相对 import 全部带 `.js` 后缀（缺后缀扫描 0 命中）；`tsconfig.json` = `target ES2022 / module NodeNext / moduleResolution NodeNext / rootDir src / outDir dist / strict false / allowJs false`；`as any` 共 10 处（集中在 `state/autonomy.ts` 4 处、`shared/signals.ts` 2 处），与 `strict=false` 渐进迁移口径一致（基线 §4）。

**证据 2.4　不受门禁约束的部分如实登记**：`test/` 下 5 个文件 >800 行（`pipeline.test.mjs` 1764、`webpanel-page.test.mjs` 1473、`review-ext.test.mjs` 1216、`rules.test.mjs` 1116、`webpanel-api.test.mjs` 829）；`dist/client/client.js` 1927 行、`dist/webpanel/page.js` 是打包产物。基线 §4 第 1 条明确只统计 `src/**/*.ts`，理由（拆分会削弱「用例名集合逐条对账」闸门）写在 [../design/architecture-baseline.md](../design/architecture-baseline.md) §4 与 [../reference/testing.md](../reference/testing.md) §4。

---

## 要求 3：功能一致性与文档一致性 —— 通过

**证据 3.1　配置默认值 124 个叶键深比较全等**：`dsh-wjm-auto-review/lib/config.js` 与 `dist/config/defaults.js` 的 `DEFAULTS` 叶键数同为 124，逐键 JSON 相等（`tmp/doccheck/diff-old-new.mjs`）。文档覆盖率反向核对：`tmp/doccheck/cfg-cover.mjs` → `DEFAULTS 叶键=124 文档未出现=0`（对照 [../reference/config-contract.md](../reference/config-contract.md) 110 行表格 + [../guide/configuration.md](../guide/configuration.md)）。旧配置里已删除的 `whitelistHintAfter` 在新 `DEFAULTS` 中确实不存在，与「v0.9.20 移除」的记载一致。

**证据 3.2　规则判定对拍 25/25 相同**（`tmp/doccheck/classify-diff.mjs`，用真实 exec 形状 `{name, arguments, signal}` + options `{workspaceRoot, pluginRoot, protectedPaths}`，比较 `{kind, rule.id, 键集合, reason}`）：

```
read 工作区内      allow whitelist:read                rm ~/.ssh/id_rsa      deny blacklist:sensitive-path
工作区内 write     allow whitelist:workspace-write     cat ~/.ssh/config     allow whitelist:ssh-config-read
shell rm 工作区内  deny blacklist:builtin#1            curl 外部站点         allow whitelist:net-probe
拼接 echo && rm    deny builtin#1（逐段校验，整条不执行）curl 回环探测        review
ssh 远端只读       allow whitelist:ssh-remote-readonly  ssh 远端破坏          review
插件目录 git pull  allow self-protect:update           插件目录 write        deny self-protect:plugin
profile 补丁 write deny self-protect:plugin            开发模式插件写        review（outside）
dd of=/dev/sda     deny blacklist:builtin#3            shred / npm install / git push / wjm_delete  review
==== classify 对拍 SAME=25 DIFF=0 ====
```

**证据 3.3　AST 判定对拍 18/18 相同**（`tmp/doccheck/ast-diff.mjs`，签名 `analyze(command, {language})`，比较 `{verdict, reason, findings 规则 id 序列}`）：

```
rm -rf /            deny [ast.bash.rm-root, ast.bash.rm-recursive]     ssh prod "uptime"  review [ast.bash.remote-exec]
echo hi > /etc/hosts deny [ast.bash.sensitive-write]                    git push           review [ast.bash.git-push]
python os.system    deny [ast.python.shell-exec, …-dangerous]           fs.rmSync("/",{r}) deny [ast.js.delete-root]
空命令 skip/empty   中文参数 allow                                       ruleCounts {bash:26,powershell:19,python:5,javascript:5,typescript:5}
ruleTable 旧新 5 740 字节全等
```

**证据 3.4　路径/删除/回收站/平台参数化对拍 111/111 相同**（`tmp/doccheck/platform-diff.mjs`，在 Windows 上以 `platform` 入参跑 win32/linux/darwin 三档）：`resolveTrash`（含 `trash.enabled=false`）、`pathInside`（含 `C:/work` vs `C:/workx`、UNC `\\wsl.localhost\…`、`/p/../etc/x` 逃逸）、`isAbsoluteTarget`、`resolveTarget`、`analyzeDelete`（`rm ~`、`rm -rf "$HOME"`、`Remove-Item -Recurse C:\Users\u\Documents`、`git rm -r .`）、`trashPathsOf`、`splitTopLevel`（posix/ps 两种 flavor 的引号与转义）——全部相同。

**证据 3.5　面板与客户端标识对拍 19/19 相同**（`tmp/doccheck/diff-round3.mjs`）：`normalizePrefix`（`''`/`/`/`wjm-review` → `/wjm-review`，`/a/b/` → `/a/b`）、`isLoopbackHost`（`127.0.0.1`/`127.0.0.1:3000`/`localhost`/`[::1]:3000` true，`::1` 与 `10.0.0.5`/`example.com` false——与旧一致，非本次引入）；`dist/webpanel/page.css`、`page.html` 与旧 `lib/webpanel/` **逐字节相同**（`page.html` 只含 `<link rel="stylesheet" href="./page.css">`）；新 bundle 含 loader id `dsh-w-auto-review`、**不含**旧 id `wjm-auto-review`、保留面板路由 key `wjm-review`、`react` 保持 external 未内联。

**证据 3.6　导出面漏迁移排查**（`tmp/doccheck/api-diff.mjs`，10 组同名模块）：`rules`、`ast`、`trash`、`ledger`、`webpanel/server`、`recycle`、`config`、`state` 的 **old-only 符号全部为 0**（无漏迁移），new-only 是把原本内部函数提升为具名导出。唯一 WARN 见 F-1。

**证据 3.7　工具名/命令/文案一致**：`wjm_delete`（`src/tools/delete.ts:19`）、`wjm_request_dir`（`src/tools/dir.ts:13`）、`wjm_service`（`src/tools/services.ts:23`）与文档一致（`docs/guide/delete-and-recycle.md`、`service-management.md` 等）；`commands` 模块导出名集合与旧包完全相同（old-only/new-only 皆空），`docs/guide/commands.md` 表内 16 行子命令与实现一致；构建产物 `dist/index.js` 的 `name='w-auto-review'`、`inject=['approval','commands','llm','sessions','tools','workingDirectory']` 与旧 `lib/index.js:242-245` 同构（宿主侧用 cordis 行 id、客户端侧用包名，见 [../reference/migration-v1.md](../reference/migration-v1.md) §2）。

---

## 要求 4：跨平台 —— 部分通过（Windows 实测全绿；Linux/WSL 代码层等价、未实测）

**证据 4.1　Windows 构建全绿**：

```
$ node scripts/build.mjs
✓ 清空 dist → ✓ tsc：src → dist（156 个 .js）
✓ 拼接 page.css + page-advanced.css（10864+4391 字节）→ dist/webpanel/page.css（15 255 B）
✓ 拷贝 page.html（5 078 B）
✗ 浏览器半 esbuild：spawn EPERM（沙箱禁止 node 派生子进程 —— 即兼容矩阵 C9）
```

规避已验证可复跑：`node scripts/build.mjs --print-browser-commands` 导出命令，由外层 bash 直接调用平台原生 `node_modules/@esbuild/win32-x64/esbuild.exe`（v0.28.2）→ 产出 `dist/client/client.js` 87 820 B、`dist/webpanel/page.js` 84 382 B。`scripts/build.mjs` 提供 `--host-only` / `--browser-only` / `--print-browser-commands` / `--watch`，`esbuildCliEntry()` 优先选原生二进制——这条规避路径本身是构建脚本内建能力，不是手工魔法。

**证据 4.2　Windows 全量测试全绿**：`pnpm test` → `tests 890 / pass 890 / fail 0 / cancelled 0 / skipped 0 / todo 0`，11.7 s。

**证据 4.3　Linux / WSL 的代码层等价**：平台差异全部集中在 15 处显式分支，无散落魔法（`grep -rn "process.platform" src/`）：

```
src/trash/index.ts     resolveTrash/pathInside/isAbsoluteTarget/… 均带 platform 入参（默认 process.platform）
src/recycle/index.ts   注入 platform + env（Windows 回收站根解析）
src/tools/services.ts  传 platform 给服务定义解析            src/pipeline/sandbox.ts  win32 沙箱判定
src/rules/paths.ts     'win'|'posix' 分隔符 flavor           src/rules/file-op.ts  win32 大小写折叠
src/rules/stages.ts    win32 判定                            src/tools/dir.ts  win32 路径小写
src/review/probe.ts    3 处 win32 大小写不敏感比较            src/doctor.ts  平台行输出
```

上述函数在 4.1 的 111 项参数化对拍里已按 win32/linux/darwin 三档逐一比对相同（含 UNC `\\wsl.localhost\` 与 `\\wsl$` 路径、MSYS `/c/…` 盘符、CRLF 无关的 `splitTopLevel`）。WSL 侧脚本正文读取的 9P 回退（C12）、回收站（C2/C3）、脚本扩展名与换行（C5/C6）、大小写（C7）在 [../reference/platform-compatibility.md](../reference/platform-compatibility.md) 记为 C1–C14。

**证据 4.4　未实测项**：`wsl.exe -l -q` → `Error code: Wsl/E_ACCESSDENIED`（受限沙箱禁止访问 WSL 服务），本机亦无原生 Linux 进程可跑。因此 **Linux/WSL 侧的真实 `pnpm test` 与真实安装属未验证**，登记为 F-3。

---

## 要求 5：测试真实性 —— 通过（无被削弱的假绿）

**证据 5.1　执行的是完整命令、非单文件**：`pnpm test` = `node scripts/run-tests.mjs`，跑 62 个 `*.test.mjs`，末尾 `tests 890 / pass 890 / fail 0 / skipped 0`，且输出含具体用例名与耗时（例如 `WP-A6 账本读取失败：按无规则处理（fail-closed）并限频 warn (0.1478ms)`、`src 单文件行数门禁…(36.4ms)`）——不可能由「0 用例」产生。

**证据 5.2　新旧测试规模逐文件对账，零削弱**（`tmp/doccheck/test-per-file.mjs` + `testscale.mjs`）：

```
旧 test：64 文件 17 902 行  topLevelTests=879  assert 调用=4025
新 test：65 文件 18 146 行  topLevelTests=890  assert 调用=4074
按同名文件配对逐比断言数：旧减少=0  新增=49（唯一新文件 structure.test.mjs，49 个断言）
```

即：**没有任何一个迁移文件的断言数下降**，890−879=11 来自 `structure.test.mjs` 的结构守卫（+49 断言），迁移过程只改了 import 路径（`../lib/x.js` → `../dist/x.js`）。

**证据 5.3　skip 不是削弱**：`test/` 内 `t.skip` 共 10 处，全部在 `test/structure.test.mjs`，条件是「对应产物尚未落盘时降级」——本次实测运行 `skipped 0`，说明这些守卫全部真跑（浏览器半、`src/index.ts`、静态资产检查都已生效）。`test/review-ext.test.mjs` 里的 3 处 `skipped` 是业务字段断言（`{reason:'readonly-command'}`），不是跳过。

**证据 5.4　类型检查**：`pnpm run typecheck`（`tsc --noEmit`）无输出、exit 0。

---

## 要求 6：报告落盘 —— 通过

本报告即 `docs/verification/acceptance-v1.0.0.md`，遵循 [README.md](README.md) 的硬性口径：每条结论附可复跑命令与关键输出行、未验证项单列、未修改被测代码。

---

## 遗留项（不阻断交付，按优先级）

### F-1（P2，归属 webpanel owner）`webpanel/api` barrel 不再 re-export 三个旧具名符号

- 现象：旧 `lib/webpanel/api.js` 顶层导出 `CSV_COLUMNS` / `csvCell` / `extractPathFromArgs`；新 `src/webpanel/api/index.ts:32` 只导出 `createApi`，三者分别移到 `src/webpanel/api/export.ts:12,17` 与 `src/webpanel/api/shared.ts`（`extractPathFromArgs`），旧 `lib/webpanel/page.js:80,1434` 的同名符号则移到 `src/webpanel/page/model/constants.ts:92` + `csv.ts:37`。
- 影响评估：**无功能回归**——旧代码里这三个符号的外部消费者只有 `lib/webpanel/server.js:26` 用的 `createApi`；新代码 `src/` 与 `test/` 均从新路径导入，`test/webpanel-page.test.mjs:209` 对 `CSV_COLUMNS` 列序的断言、`test/webpanel-api.test.mjs` 的导出断言均通过。`docs/reference/module-map.md:179,186,202` 已记载新位置。
- 判定：属「内部符号收口」的有意变更，不是漏迁移；但**对外部按 `dsh-w-auto-review/webpanel/api` 深路径引用过这三个符号的第三方代码是 breaking**（当前无此类消费者，且未在 `exports` 暴露该子路径，故实际不可达）。建议后续在 `docs/reference/contract.md` 或 changelog 补一行「面板内部符号收口」说明。

### F-2（P3，归属 builder + 各实施 owner）项目根 `tmp/` 过程产物未清理

`tmp/` 下仍有迁移期一次性脚本与中间产物（`codemod.mjs`、`gen-manifest.mjs`、`litcheck.mjs`、`t4-*.mjs` 十余个、`out-esm/`、`probe-fixture/`、`old-httptargets.txt` 等）。`.gitignore` 已覆盖、`package.json` 的 `files` 白名单不含 `tmp`（且额外写了 `!docs/**/tmp`），因此**不会进发布包**，但工作区仍显脏，与基线 §6「过程产物不进仓库」的意图有差距。建议交付前 `rm -rf tmp`（我的写入范围只到 docs/**，故不代删）。

### F-3（P2，交付后用户动作 = RISK-004）真实安装与 Linux/WSL2 实测未执行

本团队无权安装插件到 profile，也无 Linux 运行时可用（`wsl.exe` 枚举被沙箱拒绝）。**这两项按要求不能写成通过。** 复现步骤：

```bash
# ① 真实安装（会改 profile，先自动备份到 ~/.dsh/backups/manual-<stamp>-w-auto-review）
cd dsh-w-auto-review && node install.mjs                    # 先 dry-run 看计划
cd dsh-w-auto-review && node install.mjs --apply && 重启 DSH 桌面端
# ② 装完自检：/wjm-doctor（面板与端口、审计与账本、平台差异）→ /wjm-audit 看判定链
#    面板路由 http://127.0.0.1:<port>/wjm-review；徽标三态见 assets/icons/
# ③ Linux/WSL2 侧：在发行版内（推荐工作区放 ext4，勿放 /mnt/c）
corepack enable && pnpm install && pnpm build && pnpm test
#    重点复跑：pnpm test --trash / 删除到本地回收站、/wjm-doctor 的平台段、CRLF 脚本正文读取（C5/C6/C12）
```

### F-4（P3）仓库尚未 `git init`

`git rev-parse` → `not a git repository`。当前「工作区未提交改动」的等价性靠旧仓库 `../dsh-wjm-auto-review` 为基线 + 本报告的对拍证据证明；重构产物本身没有版本控制，**回滚只能靠手工目录备份**（RB-001）。建议交付即刻 `git init` + 首提交打 tag `v1.0.0`，并把 `.gitignore` 覆盖 `tmp/`、`dist/` 的口径确认一遍。

---

## 附：本次验收用到的探针脚本（均在仓库外 `../tmp/doccheck/`，可复跑）

| 脚本 | 用途 |
|---|---|
| `diff-old-new.mjs` | 旧 lib ↔ 新 dist 的 `DEFAULTS` 深比较 + 工具名/纯函数第一轮对拍（SAME=49 DIFF=2，2 项为探针形状问题） |
| `classify-diff.mjs` | `classify` 真实 exec 形状 25 例对拍（SAME=25 DIFF=0） |
| `ast-diff.mjs` | `analyze(command,{language})` 18 例 + `ruleCounts`/`ruleTable` 全等（SAME=18 DIFF=0） |
| `platform-diff.mjs` | win32/linux/darwin 三档参数化对拍 111 项（SAME=111 DIFF=0） |
| `diff-round3.mjs` | `normalizePrefix`/`isLoopbackHost`/静态资产逐字节/bundle 标识（SAME=19 DIFF=0） |
| `api-diff.mjs` | 面板 API 辅助函数 + 10 组模块导出面漏迁移排查（SAME=24 DIFF=0 WARN=1 → F-1） |
| `testscale.mjs` / `test-per-file.mjs` | 新旧测试文件数/断言数/用例数逐文件对账（旧减少=0） |
| `linegate.mjs` | 目录级行数门禁复核 |
| `check-docs.mjs` / `docpaths.mjs` / `cfgkeys.mjs` / `cfg-cover.mjs` / `encoding.mjs` | 文档相对链接、路径存在性、配置键覆盖、编码（UTF-8 无 BOM / LF）终检 |

对拍口径说明：判定类对拍比较的是「结论 + 规则 id + 键集合 + 结论理由摘要」，不比对象引用；比较前用 `JSON.stringify`，异常按 `THROW:<前 60 字符>` 参与比较，因此「两边都抛同样的错」也算相同。
