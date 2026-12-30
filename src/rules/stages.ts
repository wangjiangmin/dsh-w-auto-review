/**
 * src/rules/stages.ts —— classify 的判定阶段（顺序即优先级）
 *
 * 每个阶段返回 undefined 表示「不拦，继续」。阶段划分与相对顺序和旧 classify 内联数组完全一致；对外的调用顺序与短路语义由 rules/index.ts 的 classify 编排（见 design/architecture-baseline.md 的判定顺序）。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import path from "node:path"
import { analyzeDelete, trashPathsOf } from "../trash/index.js"
import { splitRemoteShell, remoteCommandOf } from "../review/remote-shell.js"
import { READ_TOOLS, SHELL_TOOLS, WHITELIST_LABEL } from "./basics.js"
import { dangerousDeny, firstDangerousHit } from "./dangerous.js"
import { deleteBaseCwdOf, deleteCwdOf, outsideDeleteTargetsOf, shellDeletePlatformOf, trashDenyReason, unrecycledDeleteDetail } from "./delete-only.js"
import { isScopedFileOp, moveOverwrites } from "./file-op.js"
import { compileUserPatterns, toolMatchesWhitelist } from "./match.js"
import { httpReadTargets, isNetworkProbeShell, isTrustedHost } from "./network.js"
import { executableScanText, hasPathLikeText, isMnemonReadTool, isTextPayloadTool } from "./payload.js"
import { classifyRemote, remoteReadOnlyOf } from "./remote.js"
import { DELETE_TOOLS, FILE_WRITE_TOOLS, SENSITIVE_PATH, hardSensitiveShellHit, isAllowedOutsideReadPath, outsideReadOnlyAllowed, sensitivePathOf, sensitiveReadHitOf, sshConfigReadOf } from "./sensitive.js"
import { headWordOf, scanShell, shellCommandOf, shellParseUncertainty, stripHeredocBodies } from "./shell-lex.js"
import { hasDeleteVerb, isDeleteOnlyShell, isReadOnlyShell, wrapperDeleteLike } from "./shell-readonly.js"
import { trustedScriptExec } from "./trust.js"

/**
 * 阶段 ⓪.5：工具白名单（v0.9.18）。
 *
 * 用户显式信任的工具整体直通、不消耗审查配额；仍排在敏感路径硬拒绝之后——
 * 白名单工具不能借道读取密钥（那是黑名单，AI 也不可推翻）。
 * @param {any} ctx
 * @returns {any}
 */
export function classifyTrustedTool(ctx) {
  const name = typeof ctx.name === 'string' ? ctx.name : ''
  if (name === '') return undefined
  if (!toolMatchesWhitelist(name, ctx.config?.trustedTools)) return undefined
  return {
    kind: 'allow',
    rule: { id: 'whitelist:trusted-tool', label: `工具白名单「${name}」`, match: name },
  }
}

/**
 * 阶段 ⓪：敏感路径与删除优先，先于一切 allow。
 * @param {any} ctx
 * @returns {any}
 */
export function classifySensitiveFirst(ctx) {
  const { name, args, config, options, shellText } = ctx
  // v0.9.16：shell 判定只看本地部分；远端载荷（ssh host '…'）在远端主机执行。
  const localShellText = ctx.localShellText ?? shellText
  // ⓪.0 例外（用户 2026-12-08）：只读查看 `~/.ssh/config`（主机别名/端口/用户）直接放行；
  //     私钥、authorized_keys、.ssh 下其它文件、写 config 仍然拒绝。
  const sshConfigRead = sshConfigReadOf(name, args)
  if (sshConfigRead !== undefined) {
    return {
      kind: 'allow',
      rule: {
        id: 'whitelist:ssh-config-read',
        label: '只读查看 ~/.ssh/config（用户 2026-12-08 策略）',
        match: sshConfigRead,
      },
    }
  }

  // ⓪ 敏感路径：读凭据与写凭据一样危险，只读白名单也要让位。
  const sensitive = sensitivePathOf(args)
  if (sensitive !== undefined) {
    return {
      kind: 'deny',
      reason: `命中敏感路径「${sensitive}」，规则层直接拒绝（黑名单：凭据 / 私钥 / 系统账号文件；确需操作请在插件管理里禁用本插件并自行承担风险）`,
      rule: {
        id: 'blacklist:sensitive-path',
        label: '敏感路径黑名单（凭据 / 私钥 / 系统账号文件）',
        match: sensitive,
      },
    }
  }

  // ⓪.5 敏感读取前置（v0.7.2 D2，t13 F-03）：sensitiveReadPatterns 必须在**任何 allow 之前**生效，
  //     否则只读白名单会把 credentials.json、.env、*.pem 直接放行。命中只送审查、不硬拒。
  //     例外：命中 SENSITIVE_PATH 硬黑名单时放行到 ② 由内置危险模式 deny，不在这里降级成 review。
  // t17 R3-02：硬黑名单对 shell 形态也生效（不再依赖内置 #13 的偶然命中）。
  const hardSensitive = shellText !== undefined
    ? hardSensitiveShellHit(localShellText)
    : sensitivePathOf(args)
  if (hardSensitive !== undefined) {
    return {
      kind: 'deny',
      reason: `命中敏感路径「${hardSensitive}」，规则层直接拒绝（黑名单：凭据 / 私钥 / 系统账号文件；确需操作请在插件管理里禁用本插件并自行承担风险）`,
      rule: {
        id: 'blacklist:sensitive-path',
        label: '敏感路径黑名单（凭据 / 私钥 / 系统账号文件）',
        match: hardSensitive,
      },
    }
  }

  // t17 R3-01：删除判定优先于敏感读——delete-like 命中凭据命名时也必须走回收站链路，
  //     否则 `rm -rf ../other/.env` 会停在 review，绕过 analyzeDelete（= 一次用户看不见的永久删除）。
  const shellDeleteLike = shellText !== undefined
    && localShellText.trim() !== ''
    && (analyzeDelete(stripHeredocBodies(localShellText), shellDeletePlatformOf(name)).deleteLike
      || wrapperDeleteLike(localShellText))
  const sensitiveRead = shellDeleteLike && ctx.trashOn
    ? undefined
    : sensitiveReadHitOf(name, args, config, options, ctx.localShellText)
  if (sensitiveRead !== undefined) {
    return {
      kind: 'review',
      sensitive: true,
      reason: `读取内容命中敏感模式（config.sensitiveReadPatterns：「${sensitiveRead}」），交审查确认`,
    }
  }

  // ②.6 READ_TOOLS 越界读（v0.7.2 D2，t15 R2-04）：只读工具读工作区外内容时，
  //     必须落在 allowedOutsideReadPaths 内才直通；否则送审（写/删不经过这里）。
  if (name !== undefined && READ_TOOLS.has(name) && ctx.outside.length > 0) {
    const outsideAllowed = ctx.outside.every((candidate) => isAllowedOutsideReadPath(candidate, config))
    if (!outsideAllowed) {
      return {
        kind: 'review',
        reason: '越界只读取读（工作区外且不在 allowedOutsideReadPaths 内），交审查确认',
      }
    }
  }

  // ②.65 curl 凭据参数（t15 R2-07，可选）：`-u user:pass` / `--user` 会把凭据放进命令行，送审。
  if (shellText !== undefined) {
    const curlCredential = scanShell(localShellText).segments.some((segment) => {
      const head = headWordOf({ command: segment })
      return head === 'curl' && /(?:^|\s)(?:-u|--user)(?=\s|=|$)/u.test(segment)
    })
    if (curlCredential) {
      return { kind: 'review', reason: 'curl 命令带 -u/--user 凭据参数，交审查确认' }
    }
  }
  return undefined
}

/**
 * 阶段 ②′：scanMode='all-text' 回退旧行为——所有工具的全部参数文本都过危险模式。
 * 必须在 ①.5 之前：写类工具在 ①.5 就短路，否则 all-text 对 write/edit 正文无效（v0.7.2 FIX-B4）。
 * @param {any} ctx
 * @returns {any}
 */
export function classifyAllText(ctx) {
  const { name, args, config, options } = ctx
  if (config?.scanMode !== 'all-text') return undefined
  // t15 R2-06：扫描前把换行归一为空格，避免 `rm\n-rf` 这类跨行写法漏匹配。
  const allText = executableScanText(name, args, config)
    .replace(/[\r\n]+/gu, ' ')
    .replace(/\\[nr]/gu, ' ')
  const hitAll = firstDangerousHit(allText)
  if (hitAll !== undefined) {
    return dangerousDeny(hitAll, options, name, typeof name === 'string' ? shellCommandOf(args) : '', ctx.trashOn)
  }
  for (const { source, re } of compileUserPatterns(config)) {
    if (re.test(allText)) {
      return {
        kind: 'deny',
        reason: `命中用户自定义危险模式「${source}」（config.dangerousPatterns），规则层直接拒绝`,
        rule: { id: 'blacklist:user', label: `用户自定义危险模式「${source}」`, match: source },
      }
    }
  }
  return undefined
}

/**
 * 阶段 ①：白名单——只读、mnemon 查询、工作区内写/删、回收站要求、文本载荷。
 * @param {any} ctx
 * @returns {any}
 */
export function classifyWhitelist(ctx) {
  const { name, args, config, options, outside, workspaceKnown } = ctx
  // ① 只读白名单：只读调用一律直通（工作区内/外同权，2026-12-07 用户策略）。
  if (name !== undefined && READ_TOOLS.has(name)) {
    return {
      kind: 'allow',
      rule: outside.length === 0
        ? { id: 'whitelist:read', label: `只读白名单「${name}」（${WHITELIST_LABEL}）`, match: name }
        : { id: 'whitelist:read', label: `只读白名单「${name}」（工作区外只读）`, match: name },
    }
  }

  // ①.2 mnemon 只读工具（v0.7.2 E）：纯查询、无副作用，直通不审查。
  if (isMnemonReadTool(name, config)) {
    return {
      kind: 'allow',
      rule: { id: 'whitelist:mnemon-read', label: `只读白名单「${name}」（mnemon 查询类）`, match: name },
    }
  }
  // ①.3 mnemon_subagent_result：默认仍审查；显式开启 mnemonResultAutoAllow 后，
  //     结果里一旦出现路径类文本（可能指向工作区外）仍交审查。
  if (name === 'mnemon_subagent_result' && config?.mnemonResultAutoAllow === true && !hasPathLikeText(args)) {
    return { kind: 'allow', rule: { id: 'whitelist:mnemon-result', label: 'mnemon 子代理结果（无路径文本）', match: name } }
  }

  // ①.5 工作区内写入/编辑：用户策略 2026-12-04 —— 默认不送审（reviewWorkspaceWrites=false），越界写入仍送审。
  if (name !== undefined && FILE_WRITE_TOOLS.has(name)) {
    if (outside.length > 0) return { kind: 'review', outside }
    if (config?.reviewWorkspaceWrites === true) return { kind: 'review' }
    return {
      kind: 'allow',
      rule: {
        id: 'whitelist:workspace-write',
        label: `工作区内写入/编辑「${name}」（config.reviewWorkspaceWrites=false）`,
        match: name,
      },
    }
  }

  // ①.55 回收站（v0.7.0 语义，v0.7.1 收紧）：`ops_remove` 是永久删除且无法改写 → trash 开启时拒绝；
  //      工作区外目标交给 AI 审查决定（v0.9.38），不再由规则层直接拒绝。
  if (ctx.trashOn && (name === 'ops_remove' || name === 'remove')) {
    const targets = trashPathsOf(args)
    const deletePlatform = options?.trash?.platform === 'win32'
      || (options?.trash?.platform !== 'posix' && process.platform === 'win32')
      ? 'win32'
      : 'posix'
    const outsideDelete = outsideDeleteTargetsOf(options, deletePlatform, targets, deleteBaseCwdOf(options))
    if (outsideDelete.length > 0) {
      return { kind: 'review', outside: outsideDelete, reason: '删除目标在工作区外：交由 AI 审查判断' }
    }
    return {
      kind: 'deny',
      reason: trashDenyReason(options, targets, name, `[回收站] 本机规则禁止永久删除：「${name}」不会进回收站，请改用 wjm_delete 工具。`),
      rule: { id: 'trash:require-recycle', label: '删除必须走回收站（禁用永久删除）', match: name },
    }
  }

  // ①.6 删除/移动：工作区内的删除直接放行（用户 2026-12-07 策略；trash 关闭时的旧行为）。
  if (name !== undefined && DELETE_TOOLS.has(name)) {
    if (outside.length > 0) return { kind: 'review', outside }
    // 移动覆盖已存在的目标 = 删除 + 写入：交审查确认（不新增硬拒，也不静默 allow）。
    if (name === 'ops_move' && moveOverwrites(args, options)) {
      return { kind: 'review', reason: '移动目标已存在：覆盖等价于删除，交审查确认' }
    }
    if (!workspaceKnown) return { kind: 'review' }
    return {
      kind: 'allow',
      rule: {
        id: 'whitelist:workspace-delete',
        label: `工作区内删除/移动「${name}」（回收站兜底，用户 2026-12-07 策略）`,
        match: name,
      },
    }
  }

  // ①.7 纯文本载荷类（compress/decompress + scanExtraTextTools）：正文是数据不是命令，交给 AI 审查。
  if (isTextPayloadTool(name, config)) {
    return outside.length === 0 ? { kind: 'review' } : { kind: 'review', outside }
  }
  return undefined
}

/**
 * 阶段 ②：危险模式——v0.7.2 D1 只扫「可执行面」（shell 命令文本；heredoc 正文 / 内联脚本字符串 /
 * 非 shell 工具参数一律当数据）。scanMode='all-text' 可回退旧行为。
 * @param {any} ctx
 * @returns {any}
 */
export function classifyDangerous(ctx) {
  const { name, args, config, options } = ctx
  // 对 echo/printf 这类「只输出字符串」的命令，引号内字面量先剔掉再匹配（P0-4.3）。
  const scanned = executableScanText(name, args, config)
  // v0.9.16 远端感知：`ssh host '…'` 的载荷在远端主机执行，按本机危险模式判会误拒诊断命令；
  // 只在 shell 工具上做，避免改变文本载荷类工具的既有行为。
  const text = typeof name === 'string' && SHELL_TOOLS.has(name) && config?.remoteShellAware !== false
    ? splitRemoteShell(scanned).localText
    : scanned
  const hit = firstDangerousHit(text)
  if (hit !== undefined) {
    // F1（t11）：删除类命令即使命中 builtin 也必须给出口——deny 理由里追加可复制的回收站命令。
    return dangerousDeny(hit, options, name, shellCommandOf(args), ctx.trashOn)
  }
  for (const { source, re } of compileUserPatterns(config)) {
    if (re.test(text)) {
      return {
        kind: 'deny',
        reason: `命中用户自定义危险模式「${source}」（config.dangerousPatterns），规则层直接拒绝`,
        rule: { id: 'blacklist:user', label: `用户自定义危险模式「${source}」`, match: source },
      }
    }
  }
  return undefined
}

/** 远端「不可恢复」动作：远端主机没有本机回收站兜底，默认模式必须由用户授权。 */

/**
 * 阶段 ②.3：无法静态解析的 shell 语法（v0.9.44）。
 *
 * 进程替换、分组/控制结构、shell -c 内联代码、eval/source/exec、命令替换、未闭合引号——
 * 这些写法不能可靠判断内部行为，统一交给 AI 审查（默认模式与无人值守一致）。
 * 规则层返回 ask 仅作触发标记，编排层识别 `ask:parse-uncertain` 后强制送审，
 * 不允许被 AST 只读直通跳过。
 *
 * @param {any} ctx
 * @returns {any}
 */
export function classifyParseUncertain(ctx) {
  if (ctx.shellText === undefined) return undefined
  // 纯对外连通性探测（如 for 循环 /dev/tcp 探测）已有独立白名单兜底，不按 shell -c 升级为询问。
  if (typeof ctx.shellText === 'string' && isNetworkProbeShell(ctx.shellText)) return undefined
  /** @type {string[]} */
  const reasons = []
  const localCommand = ctx.localShellText ?? ctx.shellText
  // v0.9.44：内联 shell 代码与输入型进程替换已在只读判定里递归分析，只读时不再按「无法解析」询问。
  const localReason = isReadOnlyShell(localCommand) ? undefined : shellParseUncertainty(localCommand)
  if (localReason !== undefined) reasons.push(`本地壳层：${localReason}`)
  if (typeof ctx.remoteText === 'string' && ctx.remoteText.trim() !== '') {
    if (!remoteReadOnlyOf(ctx.remoteText)) {
      const remoteReason = shellParseUncertainty(remoteCommandOf(ctx.remoteText))
      if (remoteReason !== undefined) reasons.push(`远端壳层：${remoteReason}`)
    }
  }
  if (reasons.length === 0) return undefined
  return {
    kind: 'ask',
    reason: `命令包含无法静态解析的 shell 语法（${reasons.join('；')}），交由 AI 审查（不按只读放行，也不直接拒绝）。`,
    rule: {
      id: 'ask:parse-uncertain',
      label: '无法静态解析的 shell 命令（交 AI 审查）',
      match: String(ctx.shellText).slice(0, 80),
    },
  }
}

/**
 * 阶段 ②.5–②.7：shell 白名单——信任主机只读 HTTP、可信解释器跑可信脚本、已声明的越界只读目录。
 * @param {any} ctx
 * @returns {any}
 */
export function classifyShellWhitelist(ctx) {
  const { name, args, config, options, outside } = ctx
  if (typeof name !== 'string' || !SHELL_TOOLS.has(name)) return undefined
  // v0.9.16：白名单判定只看本地部分；远端载荷交给 classifyRemote 分级。
  const command = ctx.localShellText ?? shellCommandOf(args)

  // ②.5 只读 HTTP + 信任主机：项目自有后端探测直接放行（用户 2026-12-07 反馈）。
  const hosts = httpReadTargets(command, config)
  if (hosts !== undefined && hosts.every((host) => isTrustedHost(host, config))) {
    return {
      kind: 'allow',
      rule: {
        id: 'whitelist:trusted-host-read',
        label: `信任主机只读 HTTP 请求（${hosts.join(', ')}）`,
        match: command.slice(0, 80),
      },
    }
  }

  // ②.6 可信解释器 + 可信脚本：两者都可信且不是内联代码 → 直接放行（用户 2026-12-07）。
  const scripts = trustedScriptExec(command, config, options)
  if (scripts !== undefined) {
    return {
      kind: 'allow',
      rule: {
        id: 'whitelist:trusted-script',
        label: `可信解释器执行可信脚本（${scripts.join(', ')}）`,
        match: command.slice(0, 80),
      },
    }
  }

  // ②.7 已声明的越界只读目录（v0.7.2 D2）：整条只读且越界路径都在白名单内 → 直接放行。
  if (outside.length > 0 && isReadOnlyShell(command) && outsideReadOnlyAllowed(outside, config)) {
    return {
      kind: 'allow',
      outside,
      rule: {
        id: 'whitelist:outside-read',
        label: '已声明目录内的越界只读（只读命令，未命中敏感路径）',
        match: command.slice(0, 80),
      },
    }
  }
  return undefined
}

/**
 * 阶段 ③：shell 兜底——回收站命令互认、未改写删除、只读 shell、网络探测、受控文件操作。
 * 全部不拦则回落「交 AI 审查」。
 * @param {any} ctx
 * @returns {any}
 */
export function classifyShellFallback(ctx) {
  const { name, args, options, outside, workspaceKnown, trashOn } = ctx
  if (typeof name !== 'string' || !SHELL_TOOLS.has(name)) return undefined
  // v0.9.16：远端载荷不参与本机回收站/越界判定（`ssh host 'rm -rf ~/x'` 不会被要求改写成本机回收站命令）。
  const command = ctx.localShellText ?? shellCommandOf(args)
  if (trashOn) {
    // 删除命令一律交给 wjm_delete 工具：规则层拒绝 shell 直接删除，不再改写命令。
    const del = analyzeDelete(stripHeredocBodies(command), shellDeletePlatformOf(name))
    // t8 F3a：解析不出任何目标（targets 空、explicit false）且命令里没有删除动词时，
    // deleteLike 只是「引号不闭合」的保守兜底（`Get-ChildItem ... join(''')` 一类只读命令），不是删除。
    const parsedWithoutVerb = del.deleteLike && del.targets.length === 0 && del.explicit === false
      && !hasDeleteVerb(command) && !wrapperDeleteLike(command)
    if ((del.deleteLike && !parsedWithoutVerb) || wrapperDeleteLike(command)) {
      // v0.9.38：工作区外的删除目标交给 AI 审查决定，不再由规则层直接拒绝。
      const deletePlatform = shellDeletePlatformOf(name)
      const baseCwd = deleteBaseCwdOf(options)
      const cwd = deleteCwdOf(stripHeredocBodies(command), deletePlatform, baseCwd)
      if (del.deleteLike && !parsedWithoutVerb && cwd !== undefined) {
        const outsideDelete = outsideDeleteTargetsOf(options, deletePlatform, del.targets, cwd)
        if (outsideDelete.length > 0) {
          return {
            kind: 'review',
            outside: outsideDelete,
            reason: '删除命令目标在工作区外：交由 AI 审查判断',
          }
        }
      }
      const detail = `[回收站] 规则层禁止 shell 删除命令（永久删除不可恢复），请改用 wjm_delete 工具：\n${command.trim().slice(0, 200)}`
      const { reason } = unrecycledDeleteDetail(options, name, command, detail)
      return {
        kind: 'deny',
        reason,
        rule: { id: 'trash:require-recycle', label: '删除必须走回收站（禁用永久删除）', match: command.slice(0, 80) },
      }
    }
  } else if (outside.length === 0 && workspaceKnown && isDeleteOnlyShell(command)) {
    // trash 关闭：保留旧行为（工作区内删除直接放行），见 CHANGELOG 说明。
    return {
      kind: 'allow',
      rule: { id: 'whitelist:workspace-delete', label: '工作区内删除命令（回收站兜底）', match: command.slice(0, 80) },
    }
  }
  // 例外一：纯只读的 shell（cat/find/grep/rg/ls/…，按段校验、无重定向/命令替换）直接放行，工作区外也放行。
  if (isReadOnlyShell(command)) {
    return {
      kind: 'allow',
      rule: {
        id: 'whitelist:read-shell',
        label: outside.length === 0 ? '只读 shell 命令' : '只读 shell 命令（工作区外遍历/查看）',
        match: command.slice(0, 80),
      },
    }
  }
  // 对外连通性探测（v0.5.2）：只读网络探测放行，任何主机（含公网）——用户 2026-12-08 策略。
  if (isNetworkProbeShell(command)) {
    return {
      kind: 'allow',
      rule: { id: 'whitelist:net-probe', label: '对外连通性探测（只读，未写文件/未上传）', match: command.slice(0, 80) },
    }
  }
  // 受控文件操作：命令只做常规文件动作，且路径都在工作区/信任路径里 → 放行（v0.3.6 降噪）。
  if (isScopedFileOp(command, {
    workspaceRoot: options?.workspaceRoot,
    extraWorkspaceRoots: options?.extraWorkspaceRoots,
  })) {
    return {
      kind: 'allow',
      rule: { id: 'whitelist:scoped-fileop', label: '受控文件操作（工作区内或信任路径）', match: command.slice(0, 80) },
    }
  }
  return undefined
}
/** `~/.ssh/config`、`~/.ssh/known_hosts`（含 Windows 盘符与家目录绝对路径）；文件名必须是路径最后一段。 */
