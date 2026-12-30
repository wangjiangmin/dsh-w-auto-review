/**
 * src/rules/network.ts —— 对外连通性探测与只读 HTTP 分析
 *
 * isNetworkProbeShell 只认纯连通性探测（含 /dev/tcp 循环、WSL UNC 路径），出现写文件或上传参数即撤销放行。analyzeHttpCommand 按 curl/wget 的选项级口径判读写（长选项取最长前缀匹配、短选项拆簇、`--data=@file`），是信任主机只读白名单的事实层。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import { lightShellTokens, scanShell } from "./shell-lex.js"
import { isReadOnlyShell } from "./shell-readonly.js"
import { interpreterBaseOf } from "./trust.js"

export const NET_PROBE_HEADS = new Set([
  'ping', 'ping6', 'traceroute', 'tracepath', 'mtr', 'dig', 'nslookup', 'host', 'whois',
  'nc', 'ncat', 'netcat', 'telnet', 'curl', 'wget', 'test-netconnection', 'test-connection', 'tnc',
])

export const NET_PROBE_WRITE_FLAGS =
  /(?:^|\s)(?:-o|-O|-d|-F|-T|-K|--output|--remote-name|--data|--data-raw|--data-binary|--form|--upload-file|--post-data|--post-file|--config|-P|--directory-prefix|--output-document)(?=\s|=|$)/iu

/**
 * 「对外连通性探测」判定（v0.5.2）：`ping`、`curl` 只读 GET、`nc -z`、`dig`、
 * `bash -c "</dev/tcp/host/port"`（含 for 循环多端口）等一律放行。
 *
 * 边界：写文件/上传/反向 shell/管道到解释器 一律不算探测 → 交审查。
 * @param {string} command
 * @returns {boolean}
 */
export function isNetworkProbeShell(command) {
  let text = String(command ?? '').trim()
  if (text === '') return false
  text = text
    .replace(/\d?>>?\s*(?:\/dev\/null|NUL)(?=\s|$)/giu, ' ')
    .replace(/\d?>&\d/g, ' ')
    .trim()
  const scan = scanShell(text)
  if (scan.hasRedirect || scan.hasSubstitution) return false
  if (/\|\s*(?:sh|bash|zsh|pwsh|powershell|node|python3?)\b/iu.test(text)) return false
  const segments = scan.segments
  if (segments.length === 0) return false
  let sawProbe = false
  for (const rawSegment of segments) {
    const segment = rawSegment
      .trim()
      .replace(/^(?:do|then|else|elif|fi|done|esac)\s+/iu, '')
      .replace(/^timeout\s+\d+(?:\.\d+)?[smh]?\s+/iu, '')
    if (segment === '') continue
    const head = segment.split(/\s+/u)[0] ?? ''
    const bare = head.replace(/^.*[\\/]/u, '').replace(/\.(exe|cmd|bat)$/iu, '').toLowerCase()
    if (['for', 'in', 'do', 'done', 'if', 'then', 'fi', 'else', 'elif', 'while', 'esac', ':', 'true', 'false'].includes(bare)) continue
    if (bare === 'echo' || bare === 'printf') continue
    if (bare === 'bash' || bare === 'sh' || bare === 'zsh') {
      // 只允许单点 /dev/tcp 或 /dev/udp 探测（for 循环里常见）。
      if (!/\s-c\s/u.test(segment)) return false
      if (!/\/dev\/(?:tcp|udp)\/[^\s"']+/u.test(segment)) return false
      if (/[>`]/u.test(segment) || /\$\(|`/u.test(segment)) return false
      sawProbe = true
      continue
    }
    if (bare === 'nc' || bare === 'ncat' || bare === 'netcat') {
      if (!/(?:^|\s)-[a-z]*z[a-z]*(?=\s|$)/iu.test(segment)) return false
      if (/(?:^|\s)-[a-z]*[ec][a-z]*(?=\s|$)/iu.test(segment)) return false
      sawProbe = true
      continue
    }
    if (bare === 'curl' || bare === 'wget') {
      // v0.7.2 F-02：与 trusted-host-read 共用选项规范化（-XPOST / --request=POST / -duser=a 等）。
      if (!analyzeHttpCommand(segment).readOnly) return false
      sawProbe = true
      continue
    }
    if (NET_PROBE_HEADS.has(bare)) {
      sawProbe = true
      continue
    }
    return false
  }
  return sawProbe
}

/** 把 WSL 的 UNC 工作区根映射回 POSIX 根：`\\wsl.localhost\arch\home\x` → `/home/x`。 */

export const HTTP_HEADS = new Set([
  'curl', 'wget', 'http', 'https', 'httpx', 'invoke-restmethod', 'invoke-webrequest',
])
/** 会写文件/上传/把本地内容塞进请求体的形态不算「只读」。v0.7.2 D4：补 `-d/--data*`/`-X POST` 漏判。 */

export const HTTP_WRITE_FLAGS =
  /(?:^|\s)(?:-o(?=\s|=|$)|-O(?=\s|=|$)|--output(?:-document)?(?=\s|=|$)|-F(?=\s|=|$)|--form(?=\s|=|$)|-T(?=\s|=|$)|--upload-file(?=\s|=|$)|-d(?=\s|=|$)|--data(?:-raw|-binary|-urlencode|-ascii)?(?=\s|=|$)|--post-data(?=\s|=|$)|--post-file(?=\s|=|$)|--file(?=\s|=|$))/i
/** 非只读方法（D4）：只允许 GET/HEAD；PUT/PATCH/DELETE 等一律撤销直通。 */

export const HTTP_NON_READ_METHOD =
  /(?:--request|-X)\s*['"]?(?:POST|PUT|PATCH|DELETE|TRACE|CONNECT)\b|--method\s+['"]?(?:POST|PUT|PATCH|DELETE)\b|--post-data\b/i
/** 副作用动作词（D4）：复制/杀进程/常驻启动/删除/权限/打包/包管理器……出现即撤销直通。 */

export const SIDE_EFFECT_HEADS =
  /(?:^|[\s;&|(])(?:cp|mv|rm|del|erase|rmdir|rd|remove-item|move-item|copy-item|kill|pkill|killall|taskkill|nohup|start|start-process|systemctl|service|sc|shutdown|reboot|halt|tee|touch|mkdir|md|new-item|chmod|chown|ln|tar|unzip|zip|scp|rsync|dd|mkfs|mount|umount|crontab|schtasks|reg|set-content|add-content|out-file|install|npm|pnpm|yarn|pip|apt|brew|docker)(?:\.exe)?(?=[\s;&|)]|$)/iu
/** 管道右侧是解释器 = 远程代码执行链（D4）。 */

export const PIPE_TO_INTERPRETER =
  /\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\|\s*(?:pwsh|powershell|cmd|node|python3?|deno|bun|ruby|perl)\b/iu
/** 默认信任主机：本机回环与内网常见后端。项目后端请写进 config.trustedHosts。 */

export const TRUSTED_HOST_DEFAULTS = ['localhost', '127.0.0.1', '::1', '*.local', '*.test']

/** curl/wget 取值的选项名（方法类）：`-X POST`、`-XPOST`、`--request=POST` 等价。 */

export const HTTP_METHOD_OPTIONS = new Set(['-X', '--request', '--method'])
/** 写文件/上传/请求体类长选项（v0.7.2 F-01）：出现即不算只读请求。 */

export const HTTP_WRITE_LONG_OPTIONS = new Set([
  '--output', '--remote-name', '--output-document', '--output-file', '--dump-header',
  '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json',
  '--form', '--form-string', '--upload-file', '--cookie-jar', '--save-cookies', '--config',
  '--post-data', '--post-file', '--body-data', '--body-file',
  '--directory-prefix', '--append-output', '--execute', '--trace', '--trace-ascii',
])
/** 写文件类短选项：curl 的 -c 是 cookie 文件（写盘），wget 的 -c 是断点续传（只读）。 */

export const HTTP_WRITE_SHORT_CURL = new Set(['o', 'O', 'd', 'F', 'T', 'K', 'c', 'D', 'J'])

export const HTTP_WRITE_SHORT_WGET = new Set(['o', 'O', 'P', 'a', 'e', 'N'])

/**
 * curl/wget 选项规范化（v0.7.2 F-01/F-02）：把短选项粘连（`-XPOST`、`-duser=a`、`-oout.bin`）
 * 与长选项等号（`--request=POST`、`--cookie-jar=c.txt`）展开后判定，只允许 GET/HEAD 且无写标志。
 * F-02 的 net-probe 与 F-01 的 trusted-host-read 共用本函数，避免两套判定再次漂移。
 * @param {string} segment 单条命令段（scanShell 切分后）
 * @returns {{readOnly: boolean, method: string, reason: string}}
 */
export function analyzeHttpCommand(segment) {
  const tokens = lightShellTokens(segment)
  if (tokens.length === 0) return { readOnly: false, method: '', reason: '空命令' }
  const head = interpreterBaseOf(tokens[0])
  const writeShort = head === 'wget' ? HTTP_WRITE_SHORT_WGET : HTTP_WRITE_SHORT_CURL
  let method = 'GET'
  let write = ''
  for (let i = 1; i < tokens.length && write === ''; i += 1) {
    const token = tokens[i]
    if (token === '--') break
    if (!token.startsWith('-') || token === '-') continue
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      const name = eq > 0 ? token.slice(0, eq) : token
      let value = eq > 0 ? token.slice(eq + 1) : undefined
      if (HTTP_WRITE_LONG_OPTIONS.has(name)) {
        // t15 R2-02：`--output=-` 写的是 stdout，不是落盘文件。
        if ((name === '--output' || name === '--output-document' || name === '--output-file') && value === '-') continue
        if ((name === '--output' || name === '--output-document' || name === '--output-file') && value === undefined && tokens[i + 1] === '-') {
          i += 1
          continue
        }
        write = name
        break
      }
      if (HTTP_METHOD_OPTIONS.has(name)) {
        if (value === undefined) {
          value = tokens[i + 1]
          i += 1
        }
        method = String(value ?? '').toUpperCase()
      }
      continue
    }
    const cluster = token.slice(1)
    for (let j = 0; j < cluster.length; j += 1) {
      const flag = cluster[j]
      const rest = cluster.slice(j + 1)
      if (flag === 'X') {
        method = String(rest !== '' ? rest : (tokens[i + 1] ?? '')).toUpperCase()
        if (rest === '') i += 1
        break
      }
      if (flag === 'I') {
        method = 'HEAD'
        continue
      }
      if (writeShort.has(flag)) {
        // t15 R2-02：`-o -` / `-O-` 写 stdout，不算落盘。
        if (flag === 'o' || flag === 'O') {
          const value = rest !== '' ? rest : tokens[i + 1]
          if (rest === '') i += 1
          if (value === '-') continue
        }
        write = `-${flag}`
        break
      }
    }
  }
  if (write !== '') return { readOnly: false, method, reason: `写标志 ${write}` }
  if (method !== 'GET' && method !== 'HEAD') return { readOnly: false, method, reason: `非只读方法 ${method}` }
  return { readOnly: true, method, reason: '' }
}

/**
 * 「信任主机只读 HTTP」命中集合（v0.7.2 D4 严格化）。
 *
 * 返回 undefined = 不适用；返回主机数组 = 整条命令都是只读 HTTP/只读查看动作。
 * 严格模式要求：无重定向、无后台、无 POST/PUT/PATCH/DELETE、无请求体/上传/输出文件、
 * 无管道到解释器、无复制/杀进程/常驻启动/删除等副作用，且其余段只能是纯只读查看。
 * 关闭 `trustedHostReadStrict` 回退 v0.7.1 行为（仅按 HTTP_WRITE_FLAGS 判断）。
 * @param {string} command
 * @param {any} [config]
 * @returns {string[] | undefined}
 */
export function httpReadTargets(command, config) {
  let text = String(command ?? '').trim()
  if (text === '') return undefined
  const strict = config?.trustedHostReadStrict !== false
  if (strict) {
    // 无害重定向先剥离（2>/dev/null 属排障常态），其余重定向/here-doc 一律撤销直通。
    text = text
      .replace(/\d?>>?\s*(?:\/dev\/null|NUL)(?=\s|$)/giu, ' ')
      .replace(/\d?>&\d/gu, ' ')
      .trim()
    if (/[<>]/u.test(text)) return undefined
    if (/&\s*$/u.test(text)) return undefined
    if (HTTP_NON_READ_METHOD.test(text)) return undefined
    if (SIDE_EFFECT_HEADS.test(text)) return undefined
    if (PIPE_TO_INTERPRETER.test(text)) return undefined
  }
  // v0.7.2 FIX-B5：`trustedHostReadStrict=false` 是显式关闭严格模式（回退宽松版本），
  // 连 HTTP_WRITE_FLAGS（-o/-d/-X POST）都不再检查；严格模式下一律撤销直通。
  // t15 R2-02：`-o -` / `-O-` / `--output=-` 写 stdout，先从文本里抹掉再判写标志。
  const withoutStdoutOutput = text.replace(/(?:-o|-O|--output(?:-document|-file)?)(?:\s+|=)-/giu, ' ')
  if (strict && HTTP_WRITE_FLAGS.test(withoutStdoutOutput)) return undefined
  const segments = scanShell(text).segments
  if (segments.length === 0) return undefined
  const hosts = []
  let httpSegments = 0
  for (const segment of segments) {
    const head = segment.split(/\s+/u)[0]?.toLowerCase().replace(/^.*[\\/]/u, '').replace(/\.exe$/u, '')
    if (head !== undefined && HTTP_HEADS.has(head)) {
      // v0.7.2 F-01：curl/wget 先做选项规范化（短选项粘连、--opt=value），只要出现写标志
      // 或非 GET/HEAD 方法就整条撤销直通——只在整段文本上跑正则会被 `-duser=a` 绕过。
      if (strict && (head === 'curl' || head === 'wget') && !analyzeHttpCommand(segment).readOnly) return undefined
      httpSegments += 1
      for (const url of segment.match(/https?:\/\/[^\s'"`;|&)]+/giu) ?? []) {
        try {
          hosts.push(new URL(url).hostname.toLowerCase())
        } catch {
          /* 非法的 URL 不参与判定 */
        }
      }
      continue
    }
    // 非 HTTP 段：严格模式下只允许纯只读查看，否则整条命令不适用本白名单。
    if (strict && !isReadOnlyShell(segment)) return undefined
  }
  return httpSegments > 0 && hosts.length > 0 ? hosts : undefined
}

export function matchesTrustedHost(host, pattern) {
  const wanted = String(pattern).trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (wanted.startsWith('*.')) {
    const suffix = wanted.slice(1)
    return host === wanted.slice(2) || host.endsWith(suffix)
  }
  return host === wanted
}

export function isTrustedHost(host, config) {
  const patterns = [
    ...TRUSTED_HOST_DEFAULTS,
    ...((Array.isArray(config?.trustedHosts) ? config.trustedHosts : []) ?? []),
  ]
  return patterns.some((pattern) => matchesTrustedHost(host, pattern))
}


/** 可信解释器（基线）：本身是代码执行引擎，可信只说明「引擎可信」，不代表被执行脚本可信。 */
