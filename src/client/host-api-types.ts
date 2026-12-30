/**
 * host-api-types.ts — 宿主侧 API 的共享类型与会话工具（自 `lib/client/host-api.js` 迁出）。
 *
 * `createClientApi` 由宿主的服务端注入，入参形状由 `lib/webpanel/server.js`（新工程
 * `src/webpanel/server.ts`）的调用点决定，改签名等于改宿主契约。因此这里只做类型标注：
 * 可选依赖一律 `?`，返回对象保持旧形状与旧方法名，字段顺序照旧。
 *
 * 命名映射（基线 §5.1）：包名 `dsh-w-auto-review`（`PLUGIN_NAME`，官方更新通道按它找 bundle）。
 * 保留的历史标识：路由 `/wjm-review`、`<prefix>/api/plugin/*` 端点名、图标文件名 `wjm-*.png`、
 * 状态文件目录 `~/.dsh/storages/wjm-auto-review/`。
 */
import type { Bilingual, EffectiveConfigShape, SessionOverride } from './session-settings.js';
import type { GlobalState } from './global-config.js';
import type { PanelRuntimeState } from './panel-runtime.js';

export type { Bilingual, EffectiveConfigShape, SessionOverride };

/** 双语文案的宽松形态：宿主配置里可能是任意对象或纯字符串。 */
export type BilingualLike = { zh?: unknown; en?: unknown } | string | null | undefined;

/** 中英面板语言。 */
export type PanelLanguage = 'zh' | 'en';

/** 只读项形状（`session-settings.ts` 的 `ReadonlyField` 的宽松版，供纯函数复用）。 */
export interface ReadonlyFieldLike {
  /** 点号路径（如 `webpanel.routePrefix`）。 */
  key: string;
  /** 展示名。 */
  label: BilingualLike;
  /** 只读原因：`restart` 表示需重启 DSH。 */
  reason: string;
}

/** DSH 沙箱档位。 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** 统一错误 envelope 的 error 体（与 `webpanel/api.ts` 同形）。 */
export interface ApiError {
  /** HTTP 状态。 */
  status: number;
  /** 错误码。 */
  code: string;
  /** 面向用户的中文文案。 */
  message: string;
  /** 附加信息。 */
  detail?: unknown;
}

/** 统一错误响应。 */
export interface ApiFailure {
  /** 错误体。 */
  error: ApiError;
}

/** 统一成功响应。 */
export interface ApiSuccess<T = any> {
  /** 响应体。 */
  data: T;
}

/** 更新半的内部失败形状（`handle` 再折算成 HTTP envelope）。 */
export interface UpdateApplyFailure {
  /** `ok` 恒为 false。 */
  ok: false;
  /** HTTP 状态。 */
  status: number;
  /** 错误码。 */
  code: string;
  /** 面向用户的中文文案。 */
  message: string;
  /** 附加信息。 */
  detail?: unknown;
}

/** 更新半的内部成功形状。 */
export interface UpdateApplySuccess {
  /** `ok` 恒为 true。 */
  ok: true;
  /** 响应体。 */
  data: any;
}

/** `applyUpdate` 的返回。 */
export type UpdateApplyResult = UpdateApplySuccess | UpdateApplyFailure;

/** 图标响应（`server.ts` 按 `file` 键判存在）。 */
export interface ApiFile {
  /** 图标负载。 */
  file: { type: string; buffer: Uint8Array };
}

/** `handle()` 的全部可能返回：同步 envelope、图标、或异步 envelope。 */
export type HandleResult<T = any> = ApiSuccess<T> | ApiFailure | ApiFile | Promise<ApiSuccess<T> | ApiFailure>;

/** `handle()` 的入参。 */
export interface HandleInput {
  /** 已剥离 prefix 的路径，形如 `/api/plugin/state`。 */
  rest?: string;
  /** HTTP 方法。 */
  method?: string;
  /** 查询参数。 */
  searchParams?: { get?: (key: string) => string | null };
  /** 已解析的 JSON body（POST）。 */
  body?: any;
  /** 本次请求的 `http://<Host>`，用于拼面板地址。 */
  origin?: string;
}

/** 配置读取入口：既接受配置对象，也接受返回配置的函数（宿主注入的 getter）。 */
export type ConfigSource = Record<string, any> | null | (() => Record<string, any> | null);

/** 宿主服务的窄接口：只用到 `get` / `has`。 */
export interface ClientServices {
  get?: (key: string) => unknown;
  has?: (key: string) => boolean;
}

/** 执行 git 命令的注入函数：返回 `{ stdout }`。 */
export type GitRunner = (args: string[], opts?: Record<string, unknown>) => any;

/** 沙箱档位提供者：`(sessionId) => 档位字符串 | null | undefined`。 */
export type SandboxModeProvider = (sessionId: string | undefined) => unknown;

/** 后台服务管理器窄接口（`tools/services.ts` 的 `createServiceManager` 实例）。 */
export interface ServiceManagerLike {
  /** 全部服务定义。 */
  definitions?: () => any[];
  /** 运行记录（只含 publicRecord 字段）。 */
  listRecords?: () => any[];
  /** 保存定义。 */
  saveDefinitions?: (raw: unknown) => { ok?: boolean; reason?: string; errors?: unknown };
  /** 启动服务。 */
  start?: (definition: unknown, opts: { sessionId?: string | undefined }) => { ok?: boolean; reason?: string; record?: unknown };
  /** 停止服务。 */
  stop?: (uid: string) => { ok?: boolean; reason?: string; record?: unknown };
  /** 按 uid 取记录。 */
  getRecord?: (uid: string) => { serviceId?: string; sessionId?: string | undefined; [key: string]: unknown } | undefined;
  [key: string]: unknown;
}

/** `checkGitUpdate` 的窄接口（`src/host/git-update.ts`）。 */
export type CheckGitUpdate = (params: {
  source: string;
  installedVersion: string;
  run?: GitRunner;
  timeoutMs?: number;
  fetchTimeoutMs?: number;
}) => Promise<{
  latest?: string | null;
  latestCommit?: string | null;
  available?: boolean;
  spec?: string | null;
}>;

/** 更新检查结果的固定形状。 */
export interface UpdateCheckResult {
  /** 面板是否展示更新区（本地目录副本为 false）。 */
  available: boolean;
  /** `auto` | `manual`。 */
  configured: string;
  /** 本次是否真的查过远端。 */
  checked: boolean;
  /** 已安装版本。 */
  current: string;
  /** 远端最新版本；未查到为 null。 */
  latest: string | null;
  /** git 副本的目标 commit。 */
  latestCommit: string | null;
  /** `registry` | `git` | `local` | null。 */
  updateKind: 'registry' | 'git' | 'local' | null;
  /** 安装来源。 */
  source: string | null;
  /** 失败原因码或错误文本；成功为 null。 */
  error: string | null;
  /** 检查时刻（毫秒）。 */
  checkedAt: number;
  [key: string]: unknown;
}

/** git 更新目标（固定到完整 commit 的新 spec）。 */
export interface GitUpdateTarget {
  /** 安装来源。 */
  source: string;
  /** 目标版本。 */
  version: string;
  /** 目标 commit（完整）。 */
  commit: string | null;
  /** 传给宿主 `updateBundle` 的 spec。 */
  spec: string;
  /** 生成时刻（毫秒）。 */
  at: number;
}

/** 宿主 pluginManager 的窄接口。 */
export interface PluginManagerLike {
  listBundles?: () => Promise<unknown>;
  listVersions?: (name: string) => Promise<any>;
  updateBundle?: (name: string, version: string, options: Record<string, any>) => Promise<any>;
  [key: string]: unknown;
}

/** 宿主 `updateBundle` 结果的窄接口。 */
export interface BundleUpdateResult {
  from?: string | null;
  to?: string | null;
  step?: string | null;
  result?: {
    application?: string;
    restartReason?: string;
    error?: { code?: string; diagnostic?: unknown };
    changed?: boolean;
  };
  [key: string]: unknown;
}

/** bundle 清单条目（`listBundles()` 元素）。 */
export interface BundleEntry {
  name?: string;
  version?: string;
  source?: string;
  update?: string;
  [key: string]: unknown;
}

/** 面板可写的全局配置补丁。 */
export type GlobalPatch = Record<string, unknown> | { patch?: Record<string, unknown> };

/** 定位到的 profile 补丁（可能是字符串或 `{file,reason}`）。 */
export type PatchLocator = string | { file?: string; reason?: string } | null | undefined;

/** `createClientApi` 的可选依赖；与旧实现的解构默认值一一对应。 */
export interface ClientApiOptions {
  /** 完整插件配置（宿主全局值）。 */
  config?: any;
  /** 宿主日志器。 */
  logger?: { info?: (msg: string, ...args: unknown[]) => void; warn?: (msg: string, ...args: unknown[]) => void } | null;
  /** 宿主上下文（取 `pluginManager` / `tools` / `agents`）。 */
  ctx?: any;
  /** 当前时刻（毫秒）。 */
  now?: () => number;
  /** 插件根目录（测试用）。 */
  pluginRoot?: string;
  /** 插件版本（仅展示）。 */
  version?: string;
  /** 会话设置落盘路径（测试用）。 */
  settingsFile?: string | (() => string);
  /** 面板路由前缀（由 server 传入，用于拼访问地址）。 */
  prefix?: string;
  /** profile 补丁路径（测试用；默认自动定位）。函数形态按旧 JSDoc 契约返回定位器对象。 */
  patchFile?: string | (() => { file?: string; reason?: string } | null | undefined);
  /** 环境变量（测试用）。 */
  env?: Record<string, string | undefined>;
  /** 备份目录（测试用）。 */
  backupDir?: string;
  /** 面板运行时开关文件（测试用）。 */
  runtimeFile?: string;
  /** 取宿主实际监听地址（`webServer.origin`）。 */
  origin?: () => string;
  /** git 命令执行器（测试注入）；缺省用真实 git。 */
  gitRunner?: GitRunner;
  /** 会话级目录白名单保存 / 重置后回调宿主同步沙箱可写根。 */
  syncAllowedDirs?: (sessionId: string) => unknown;
  /** 后台服务管理器（`createServiceManager` 实例）。 */
  services?: ServiceManagerLike | null;
  /** 注入 `checkGitUpdate`（测试用）；缺省 import 宿主实现。 */
  checkGitUpdate?: CheckGitUpdate;
}

/** 工厂内部共享的解析后依赖（`createClientApi` 入口构造，各子模块按此取依赖）。 */
export interface HostApiScope {
  /** 完整插件配置。 */
  config: any;
  /** 宿主日志器。 */
  logger: ClientApiOptions['logger'];
  /** 宿主上下文。 */
  ctx: any;
  /** 插件根目录。 */
  pluginRoot: string;
  /** 插件版本（仅展示）。 */
  version: string;
  /** 面板路由前缀。 */
  prefix: string;
  /** 当前时刻（毫秒）。 */
  now: () => number;
  /** 环境变量。 */
  env: Record<string, string | undefined>;
  /** 会话设置文件的取值器（每次现算，测试可覆盖）。 */
  options: () => { file?: string };
  /** 只读项清单（`session-settings.ts` 的 `READONLY_FIELDS`）。 */
  readonlyFields: readonly ReadonlyFieldLike[];
  /** 面板运行时开关文件的绝对路径（每次现算）。 */
  runtimePath: () => string;
  /** 面板运行时状态。 */
  runtimeState: () => PanelRuntimeState;
  /** profile 补丁定位结果。 */
  resolvePatch: () => { file?: string; reason?: string; candidates?: unknown[] };
  /** 面板完整地址。 */
  panelBaseUrl: (requestOrigin?: string) => string | null;
  /** git 执行器。 */
  gitRunner?: GitRunner;
  /** 白名单同步回调。 */
  syncAllowedDirs?: (sessionId: string) => unknown;
  /** 后台服务管理器。 */
  services?: ServiceManagerLike | null;
  /** 备份目录。 */
  backupDir?: string;
  /** 更新检查实现。 */
  checkGitUpdate?: CheckGitUpdate;
}

/** 更新半的返回（`host-update.ts`）。 */
export interface HostUpdateApi {
  /** 读本插件版本与可用更新。 */
  describeUpdate: (force?: boolean) => Promise<UpdateCheckResult>;
  /** 通过官方通道更新到指定版本。 */
  applyUpdate: (targetVersion: string) => Promise<UpdateApplyResult>;
}

/** 全局 / 面板半的返回（`host-panel.ts`）。 */
export interface HostPanelApi {
  /** 全局面板视图。 */
  describeGlobal: (origin?: string) => GlobalDescription;
  /** 环境工具清单。 */
  describeTools: () => { tools: Array<{ name: string; description: string; rule: string }>; rules: Record<string, string> };
  /** 后台服务快照。 */
  describeServices: (rawSessionId?: string) => ServicesDescription;
  /** services 端点的 POST 动作（保存定义 / 启动 / 停止）。 */
  postServices: (body: any, origin?: string) => ApiSuccess<any> | ApiFailure;
  /** 写全局配置。 */
  saveGlobal: (body: any, origin?: string) => ApiSuccess<any> | ApiFailure;
  /** 切面板运行时开关。 */
  setWebpanel: (body: any, origin?: string) => ApiSuccess<GlobalDescription> | ApiFailure;
}

/** 会话半的返回（`host-session.ts`）。 */
export interface HostSessionApi {
  /** 组装一份完整状态。 */
  describeState: (rawSessionId?: string, requestOrigin?: string) => StateDescription;
  /** 写会话级覆盖。 */
  patchSession: (body: any, origin?: string) => ApiSuccess<StateDescription> | ApiFailure;
  /** 清会话级覆盖 + 退役键清理。 */
  resetSession: (body: any, origin?: string) => ApiSuccess<StateDescription> | ApiFailure;
}

/** 宿主 `describeGlobal` 的返回形状（字段与旧实现一致）。 */
export interface GlobalDescription {
  /** 插件标识与版本（历史标识，保留 `wjm-auto-review`）。 */
  plugin: { name: string; version: string };
  /** 当前时刻（毫秒）。 */
  now: number;
  /** 面板语言。 */
  language: PanelLanguage;
  /** 面板路由前缀。 */
  prefix: string;
  /** profile 补丁绝对路径。 */
  patchFile: string | null;
  /** 是否定位到补丁块。 */
  patchFound: boolean;
  /** 未定位到补丁块的原因。 */
  patchReason?: string;
  /** 候选补丁文件列表。 */
  patchCandidates: unknown[];
  /** 备份目录。 */
  backupDir: string;
  /** 可改项清单。 */
  items: GlobalState['items'];
  /** 只读项清单。 */
  readonly: unknown[];
  /** 全局信息。 */
  global: { profiles: unknown };
  /** 面板自身状态。 */
  webpanel: {
    configEnabled: boolean;
    runtimeEnabled: boolean;
    runtimeUpdatedAt: number | null;
    prefix: string;
    url: string | null;
    restartHint: string | null;
  };
  /** 热更新说明。 */
  hotReload: { mode: string; note: string };
  [key: string]: unknown;
}

/** 后台服务快照的返回形状。 */
export interface ServicesDescription {
  /** 面板语言。 */
  language: PanelLanguage;
  /** 服务管理器是否可用。 */
  available: boolean;
  /** 会话 id。 */
  sessionId: string | null;
  /** 全部服务定义。 */
  definitions: any[];
  /** 运行记录。 */
  records: any[];
  /** 会话白名单开关。 */
  allowedServicesEnabled: boolean;
  /** 会话白名单。 */
  allowedServices: string[];
  [key: string]: unknown;
}

/** 会话半面板数据（字段与旧 `describeState` 一致）。 */
export interface StateDescription {
  /** 插件标识与版本（历史标识）。 */
  plugin: { name: string; version: string };
  /** 当前时刻（毫秒）。 */
  now: number;
  /** 面板语言。 */
  language: PanelLanguage;
  /** 会话 id。 */
  sessionId: string | null;
  /** 本会话是否沿用全局（无覆盖）。 */
  inherited: boolean;
  /** 本会话覆盖项。 */
  override: SessionOverride | null;
  /** 覆盖里残留的退役键。 */
  staleOverride: string[];
  /** 生效配置（面板展示口径）。 */
  effective: Record<string, unknown>;
  /** 全局快照。 */
  global: Record<string, unknown>;
  /** 三态徽标。 */
  badge: { state: string; enabled: boolean; mode: string; label: string; icon: string };
  /** 热键清单（带当前生效值）。 */
  hot: Array<Record<string, unknown>>;
  /** 面板完整地址。 */
  panelBaseUrl: string | null;
  /** 只读项。 */
  readonly: unknown[];
  /** 已存储的会话数。 */
  sessionsStored: number;
  /** 设置文件最后更新时刻。 */
  updatedAt: number;
  [key: string]: unknown;
}
