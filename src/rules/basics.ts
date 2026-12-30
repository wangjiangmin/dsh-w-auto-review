/**
 * src/rules/basics.ts —— 对外契约常量：只读工具白名单、写类形态提示、shell 工具集合
 *
 * READ_TOOLS 是方案 §6 的完整清单，逐条对齐；未列入的只读工具落到 review 属安全侧偏差，不要为省延迟把不确定的工具塞进来。参数指纹与序列化（hashArgs / hashArgsFull / safeJson）按基线依赖方向住在 shared/hashing.ts，这里 re-export 保持旧导出名。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import path from "node:path"
import { hashArgs } from "../shared/hashing.js"

/**
 * 一次工具调用（ToolExecution 的最小可读子集）。
 * @typedef {object} ToolExec
 * @property {unknown} [name]        工具名；非 string 时按未知工具处理（→ review）
 * @property {unknown} [arguments]   调用参数；任何 JSON 兼容值
 */

/**
 * 规则层只读取 config 的这两个字段，其余配置字段与它无关。
 * @typedef {object} RulesConfig
 * @property {unknown} [dangerousPatterns]  用户追加的正则源字符串数组
 * @property {number}  [hashBudgetBytes]    仅 hashArgs 的默认预算（调用方可显式传）
 */

/**
 * 规则命中信息：审计日志与拒绝文案都需要说清「命中了黑名单还是白名单的哪一条」。
 * @typedef {object} RuleHit
 * @property {string} id     规则标识（whitelist:read / blacklist:builtin#13 / blacklist:user / blacklist:sensitive-path）
 * @property {string} label  人读说明，直接进审计日志与文案
 * @property {string} [match] 命中的具体内容（工具名 / 路径 / 用户正则源）
 */

/**
 * 规则层结论。
 * - `kind` 三态不变；
 * - `rule` 仅在有规则命中时出现（白名单放行、黑名单拒绝）；
 * - `outside` 是本次调用涉及的、**不在当前工作区内**的绝对路径（最多 8 条），
 *   供审查层要求模型给出「为什么必须越界」的理由。
 * @typedef {object} Verdict
 * @property {'allow'|'deny'|'review'} kind
 * @property {string} [reason]
 * @property {RuleHit} [rule]
 * @property {string[]} [outside]
 */

/**
 * 只读工具白名单（方案 §6 的完整清单，逐条对齐）。
 * 命中即直通，不做任何参数检查——这些工具不产生副作用。
 * 注意：本机 dsh-ops 把官方 `bash`/`write` 换成了 `ops_*`，所以 ops_* 必须在这里；
 * 未列入的只读工具（例如将来的 ops_read_docx）会落到 review，代价是一次 AI 审查，
 * 属于安全侧偏差，不要为了省延迟把不确定的工具塞进来。
 * @type {Set<string>}
 */
export const READ_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'read_image',
  'ops_read_files',
  'ops_read_table',
  'ops_inspect_local_file',
  'ops_stat',
  'ops_grep',
  'ops_glob',
  'ops_discover_tools',
  'ops_status',
  // 纯会话内上下文工具：不碰文件系统、不执行命令，直通不审查（否则每次压缩上下文都要付一次 AI 审查延迟）。
  'compress',
  'decompress',
  'search_context',
  'acp_status',
  'acp_cache',
  // 只读网络：无本地副作用（不写文件、不执行命令），与「对外连通性探测」同属只读直通（v0.9.18）。
  'web_search',
  'web_fetch',
])

/**
 * 写类工具名的形态提示，**只用于日志与 `/auto-review status` 的标签统计**，
 * 不参与任何放行判定（避免正则漏判再退化成一个旁路）。
 * @type {RegExp}
 */
export const WRITE_HINT =
  /(write|edit|replace|remove|move|copy|bash|shell|pwsh|powershell|run_code|download|upload|fetch|install|kill|spawn)/i

/**
 * 只输出字符串、不解释执行其内容的命令：这些命令的参数里的引号字面量是**数据**，
 * 不是会被执行的动作。命中判定前先剔掉引号内字面量，避免 `echo "curl … | sh"` 被硬拒。
 * @type {Set<string>}
 */
export const LITERAL_ONLY_HEADS = new Set(['echo', 'printf', 'write-output', 'write-host', 'out-string'])

/** 取命令头（去路径与 .exe 后缀，小写）。 */

export const WHITELIST_LABEL = '无副作用，规则层直通'

/** shell 类工具名：只有这些工具的参数里 command 文本才可能藏着路径。 */

export const SHELL_TOOLS = new Set(['bash', 'pwsh', 'powershell', 'shell', 'ops_bash', 'wsl_terminal'])
