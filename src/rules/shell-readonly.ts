/**
 * src/rules/shell-readonly.ts —— shell 只读判定（逐段）与删除形态判定
 *
 * isReadOnlyShell 是只读放行的唯一入口：按段校验、任一段不安全即 false（宁可多付一次 AI 审查）。READ_ONLY_HEADS 的 v0.9.44 增补（ps/pgrep/uptime/free/nproc/lscpu/true/false/:/diff/cmp）逐条保留；`sed -n`、容器查询、内联代码、heredoc 可执行性判定都保持旧口径。isDeleteOnlyShell 留在规则层（它依赖本层的逐段只读判定；放到 recycle/ 会让 recycle 反向依赖 rules，违反基线依赖方向）。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import path from "node:path"
import { analyzeDelete } from "../trash/index.js"
import { ASSIGNMENT_TOKEN, HEREDOC_INTERPRETER_HEADS, commandBase, headOf, scanShell, shellParseUncertainty, shellWords, stripHeredocBodies } from "./shell-lex.js"

export const READ_ONLY_HEADS = new Set([
  'cat', 'type', 'head', 'tail', 'less', 'more', 'ls', 'dir', 'pwd', 'cd', 'tree', 'sort',
  'find', 'fd', 'grep', 'rg', 'ag', 'ack', 'wc', 'stat', 'file', 'du', 'df',
  'echo', 'write-host', 'which', 'where', 'whereis', 'env', 'printenv', 'uname',
  'hostname', 'whoami', 'id', 'date', 'get-childitem', 'get-content', 'select-string',
  'measure-object', 'test-path', 'resolve-path', 'get-item', 'get-itemproperty',
  'select-object', 'sort-object', 'format-table', 'out-string', 'get-process',
  'lsblk', 'ip', 'ss', 'netstat', 'man', 'get-command', 'get-help', 'tasklist',
  'where-object', 'get-location', 'get-volume', 'get-filehash', 'journalctl',
  // v0.9.44：系统状态查询与纯 no-op，均为只读且不带写入参数。
  'ps', 'pgrep', 'uptime', 'free', 'nproc', 'lscpu', 'true', 'false', ':', 'diff', 'cmp',
])

/**
 * 「查询型」命令头：本身既能读也能写，必须再确认参数是查询形态、且不带变更动作。
 * 覆盖包管理器与系统服务/日志查询——它们是开发排障的常规动作。
 */
export const QUERY_HEADS = new Set([
  'dpkg', 'rpm', 'pacman', 'apt', 'apt-cache', 'dnf', 'yum', 'zypper', 'brew',
  'snap', 'flatpak', 'systemctl', 'service', 'sc', 'npm', 'pnpm',
])

/** 查询参数形态（只看参数，不猜语义）。 */

export const QUERY_ARGS =
  /(?:^|\s)(?:-(?:S[silq]?|Q[a-zA-Z0-9]*|q[a-zA-Z0-9]*|l|L|i|s|e|u|list|search|info|show|status|provides|version)|(?:list|search|info|show|status|provides|version)\b)/u

/** 变更动作：出现即不算查询。 */

export const QUERY_MUTATE =
  /(?:^|\s)(?:install|remove|erase|purge|upgrade|update|enable|disable|start|stop|restart|reload|mask|unmask|add|del|delete|set|edit|create|download|dist-upgrade|-Syu|-Syy|-Sy|-S\s)/iu

/** 删除命令头（工作区内允许直通）。 */

export const DELETE_HEADS = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item'])

/** 引号外的段分隔符：`|| && ; | &` 与换行。 */

/**
 * 内联代码解释器（v0.9.9）：`python -c "…"` / `node -e "…"` / `pwsh -Command "…"` 这类
 * 「代码体在参数里」的调用，若代码体没有任何写特征，就是纯只读——不再一律交审。
 * 只收录实测会用内联代码做排查的解释器；`git`、包管理器等仍走原来的保守规则。
 */
export const INLINE_CODE_INTERPRETERS = new Set([
  'python', 'python3', 'py', 'node', 'nodejs', 'bun', 'deno', 'ruby', 'perl', 'php', 'lua',
  'pwsh', 'powershell', 'bash', 'sh', 'zsh', 'dash',
])

/** 内联代码开关（后接代码体；`-E`/`--exec` 只见于 pwsh/deno 系）。 */

export const INLINE_CODE_FLAG =
  /(?:^|\s)(?:-[ceE]|--eval|--command|--exec|-Command|-EncodedCommand)(?=\s)/iu

/**
 * 代码体里的写特征。命中任一即**不**算只读（保守：宁可多审一次，不可漏放）。
 * 只认明确的写 API 与重定向；普通 `>` 比较也会命中，内联只读脚本通常不需要它。
 */
export const WRITE_CODE_FEATURE = new RegExp([
  // Node / Deno / Bun
  String.raw`\bwriteFile(Sync)?\b`, String.raw`\bappendFile(Sync)?\b`, String.raw`\bcreateWriteStream\b`,
  String.raw`\bunlink(Sync)?\b`, String.raw`\brmdir(Sync)?\b`, String.raw`\bmkdir(Sync)?\b`,
  String.raw`\brename(Sync)?\b`, String.raw`\bcopyFile(Sync)?\b`, String.raw`\bchmod(Sync)?\b`,
  String.raw`\bsymlink(Sync)?\b`, String.raw`\bchild_process\b`, String.raw`\bDeno\.(?:write|remove|rename|mkdir|copyFile)\b`,
  // Python
  String.raw`\bopen\s*\([^)\n]*["'][rbt]*[wa+][rbt]*["']`, String.raw`\bos\.(?:remove|unlink|rmdir|rename|mkdir|makedirs|system|popen|execv|execve)\b`,
  String.raw`\bshutil\.(?:rmtree|move|copy|copyfile|copytree|chown|disk_usage)\b`, String.raw`\bsubprocess\.`,
  String.raw`\bpathlib\.[A-Za-z]*write`, String.raw`\.write_text\s*\(`, String.raw`\.write_bytes\s*\(`,
  // PowerShell
  String.raw`\b(?:Set|Add|Clear|Remove)-Content\b`, String.raw`\bRemove-Item\b`, String.raw`\bNew-Item\b`,
  String.raw`\bOut-File\b`, String.raw`\bCopy-Item\b`, String.raw`\bMove-Item\b`, String.raw`\bRename-Item\b`,
  // 通用：重定向与危险 shell 调用
  String.raw`>>?`, String.raw`\bsystem\s*\(`, String.raw`\beval\s*\(`, String.raw`\bexec\s*\(`,
  String.raw`\bcurl\b[^|]*\s-o\b`, String.raw`\bwget\b[^|]*\s-O\b`,
].join('|'), 'u')

/**
 * 内联代码体是否只读：无写特征即算只读。
 * @param {string} code
 * @returns {boolean}
 */
export function inlineCodeReadonly(code) {
  const body = String(code ?? '')
  if (body.trim() === '') return false
  return !WRITE_CODE_FEATURE.test(body)
}

/**
 * 取出解释器段的内联代码体（`python -c "…"` → `"…"`）。
 * @param {string} segment
 * @returns {string|undefined} undefined = 不是内联代码调用
 */
export function inlineCodeOf(segment) {
  const match = INLINE_CODE_FLAG.exec(segment)
  if (match === null) return undefined
  return segment.slice(match.index + match[0].length)
}

/**
 * 从 heredoc 运算符所在行判断正文是否会被解释执行：
 * 解释器直接吃 heredoc，或正文管道给解释器，都算「可执行」。
 * @param {string} lineText
 * @returns {boolean}
 */
export function heredocIsExecutable(lineText) {
  const head = headOf(lineText, new Set(['sudo', 'env', 'command', 'nohup', 'time']))
  if (HEREDOC_INTERPRETER_HEADS.has(head)) return true
  return /\|\s*(?:sh|bash|zsh|dash|ksh|ash|node|nodejs|python3?|pwsh|powershell)\b/iu.test(lineText)
}

/**
 * heredoc 运算符解析：`<<EOF` / `<<'EOF'` / `<<-EOF`，返回定界符与是否剥前导 tab。
 * @param {string} rest 从 `<<` 开始的文本
 * @returns {{raw: string, delimiter: string, stripTabs: boolean} | undefined}
 */
export function heredocOperatorOf(rest) {
  const match = /^<<(-?)\s*(?:'([^'\n]+)'|"([^"\n]+)"|([A-Za-z_][A-Za-z0-9_]*))/u.exec(rest)
  if (match === null) return undefined
  return { raw: match[0], delimiter: match[2] ?? match[3] ?? match[4], stripTabs: match[1] === '-' }
}

export const SEGMENT_SIMPLE_SEPARATORS = new Set([';', '\n', '&&', '||'])

/** 逐段模式跳过包装器时使用的集合。 */

export const SEGMENT_WRAPPERS = new Set(['xargs', 'sudo', 'env', 'time', 'command', 'nohup'])

/**
 * 逐段模式拒绝的控制/上下文命令头：它们会改变后续段的目录、环境或控制流。
 * `cd` / 变量赋值 / 条件结构即使每段看起来只读，也不能按独立命令放行。
 */
export const SEGMENT_CONTROL_HEADS = new Set([
  'cd', 'pushd', 'popd', 'set-location', 'sl', 'chdir',
  'export', 'set', 'set-variable', 'unset', 'remove-variable', 'declare', 'typeset', 'local', 'readonly',
  'source', '.', 'eval', 'exec', 'trap', 'alias', 'unalias',
  'if', 'then', 'else', 'elif', 'fi', 'for', 'foreach', 'do', 'done', 'while', 'until',
  'case', 'esac', 'function', 'select', 'switch', 'try', 'catch', 'finally', 'throw',
  'return', 'exit', 'break', 'continue', 'cmd',
])

/**
 * 只读 sed 查看片段（v0.9.42）：仅允许 `sed -n <数字范围>p <文件...>`，拒绝写文件/脚本选项。
 * @param {string} segment
 * @returns {boolean}
 */
export function isReadOnlySedSegment(segment) {
  const tokens = shellWords(segment)
  if (commandBase(tokens[0]) !== 'sed') return false
  if (tokens[1] !== '-n') return false
  const script = tokens[2]
  if (typeof script !== 'string' || !/^(?:\d+|\d+,\d+|\$)?p$/u.test(script)) return false
  const files = tokens.slice(3)
  if (files.length === 0) return false
  return files.every((token) => token !== '' && !token.startsWith('-'))
}

/**
 * 只读 `ssh -G` 配置查询（v0.9.42）：必须带 -G，只允许查询型选项，恰好一个主机名且没有远端载荷。
 * @param {string} segment
 * @returns {boolean}
 */
export function isSafeSshConfigQuery(segment) {
  const tokens = shellWords(segment)
  if (commandBase(tokens[0]) !== 'ssh') return false
  let index = 1
  let hasG = false
  let host
  while (index < tokens.length) {
    if (host !== undefined) return false
    const token = tokens[index]
    if (token === '-G') { hasG = true; index += 1; continue }
    if (token === '-4' || token === '-6' || token === '-v' || token === '-q') { index += 1; continue }
    if (token === '-p' || token === '-l') {
      const value = tokens[index + 1]
      if (value === undefined || value === '' || value.startsWith('-')) return false
      if (token === '-p' && !/^\d+$/u.test(value)) return false
      index += 2
      continue
    }
    if (token.startsWith('-')) return false
    host = token
    index += 1
  }
  return hasG && host !== undefined
}

/** `hostname` 只读查询参数：不带参数或只带查询旗标时才是只读。 */

export const SAFE_HOSTNAME_ARGS = new Set([
  '-f', '-s', '-i', '-I', '-d', '-y', '-a', '-A',
  '--fqdn', '--short', '--ip-address', '--all-ip-addresses',
  '--domain', '--yp', '--alias', '--all-fqdns', '--version',
])

/**
 * 只读命令中「带参数就会写/执行」的选项守卫（v0.9.44）。
 * 返回 true 表示该段不能再按只读放行。
 *
 * @param {string} head 命令名（已去路径与 .exe）
 * @param {string} segment 单条命令段
 * @returns {boolean}
 */
export function readOnlySegmentUnsafe(head, segment) {
  switch (head) {
    case 'date':
      return /(?:^|\s)(?:-s(?:\s|$)|--set(?:\s|=|$))/u.test(segment)
    case 'hostname': {
      const args = shellWords(segment).slice(1)
      return args.some((arg) => !SAFE_HOSTNAME_ARGS.has(arg))
    }
    case 'ip':
      return /\b(?:set|add|delete|del|change|replace|flush|append|prepend|save|restore|exec)\b/iu.test(segment)
    case 'ss':
      return /(?:^|\s)(?:-K|--kill)(?:\s|$)/u.test(segment)
    case 'journalctl':
      return /(?:^|\s)(?:--vacuum[^\s]*|--rotate|--flush|--sync|--relinquish-var|--smart-relinquish-var|--setup-keys|--update-catalog)(?=\s|$)/u.test(segment)
    case 'tree':
      return /(?:^|\s)(?:-o|--output)(?:=|\s|$)/u.test(segment)
    case 'sort':
      return /(?:^|\s)(?:-o|--output|--compress-program)(?:=|\s|$)/u.test(segment)
    case 'file':
      return /(?:^|\s)(?:-C|--compile)(?=\s|$)/u.test(segment)
    case 'less':
      return /(?:^|\s)(?:-o|-O|--log-file|--LOG-FILE)(?:=|\s|$)/u.test(segment)
        || /(?:^|\s)\+[^\s]*!/u.test(segment)
    case 'fd':
      return /(?:^|\s)(?:-x|-X|--exec|--exec-batch)(?:=|\s|$)/u.test(segment)
    case 'rg':
      return /(?:^|\s)(?:--pre|--pre-glob)(?:=|\s|$)/u.test(segment)
    case 'dpkg':
      return /(?:^|\s)(?:-i|-r|-P|-a|-x|-X|-e|--install|--remove|--purge|--unpack|--configure|--triggers-only|--extract|--vextract|--control)(?=\s|$)/u.test(segment)
    case 'rpm': {
      const args = shellWords(segment).slice(1)
      return args.some((arg) =>
        /^--?(?:i|install|U|upgrade|F|freshen|e|erase|import|rebuilddb|initdb)$/iu.test(arg)
        || (/^-[A-Za-z]+$/u.test(arg) && /[iUFe]/u.test(arg) && !/[qV]/u.test(arg)))
    }
    case 'pacman':
      return /(?:^|\s)(?:-S(?:\s|$)|-S(?:y|u|yu|yy)(?:\s|$)|-R[A-Za-z]*(?:\s|$)|-U(?:\s|$))/u.test(segment)
    case 'apt':
      return /(?:^|\s)(?:install|remove|purge|update|upgrade|dist-upgrade|full-upgrade|autoremove|autoclean|download|source|build-dep|dselect-upgrade)(?=\s|$)/u.test(segment)
    case 'diff':
      return /(?:^|\s)(?:--output(?:=|\s|$)|-o\s)/u.test(segment)
    default:
      return false
  }
}

/** 容器/编排查询命令头：只放行明确的只读子命令，绝不把 `exec/run/cp` 等当查询。 */

export const CONTAINER_QUERY_HEADS = new Set(['docker', 'podman', 'docker-compose'])

export const CONTAINER_QUERY_SUBCOMMANDS = new Set([
  'ps', 'images', 'inspect', 'logs', 'info', 'version', 'stats', 'top', 'port',
  'history', 'diff', 'events', 'search', 'ls', 'list', 'show', 'describe', 'get',
  'explain', 'config', 'df', 'network', 'volume', 'image', 'container', 'system', 'context',
])

export const CONTAINER_QUERY_GLOBAL_FLAGS_WITH_VALUE = new Set([
  '-H', '--host', '--context', '-c', '--config', '--log-level', '-l',
  '--tlscacert', '--tlscert', '--tlskey', '--data-root', '--exec-opt',
  '-f', '--file', '-p', '--project-name', '--env-file', '--profile',
])

/**
 * `docker ps` / `docker compose ps` / `podman images` 这类只读查询。
 * 显式白名单子命令，未知子命令（尤其 exec/run/cp）一律不放行。
 * @param {string} segment
 * @returns {boolean}
 */
export function isReadOnlyContainerQuery(segment) {
  const words = shellWords(segment)
  if (words.length === 0) return false
  const head = commandBase(words[0])
  if (!CONTAINER_QUERY_HEADS.has(head)) return false
  if (words.length === 2 && /^(?:--version|-v|version)$/u.test(words[1])) return true
  let index = 1
  const skipFlags = () => {
    while (index < words.length && words[index].startsWith('-')) {
      const flag = words[index]
      index += 1
      if (CONTAINER_QUERY_GLOBAL_FLAGS_WITH_VALUE.has(flag)) index += 1
    }
  }
  skipFlags()
  if (head === 'docker' && commandBase(words[index]) === 'compose') {
    index += 1
    skipFlags()
  }
  const sub = commandBase(words[index])
  if (!CONTAINER_QUERY_SUBCOMMANDS.has(sub)) return false
  // 复合只读查询：docker network ls / volume ls / image ls / container ls / system df / context ls。
  if (['network', 'volume', 'image', 'container', 'system', 'context'].includes(sub)) {
    const next = commandBase(words[index + 1])
    return ['ls', 'list', 'inspect', 'df', 'info', 'ps', 'logs', 'config', 'version', 'top', 'images'].includes(next)
  }
  return true
}

export const INLINE_SHELL_HEADS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'pwsh', 'powershell',
])

/**
 * 取出 `bash -c '…'` / `pwsh -Command "…"` 的内联代码体（v0.9.44）。
 * 只有整条命令是单个内联 shell 调用时才返回，管道/重定向/包装器交给外层判定。
 * @param {string} text
 * @returns {string|undefined}
 */
export function inlineShellCodeOf(text) {
  const scan = scanShell(text)
  if (scan.unbalanced || scan.hasRedirect || scan.hasSubstitution || scan.heredocBodies.length > 0) return undefined
  if (scan.segments.length !== 1) return undefined
  const words = shellWords(scan.segments[0])
  let index = 0
  while (index < words.length && ASSIGNMENT_TOKEN.test(words[index])) index += 1
  const head = commandBase(words[index])
  index += 1
  if (!INLINE_SHELL_HEADS.has(head)) return undefined
  for (; index < words.length; index += 1) {
    const token = words[index]
    if (/^(?:-[A-Za-z]*c[A-Za-z]*|--command|-Command)$/u.test(token)) {
      return words[index + 1]
    }
    if (token.startsWith('-')) continue
    return undefined
  }
  return undefined
}

/**
 * 识别并拆出只读输入型进程替换 `<(...)`（v0.9.44）。
 * 返回剥离后的命令与每个替换体；输出型 `>(...)`、引号/括号不闭合返回 undefined，
 * 交由「无法静态解析」路径处理。引号内的 `<(` 按字面量保留。
 * @param {string} text
 * @returns {{ stripped: string, bodies: string[] } | undefined}
 */
export function processSubstitutionOf(text) {
  let out = ''
  /** @type {string[]} */
  const bodies = []
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      out += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      out += ch
      if (ch === '\\' && i + 1 < text.length) { out += text[i + 1]; i += 1; continue }
      if (ch === '"') quote = null
      continue
    }
    if (ch === '\\' && i + 1 < text.length) { out += ch + text[i + 1]; i += 1; continue }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue }
    if (ch === '>' && text[i + 1] === '(') return undefined
    if (ch === '<' && text[i + 1] === '(') {
      let depth = 0
      let innerQuote = null
      let content = ''
      let j = i + 1
      for (; j < text.length; j += 1) {
        const c = text[j]
        if (innerQuote === "'") {
          content += c
          if (c === "'") innerQuote = null
          continue
        }
        if (innerQuote === '"') {
          content += c
          if (c === '\\' && j + 1 < text.length) { content += text[j + 1]; j += 1; continue }
          if (c === '"') innerQuote = null
          continue
        }
        if (c === '\\' && j + 1 < text.length) { content += c + text[j + 1]; j += 1; continue }
        if (c === "'" || c === '"') { innerQuote = c; content += c; continue }
        if (c === '(') { depth += 1; content += c; continue }
        if (c === ')') {
          depth -= 1
          if (depth === 0) { j += 1; break }
          content += c
          continue
        }
        content += c
      }
      if (depth !== 0 || innerQuote !== null) return undefined
      bodies.push(content.slice(1))
      out += '__psub__'
      i = j - 1
      continue
    }
    out += ch
  }
  if (bodies.length === 0 || quote !== null) return undefined
  return { stripped: out, bodies }
}

/**
 * 是否纯只读 shell 命令：每段头都在只读白名单里，且没有重定向/命令替换/内联执行器。
 * `find … -delete/-exec`、`xargs`、`sh -c` 这类一律不算只读。
 *
 * 边界（v0.7.2 AC-A9，口径固定，勿擅自扩大）：
 * - heredoc / 内联脚本字符串 / 引号内正文视为**数据**：`cat <<EOF … rm -rf /tmp/x … EOF` 是只读；
 *   但 `bash <<EOF …`、`sh -c "…"` 这类解释器执行仍然拒绝（stripHeredocBodies 只剥数据 heredoc）。
 * - git 只读子命令（status/log/diff）**不**纳入本函数：git 会触发 hooks/别名/配置执行，
 *   保持「只能 --version」的保守判定；需要直通时由 AI 审查层按语义放行。
 * - 包装器（xargs/sudo/env/time/command/nohup）逐个校验其真实载荷，不因前缀是只读命令就放行。
 * @param {string} command
 * @returns {boolean}
 */
export function isReadOnlyShell(command) {
  return isReadOnlyShellOf(command, 0)
}

/**
 * @param {string} command
 * @param {number} depth 递归深度（内联 shell / 进程替换）
 * @returns {boolean}
 */
export function isReadOnlyShellOf(command, depth) {
  let text = String(command ?? '').trim()
  if (text === '') return false
  if (depth > 6) return false
  // v0.9.44：只读输入型进程替换递归分析内部命令（`cat <(ls)` / `diff <(ls) <(ls)`）。
  const psub = processSubstitutionOf(text)
  if (psub !== undefined) {
    if (!psub.bodies.every((body) => isReadOnlyShellOf(body, depth + 1))) return false
    return isReadOnlyShellOf(psub.stripped, depth + 1)
  }
  // v0.9.44：内联 shell 代码递归分析：只读代码放行，写入/删除代码不按只读放行。
  const inlineShell = inlineShellCodeOf(text)
  if (inlineShell !== undefined) return isReadOnlyShellOf(inlineShell, depth + 1)
  // v0.9.44：无法静态解析的 shell 语法（进程替换/分组/shell -c/命令替换等）不按只读直通。
  if (shellParseUncertainty(text) !== undefined) return false
  // 无害重定向先剥离：2>&1 / >/dev/null / >NUL 是排障常态，不应把整条命令降级为「写」。
  // v0.9.9：后视补上 `; && | )` —— `ls x 2>/dev/null; echo y` 里的重定向紧跟分隔符，
  // 旧正则要求后跟空白或结尾，剥不干净 → 整条命令被误判为「写」。
  text = text
    .replace(/\d?>>?\s*(?:\/dev\/null|NUL)(?=\s|$|[;&|)])/giu, ' ')
    .replace(/\d?>&\d/g, ' ')
    .trim()
  // 其余重定向（真的写文件）、命令替换都跳过直通；heredoc 不算重定向（正文单独判定）。
  const scan = scanShell(text)
  if (scan.hasRedirect || scan.hasSubstitution) return false
  // v0.9.9：可执行 heredoc（`python - <<EOF … EOF`、`bash <<EOF … EOF`）的正文当代码审：
  // 正文只读 → 整条只读；正文含写特征 → 不直通（交给审查模型）。
  if (scan.heredocBodies.some((body) => !inlineCodeReadonly(body))) return false
  if (/(?:^|\s)(?:-delete|-exec|-execdir|-ok|-okdir|-fprint\S*|-fls)(?:\s|$)/u.test(scan.segments.join(' '))) return false
  const segments = scan.segments
  if (segments.length === 0) return false
  for (const segment of segments) {
    // 纯赋值段（`export X=1`、`$env:FOO='bar'`、`VAR=value`）不产生文件效果。
    if (ASSIGNMENT_TOKEN.test(segment.trim())) continue
    // `command -v x` / `type x` 是纯查询。
    if (/^(?:command\s+-[vV]|type)\s+\S/u.test(segment.trim())) continue
    const head = headOf(segment, new Set(['xargs', 'sudo', 'env', 'time', 'command', 'nohup']))
    if (head === '') return false
    if (readOnlySegmentUnsafe(head, segment)) return false
    // v0.9.42：只读查看配置片段（sed -n 范围 p）与 ssh -G 配置查询。
    if (head === 'sed' && isReadOnlySedSegment(segment)) continue
    if (head === 'ssh' && isSafeSshConfigQuery(segment)) continue
    // Windows 批处理外壳：只认 `/c` 下的只读子命令（`cmd /c dir|type|echo|where|findstr|tree|ver|vol`）。
    if (head === 'cmd') {
      if (/^["']?\S*cmd(?:\.exe)?["']?\s+\/c\s+(?:dir|type|echo|where|findstr|tree|ver|vol)\b/iu.test(segment)
        && !/>>?/u.test(segment)) continue
      return false
    }
    if (INLINE_CODE_INTERPRETERS.has(head)) {
      // `python - <<'EOF' … EOF`：正文已在上面判过，这里只确认是 heredoc 形态而不是跑脚本文件。
      if (/<heredoc-exec>/u.test(segment)) {
        if (scan.heredocBodies.length === 0) return false
        continue
      }
      // `python -c "…"` / `node -e "…"` / `pwsh -Command "…"`：代码体无写特征才算只读。
      const inline = inlineCodeOf(segment)
      if (inline !== undefined) {
        if (!inlineCodeReadonly(inline)) return false
        continue
      }
      // 其余解释器调用（跑脚本文件、交互 shell）仍交审：正文由审查层读取。
      if (!/^\S+\s+(?:--version|-v|version)\s*$/u.test(segment)) return false
      continue
    }
    if (['git', 'npx', 'pnpm', 'npm', 'yarn'].includes(head)) {
      // git / 包管理器只有在无参数版本查询时才算只读，其余一律交审。
      if (!/^\S+\s+(?:--version|-v|version)\s*$/u.test(segment)) return false
      continue
    }
    if (QUERY_HEADS.has(head)) {
      if (!QUERY_ARGS.test(segment) || QUERY_MUTATE.test(segment)) return false
      continue
    }
    if (CONTAINER_QUERY_HEADS.has(head)) {
      if (!isReadOnlyContainerQuery(segment)) return false
      continue
    }
    if (!READ_ONLY_HEADS.has(head)) return false
  }
  return true
}

/**
 * 是否整条命令只做删除（工作区内才允许直通）。
 * @param {string} command
 * @returns {boolean}
 */
export function isDeleteOnlyShell(command) {
  const text = String(command ?? '')
  if (text.trim() === '') return false
  const scan = scanShell(text)
  if (scan.hasSubstitution) return false
  const segments = scan.segments
  if (segments.length === 0) return false
  return segments.every((segment) => DELETE_HEADS.has(headOf(segment, new Set(['sudo', 'command', 'env']))))
}

/**
 * shell 段的 head（可执行名）：去掉引号/路径/扩展名后小写。
 * @param {string[]} tokens
 * @returns {string}
 */
export function segmentHead(tokens) {
  const first = String(tokens[0] ?? '').replace(/^['"`]+|['"`]+$/gu, '')
  return first.replace(/^.*[\\/]/u, '').replace(/\.exe$/iu, '').toLowerCase()
}

/** 只输出文本、参数是数据的命令（t17 R3-03：echo "…credentials…" 不是读凭据）。 */

export const DELETE_WRAPPER_HEADS = new Set(['xargs', 'parallel'])

/** analyzeDelete 识别的删除动词（与 lib/trash.js DELETE_HEADS 保持一致）。 */

export const DELETE_VERB_HEADS = new Set(['rm', 'unlink', 'del', 'erase', 'rmdir', 'rd', 'remove-item'])

/**
 * `xargs rm …` / `parallel rm …` 这类「包装器 + 删除动词」的删除判定。
 * analyzeDelete 不把 xargs 当包装器（trash.js 不在本轮写集），这里补一层，避免
 * 未被改写的动态删除停在 review（= 一次用户看不见的永久删除）。
 * @param {string} text
 * @returns {boolean}
 */
export function wrapperDeleteLike(text) {
  for (const segment of scanShell(text).segments) {
    const tokens = segment.split(/\s+/u).filter((token) => token !== '')
    let index = 0
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[index])) index += 1
    if (!DELETE_WRAPPER_HEADS.has(segmentHead(tokens.slice(index)))) continue
    let cursor = index + 1
    while (cursor < tokens.length && tokens[cursor].startsWith('-')) cursor += 1
    if (cursor < tokens.length && DELETE_VERB_HEADS.has(segmentHead(tokens.slice(cursor)))) return true
  }
  return false
}

/** 回收站命令族：参数是被删除对象，走 trash 白名单，不按敏感读送审（t17 R3-03）。 */

/**
 * 删除动词（t8 F3a）：`analyzeDelete` 在引号不闭合/无法解析时会保守返回 deleteLike=true，
 * 但只读命令里带奇怪引号的文件名（`join(''')`、`(m)`）也会走到那条保守分支。删除动作必然带
 * 删除动词，所以「解析失败」时再看一眼动词：没有任何动词就不是删除。
 */
export const DELETE_VERB_RE = /(?:^|[^A-Za-z0-9_-])(?:remove-item|rm|unlink|del|erase|rmdir|rd|trash-put|trash|-delete)\b/iu

/**
 * 命令文本里是否真的出现删除动词（引号一律剥掉再扫，避免奇数引号把动词切碎）。
 * @param {string} text
 * @returns {boolean}
 */
export function hasDeleteVerb(text) {
  const plain = String(text ?? '').replace(/['"`\u2018\u2019\u201c\u201d]/gu, '')
  return DELETE_VERB_RE.test(plain)
}

/** 取 shell 类工具真正要执行的命令文本。 */
