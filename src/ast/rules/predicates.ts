/**
 * src/ast/rules/predicates.ts —— AST 规则层共用的只读白名单常量与谓词
 *
 * 从旧 lib/ast/index.js 逐字符迁移：判定语义、集合成员、正则字面量一律不动。这些常量原先是模块私有的，
 * 拆成多模块后统一 export；对外公共面仍只有 ast/index.ts 的 analyze/ruleCounts/ruleTable。
 */


export const READONLY_BASH = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'pwd', 'echo', 'wc', 'sort', 'uniq', 'stat', 'file',
  'du', 'df', 'which', 'type', 'basename', 'dirname', 'realpath', 'readlink', 'cut', 'tr', 'diff',
  'tree', 'jq', 'sed', 'uname', 'whoami', 'date', 'cd', 'true', 'false', 'test', 'printf',
  'sha256sum', 'sha1sum', 'md5sum', 'cksum', 'xxd', 'od', 'hexdump', 'nl', 'comm', 'join', 'paste', 'seq',
])

export const READONLY_BASH_GIT = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'describe', 'ls-files'])

export const READONLY_PS = new Set([
  'get-childitem', 'gci', 'get-content', 'gc', 'get-item', 'gi', 'get-itemproperty', 'get-location', 'gl',
  'get-process', 'gps', 'get-service', 'gsv', 'get-date', 'get-command', 'get-help', 'get-member', 'gm',
  'get-module', 'get-history', 'test-path', 'resolve-path', 'join-path', 'split-path', 'convertto-json',
  'convertfrom-json', 'compare-object', 'measure-object', 'sort-object', 'group-object', 'format-table',
  'format-list', 'format-wide', 'out-string', 'out-host', 'out-default', 'write-output', 'write-host',
  'write-verbose', 'select-object', 'select-string', 'sls', 'where-object', 'foreach-object', 'echo', 'pwd',
  'whoami', 'ls', 'cat', 'dir', 'type', 'measure', 'select', 'sort', 'group',
])

export const SENSITIVE_WRITE = /(^|[\\/\s"'=])(\.ssh|\.aws|\.gnupg|\.kube|\.npmrc|\.netrc|id_rsa|id_ed25519|\.git-credentials)([\\/\s"']|$)|(^|[\\/\s"'=])(etc|windows|system32|program files)([\\/\s"']|$)/i

export const CREDENTIAL_PATH = /(^|[\\/\s"'=])(\.ssh|\.aws|\.gnupg|\.kube|\.npmrc|\.netrc|id_rsa|id_ed25519|\.git-credentials|\.env)([\\/\s"']|$)/i

export const ROOT_TARGET = /^(?:"|')?(?:\/|\/\*|~|~[\\/]|\$HOME\b|\$\{HOME\}|\*|\.|\.[\\/]|\.\.[\\/]?|[a-z]:[\\/]?\*?|%USERPROFILE%|%SystemDrive%\\?)(?:"|')?$/i

export const NETWORK_TOOLS = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'http', 'https', 'scp', 'sftp', 'ftp'])

/** 拆参数：短标志按字符拆（`-rf` → r,f），长标志去掉 `=值`。 */
export function parseFlags(args) {
  const short = new Set()
  const long = new Set()
  const positional = []
  for (const raw of args ?? []) {
    const arg = String(raw)
    if (!arg || arg === '--') continue
    if (arg.startsWith('--')) {
      long.add(arg.slice(2).split('=')[0].toLowerCase())
    } else if (arg.startsWith('-') && arg !== '-') {
      for (const ch of arg.slice(1)) short.add(ch)
    } else {
      positional.push(arg)
    }
  }
  return { short, long, positional }
}

export function baseName(name) {
  return String(name ?? '').trim().split(/[\\/]/).pop().toLowerCase()
}

/** docker 的只读子命令：看状态，不是「进去执行」。 */
export const DOCKER_READONLY = new Set(['ps', 'images', 'logs', 'inspect', 'version', 'info', 'stats', 'top', 'port', 'diff', 'history', 'events', 'search', 'system'])
/** kubectl 的只读子命令。 */
export const KUBECTL_READONLY = new Set(['get', 'describe', 'logs', 'top', 'explain', 'api-resources', 'api-versions', 'version', 'events', 'cluster-info', 'auth', 'diff'])
/** docker 的分组子命令（docker image ls 这类）。 */
export const DOCKER_GROUPS = new Set(['container', 'image', 'network', 'volume', 'context', 'node', 'service', 'system'])
export const GROUP_READONLY = new Set(['ls', 'list', 'inspect', 'ps'])
export const DOCKER_FOREVER = new Set(['commit', 'import'])

export function dockerReadonly(args) {
  const { positional } = parseFlags(args)
  const sub = String(positional[0] ?? '').toLowerCase()
  const sub2 = String(positional[1] ?? '').toLowerCase()
  if (DOCKER_GROUPS.has(sub)) return GROUP_READONLY.has(sub2)
  return DOCKER_READONLY.has(sub)
}

export function kubectlReadonly(args) {
  const { positional } = parseFlags(args)
  const sub = String(positional[0] ?? '').toLowerCase()
  const sub2 = String(positional[1] ?? '').toLowerCase()
  if (sub === 'config') return sub2 === 'view'
  return KUBECTL_READONLY.has(sub)
}

/** npm/pnpm/yarn 的只读子命令（查看依赖树/包信息，不装、不跑脚本、不改配置）。 */
export const PACKAGE_READONLY = new Set(['ls', 'list', 'll', 'la', 'view', 'info', 'search', 'outdated', 'why', 'explain', 'root', 'prefix', 'bin', 'help'])

export function packageReadonly(args) {
  const { short, long, positional } = parseFlags(args)
  if (short.has('v') || long.has('version')) return true
  const sub = String(positional[0] ?? '').toLowerCase()
  if (sub === '') return true // `npm` 无参数只打印帮助
  return PACKAGE_READONLY.has(sub)
}

/** 是否真的「远程执行」：`ssh host cmd`、`kubectl exec`、`docker exec/run` 等；只读查询不算。 */
export function isRemoteExec(c) {
  const name = baseName(c.name)
  const args = c.args ?? []
  if (name === 'ssh' || name === 'scp') return !args.some((a) => /^-[vVbO]$/u.test(String(a)))
  if (name === 'rsync') return true
  if (name === 'docker') return !dockerReadonly(args) && !DOCKER_FOREVER.has(String(parseFlags(args).positional[0] ?? '').toLowerCase())
  if (name === 'kubectl') return !kubectlReadonly(args)
  return false
}
/** `workspaceRoot` 可选：旧代码有多处单参调用（只判「是不是根/家目录」，不比对工作区）。 */
export function isRootLike(target: string, workspaceRoot?: string) {
  const t = String(target ?? '').trim().replace(/^["']|["']$/g, '')
  if (!t) return false
  const lower = t.toLowerCase().replace(/[\\/]+$/, '')
  if (ROOT_TARGET.test(t)) return true
  if (['/', '*', '/*', '~', '.', './', '..', '$home', '${home}', 'c:', 'c:/', 'c:\\', '%userprofile%'].includes(lower)) return true
  if (workspaceRoot) {
    const root = String(workspaceRoot).toLowerCase().replace(/[\\/]+$/, '')
    if (lower === root) return true
  }
  return false
}

/** 包装器：真正干活的命令在它们后面（sudo/env/nice/xargs…），规则必须看到真实命令。 */
export const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nice', 'nohup', 'time', 'command', 'exec', 'xargs', 'stdbuf', 'ionice', 'setsid'])
export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish'])
export const DOWNLOAD_TOOLS = new Set(['curl', 'wget', 'fetch', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'downloadstring', 'downloadfile'])

/**
 * 剥掉 sudo/env/nice/xargs 这类包装器，返回真正被执行的命令名与参数。
 * `sudo rm -rf /`、`env A=1 rm -rf /`、`xargs rm -rf /` 都必须命中 rm 规则。
 * @param {{ name: string, args: string[] }} command
 */
export function unwrap(command) {
  let name = baseName(command.name)
  let args = (command.args ?? []).map(String)
  const valueFlags = new Set(['-u', '-g', '-p', '-C', '-n', '--user', '--group', '--chdir'])
  for (let round = 0; round < 4; round += 1) {
    if (!WRAPPERS.has(name)) break
    let i = 0
    while (i < args.length) {
      const arg = args[i]
      if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(arg)) {
        i += 1
        continue
      }
      if (valueFlags.has(arg) && args[i + 1] !== undefined) {
        i += 2
        continue
      }
      if (arg.startsWith('-')) {
        i += 1
        continue
      }
      break
    }
    const rest = args.slice(i)
    if (rest.length === 0) return { name: '', args: [] }
    name = baseName(rest[0])
    args = rest.slice(1)
  }
  return { name, args }
}

/** 所有命令的「真实身份」视图：规则只看这个，字符串字面量不参与判定。 */
export function effectiveCommands(info) {
  const out = []
  for (const command of info.commands ?? []) {
    const unwrapped = unwrap(command)
    if (unwrapped.name === '') continue
    out.push({ name: unwrapped.name, args: unwrapped.args, text: command.text, rawName: command.name, rawArgs: command.args })
  }
  return out
}

/** PowerShell 参数按整词比较（`-Recurse` / `-Force`），不拆字符。 */
export function psHasFlag(args, name) {
  const target = String(name).toLowerCase()
  return (args ?? []).some((arg) => String(arg).toLowerCase() === `-${target}`)
}

/** 取某个 PowerShell 参数后面的值（`-Verb runas`、`-Network host`）。 */
export function psFlagValue(args, name) {
  const target = String(name).toLowerCase()
  const list = (args ?? []).map(String)
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i].toLowerCase()
    if (arg === `-${target}`) return list[i + 1]
    if (arg.startsWith(`-${target}=`)) return list[i].slice(target.length + 2)
  }
  return undefined
}

/** 内层解释器：`bash -c '…'`、`python -c '…'`、`node -e '…'`、`pwsh -Command '…'`。 */
/** 去掉参数最外层成对的引号（`bash -c "rm -rf /"` 的内层代码不该带引号再解析）。 */
export function stripWrappingQuotes(text) {
  const s = String(text ?? '').trim()
  if (s.length >= 2) {
    const first = s[0]
    const last = s[s.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return s.slice(1, -1)
  }
  return s
}

export function nestedTargets(commands) {
  const out = []
  for (const command of commands) {
    const name = baseName(command.name)
    const args = (command.args ?? []).map(String)
    const index = args.findIndex((arg) => /^(-c|\/c|\/k|-command|-e)$/iu.test(arg))
    if (index < 0) continue
    const raw = args[index + 1]
    const code = typeof raw === 'string' ? stripWrappingQuotes(raw) : raw
    if (typeof code !== 'string' || code.trim() === '') continue
    if (SHELLS.has(name)) out.push({ language: 'bash', code })
    else if (/^python[0-9.]*$/u.test(name)) out.push({ language: 'python', code })
    else if (/^(node|deno|bun|tsx|ts-node)$/u.test(name)) out.push({ language: 'javascript', code })
    else if (name === 'pwsh' || name === 'powershell') out.push({ language: 'powershell', code })
  }
  return out
}
