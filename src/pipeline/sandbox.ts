/**
 * src/pipeline/sandbox.ts —— 沙箱对齐层（迁移自旧 lib/index.js 466–661 行，v0.9.44 语义）。
 *
 * 目标：消除「审计说 allow、执行被沙箱拒」的不一致。权威来源是宿主 `sandboxPolicy`
 * 服务；服务缺失、解析异常、或关闭 `sandboxAlignment` 时返回 null/undefined —— 不猜档位。
 * 这些函数被会话设置运行时（resolveSandboxMode）、判定链缓存键与 index.ts 装配共用。
 */
import { READ_TOOLS, isDeleteOnlyShell, isReadOnlyShell, outsideWorkspaceOf, shellParseUncertainty } from '../rules/index.js'
import { headOf, scanShell } from '../rules/shell-lex.js'
import { splitRemoteShell } from '../review/remote-shell.js'
import { SHELL_TOOL_NAMES, workspaceRootOf } from '../integrations/tool-context.js'

/** DSH 沙箱三档（`sandboxPolicy` 服务的权威枚举，类型 SandboxMode）。 */
export const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

/** 写类工具：工作区内默认可直通，但 read-only 沙箱下执行必被拒。 */
export const SANDBOX_WRITE_TOOLS = new Set(['write', 'edit', 'ops_write_file', 'ops_edit_file', 'ops_replace', 'ops_create', 'ops_copy'])

/** 删除/移动类工具：改的是目标路径，与写同权。 */
export const SANDBOX_DELETE_TOOLS = new Set(['ops_remove', 'ops_move', 'remove'])

/** 包装命令：跳过它们才能看到真正执行的命令头（如 `sudo rm`、`xargs cp`）。 */
const SANDBOX_WRAPPERS = new Set(['xargs', 'sudo', 'command', 'env', 'nohup', 'time', 'watch', 'nice', 'stdbuf'])

/** 静态可确认的写文件命令头；不在名单里的命令（java/mvn/git/...）记为 unknown，交后续层判断。 */
const SANDBOX_WRITE_HEADS = new Set([
  'touch', 'mkdir', 'rmdir', 'cp', 'mv', 'ln', 'chmod', 'chown', 'chgrp', 'truncate', 'tee', 'dd', 'install',
  'patch', 'unzip', 'tar', 'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'zip', '7z',
])

/** 解析出的沙箱边界（mode + 实际生效的可写根）。 */
export interface SandboxPolicySnapshot {
  mode: string
  workspaceRoot?: string
  additionalWritableRoots: string[]
}

/**
 * 会话级目录白名单（v0.9.22，用户 2026-12-22）：从生效配置取出实际生效的白名单目录。
 * 开关关闭（allowedDirsEnabled === false）时返回空数组；非法条目直接忽略（绝不猜测）。
 * @param cfg 会话生效配置
 */
export function allowedDirsOf(cfg: any): string[] {
  if (cfg?.allowedDirsEnabled === false) return []
  const list: unknown[] = Array.isArray(cfg?.allowedDirs) ? cfg.allowedDirs : []
  return list.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
}

/**
 * 读本次调用的沙箱档位（2026-12-16 权限对齐）。
 *
 * 权威来源（`dsh-doc` + cordis_inspect_query host Service 实测，不猜字段名）：
 * 宿主服务 `ctx.sandboxPolicy`。`resolve({ session })` 的优先级是
 * 「本次明确审批的 mode > 会话最后一条 `sandbox/mode` 事件 > 部署默认 `defaultMode`」，
 * 并且它同时给出该次执行真正的 `workspaceRoot` 与 `additionalWritableRoots`——
 * 这正是沙箱实际执行的边界，插件必须按它来判，而不是按自己的信任路径口径。
 *
 * 服务缺失（旧宿主/测试桩）、解析异常、或配置关闭 `sandboxAlignment` 时返回 null：
 * 不猜档位，判定与引入本功能前完全一致。
 *
 * @param requestedMode 本次调用显式请求的档位（`sandbox_permissions`），审批通过后由宿主采用
 */
export function sandboxPolicyOf(
  ctx: any,
  session: any,
  config: any,
  requestedMode?: string,
): SandboxPolicySnapshot | null {
  if (config?.sandboxAlignment === false) return null
  let policy: any
  try {
    policy = typeof ctx?.get === 'function' ? ctx.get('sandboxPolicy') : undefined
  } catch {
    return null
  }
  if (policy === undefined || policy === null) return null
  try {
    if (typeof policy.resolve === 'function') {
      const request: Record<string, any> = session === undefined || session === null ? {} : { session }
      if (SANDBOX_MODES.has(requestedMode as string)) request.mode = requestedMode
      const resolved = policy.resolve(request)
      const mode = resolved?.mode
      if (!SANDBOX_MODES.has(mode)) return null
      return {
        mode,
        // 服务没给会话 cwd 时，按插件自己的口径取当前会话工作区（沙箱边界=会话 cwd）。
        workspaceRoot: typeof resolved?.workspaceRoot === 'string' && resolved.workspaceRoot !== ''
          ? resolved.workspaceRoot
          : workspaceRootOf(ctx, session),
        additionalWritableRoots: Array.isArray(resolved?.additionalWritableRoots)
          ? resolved.additionalWritableRoots.filter((root: unknown): root is string => typeof root === 'string' && root !== '')
          : [],
      }
    }
    // 兼容只有 defaultMode / overrideOf 的形状（服务契约的最小面）。
    const override = SANDBOX_MODES.has(requestedMode as string)
      ? requestedMode
      : typeof policy.overrideOf === 'function' && session !== undefined && session !== null
        ? policy.overrideOf(session)
        : undefined
    const mode = SANDBOX_MODES.has(override) ? override : policy.defaultMode
    if (!SANDBOX_MODES.has(mode)) return null
    return {
      mode,
      workspaceRoot: typeof policy.workspaceRoot === 'string' && policy.workspaceRoot !== ''
        ? policy.workspaceRoot
        : workspaceRootOf(ctx, session),
      additionalWritableRoots: Array.isArray(policy.additionalWritableRoots)
        ? policy.additionalWritableRoots.filter((root: unknown): root is string => typeof root === 'string' && root !== '')
        : [],
    }
  } catch {
    return null
  }
}

/**
 * 审计用：当前会话的 sandboxMode（缺省 null，绝不因为读不到档位而影响判定）。
 */
export function sandboxModeOf(ctx: any, session: any, config: any): string | null {
  const policy = sandboxPolicyOf(ctx, session, config)
  return policy === null ? null : policy.mode
}

/** 去掉无害重定向（`2>&1`、`>/dev/null`），避免把只读命令误判成写。 */
function cleanNeutralRedirects(text: string): string {
  return text
    .replace(/\d?>>?\s*(?:\/dev\/null|NUL)(?=\s|$|[;&|)])/giu, ' ')
    .replace(/\d?>&\d/gu, ' ')
}

/** 聚合一段命令里各子段的文件系统效果：确定效果优先，未知只在没有任何确定效果时保留。 */
function aggregateSandboxEffect(effects: string[]): 'read' | 'write' | 'delete' | 'unknown' {
  if (effects.includes('write')) return 'write'
  if (effects.includes('delete')) return 'delete'
  if (effects.includes('unknown')) return 'unknown'
  return 'read'
}

/** 单个命令头（不含管道）的效果：有据的写/删/读，其余 unknown。 */
function segmentSandboxEffect(segment: string): 'read' | 'write' | 'delete' | 'unknown' {
  const text = cleanNeutralRedirects(segment).trim()
  if (text === '') return 'read'
  if (isReadOnlyShell(text)) return 'read'
  if (isDeleteOnlyShell(text)) return 'delete'
  if (hasLocalWriteRedirect(text)) return 'write'
  const head = headOf(text, SANDBOX_WRAPPERS)
  if (SANDBOX_WRITE_HEADS.has(head)) return 'write'
  return 'unknown'
}

/** 一段本地 shell 文本（可能含管道）的整体效果。 */
function shellTextEffect(text: string): 'read' | 'write' | 'delete' | 'unknown' {
  const cleaned = cleanNeutralRedirects(text)
  if (cleaned.trim() === '') return 'read'
  let segments: string[]
  try {
    segments = scanShell(cleaned).segments
  } catch {
    segments = [cleaned]
  }
  if (segments.length === 0) segments = [cleaned]
  return aggregateSandboxEffect(segments.map(segmentSandboxEffect))
}

/**
 * 本次调用对文件系统的效果（只认有据的类别；无法静态确认的一律 unknown，不做无据硬拒）。
 * - 已知只读工具 → read；写/删工具 → 对应类别；
 * - shell：逐段检查确定只读/确定写/确定删/已知写命令头，都不命中的段记 unknown；
 * - 远端执行：ssh 族只按本地段（重定向）判；scp/sftp/rsync 无法确认本地是否落盘 → unknown。
 */
export function sandboxEffectOf(exec: any, config: any): 'read' | 'write' | 'delete' | 'unknown' {
  const name = typeof exec?.name === 'string' ? exec.name : undefined
  if (name !== undefined && SANDBOX_DELETE_TOOLS.has(name)) return 'delete'
  if (name !== undefined && SANDBOX_WRITE_TOOLS.has(name)) return 'write'
  if (name !== undefined && READ_TOOLS.has(name)) return 'read'
  if (name !== undefined && SHELL_TOOL_NAMES.has(name)) {
    const command = shellCommandTextOf(exec)
    if (command === '') return 'unknown'
    // v0.9.44：无法静态解析的 shell 语法不按猜测判成 write，避免在规则层之外硬拒一次调用；
    // 最终执行仍受宿主沙箱约束。
    if (shellParseUncertainty(command) !== undefined) return 'unknown'
    const split = config?.remoteShellAware !== false ? splitRemoteShell(command) : undefined
    if (split !== undefined && split.remoteText.trim() !== '') {
      // 远端载荷不写本机文件：ssh 族只有本地段（ssh 进程本身的重定向）才产生本地效果；
      // scp/sftp/rsync 是否写本地目标无法静态确认，按 unknown 交后续层，不硬拒。
      const effects: string[] = []
      for (const segment of split.segments) {
        if (segment.remote !== undefined) {
          if (segment.head === 'ssh' || segment.head === 'plink' || segment.head === 'mosh' || segment.head === 'sshpass') {
            if (hasLocalWriteRedirect(segment.local)) effects.push('write')
            continue
          }
          effects.push('unknown')
          continue
        }
        effects.push(shellTextEffect(segment.raw))
      }
      return aggregateSandboxEffect(effects)
    }
    return shellTextEffect(command)
  }
  return 'unknown'
}

/** shell 工具真正要执行的命令文本（与 rules.js 内部同口径：command/script/input/cmd 首个非空）。 */
export function shellCommandTextOf(exec: any): string {
  const bag = exec?.arguments
  if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return ''
  for (const key of ['command', 'script', 'input', 'cmd']) {
    const value = bag[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return ''
}

/** 命令文本里是否有非无害的本地写重定向（`>/dev/null`、`2>&1` 不算）。 */
export function hasLocalWriteRedirect(text: any): boolean {
  const cleaned = cleanNeutralRedirects(String(text ?? ''))
  if (cleaned.trim() === '') return false
  try {
    return scanShell(cleaned).hasRedirect === true
  } catch {
    // 扫描失败时退回保守正则。
  }
  return /(?:>>?|&>)/u.test(cleaned)
}

/** 路径比较用的归一化（大小写与分隔符不敏感；Windows 盘符/UNC 也能比）。 */
export function normalizePathForCompare(value: any): string {
  return String(value ?? '').replace(/[\\/]+/gu, '/').replace(/\/+$/u, '').toLowerCase()
}

/** candidate 是否落在 root 之下（root 自身也算）。 */
export function pathUnder(root: any, candidate: any): boolean {
  const parent = normalizePathForCompare(root)
  const child = normalizePathForCompare(candidate)
  if (parent === '' || child === '') return false
  return child === parent || child.startsWith(`${parent}/`)
}

/**
 * 沙箱视角的越界路径：以沙箱解析出的 workspaceRoot 为边界，
 * 再扣掉 `additionalWritableRoots`（会话级额外可写目录，宿主已经授权）。
 */
export function sandboxOutsidePathsOf(exec: any, policy: SandboxPolicySnapshot, extraWorkspaceRoots?: string[], config?: any): string[] {
  if (policy?.workspaceRoot === undefined) return []
  let args = exec?.arguments
  const name = typeof exec?.name === 'string' ? exec.name : undefined
  if (name !== undefined && SHELL_TOOL_NAMES.has(name) && config?.remoteShellAware !== false) {
    const command = shellCommandTextOf(exec)
    const split = command === '' ? undefined : splitRemoteShell(command)
    if (split !== undefined && split.remoteText.trim() !== '') {
      args = args !== null && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {}
      for (const key of ['command', 'script', 'input', 'cmd']) {
        if (typeof args[key] === 'string') args[key] = split.localText
      }
    }
  }
  let list: string[] = []
  try {
    const found = outsideWorkspaceOf(args, exec?.name, policy.workspaceRoot, extraWorkspaceRoots)
    list = Array.isArray(found) ? found.filter((item: unknown): item is string => typeof item === 'string' && item !== '') : []
  } catch {
    return []
  }
  const extra = [
    ...(Array.isArray(policy.additionalWritableRoots) ? policy.additionalWritableRoots : []),
    ...(Array.isArray(extraWorkspaceRoots) ? extraWorkspaceRoots : []),
  ]
  return list.filter((candidate) => !extra.some((root) => pathUnder(root, candidate)))
}

/**
 * 工作区外写/删被沙箱对齐拒绝后的可行出路。
 * - 文件工具：调 `wjm_request_dir` 申请目标目录授权即可，不必切换整个会话档位；
 * - Windows 的 shell 子进程不认额外目录授权（DSH 沙箱只对文件工具放开），
 *   故提示改用文件工具，或对本调用逐次提权 `sandbox_permissions`；
 * - 切换会话档位只作为「需要持续放开整个会话」时的最后手段。
 */
export function sandboxGuidanceOf(exec: any): string {
  const name = typeof exec?.name === 'string' ? exec.name : ''
  const perCall = '或用本次调用的 sandbox_permissions: "danger-full-access" 请求逐次提权（宿主会单独弹审批，仅本次生效）'
  const switchAll = '；确需持续放开整个会话时，再让用户把会话沙箱调到 danger-full-access'
  if (name !== '' && SHELL_TOOL_NAMES.has(name) && process.platform === 'win32') {
    return '可优先改用文件工具操作该路径，并用 wjm_request_dir 申请目标目录授权'
      + `（Windows 下目录白名单不放开 shell 子进程沙箱）；若必须由命令执行，${perCall}${switchAll}。`
  }
  return '可先调用 wjm_request_dir 申请目标所在目录的会话授权（用户确认后，沙箱对该目录放行）；'
    + `${perCall}${switchAll}。`
}

/**
 * 沙箱对齐叠加层（docs/改进点.md「2026-12-16 权限对齐」）。
 *
 * 目标：消除「审计说 allow、执行被沙箱拒」的不一致——
 * 只要是**沙箱一定会拒绝**的写/删除，插件就不再给 allow，并写明为什么必被拒、怎么改。
 * 三档映射：
 * - `read-only`：写/删除类一律不放行（沙箱只读，执行必被拒）；只读照旧。
 * - `workspace-write`：工作区内的写/删除按既有规则走；区外写明确标注「沙箱将拒绝」。
 * - `danger-full-access`：沙箱不设边界，沙箱层不改变既有判定（审计照记 sandboxMode）。
 *
 * 只在「档位已知 + 类别有据」时降级；服务缺失、未知工具、只读调用都不受影响。
 *
 * @returns undefined = 沙箱层不改判定
 */
export function sandboxAdjustmentOf(
  ctx: any,
  session: any,
  exec: any,
  config: any,
  extraWorkspaceRoots?: string[],
): { reason: string, meta: Record<string, any> } | undefined {
  const policy = sandboxPolicyOf(ctx, session, config, requestedSandboxModeOf(exec))
  if (policy === null) return undefined
  const effect = sandboxEffectOf(exec, config)
  if (effect !== 'write' && effect !== 'delete') return undefined
  const verb = effect === 'delete' ? '删除' : '写入'
  if (policy.mode === 'read-only') {
    return {
      reason:
        `沙箱只读（sandboxMode=read-only），执行必被拒：本次是${verb}类调用，DSH 沙箱不放行任何写操作。`
        + `插件不再放行——请改成只读操作；确需${verb}时，可用本次调用的 sandbox_permissions: "danger-full-access" `
        + '请求逐次提权（宿主会单独弹审批，仅本次生效）；或让用户在会话里把沙箱调到 workspace-write'
        + '（工作区内；工作区外可先调用 wjm_request_dir 申请目录授权）或 danger-full-access 后重试。',
      meta: { sandbox: { mode: policy.mode, effect, wouldReject: 'read-only' } },
    }
  }
  if (policy.mode === 'workspace-write') {
    const outside = sandboxOutsidePathsOf(exec, policy, extraWorkspaceRoots, config)
    if (outside.length === 0) return undefined
    const shown = outside.slice(0, 3).join('、')
    return {
      reason:
        `沙箱将拒绝（sandboxMode=workspace-write）：${verb}目标在工作区外（${shown}${outside.length > 3 ? ' 等' : ''}），`
        + 'DSH 沙箱只允许写工作区内及已授权的额外可写目录，执行必被拒。'
        + `请改到工作区内${verb}；确需在工作区外${verb}时，${sandboxGuidanceOf(exec)}`,
      meta: { sandbox: { mode: policy.mode, effect, wouldReject: 'outside-write', outside: outside.slice(0, 20) } },
    }
  }
  return undefined
}

/**
 * 沙箱层「无法判定」时留给后续层的观察记录。
 *
 * 沙箱只拦截**确定**会被拒绝的写/删；无法静态确认效果的调用既不拦截也不猜成写，
 * 而是把已知信息（档位、候选越界路径、为什么无法判断）交给 AI/审计继续判断。
 */
export function sandboxObservationOf(
  ctx: any,
  session: any,
  exec: any,
  config: any,
  extraWorkspaceRoots?: string[],
): { mode: string, effect: 'unknown', outside?: string[], note: string } | undefined {
  const policy = sandboxPolicyOf(ctx, session, config, requestedSandboxModeOf(exec))
  if (policy === null || policy.mode === 'danger-full-access') return undefined
  if (sandboxEffectOf(exec, config) !== 'unknown') return undefined
  const name = typeof exec?.name === 'string' ? exec.name : undefined
  const isShell = name !== undefined && SHELL_TOOL_NAMES.has(name)
  if (isShell && shellCommandTextOf(exec) === '') return undefined
  const outside = sandboxOutsidePathsOf(exec, policy, extraWorkspaceRoots, config)
  if (!isShell && outside.length === 0) return undefined
  return {
    mode: policy.mode,
    effect: 'unknown',
    ...(outside.length > 0 ? { outside: outside.slice(0, 20) } : {}),
    note: isShell
      ? '沙箱层无法静态确认该 shell 命令是否会写/删本地文件（不是只读，也不是已确认的写），不据此拦截；原始命令与候选越界路径交给后续层继续判断。'
      : '沙箱层无法静态确认该工具调用的文件系统效果，不据此拦截；原始参数与候选越界路径交给后续层继续判断。',
  }
}

/**
 * 本次调用显式请求的沙箱档位（v0.9.24，用户 2026-12-22）：`sandbox_permissions` 是合法档位即返回，
 * 包括 `read-only`。沙箱对齐预测按它解析，不能拿审批前的会话档位断言「执行必被拒」。
 */
export function requestedSandboxModeOf(exec: any): string | undefined {
  const requested = exec?.arguments?.sandbox_permissions
  return typeof requested === 'string' && SANDBOX_MODES.has(requested) ? requested : undefined
}
