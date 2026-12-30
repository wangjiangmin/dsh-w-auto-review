// src/client/global-config-schema.ts —— 全局配置白名单与只读项（自旧 lib/client/global-config.js §SPEC/READONLY 迁移）
//
// 为什么要写 profile 补丁：DSH 的插件配置来自 `~/.dsh/profiles/<profile>/cordis.patch.yml`
// 里本插件那一项的 `config:` 块。改这个文件的内容会触发一次 profile 重组，插件以新
// config 重载（见 docs/guide/dev-hot-reload.md：这是本机唯一实测可靠的热重载路径）。
// 因此「写补丁」= 持久化 + 热生效一步到位，不需要重启宿主。
//
// 边界（安全）：
//   · 只认白名单键（SPEC），枚举/数值/布尔逐项校验，非法值整单 400 且**不落盘**；
//   · 只做行级手术：只替换本插件 config 块里已知键的那几行，注释、缩进、其他插件、
//     本插件未列入白名单的键（危险项）全部原样保留；
//   · 写前备份，写用「同目录临时文件 + rename」原子替换（见 global-config-patch.ts）；
//   · 危险项（规则黑名单、信任清单、文件路径等）在面板里可编辑但都在白名单内，
//     真正的 kill switch / 状态文件路径只读（READONLY）。
//
// v1.0.0：插件在 profile 补丁里的行 id 由 `wjm-auto-review` 改为 `w-auto-review`
// （与 cordis.patch.yml 的 `- insert:` 行、src/index.ts 的 name 同值）。

import type { Bilingual } from './session-settings.js'

/** 本插件在 profile 补丁里的 `id:`（与 cordis.patch.yml 一致）。 */
export const PLUGIN_ID = 'w-auto-review'

const B = (zh: string, en: string): Bilingual => ({ zh, en })

/** 单个白名单键的规格。 */
export interface GlobalKeySpec {
  type: 'boolean' | 'enum' | 'int' | 'string' | 'list' | 'json'
  /** 面板分组 id（与浏览器半 GROUPS 对应）。 */
  group: string
  label: Bilingual
  hint: Bilingual
  /** enum 取值域。 */
  values?: readonly string[]
  /** int 范围。 */
  min?: number
  max?: number
  /** string 的正则约束。 */
  pattern?: string
  /** string 长度上限（默认 120）。 */
  maxLength?: number
  /** string 是否允许空串。 */
  allowEmpty?: boolean
  /** json 类型的取值枚举。 */
  anyOf?: readonly string[]
}

/**
 * 可写白名单。`group` 只影响面板分组；`hot` 恒为 true（写补丁即触发重载，无需重启）。
 */
export const SPEC: Readonly<Record<string, GlobalKeySpec>> = Object.freeze({
  enabled: { type: 'boolean', group: 'mode', label: B('审查总开关', 'Review enabled'), hint: B('关闭后本插件的工具调用审查整体不生效', 'Off disables every review this plugin performs') },
  // v0.9.4：「默认模式 / 无人值守模式」各自可配一套判定策略。写的是嵌套键
  // reviewProfiles.default.* / reviewProfiles.unsupervised.*（YAML 里就是两级映射），
  // 旧的顶层 mode/reviewFailure/reviewRetries 仍可读，但不再由面板写入。
  'reviewProfiles.default.reviewFailure': { type: 'enum', values: ['ask', 'deny'], group: 'mode', label: B('默认模式 · 失败处置', 'Default · on failure'), hint: B('需要人工确认但无人可问时：ask 转人工；deny 直接打回', 'When a human is needed but unavailable: ask or deny') },
  'reviewProfiles.default.reviewRetries': { type: 'int', min: 0, max: 5, group: 'mode', label: B('默认模式 · 重试次数', 'Default · retries'), hint: B('坏输出/超时后重试几次（0 = 不重试）', 'Retries after a bad answer or timeout (0 = none)') },
  'reviewProfiles.unsupervised.reviewFailure': { type: 'enum', values: ['ask', 'deny'], group: 'mode', label: B('无人值守 · 失败处置', 'Unattended · on failure'), hint: B('无人可问，建议 deny（打回）', 'Nobody to ask; deny is recommended') },
  'reviewProfiles.unsupervised.reviewRetries': { type: 'int', min: 0, max: 5, group: 'mode', label: B('无人值守 · 重试次数', 'Unattended · retries'), hint: B('坏输出/超时后重试几次（0 = 不重试）', 'Retries after a bad answer or timeout (0 = none)') },
  modeFollowsSandbox: { type: 'boolean', group: 'mode', label: B('模式跟随会话权限', 'Follow session permission'), hint: B('读权限→关闭，工作区内→默认，完全权限→无人值守（会话未显式选择时）', 'read-only -> off, workspace-write -> default, full access -> unattended') },
  development: { type: 'boolean', group: 'mode', label: B('开发模式', 'Development mode'), hint: B('允许会话修改本插件自身的代码/配置；会话工作区就是插件目录时自动视为开发', 'Lets sessions edit this plugin itself; automatic when the workspace is the plugin directory') },
  language: { type: 'enum', values: ['zh', 'en'], group: 'mode', label: B('提示语言', 'Language'), hint: B('审查提示与面板文案语言', 'Wording of prompts and panel') },
  aiDenyAction: { type: 'enum', values: ['ask', 'deny'], group: 'judge', label: B('AI 判拒绝后的动作', 'Action after AI denial'), hint: B('deny=直接打回（默认）；ask=转人工确认。AI 自己拿不准时会直接给 ask 交人工', 'deny rejects right away (default); ask asks a human. AI outputs ask when unsure') },
  // reviewFailure / reviewRetries 顶层键（旧口径）不再出现在面板里：改为按模式配置，见 reviewProfiles.*
  reviewerTools: { type: 'boolean', group: 'judge', label: B('审查员调用只读工具', 'Reviewer may read files'), hint: B('开启后审查模型能 read/grep/glob 脚本正文再判定', 'Lets the reviewer read script bodies before deciding') },
  reviewerToolRounds: { type: 'int', min: 1, max: 10, group: 'judge', label: B('审查员工具轮次', 'Reviewer tool rounds'), hint: B('每轮最多若干次只读调用', 'Read-only calls allowed per round') },
  reviewerReadAllowPaths: { type: 'list', group: 'judge', label: B('审查员可读目录', 'Reviewer readable roots'), hint: B('一行一个目录（绝对路径）；除会话工作区外额外允许审查员读取的根目录，凭据类路径（.ssh/.env/id_rsa 等）永远拒读', 'One absolute directory per line; extra roots the reviewer may read besides the workspace; credential paths (.ssh/.env/id_rsa) are still refused') },
  reviewSubagents: { type: 'boolean', group: 'judge', label: B('审查子智能体调用', 'Review subagent calls'), hint: B('是否让审查模型审 agent_team 的子智能体调用', 'Reviews subagent tool calls too') },
  sandboxAlignment: { type: 'boolean', group: 'judge', label: B('沙箱模式对齐', 'Sandbox alignment'), hint: B('把 DSH sandboxMode 纳入判定与审计', 'Feeds the DSH sandboxMode into verdicts and audits') },
  // v0.9.35（用户 2026-12-25）：回收站内化到 wjm_delete，面板只留开关与上限。
  'trash.enabled': { type: 'boolean', group: 'trash', label: B('删除走回收站', 'Delete via recycle bin'), hint: B('规则层拒绝 shell 删除命令与永久删除工具，引导改用内置 wjm_delete 工具（直接移入系统回收站，不依赖脚本、不改写命令）；关闭后恢复旧的「工作区内删除直接放行」', 'Rejects shell delete commands and permanent-delete tools, directing to the built-in wjm_delete tool (direct recycle bin, no scripts, no command rewriting); off restores the old in-workspace allow') },
  'trash.maxEntries': { type: 'int', min: 100, max: 200000, group: 'trash', label: B('单目标文件数上限', 'Max entries per target'), hint: B('递归统计超过该数目的目标，wjm_delete 直接拒绝（默认 5000）', 'Targets with more entries are refused by wjm_delete (default 5000)') },
  'ast.enabled': { type: 'boolean', group: 'ast', label: B('AST 预检', 'AST pre-check'), hint: B('tree-sitter 结构化证据作为告警交给审查模型', 'Structured evidence is handed to the reviewer') },
  'ast.mode': { type: 'enum', values: ['signal', 'shadow', 'gate'], group: 'ast', label: B('AST 模式', 'AST mode'), hint: B('signal=只作证据；shadow=只记录；gate=允许只读短路', 'signal = evidence only; shadow = log only; gate = short-circuit read-only') },
  'reviewer.provider': { type: 'string', pattern: '^[a-z0-9._-]{1,40}$', group: 'reviewer', label: B('审查模型 provider', 'Reviewer provider'), hint: B('留空 = 跟随当前会话模型', 'Empty = follow the session model') },
  'reviewer.model': { type: 'string', pattern: '^[A-Za-z0-9._:/-]{1,80}$', group: 'reviewer', label: B('审查模型 model', 'Reviewer model'), hint: B('留空 = 跟随当前会话模型', 'Empty = follow the session model') },
  'reviewer.maxLatencyMs': { type: 'int', min: 5000, max: 600000, group: 'reviewer', label: B('审查超时（毫秒）', 'Review timeout (ms)'), hint: B('单次模型调用的上限；超时按「失败重试」处理，默认 30000（30 秒）', 'Per-call cap; timeouts follow the retry policy. Default 30000') },
  // v0.9.44：长脚本只读分析（子会话前置分析 + 档案复用 + 超时放宽预算）。
  'scriptAnalysis.enabled': { type: 'boolean', group: 'scriptAnalysis', label: B('长脚本分析', 'Long script analysis'), hint: B('执行前让只读子会话快速分析长脚本的作用与机制，报告写入脚本档案并作为审查前置条件；关闭后只走原有送审', 'Before execution a read-only sub-session analyzes long scripts; the report is stored in the script ledger and given to the reviewer; off keeps the old flow') },
  'scriptAnalysis.minBytes': { type: 'int', min: 1024, max: 1048576, group: 'scriptAnalysis', label: B('触发大小（字节）', 'Trigger size (bytes)'), hint: B('脚本正文达到该字节数才触发分析，默认 10240（10 KB）', 'Script bodies at least this large are analyzed; default 10240') },
  'scriptAnalysis.maxBytes': { type: 'int', min: 4096, max: 1048576, group: 'scriptAnalysis', label: B('分析正文读取上限（字节）', 'Analyzed body cap (bytes)'), hint: B('只读前 N 字节交给分析子会话，默认 262144（256 KB）', 'Only the first N bytes are handed to the analysis sub-session; default 262144') },
  'scriptAnalysis.maxScripts': { type: 'int', min: 1, max: 10, group: 'scriptAnalysis', label: B('单次最多分析个数', 'Scripts per call'), hint: B('一次工具调用最多分析几个长脚本，默认 3', 'How many long scripts one call may analyze; default 3') },
  'scriptAnalysis.ttlHours': { type: 'int', min: 1, max: 8760, group: 'scriptAnalysis', label: B('报告保留时长（小时）', 'Report TTL (hours)'), hint: B('脚本内容哈希不变时复用报告并刷新过期时间，默认 720（30 天 / 1 个月）', 'Reports are reused while the content hash is unchanged and expiry is refreshed; default 720 (30 days)') },
  'scriptAnalysis.baseMs': { type: 'int', min: 0, max: 600000, group: 'scriptAnalysis', label: B('超时放宽基础预算（毫秒）', 'Base timeout budget (ms)'), hint: B('触发分析时在审查超时上额外放宽的基础毫秒数，默认 30000', 'Extra milliseconds added to the review timeout when analysis triggers; default 30000') },
  'scriptAnalysis.perKbMs': { type: 'int', min: 0, max: 10000, group: 'scriptAnalysis', label: B('每 KB 追加预算（毫秒）', 'Budget per KB (ms)'), hint: B('脚本每 1 KB 再追加的放宽毫秒数，默认 200', 'Extra relaxed milliseconds per KB of script; default 200') },
  'scriptAnalysis.maxMs': { type: 'int', min: 1000, max: 600000, group: 'scriptAnalysis', label: B('超时放宽上限（毫秒）', 'Max relaxed budget (ms)'), hint: B('放宽预算封顶值，默认 180000（3 分钟）', 'Cap of the relaxed budget; default 180000') },
  'scriptAnalysis.provider': { type: 'string', pattern: '^[a-z0-9._-]{1,40}$', group: 'scriptAnalysis', label: B('分析子会话 provider', 'Analysis subagent provider'), hint: B('subagent provider 名，默认 spawn', 'Subagent provider name; default spawn') },
  'scriptAnalysis.agentPreset': { type: 'string', pattern: '^[A-Za-z0-9._-]{0,60}$', group: 'scriptAnalysis', label: B('只读 agent 预设', 'Read-only agent preset'), hint: B('分析子会话使用的预设，默认 reviewer-readonly（只读工具）；留空回退默认', 'Preset for the analysis sub-session; default reviewer-readonly; empty falls back') },
  logKeepDays: { type: 'int', min: 0, max: 365, group: 'log', label: B('审计日志保留天数', 'Audit log retention (days)'), hint: B('0 = 不按时间清理', '0 = never expire by age') },
  'webpanel.pageSize': { type: 'int', min: 1, max: 200, group: 'webpanel', label: B('面板每页条数', 'Panel page size'), hint: B('人工审查页默认页长', 'Default page length of the review panel') },
  'webpanel.followPollMs': { type: 'int', min: 1000, max: 60000, group: 'webpanel', label: B('跟随刷新间隔（毫秒）', 'Follow poll (ms)'), hint: B('面板「跟随最新」轮询间隔，≥1000', 'Poll interval of the follow mode, >= 1000') },
  // v0.9.14：插件更新。auto = 打开插件详情页时自动检查（60 秒缓存）；manual = 只在点按钮时查。
  updateCheck: { type: 'enum', values: ['auto', 'manual'], group: 'update', label: B('检查更新', 'Update check'), hint: B('auto=打开插件详情页时自动检查；manual=只在点「检查更新」时查', 'auto checks when the bundle page opens; manual only on demand') },
  // v0.9.18（用户 2026-12-21）：配额治理——工具白名单、每分钟上限、重复提示与无人值守等待。
  maxReviewsPerMinute: { type: 'int', min: 1, max: 120, group: 'judge', label: B('每分钟审查上限', 'Reviews per minute'), hint: B('每个会话每分钟最多送审几次（令牌桶，默认 10）；超出后默认模式转人工、无人值守先等待恢复', 'Per-session review budget per minute (token bucket, default 10)') },
  toolRules: { type: 'json', group: 'advanced', label: B('工具规则', 'Tool rules'), hint: B('逐工具处置：allow=直接放行、rules=按规则判断、ai=交 AI 判断。面板「工具规则」区可直接编辑；空键表示按规则判断', 'Per-tool action: allow = skip review, rules = rule layer, ai = always AI; empty means rules') },
  elevationPolicy: { type: 'enum', values: ['next', 'rules', 'ai'], group: 'judge', label: B('提权请求兜底', 'Elevation fallback'), hint: B('next=交回 DSH 原生审批弹窗；rules=规则层已放行的提权直接答复；ai=规则/审查模型已放行的提权直接答复', 'next = native approval prompt; rules = auto-answer rule-allowed elevation; ai = auto-answer any reviewed allow') },
  auditArgsMaxChars: { type: 'int', min: 0, max: 200000, group: 'advanced', label: B('审计原始参数上限', 'Raw args limit'), hint: B('审计记录里 argsRaw 的字符上限；0=完整保存（默认），>0 超限才截断并标记', 'Character cap for argsRaw in the audit log; 0 = keep the full arguments') },
  quotaWaitMs: { type: 'int', min: 0, max: 300000, group: 'judge', label: B('无人值守配额等待（毫秒）', 'Unattended quota wait (ms)'), hint: B('无人值守时配额耗尽最多等多久让令牌恢复（默认 65000）；0=立即搁置', 'How long unattended sessions wait for the quota to refill (default 65000); 0 = shelve at once') },
  trustedTools: { type: 'list', group: 'advanced', label: B('工具白名单', 'Trusted tools'), hint: B('一行一个工具名；命中即直接放行、不消耗审查额度（MCP 可用前缀通配，如 mcp__ashareapi__*；敏感路径仍拒绝）', 'One tool per line; matches skip AI review (MCP supports prefix wildcards); sensitive paths still rejected') },
  // 高级设置（v0.9.11）：原来只在配置文件里能改的规则清单与路径，面板里一行一条直接编辑。
  dangerousPatterns: { type: 'list', group: 'advanced', label: B('危险命令规则', 'Dangerous command rules'), hint: B('一行一条（正则或命令片段）；命中即规则层直接拒绝', 'One per line; a hit is rejected by the rule layer') },
  trustedScripts: { type: 'list', group: 'advanced', label: B('信任脚本清单', 'Trusted scripts'), hint: B('一行一条；命中即跳过 AI 审查（慎用）', 'One per line; matches skip AI review') },
  trustedPaths: { type: 'list', group: 'advanced', label: B('信任路径', 'Trusted paths'), hint: B('一行一条；这些路径不算越界（~ 与 %TEMP% 可用）', 'One per line; not treated as outside the workspace') },
  sensitiveReadPatterns: { type: 'list', group: 'advanced', label: B('凭据类路径规则', 'Sensitive path patterns'), hint: B('一行一条；命中永不自动放行读取', 'One per line; reads are never auto-allowed') },
  allowedOutsideReadPaths: { type: 'list', group: 'advanced', label: B('越界只读目录', 'Allowed read outside root'), hint: B('一行一条；工作区外只读自动放行', 'One per line; read-only access outside the root') },
  logDir: { type: 'string', group: 'advanced', label: B('审计日志目录', 'Audit log dir'), hint: B('改后新日志写新目录，旧日志留在原处', 'New logs go to the new directory; old ones stay') },
})

/** 只读项描述。 */
export interface ReadonlySpec {
  key: string
  /** `restart` = 改了要重启；`danger` = 危险项，不开放写。 */
  reason: 'restart' | 'danger'
  label: Bilingual
  hint: Bilingual
}

/** 只读项：`restart` = 改了要重启；`danger` = 危险项，不开放写。 */
export const READONLY: readonly ReadonlySpec[] = Object.freeze([
  { key: 'webpanel.enabled', reason: 'restart', label: B('面板 kill switch', 'Panel kill switch'), hint: B('webpanel.enabled 决定挂载与否，改动需重启 DSH；运行时用下面的开关', 'Mounting is decided at startup; use the runtime switch below') },
  { key: 'webpanel.routePrefix', reason: 'restart', label: B('面板路由前缀', 'Panel route prefix'), hint: B('前缀在挂载时写死，改动需重启 DSH', 'Fixed at mount time; changing it needs a restart') },
  { key: 'stateFile', reason: 'restart', label: B('持久化文件', 'State file'), hint: B('会话级设置与账本的状态文件；换文件等于换状态源，改动需重启 DSH', 'Session settings and ledger live here; switching needs a restart') },
])
