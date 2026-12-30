# 客户端：三态徽标与设置面板

> 面向：使用者（怎么用）与后续维护（契约在哪）。代码：`src/client/loader.ts`（浏览器半插件的 bundle 入口）、`src/client/host-api.ts`（端点编排）、`src/client/session-settings.ts`（会话级存储与合并规则）、`src/webpanel/server.ts` 的 `/api/plugin/*` 分派段。

界面分三个入口，**设置面板与徽标弹层底部「全局设置」是同一个面板**：

| 入口 | 内容 |
|---|---|
| 会话顶部状态栏的**三态徽标** + 点击弹层 | 本会话模式切换、目录白名单、服务授权、只读清单 |
| 左侧栏「自动审核」图标 → **设置模态** | 全局配置（分组表单）、工具规则、后台服务定义、Web 面板开关、更新 |
| 插件详情页的三个 `plugins.detail.*` 槽 | 版本 / 可更新标签 / 检查更新 / 更新到 x.y.z |

## 1. 三态徽标

会话顶部状态栏（与「会话标题 / agent 预设 / 子智能体数量」同一行）一枚模式徽标：

| 徽标 | 含义 | 折算规则（`badgeState()`） |
|---|---|---|
| 关闭（灰） | 本会话每次工具调用都不送审 | `enabled !== true` |
| 默认（绿） | 需要人工确认时交给人；审查失败按 `reviewFailure` 处置 | `enabled === true && mode === 'default'` |
| 无人值守（蓝） | 机器自行打回 / 脚本化 / 搁置，会话不中断 | `enabled === true && mode === 'unsupervised'` |

徽标只反映**当前会话**的有效值，其它会话不受影响。`mode` 优先级：**会话显式覆盖 > 沙箱档位推导（`modeFollowsSandbox`）> 全局 `mode`**。

点击徽标打开**模态弹层**（全屏遮罩 + 居中卡片，内部滚动；遮罩空白处 / `Esc` / 右上角 `×` 都可关闭）：三态分段按钮点击即切换本会话模式并写入会话级覆盖（`off` 写 `{enabled:false}`，另两态写 `{enabled:true, mode}`）+ 目录白名单 + 服务授权 + 只读清单。

> 实现约束（改代码前必读）：徽标挂在 `conversation.session.header.actions`，祖先链带 `overflow: hidden` / `transform`，`position: fixed` 的子元素会被裁剪——所以弹层注册在 **frame 级 `shell.overlay`**（`kind: 'list'`, `scope: 'root'`），容器自己声明 `pointer-events: auto`。该席位**没有 session 注入**，会话 id 由模块级 `overlayStore` 从徽标的 `inject(sessionId)` 带过去。注册时必须写 `inject: (sessionId) => ({ sessionId, openSettings })`，`test/client-bundle.test.mjs` 对此有结构断言。

图标：`assets/icons/wjm-{off,default,unsupervised}.png`（128×128 RGBA 透明底），由 `docs/design/images/badge-icons-transparent.png` 经 `scripts/build-icons.py` 切出。前端用真正的 `<img>` **原色直出**（徽标 20px、分段按钮 16px，是两处唯一的尺寸开关），关闭态只加 `opacity: .6`——**不用 CSS `mask-image` 着色**（会把彩色图压成单色剪影，`test/client-badge.test.mjs` 断言产出 `<img>` 且 `src` 含三态路径）。文字/边框/卡片全部用主题 token 并各写 fallback 值（`--dsw-alias-*` / `--dsw-elevation-panel` / `--dsw-focus-ring-*`），缺 token 不白屏。样式元素 `#wjm-review-badge-style` 由 `ctx.effect` 注入，卸载/热重载时清理。

## 2. 客户端如何拿状态（不直读磁盘）

浏览器半个插件只访问同源回环 HTTP（`webpanel.routePrefix`，默认 `/wjm-review`）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET/HEAD | `<prefix>/api/plugin/state?sessionId=…` | 当前会话有效配置 + 三态徽标 + 热键表 + 只读清单 |
| POST | `<prefix>/api/plugin/session-settings` | body `{sessionId, patch}`，写会话级覆盖，返回新 state |
| POST | `<prefix>/api/plugin/session-reset` | body `{sessionId}`，删覆盖、回退全局（并清理退役键） |
| GET/HEAD | `<prefix>/api/plugin/icon/<off\|default\|unsupervised>` | 三态图标 PNG |
| GET/HEAD | `<prefix>/api/plugin/global` | 全局配置项、只读清单、Web 面板两层开关与 `url` |
| POST | `<prefix>/api/plugin/global` | 写「热生效」白名单字段到 profile 补丁（写前自动备份） |
| POST | `<prefix>/api/plugin/webpanel` | body `{enabled}`，运行时开关 |
| GET/HEAD | `<prefix>/api/plugin/tools` | 合并全局与所有在线 agent 作用域的工具名与描述，供「工具规则」区 |
| GET/POST | `<prefix>/api/plugin/update` | 版本检查与自更新 |

前缀解析顺序（`resolvePrefix()`）：`window.__WJM_REVIEW_PREFIX__` → `localStorage['wjm-review.prefix']` → `/wjm-review`。改前缀属只读项（需重启，路由在宿主启动时注册）。

**状态共享**：徽标与弹层共用模块级 `sessionStateStore`（`get`/`set`/`subscribe`，订阅者抛错只 `console.warn`）。`GET /state` 与两个 POST 的响应一律写回总线，任一侧保存后另一侧立即回显，不必切会话。

会话 id 来源：`conversation.session.header.actions` 是 `scope: 'session'` 的 list slot，父级渲染不传 owner props，sessionId 由 slot 渲染器的 `runInject(entry, binding, actions)` 作为 `inject` 的第一个位置参数传入。

## 3. 会话级存储契约

存储文件：`WJM_REVIEW_SESSION_SETTINGS_FILE` 优先，否则 `~/.dsh/storages/wjm-auto-review/session-settings.json`。**每次调用都重新读盘、无进程内缓存**——所以客户端保存后，宿主下一次审查立刻用新值（无需重启）。写入用「临时文件 + rename」原子替换；文件缺失/损坏/结构不对一律回退空存储，不抛错。

```json
{ "version": 1, "updatedAt": 1797489638887,
  "sessions": { "<sessionKey>": { "mode": "unsupervised", "updatedAt": 1797489638887 } } }
```

`sessionKey` 取法（`sessionKeyFrom`）：字符串 trim 直接用；对象依次取 `id`/`sessionId`/`key`/`sessionID`；空或缺失返回 `undefined`（前端此时禁用保存并提示）。

宿主侧合并（`effectiveConfig(config, sessionKey)`）只覆盖白名单里的**热键**，其余保持全局值；无覆盖时返回**原 config 同一引用**（零拷贝，便于判断「无覆盖」）。

**热键白名单**（只放能热生效的，`HOT_KEYS`）：

| 键 | 取值域 | 为什么能热生效 |
|---|---|---|
| `enabled` | bool | 每次工具调用都读 `config.enabled` |
| `mode` | `default`/`unsupervised` | 会话覆盖优先于沙箱推导与全局 |
| `language` | `zh`/`en` | 提示文案每次读 `config.language` |
| `allowedDirsEnabled` / `allowedDirs` | bool / 绝对路径数组（≤32） | 会话级目录白名单，规则层每次判定读 |
| `allowedServicesEnabled` / `allowedServices` | bool / 服务 id 数组 | 会话级服务授权白名单 |

**退役键**：`reviewFailure` / `reviewRetries` 不接受会话级覆盖（写入 `400`），由全局 `reviewProfiles.<mode>` 解析；旧数据里的值以 `staleOverride` 提示、不参与生效，`POST /session-reset` 时清理。

**只读项**（只展示并标注需重启）：`webpanel.enabled`、`webpanel.routePrefix`、`logDir`、`stateFile`、`ast.mode`——面板路由、审计目录、状态文件与 AST 判定模式都在插件激活时定型。

## 4. 设置面板的写入契约

1. 前端提交点号键补丁（如 `{"reviewProfiles.unsupervised.reviewRetries": 3}`）。
2. 服务端按 `HOT_SCHEMA` 校验类型与取值域，**非法值 `400` 且不落盘**（磁盘文件时间戳不变）。
3. 合法则先备份 profile 补丁为 `cordis.patch.yml.<ISO>.bak`，再在**同一个 `- id: w-auto-review` 块内的 `config:` 顶层键**做定点替换。
4. 补丁块找不到（配置被挪到别处）返回 `patchFound: false` 并拒绝写入——宁可报错，不猜用户意图。
5. 返回 `changed` 列表与 `backup` 路径；DSH 随后自动重载插件（约 1 秒）。
6. 端点**只改白名单字段**，不提供任意键写入；`dangerousPatterns` 这类危险项连写入口都没有（只能在配置文件里改）。错误文案不回显补丁内容。

面板分组：模式与语言 / 默认模式策略 / 无人值守模式策略 / 判定策略（含「工具规则」区）/ 删除与回收站 / AST / 审查模型 / 长脚本分析 / 审计日志 / Web 面板 / 工具与目录 / 更新 / 高级。v0.9.19 起两列栅格 + 组内保存栏。

**工具规则**：`GET /api/plugin/tools` 合并 `ctx.get('tools').getAll()` 与所有在线 agent 作用域（`ctx.get('agents').list()` 后逐个 `tools.getAll(agent)`）的工具名与描述；前端搜索框 + 三态下拉（`allow`/`rules`/`ai`），保存走 `patch.toolRules.<tool>`。注意 `allow` **仍先执行规则层硬拒绝/授权**（敏感路径、自保护、远端破坏性操作），只跳过其余规则放行与 AI 审查。

**提权兜底**（`elevationPolicy`）：插件在 `approval/request` 前先看配置——`rules` 下规则层放行就直接答复 `{outcome: 'allowed-once'}`（不弹窗），`ai` 下由审查模型判定，`next` 才交回 DSH 原生审批。`sandbox_permissions` 为合法档位时按**请求档位**调 `policy.resolve({session, mode})`，不用会话当前档位在审批前把放行降级成 deny。

## 5. Web 审查界面的两层开关

| 层 | 载体 | 生效方式 | 面板表现 |
|---|---|---|---|
| 外层 kill switch | `webpanel.enabled`（配置文件） | 宿主启动时不挂路由 → 必须重启 | 只读展示 + 「需重启 DSH」角标 |
| 运行时开关 | `~/.dsh/storages/wjm-auto-review/panel-runtime.json` | 每次请求现读，保存即生效 | 「停用 / 启用」按钮立刻反映 |

运行时关闭时页面与业务 API（`/api/summary`、`/api/audit`…）一律 `503 panel_disabled`，但 `/api/plugin/*` **永远放行**——否则关掉面板后就没有入口再打开它。

> 为什么不是「停掉 HTTP 服务」：面板路由挂在 **DSH 自身的 web server** 上的一段前缀（`ctx.get('webServer').register({kind: 'prefix', …})`），插件无权也不应停宿主进程的监听。能控制的粒度就是「这个前缀下还响不响应」，所以运行时开关实现为 503 闸门（端口仍被 DSH 占用，`fetch` 拿到 503 而不是连接拒绝）。

`GET /api/plugin/global` 的 `webpanel` 段同时给出两个开关与 `url`：

```json
{ "configEnabled": true, "runtimeEnabled": true,
  "url": "http://127.0.0.1:43108/wjm-review/", "routePrefix": "/wjm-review" }
```

`url` 由**宿主**从请求的 `Host` 头派生（`host-api.js` 的 `origin` 参数），不是浏览器 `location`——反向代理/端口转发时也是用户实际用的地址。

## 6. 目录白名单与服务授权（会话弹层内）

- **目录白名单**：勾选启用 → 填绝对路径 → 添加 → 保存（「恢复全局」清空该会话全部覆盖）。录入的目录在本会话内与工作区同权限（规则层按工作区内判定，写/删/`wjm_delete` 都允许），宿主同时调 `ctx.sandboxPolicy.registerWritableRoot` 同步为 DSH 沙箱可写根；去重、上限 32 条、非法路径 `400`。关闭或移除并保存后，下一次调用即恢复越界判定，沙箱可写根随之释放。模型可调用 `wjm_request_dir` 申请加入目录——插件弹问答卡片由用户选「允许/拒绝」，允许后自动启用并追加；拒绝或取消不写入；工作区内目录、已生效目录、已达上限时不弹窗。
- **服务授权**：会话弹层「本会话服务授权」按 `allowedServicesEnabled` / `allowedServices` 做白名单，见 [service-management.md](service-management.md)。

## 7. 自更新（插件详情页）

「插件」页 → `dsh-w-auto-review` 详情页贡献三个 `plugins.detail.*` 槽：标题旁「↑ 可更新 x.y.z」标签、页头「检查更新」（`?force=1` 跳过 60 秒缓存）与「更新到 x.y.z」、内容下方区块（当前版本 / 最新版本 / 来源 registry 或 git / git 目标提交前 12 位 / 失败原因）。

宿主实现 `GET/POST <prefix>/api/plugin/update`，内部走 DSH 官方 `pluginManager.listBundles()/listVersions()/updateBundle()`：`update: 'registry'` 按版本更新；`update: 'git'` 解析安装来源里的固定 commit（`github:owner/repo#<40位>`、`git+https`/`git+ssh`、scp 与 `&path:` 子目录），用 `git ls-remote` 读 HEAD 与标签取更高版本（annotated tag 用 peeled commit），无更高标签时浅取 HEAD 读 `package.json` 版本，再带固定完整 commit 的 `spec` 调 `updateBundle`（目标版本过期 `409 update_target_changed`）；本地目录（`link`）标记 `updateKind: 'local'` 并返回 `409 not_updatable`；没有 `pluginManager` 服务时降级为只读版本信息。`updateCheck: manual` 时打开详情页不联网。

## 8. 安全边界

- 回环 `Host` 免登录直达（DNS rebinding 防护）；非回环 `Host` 必须经 DSH 路由鉴权且已登录（路由 `auth` 按 Host 动态选 `anonymous`/`required`，handler 校验已认证 `Peer`），未登录由 DSH 返回 401。
- `POST` 额外要求同源 `Origin` + `content-type: application/json` + ≤64 KB；其它方法 `405`；未知 `/api/plugin/*` `404`。
- 备份文件与补丁文件同权限、不含 token。

## 9. 首次使用需重启一次

`dsh.client` 与 `/api/plugin/*` 分派是**宿主启动时**读入的，运行中的旧实例不会热加载新 bundle——首次装完/升级后必须重启 DSH 桌面端（或 `dsh web`）一次。之后改代码走热重载，见 [dev-hot-reload.md](dev-hot-reload.md)。

## 10. 回滚

- 单会话：`POST <prefix>/api/plugin/session-reset`。
- 全部会话：删 `~/.dsh/storages/wjm-auto-review/session-settings.json`（缺失即视为无覆盖）。
- 单次配置改动：面板「撤销更改」或用备份覆盖 `cordis.patch.yml`。
- 运行时开关：删 `~/.dsh/storages/wjm-auto-review/panel-runtime.json`（缺失即视为开启）。
- 整体：禁用插件，或回退 `src/client/**` 与 `src/webpanel/server.ts` 的 `/api/plugin/*` 段（审计只读路由不受影响）。
