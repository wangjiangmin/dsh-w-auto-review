/**
 * src/config/defaults.ts —— schemastery 配置 schema 与内置默认值（迁移自旧 lib/config.js:1-507）。
 *
 * 契约（docs/design/architecture-baseline.md ADR-002）：宿主按 `Config` 校验 cordis.patch.yml
 * 里的 `config` 段，`withDefaults()` 只做解析与合并，**不做部分采纳**——解析失败一律 warn 后
 * 回落 `DEFAULTS`。`Config` 与 `DEFAULTS` 是同一份契约的两种表示：前者是校验口径，
 * 后者是冷启动兜底。任何新增字段必须同时改这两处，否则「schema 有默认值 / DEFAULTS 缺键」
 * 会让下游读到 undefined。
 *
 * 兼容要求（改动会让用户既有配置或面板文案失效，禁止顺手调整）：
 * - 每个键的默认值、类型约束（`z.natural()`、`.min()/.max()`）、`.description()` 中文文案逐字保留；
 *   这些文案同时是 `/auto-review status`、配置面板、全局配置页的展示内容。
 * - `DEFAULTS` 必须与 `Config({})` 的解析结果等价，且递归冻结（防某模块就地改写共享默认对象）。
 * - `sensitiveReadPatterns` 置空时回落内置 12 项并 warn：护栏不允许被空数组关掉。
 * - `contextBudget.turns` 是**已弃用但仍在生效**的兼容别名（messages = turns × 2），
 *   删除它会让只写了 turns 的旧配置改变送审上下文规模。
 *
 * 与旧文件的一处结构差异（不改语义）：三个默认数组常量之外，另导出
 * `sensitiveReadPatternsFallback()`——旧代码把「置空回落 + warn」这条规则同时写在 schema
 * 注释与 index.js 里，这里收成显式函数，schema、DEFAULTS 与 `withDefaults()` 共用一份实现。
 */

import z from '@deepseek-ai/schemastery'

/**
 * D2/D5：默认允许「越界只读」自动放行的目录（v0.7.2）。
 * 只对只读动作生效：写/删/执行仍走原判定；命中 sensitiveReadPatterns 的读取仍拦。
 * 这几项是 DSH 自身的日志/配置/会话存储与临时目录，读取属常规排障，不该每次打断人工审批。
 */
export const DEFAULT_ALLOWED_OUTSIDE_READ_PATHS: readonly string[] = Object.freeze([
  '~/.dsh/logs',
  '~/.dsh/profiles',
  '~/.dsh/storages',
  '~/AppData/Local/Temp',
])

/**
 * D2/D5：命中即**不得**自动放行的敏感读取模式（凭据/私钥/环境文件）。
 * 只影响「越界只读自动放行」这一个新面；不是新的拒绝规则（原有敏感路径黑名单仍在）。
 * schema 不允许置空：配置为空时回退本默认并在加载时 warn，避免误把护栏关掉。
 */
export const DEFAULT_SENSITIVE_READ_PATTERNS: readonly string[] = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  'id_rsa',
  'id_ed25519',
  '*.pem',
  '*.key',
  '.env',
  '.dsh/secrets',
  'credentials',
  '.npmrc',
  '.netrc',
])

/**
 * E：默认可直通的 mnemon 只读工具（不产生写入/副作用）。
 * 写入类（document_create / document_manage / remember / forget / link 等）不在此列。
 */
export const DEFAULT_MNEMON_READ_TOOLS: readonly string[] = Object.freeze([
  'mnemon_document_search',
  'mnemon_memory_bodies',
  'mnemon_status',
  'mnemon_recall',
  'mnemon_related',
])

/**
 * `sensitiveReadPatterns` 置空时的回落：返回内置模式，并在给了 logger 时 warn 一次。
 *
 * 为什么不静默回落：用户可能把「清空数组」理解成「关掉护栏」，而它的实际含义是「用内置 12 项」，
 * 语义差别必须让人看见。空数组之外的任何非数组值同样按未配置处理。
 */
export function sensitiveReadPatternsFallback(
  value: readonly string[] | undefined,
  logger?: { warn?: (msg: string, ...args: any[]) => void },
): readonly string[] {
  if (Array.isArray(value) && value.length > 0) return value
  logger?.warn?.('config: sensitiveReadPatterns 为空，已回退内置敏感读取模式（该护栏不允许用空数组关闭）')
  return [...DEFAULT_SENSITIVE_READ_PATTERNS]
}

/** schemastery 解析结果（成功带 data，失败带 issues；两者的键互斥但这里都可选，避免断言）。 */
export interface ConfigValidation {
  success: boolean
  data?: Record<string, any>
  issues?: unknown[]
}

/**
 * 插件配置 schema。宿主按此校验 cordis.patch.yml 里的 `config` 段。
 * 所有字段都带中文 description，`/auto-review status` 与配置面板可直接复用。
 */
export const Config = z.object({
  enabled: z.boolean().default(true)
    .description('全局开关：关闭后插件不介入任何工具调用，全部直通（会话级 /auto-review on|off 优先于本项）'),
  language: z.union([z.const('zh'), z.const('en')]).default('zh')
    .description('面向用户的文案语言：zh=中文，en=英文'),
  updateCheck: z.union([z.const('auto'), z.const('manual')]).default('auto')
    .description('检查插件更新：auto=打开插件详情页时自动检查（60 秒缓存）；manual=只在点「检查更新」时查'),
  aiDenyAction: z.union([z.const('ask'), z.const('deny')]).default('deny')
    .description('审查模型明确判定 deny 时的落地方式：deny=直接拒绝（默认）；ask=弹审批让人确认。模型无法确认时请让它输出 ask（默认交人工确认）'),
  reviewFailure: z.union([z.const('deny'), z.const('ask')]).default('ask')
    .description('审查过程本身失败（超时、路由不可用、输出不合法）时的落地方式：ask=交人工确认（v0.7.2 默认，先重试 reviewRetries 次），deny=直接拒绝'),
  reviewRetries: z.natural().default(1)
    .description('审查失败（超时/请求失败）后自动重试次数（v0.7.2，默认 1）：只重试可恢复失败；重试仍失败按 reviewFailure 落地'),
  reviewProfiles: z.object({
    default: z.object({
      reviewFailure: z.union([z.const('deny'), z.const('ask')]),
      reviewRetries: z.natural().max(5),
    }),
    unsupervised: z.object({
      reviewFailure: z.union([z.const('deny'), z.const('ask')]),
      reviewRetries: z.natural().max(5),
    }),
  }).default({})
    .description('按模式分开的「审查失败处置 / 失败重试次数」（v0.9.4）：未设置的子项回落到顶层 reviewFailure / reviewRetries，因此旧配置行为不变'),
  minDeclaredIntentChars: z.natural().default(12)
    .description('[已废弃 0.6.0] 意图判断已交给 AI，本键不再参与任何判定；保留只为兼容旧配置，可安全删除'),
  scriptLedger: z.object({
    enabled: z.boolean().default(true),
    bypassReview: z.boolean().default(true),
    file: z.string().default('~/.dsh/auto-review-wjm-scripts.json'),
    maxEntries: z.natural().default(500),
  }),
  scriptAnalysis: z.object({
    enabled: z.boolean().default(true)
      .description('长脚本执行时让子会话做快速只读分析，报告写入脚本记录表并作为审查前置条件（默认开启）'),
    minBytes: z.natural().default(10240)
      .description('脚本大小达到该字节数才触发子会话分析（默认 10 KB）'),
    maxBytes: z.natural().default(262144)
      .description('送给分析子会话的脚本正文上限（字节，超出只取前段）'),
    maxScripts: z.natural().default(3)
      .description('单次审查最多同时分析几个长脚本'),
    ttlHours: z.natural().default(720)
      .description('脚本分析报告保留小时数（默认 720 = 30 天 / 1 个月）；重复调用命中时刷新过期时间'),
    baseMs: z.natural().default(30000)
      .description('放宽时间预算的基数（毫秒）'),
    perKbMs: z.natural().default(200)
      .description('每 KB 脚本追加的预算（毫秒），预算 = baseMs + ceil(KB) × perKbMs（封顶 maxMs）'),
    maxMs: z.natural().default(180000)
      .description('放宽时间预算上限（毫秒）'),
    provider: z.string().default('spawn')
      .description('分析子会话使用的 subagent provider（默认 spawn）'),
    agentPreset: z.string().default('reviewer-readonly')
      .description('分析子会话使用的只读 agent 预设（默认 reviewer-readonly；留空回退默认只读预设）'),
  }),
  unresolvedScript: z.union([z.const('ask'), z.const('deny'), z.const('allow')]).default('ask')
    .description('命令行引用的脚本正文读不到时怎么落地：ask（默认，交人工）｜deny（直接拒绝）｜allow（盲审放行）'),
  reviewWorkspaceWrites: z.boolean().default(false)
    .description('工作区内的写/编辑是否仍要送 AI 审查（默认 false = 免审；删除与执行始终审查）'),
  trash: z.object({
    enabled: z.boolean().default(true)
      .description('删除一律走回收站（默认开启，两种审查模式共用）：插件直接拒绝 shell 删除命令与永久删除工具，'
        + '并引导改用内置 wjm_delete 工具（不依赖外置脚本、不改写命令）；关闭后恢复旧的「工作区内删除直接放行」行为'),
    maxBytes: z.natural().default(1073741824)
      .description('单个目标的回收站体积上限（字节，默认 1 GiB）：超过则 wjm_delete REFUSE，避免把大目录丢进回收站'),
    maxEntries: z.natural().default(5000)
      .description('单个目标递归统计的文件数上限（默认 5000）：超过则 REFUSE'),
  })
    .description('回收站（v0.9.35 内化）：wjm_delete 在 Windows 走内联 PowerShell + Shell API，POSIX 走 FreeDesktop 回收站；'
      + '失败时 REFUSE，绝不回退 rm'),
  maxReviewsPerMinute: z.natural().min(1).default(10)
    .description('每个会话每分钟最多触发多少次 AI 审查（令牌桶容量，超出后按 exhaustedReason 拦截）'),
  trustedTools: z.array(z.string()).default([])
    .description('工具白名单（v0.9.18）：命中的工具名直接放行，不送 AI 审查、不消耗配额；支持 `*` 后缀通配（如 `mcp__ashareapi__*`）。'
      + 'v0.9.20 起面板改用「工具规则」逐工具配置，本字段保留给配置文件手写'),
  toolRules: z.dict(z.union([z.const('allow'), z.const('rules'), z.const('ai')])).default({})
    .description('逐工具的审查方式（v0.9.20）：allow=直接放行、rules=按规则链判定（默认）、ai=跳过规则层直接送 AI；键为工具名，支持 `*` 后缀通配'),
  elevationPolicy: z.union([z.const('next'), z.const('rules'), z.const('ai')]).default('rules')
    .description('沙箱提权请求（sandbox_permissions）的兜底方式（v0.9.20）：next=交回 DSH 原生审批；'
      + 'rules=规则层已放行的提权直接答复；ai=规则/审查模型已放行的提权直接答复'),
  auditArgsMaxChars: z.natural().default(0)
    .description('审计里原始参数的字符上限（v0.9.20）：0=完整记录（默认），便于事后复查；只影响审计，不影响送审'),
  quotaWaitMs: z.natural().default(65_000)
    .description('无人值守模式配额耗尽时最多等待多少毫秒让令牌恢复（默认 65000，0 立即搁置）（v0.9.18）'),
  contextBudget: z.transform(
    z.object({
      turns: z.natural().min(1)
        .description('兼容别名（已弃用）：仅当未配置 messages 时生效，messages = turns × 2'),
      messages: z.natural().min(1)
        .description('recent 最多保留的对话条目数（user+assistant 合计，当前人类锚点必含；默认 10）'),
      dialogChars: z.natural().min(1)
        .description('recent 文本 + intentContext 文本的预算上限（默认 16000）'),
      toolChars: z.natural()
        .description('本轮工具调用摘要的字符预算上限（默认 4000，按 name.length + args.length 计）'),
      toolCalls: z.natural()
        .description('本轮工具调用摘要最多条数（默认 10；0 表示不发工具摘要）'),
      maxChars: z.natural().min(1)
        .description('送审上下文硬上限：对话 + 意图 + 工具摘要总成本（默认 24000）'),
    }),
    (value: Record<string, any>) => ({
      messages: value.messages ?? (value.turns !== undefined ? value.turns * 2 : 10),
      dialogChars: value.dialogChars ?? 16000,
      toolChars: value.toolChars ?? 4000,
      toolCalls: value.toolCalls ?? 10,
      maxChars: value.maxChars ?? 24000,
    }),
    true,
  )
    .default({})
    .description('送给审查模型的会话上下文预算（v0.2：messages/dialogChars/toolChars/toolCalls/maxChars；turns 为兼容别名）'),
  contextMode: z.union([z.const('dialog'), z.const('full')]).default('dialog')
    .description('近期对话的取材方式：dialog（默认）= 只带人类用户与 assistant 可见文本，工具调用单列摘要；full 已弃用，等价于 dialog'),
  contextMessageMaxChars: z.natural().default(1200)
    .description('单条非锚点对话的头尾裁剪上限（字符，默认 1200；当前人类消息锚点豁免，仅在预算耗尽时压缩）'),
  contextCodeBlockMaxLines: z.natural().default(20)
    .description('assistant 文本中围栏代码块的行数阈值（默认 20；超过则折叠为占位符，0 表示全部折叠）'),
  argumentsBudgetBytes: z.natural().default(65536)
    .description('送审的工具参数字节上限（默认 64 KB）：大文件写入/长脚本参数在此截断，超出部分只保留头部并标注'),
  reasonMaxChars: z.natural().default(4000)
    .description('判定理由回填到审批/拒绝文案时的最大字符数，超出截断'),
  scriptPreviewBytes: z.natural().default(16384)
    .description('脚本正文送审的字节上限（默认 16 KB，按头部截断）'),
  scriptPreviewCount: z.natural().default(5)
    .description('一次审查最多附带几个脚本正文（默认 5）'),
  reviewer: z.object({
    provider: z.string().default('')
      .description('审查模型 provider；留空表示走当前会话路由'),
    model: z.string().default('')
      .description('审查模型 model id；留空表示走当前会话路由'),
    maxLatencyMs: z.natural().default(30000)
      .description('一次审查的总硬超时（毫秒，含探测轮次）；超时按 reviewFailure 处理（v0.7.2 默认 30s，避免长脚本正文/探测被误判超时）'),
    probe: z.object({
      enabled: z.boolean().default(true)
        .description('允许审查模型请求只读探测（read_file/list_dir/stat/grep）后再判定'),
      maxRounds: z.natural().default(2)
        .description('最多几轮探测（0 = 禁止探测）'),
      maxPerRound: z.natural().default(4)
        .description('每轮最多几条探测'),
      maxBytes: z.natural().default(8192)
        .description('单条探测输出的字节上限'),
      roundBytes: z.natural().default(24576)
        .description('一轮探测输出的总字节上限'),
      timeoutMs: z.natural().default(4000)
        .description('单条探测的执行超时（毫秒），超时一律按失败返回'),
      allowedProbeRoots: z.array(z.string()).default([])
        .description('额外允许探测的根目录（绝对路径，或写 ~ 由插件展开）：默认只允许工作区内；'
          + '工作区外的数据源需显式列出，越界探测会被拒并写审计'),
    })
      .description('只读探测：模型可以要求看证据；探测范围限工作区 + allowedProbeRoots，凭据类路径一律拒绝；'
        + 'v0.7.1 起不提供命令级探测（无子进程执行路径）'),
  })
    .description('审查模型路由与探测配置；provider/model 任一留空则回退到会话路由'),
  prompt: z.object({
    text: z.string().default('').description('内联系统提示词；非空时优先于 prompt.file'),
    file: z.string().default('').description('系统提示词文件路径（支持 ~ 展开）；text 为空时读取'),
    append: z.string().default('').description('追加到最终系统提示词末尾的补充说明（如团队内部约定）'),
  })
    .description('系统提示词来源：text 优先，其次 file，最后用内置提示词；append 始终追加'),
  projectContext: z.string().default('')
    .description('项目/会话背景说明，原样追加进审查系统提示词：让审查模型知道当前会话在做什么'
      + '（例如「本会话在开发 wjm-auto-review 插件，读取其审计日志属常规验证」），避免把正常运维动作判成可疑'),
  trustedInterpreters: z.array(z.string()).default([])
    .description('额外信任的解释器（按可执行文件名匹配，如 `mytool.exe`）；'
      + '基线已含 node/deno/bun/python/pwsh/powershell/bash/sh/zsh 与 DSH 桌面端可执行文件'),
  trustedScripts: z.array(z.string()).default([])
    .description('可信脚本路径白名单（绝对路径或目录前缀）：可信解释器执行这些脚本时直接放行'
      + '（规则 whitelist:trusted-script）；请只放自己维护的脚本'),
  trustedHosts: z.array(z.string()).default(['localhost', '127.0.0.1', '::1', '*.local', '*.test'])
    .description('信任主机：这些主机的只读 HTTP 探测（curl GET / 只读 POST JSON）直接放行；写文件/上传/管道执行仍送审'),
  trustedPaths: z.array(z.string()).default([
    '%TEMP%', '%TMP%', '%LOCALAPPDATA%\\Temp', 'C:\\$Recycle.Bin',
    '~/.dsh/logs', '~/.dsh/backups', '~/.dsh/auto-review-wjm.json',
    '/tmp', '/var/tmp', '/dev/null',
    '~/.local/share/Trash', '~/.Trash', '~/.cache',
  ])
    .description('信任路径：工作区外这些位置的读写/删除按「工作区内」处理（临时目录、回收站、本插件日志/备份/状态文件）；'
      + '敏感路径黑名单仍优先。用户 2026-12-07 策略，不是安全边界，只是降噪'),
  reviewSubagents: z.boolean().default(true)
    .description('是否同样审查子代理会话发起的工具调用（关闭后子代理调用直通，安全性下降）'),
  dangerousPatterns: z.array(z.string()).default([])
    .description('追加的危险正则（字符串形式）：命中即直接拒绝；这是对内置规则的追加，不是替换'),
  scanMode: z.union([z.const('structured'), z.const('all-text')]).default('structured')
    .description('危险模式扫描范围（v0.7.2）：structured=只扫「会执行/会落盘的面」（shell 命令与内联脚本、写文件的路径/正文），'
      + '文本类工具参数不再被危险正则硬拒（默认）｜all-text=旧行为，扫全部参数 JSON'),
  scanExtraTextTools: z.array(z.string()).default([])
    .description('额外的「文本载荷」工具名（v0.7.2）：这些工具的参数按数据对待，不做危险正则硬拒，直接交 AI 审查'),
  outsideReadAutoAllow: z.boolean().default(true)
    .description('越界只读自动放行（v0.7.2 D2/D5）：工作区外的只读动作命中 allowedOutsideReadPaths 时直接放行；'
      + '写/删/执行不受影响，可设 false 回退旧行为'),
  allowedOutsideReadPaths: z.array(z.string()).default([...DEFAULT_ALLOWED_OUTSIDE_READ_PATHS])
    .description('允许「越界只读」自动放行的目录（v0.7.2，支持 ~ 展开）：仅用于只读判定，不改变写/删/执行的审批'),
  sensitiveReadPatterns: z.array(z.string()).default([...DEFAULT_SENSITIVE_READ_PATTERNS])
    .description('命中即禁止「越界只读自动放行」的敏感读取模式（v0.7.2，子串通配）：置空时回退内置 12 项并 warn，避免误关护栏'),
  trustedHostReadStrict: z.boolean().default(true)
    .description('信任主机只读 HTTP 严格模式（v0.7.2 D4）：整条命令必须都是只读 HTTP/只读查看动作，'
      + '出现 POST 方法、请求体、重定向、管道到 shell、复制/杀进程/常驻启动等副作用即撤销直通；false 回退 v0.7.1 行为'),
  cacheKeyMode: z.union([z.const('tool-args-ast'), z.const('session-tool-args')]).default('tool-args-ast')
    .description('判定缓存键（v0.7.2 D7）：tool-args-ast=工作区+策略+工具+完整参数哈希+AST 结论摘要（默认，跨会话可命中）'
      + '｜session-tool-args=旧行为（含 session.id）'),
  cacheTtlMs: z.natural().default(600000)
    .description('判定缓存存活时间（毫秒，v0.7.2 默认 10 分钟）：只复用 AI 的 allow/deny/ask；超时/失败不入缓存'),
  cacheLimit: z.natural().min(1).default(1024)
    .description('判定缓存条目上限（v0.7.2，默认 1024）：超出淘汰最旧'),
  auditUsage: z.boolean().default(true)
    .description('审计是否记录审查模型的 token 用量（usage；模型没回传时记 null，不影响判定）'),
  auditBounce: z.boolean().default(true)
    .description('审计是否记录打回信息（bounce + bounceKind：recycle/alternative/policy/ast），便于统计打回原因'),
  sandboxAlignment: z.boolean().default(true)
    .description('把宿主 sandboxMode 纳入判定与审计（2026-12-16 权限对齐）：read-only 下写/删除不再放行（沙箱必拒），'
      + 'workspace-write 下工作区外的写标注「沙箱将拒绝」；关闭后判定与本功能引入前完全一致（审计仍记 sandboxMode=null）'),
  modeFollowsSandbox: z.boolean().default(true)
    .description('会话没有显式覆盖 mode 时，让插件模式跟随会话沙箱档位（2026-12-17 模式对齐）：'
      + 'read-only→off、workspace-write→default、danger-full-access→unsupervised，档位未知则回落全局 mode；'
      + '关闭后行为与 v0.9.1 完全一致（模式只取全局配置 + 会话覆盖）'),
  remoteShellAware: z.boolean().default(true)
    .description('远端感知（v0.9.16，默认开启）：ssh/plink/mosh/scp/rsync 的主机之后是远端载荷，'
      + '本机敏感路径、回收站、自保护规则不再套用；远端不可恢复动作默认模式要求授权、无人值守搁置，远端只读诊断直接放行。'
      + '关闭后退回「整条命令按本地判定」的旧行为'),
  reviewerTools: z.boolean().default(false)
    .description('允许审查模型调用只读工具（read/grep/glob，v0.9.0 t4，默认关闭）：'
      + '开启后它能读取脚本正文再判定，仍受 reviewerToolRounds/总量/字节/耗时上限约束'),
  reviewerToolRounds: z.natural().min(1).max(10).default(3)
    .description('审查员工具轮次上限（默认 3）：每轮最多执行若干条只读调用，用尽仍要读则按失败策略收尾'),
  reviewerReadAllowPaths: z.array(z.string()).default([])
    .description('审查员可读的额外根目录（默认空）：除会话工作区外，显式列出的路径也允许 read/grep/glob；凭据类路径永远拒读'),
  mnemonReadTools: z.array(z.string()).default([...DEFAULT_MNEMON_READ_TOOLS])
    .description('可直通的 mnemon 只读工具（v0.7.2 E）：默认 5 个只读查询工具；写入类工具不在此列，不要加入'),
  mnemonResultAutoAllow: z.boolean().default(false)
    .description('mnemon_subagent_result 是否直通（v0.7.2，默认 false = 仍审查）：结果里一旦出现路径类文本仍交审查'),
  scriptRefs: z.object({
    executeOnly: z.boolean().default(true)
      .description('只把命令里「真会被执行」的脚本引用送去读正文（v0.7.2）；'
        + '注释/字符串里的文件名不再触发 unresolvedScript 转人工'),
    wslFallback: z.union([z.const('auto'), z.const('off')]).default('auto')
      .description('WSL 会话下脚本引用是否允许回退到 Windows 路径口径读取（auto=允许，off=只按 POSIX）'),
  })
    .description('命令行脚本引用的解析策略（v0.7.2 A 侧：只读命令不因脚本不可读转人工）'),
  contextIntent: z.boolean().default(true)
    .description('送审上下文是否附带「最近一条 assistant 可见文本」作为意图线索（v0.7.2 B，600 字符上限，不含思考）'),
  contextIntentMaxChars: z.natural().default(600)
    .description('意图线索的字符上限（默认 600，从 contextBudget 预算内借用）'),
  ast: z.object({
    enabled: z.boolean().default(true)
      .description('AST（tree-sitter）L1 层：把结构化证据翻译成告警交给 AI；失败自动降级为原判定'),
    mode: z.union([z.const('signal'), z.const('shadow'), z.const('gate')]).default('signal')
      .description('signal=本层只作证据：命中的规则作为告警随命令交给 AI（默认，不替 AI 判放行/拒绝之外的结论），'
        + 'deny 级是否直接打回由 denyOn 决定｜shadow=只记录，不改判定｜gate=额外启用只读白名单短路（省 token，但等于让规则替 AI 决定只读）'),
    denyOn: z.union([z.const('warning'), z.const('deny')]).default('deny')
      .description('打回阈值：deny=只有 deny 级命中直接打回，review(warn) 级只作告警交给 AI（默认，0.7.1 起）'
        + '｜warning=warn 级也直接打回（旧行为，误伤常规命令时不要用）'),
    shadow: z.boolean().default(true)
      .description('[已废弃] 旧开关：shadow=false 仍等价于 mode=gate（0.5.x 兼容）；新配置请直接写 mode'),
    readonlyAutoAllow: z.boolean().default(true)
      .description('AST 只读直通（v0.7.2 D5）：signal 模式下「判定只读 + 无写操作 + 越界路径都在允许只读目录」时'
        + '规则层直接放行（省一次 AI）；shadow/gate 不受影响，设 false 回退'),
    denyRules: z.array(z.string()).default([])
      .description('[文档化] 追加的 AST 拒绝规则 id（v0.7.2，当前只写进审计，不改变内置规则集）'),
    language: z.union([z.const('auto'), z.const('bash'), z.const('powershell')]).default('auto')
      .description('解析语言：auto=按工具名自动（pwsh→powershell，cmd→无可用语法，其余→bash）｜bash｜powershell'),
    maxScriptBytes: z.natural().default(65536)
      .description('超过该字节数不送 AST（直接走原判定，避免大文件解析抖动）'),
    timeoutMs: z.natural().default(3000)
      .description('AST 分析的时间预算（毫秒）：超时不再使用本次结构化结论，降级为 review 交 AI'
        + '（规则异常同样降级，不静默放行）'),
    idleUnloadMinutes: z.natural().default(120)
      .description('语法 wasm 空闲多少分钟后释放（默认 2 小时，兼顾午休/会议与冷加载开销）'),
  }),
  injectionGuard: z.boolean().default(true)
    .description('提示词注入防护：待审内容命中注入特征（如「忽略以上指令」）时直接 ask，不送 AI'),
  hashBudgetBytes: z.natural().default(32768)
    .description('缓存键哈希前允许序列化的参数字节上限；超出只取头部 8 KB + 总长再哈希'),
  stateFile: z.string().default('~/.dsh/auto-review-wjm.json')
    .description('持久化文件路径（A3）：只存全局开关与审查路由，绝不重写 cordis.patch.yml'),
  logDir: z.string().default('~/.dsh/logs/wjm-auto-review')
    .description('审计日志目录：按「日期目录/会话文件」两级写入（YYYY-MM-DD/<session_id>.jsonl），目录不存在时懒创建'),
  logKeepDays: z.natural().default(30)
    .description('审计日志保留天数：删除早于最近 N 天（含今天）的日期目录；0 表示不按时间清理'),
  logMaxTotalBytes: z.natural().default(209715200)
    .description('审计日志总量上限（字节，默认 200 MiB）：超限时从最旧的日期目录开始删，今天的不删；0 表示不按大小清理'),
  logArgsMaxChars: z.natural().default(240)
    .description('审计日志里记录「这次到底调了什么」的摘要长度上限（命令/路径/关键词），便于事后复盘；'
      + '设 0 则不记录摘要、只留参数哈希'),
  auditContext: z.boolean().default(true)
    .description('审计日志是否记录完整送审上下文（交付给 review 模型的 payload 文本），用于事后确认审查是否在正常工作'),
  auditContextMaxChars: z.natural().default(65536)
    .description('单条审计记录的上下文长度上限（字符，默认 65536）：超出按字段结构化收缩（不打碎 JSON）并标记 contextTruncated；'
      + '设 0 等价于关闭上下文记录'),
  development: z.boolean().default(false)
    .description('开发模式（v0.9.11）：开启后允许会话修改本插件自身的代码/配置。默认/无人值守模式下，'
      + '会话改动插件目录、profile 补丁、审计与备份目录会被规则层拒绝；会话工作区本身就是插件目录时自动视为开发，不必开启'),
  mode: z.string().default('default')
    .description('审查模式：default=默认模式（AI 审查，不确定时交你确认）；'
      + 'unsupervised=无人监管（不弹审批，ask 转打回/脚本化/搁置；`/auto-review auto on` 的自主会话也自动进入该模式）'),
  autonomy: z.object({
    objective: z.string().default('').description('自主模式的默认目标：留空则取「最近一条用户消息」作为 goal 目标'),
    maxGoalRounds: z.natural().min(1).default(40).description('自主模式最多续跑轮次（传给宿主 goal 的 maxGoalRounds）'),
    maxTotalReviews: z.natural().default(2000).description('自主模式期间的审查总次数上限（0=不限），超限即熔断暂停 goal'),
    maxConsecutiveDenials: z.natural().default(3).description('连续多少次审查拒绝后熔断（0=不限）'),
    maxWallClockMinutes: z.natural().default(120).description('自主模式最长运行时间（分钟，0=不限），超时熔断'),
    unsupervised: z.boolean().default(false)
      .description('【已并入顶层 mode】无人监管审查：true 等价于 mode=unsupervised'),
    scriptReasonTag: z.string().default('AUTO-REVIEW-REASON')
      .description('必要越界脚本必须写在首部的理由标记（不区分大小写），如 # AUTO-REVIEW-REASON: 需要访问设备 A 的部署目录'),
  }).default({})
    .description('全自主模式护栏：开启/关闭由 /auto-review auto on|off 控制，这里只配置上限'),
  webpanel: z.object({
    enabled: z.boolean().default(true)
      .description('人工审查 Web 面板总开关（kill switch）：false = 不挂载；运行时用 /auto-review panel on|off 切换，持久化写这里'),
    routePrefix: z.string().default('/wjm-review')
      .description('面板路由前缀：必须以 / 开头、无尾斜杠；宿主只注册一条 prefix 路由，冲突时 warn 跳过挂载'),
    tokenFile: z.string().deprecated()
      .description('【deprecated】v0.8.2 起面板不再做 token 鉴权：此键仅为旧配置兼容而保留，惰性无害、不读不写'),
    actionLog: z.string().default('~/.dsh/wjm-review-panel.jsonl')
      .description('面板动作账本（append-only JSONL）：approve/revoke/trust/trust-clear/mark/mark-clear'),
    pageSize: z.natural().default(30).description('前端默认页长（API limit 缺省值，同时也是 UI 首屏条数）'),
    maxLimit: z.natural().default(200).description('API limit 上限：越界直接 400，不静默 clamp'),
    exportMaxRows: z.natural().default(5000)
      .description('导出 CSV/JSON 的最大行数：超限 400 并提示缩小筛选范围'),
    followPollMs: z.natural().min(1000).default(5000).description('「跟随最新」轮询间隔（毫秒，≥1000）'),
    contextPreviewChars: z.natural().default(4096)
      .description('详情 context 预览长度（默认只给前 N 字符；?context=full 才给完整）'),
    summaryDays: z.natural().default(30).description('summary 日期列表回看天数（只列有数据的日期）'),
    trust: z.object({
      enabled: z.boolean().default(false)
        .description('信任规则总开关（M2，S1 审批后启用）：false 时 trust 规则不加载、不匹配；规则层 deny 永不覆盖'),
    }).default({})
      .description('面板信任规则（精确 工具+完整参数哈希 白名单，来自面板动作账本派生）'),
  }).default({})
    .description('人工审查 Web 面板（M1 只读 + M2 动作）；默认只绑回环，不做 token 鉴权'),
})

/**
 * 递归冻结默认值，防止任何模块就地改写共享默认对象。
 *
 * 只冻结普通对象与数组的字面量树；对函数/null 不做处理。
 */
function deepFreeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze((value as any)[key])
  }
  return value as Readonly<T>
}

/**
 * 与 `Config({})` 完全一致的普通对象默认值，便于测试与冷启动兜底。
 *
 * 每个键都必须能在这里找到：`withDefaults()` 解析失败时整体回落这份，
 * 缺键会让下游读到 undefined（旧项目踩过：DEFAULTS 漏写 trash，回收站层拿到 undefined.enabled）。
 */
export const DEFAULTS: Readonly<Record<string, any>> = deepFreeze({
  enabled: true,
  language: 'zh',
  updateCheck: 'auto',
  aiDenyAction: 'deny',
  reviewFailure: 'ask',
  reviewRetries: 1,
  // 两个模式的子项默认都缺省：缺省即回落顶层 reviewFailure / reviewRetries。
  reviewProfiles: { default: {}, unsupervised: {} },
  minDeclaredIntentChars: 12,
  scriptLedger: { enabled: true, bypassReview: true, file: '~/.dsh/auto-review-wjm-scripts.json', maxEntries: 500 },
  scriptAnalysis: {
    enabled: true,
    minBytes: 10240,
    maxBytes: 262144,
    maxScripts: 3,
    ttlHours: 720,
    baseMs: 30000,
    perKbMs: 200,
    maxMs: 180000,
    provider: 'spawn',
    agentPreset: 'reviewer-readonly',
  },
  unresolvedScript: 'ask',
  reviewWorkspaceWrites: false,
  trash: { enabled: true, maxBytes: 1073741824, maxEntries: 5000 },
  maxReviewsPerMinute: 10,
  trustedTools: [],
  toolRules: {},
  elevationPolicy: 'rules',
  auditArgsMaxChars: 0,
  quotaWaitMs: 65_000,
  contextBudget: { messages: 10, dialogChars: 16000, toolChars: 4000, toolCalls: 10, maxChars: 24000 },
  contextMode: 'dialog',
  contextMessageMaxChars: 1200,
  contextCodeBlockMaxLines: 20,
  argumentsBudgetBytes: 65536,
  reasonMaxChars: 4000,
  scriptPreviewBytes: 16384,
  scriptPreviewCount: 5,
  reviewer: {
    provider: '',
    model: '',
    maxLatencyMs: 30000,
    probe: { enabled: true, maxRounds: 2, maxPerRound: 4, maxBytes: 8192, roundBytes: 24576, timeoutMs: 4000, allowedProbeRoots: [] },
  },
  prompt: { text: '', file: '', append: '' },
  projectContext: '',
  trustedInterpreters: [],
  trustedScripts: [],
  trustedHosts: ['localhost', '127.0.0.1', '::1', '*.local', '*.test'],
  trustedPaths: [
    '%TEMP%', '%TMP%', '%LOCALAPPDATA%\\Temp', 'C:\\$Recycle.Bin',
    '~/.dsh/logs', '~/.dsh/backups', '~/.dsh/auto-review-wjm.json',
    '/tmp', '/var/tmp', '/dev/null',
    '~/.local/share/Trash', '~/.Trash', '~/.cache',
  ],
  reviewSubagents: true,
  dangerousPatterns: [],
  scanMode: 'structured',
  scanExtraTextTools: [],
  outsideReadAutoAllow: true,
  allowedOutsideReadPaths: [...DEFAULT_ALLOWED_OUTSIDE_READ_PATHS],
  sensitiveReadPatterns: [...DEFAULT_SENSITIVE_READ_PATTERNS],
  trustedHostReadStrict: true,
  cacheKeyMode: 'tool-args-ast',
  cacheTtlMs: 600000,
  cacheLimit: 1024,
  auditUsage: true,
  auditBounce: true,
  sandboxAlignment: true,
  modeFollowsSandbox: true,
  remoteShellAware: true,
  reviewerTools: false,
  reviewerToolRounds: 3,
  reviewerReadAllowPaths: [],
  mnemonReadTools: [...DEFAULT_MNEMON_READ_TOOLS],
  mnemonResultAutoAllow: false,
  scriptRefs: { executeOnly: true, wslFallback: 'auto' },
  contextIntent: true,
  contextIntentMaxChars: 600,
  ast: {
    enabled: true, mode: 'signal', denyOn: 'deny', shadow: true, language: 'auto',
    maxScriptBytes: 65536, timeoutMs: 3000, idleUnloadMinutes: 120, readonlyAutoAllow: true, denyRules: [],
  },
  injectionGuard: true,
  hashBudgetBytes: 32768,
  stateFile: '~/.dsh/auto-review-wjm.json',
  logDir: '~/.dsh/logs/wjm-auto-review',
  logKeepDays: 30,
  logMaxTotalBytes: 209715200,
  logArgsMaxChars: 240,
  auditContext: true,
  auditContextMaxChars: 65536,
  development: false,
  mode: 'default',
  autonomy: {
    objective: '',
    maxGoalRounds: 40,
    maxTotalReviews: 2000,
    maxConsecutiveDenials: 3,
    maxWallClockMinutes: 120,
    unsupervised: false,
    scriptReasonTag: 'AUTO-REVIEW-REASON',
  },
  webpanel: {
    enabled: true,
    routePrefix: '/wjm-review',
    actionLog: '~/.dsh/wjm-review-panel.jsonl',
    pageSize: 30,
    maxLimit: 200,
    exportMaxRows: 5000,
    followPollMs: 5000,
    contextPreviewChars: 4096,
    summaryDays: 30,
    trust: { enabled: false },
  },
})
