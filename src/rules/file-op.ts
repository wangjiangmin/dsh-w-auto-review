/**
 * src/rules/file-op.ts —— 受控文件操作与移动覆盖判定
 *
 * isScopedFileOp：命令只做常规文件动作、且路径都在工作区或信任路径内才放行（v0.3.6 降噪）。moveOverwrites：`ops_move` 覆盖已存在目标等价于「删除 + 写入」，无法判断时按会覆盖处理。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import { existsSync } from "node:fs"
import { isAbsoluteTarget, resolveTarget } from "../trash/index.js"
import { flavorOf, isTrustedPath, normalizePath, pathsInText, posixRootOfUnc, withinAnyRoot, workspaceRootsFor } from "./paths.js"
import { headOf, scanShell } from "./shell-lex.js"
import { isReadOnlyShell } from "./shell-readonly.js"

export const BENIGN_FS_HEADS = new Set([
  'trash-put', 'trash', 'gio', 'mv', 'cp', 'touch', 'mkdir', 'md', 'ln', 'mklink',
  'rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'move-item', 'copy-item',
  'new-item', 'set-content', 'add-content', 'out-file', 'tee', 'chmod', 'tar', 'unzip', 'zip',
])

/**
 * 不得走「受控文件操作」直通的文件动作：永久删除与移动（移动会覆盖目标，等价删除 + 写入）。
 * 它们必须经过回收站改写（`rewriteToTrash`）或交审查/拒绝，见 v0.7.1 P0-2。
 */
export const SCOPED_FILEOP_BLOCKED_HEADS = new Set([
  'rm', 'unlink', 'del', 'erase', 'rmdir', 'rd', 'remove-item',
  'mv', 'move', 'move-item', 'rename', 'ren',
])

/**
 * 「受控文件操作」判定：命令头都是常规文件操作（mkdir/mv/cp/touch/trash-put/rm…），
 * 且命令里出现的每个绝对路径都落在工作区内或信任路径里。
 *
 * 用途：`trash-put /tmp/x`、`mv a b`、`mkdir -p dist` 这类动作不再打断人工审批（用户 2026-12-07）。
 * 任意一条路径落在工作区和信任路径之外 → false（交 AI 审查）。
 *
 * @param {string} command
 * @param {{workspaceRoot?: string, extraWorkspaceRoots?: string[]}} [options]
 * @returns {boolean}
 */
export function isScopedFileOp(command, options) {
  const text = String(command ?? '').trim()
  if (text === '') return false
  const scan = scanShell(text)
  if (scan.hasSubstitution) return false
  // 重定向（> / >>）会覆盖文件：不能当「受控文件操作」直通（v0.7.1 P0-2）。
  if (scan.hasRedirect) return false
  if (/(?:^|\s)(?:-delete|-exec|-execdir|-ok)(?:\s|$)/u.test(scan.segments.join(' '))) return false
  const segments = scan.segments
  if (segments.length === 0) return false
  for (const segment of segments) {
    const head = headOf(segment, new Set(['xargs', 'sudo', 'command', 'env', 'nohup']))
    // 永久删除与移动会「删掉/覆盖」目标：不得走 scoped-fileop 直通，
    // 回落到回收站改写（trash 开启）或规则 ③ 的送审（v0.7.1 P0-2）。
    if (SCOPED_FILEOP_BLOCKED_HEADS.has(head)) return false
    if (BENIGN_FS_HEADS.has(head)) continue
    // `cd … && trash-put 相对路径`、`ls`、`echo` 这类伴随动作不影响文件操作判定。
    if (head === 'cd' || head === 'ls' || head === 'echo' || head === 'printf' || head === 'pwd') continue
    if (head !== '' && isReadOnlyShell(segment)) continue
    return false
  }
  const rootText = typeof options?.workspaceRoot === 'string' ? options.workspaceRoot.trim() : ''
  const flavor = rootText !== '' ? flavorOf(rootText) : 'win'
  const roots = workspaceRootsFor(rootText, options?.extraWorkspaceRoots, flavor)
  // WSL 会话的工作区根是 UNC（\\wsl.localhost\<发行版>\home\…），而命令里用的是
  // POSIX 绝对路径（/home/…）：把 UNC 根（含白名单目录）映射成 POSIX 根，两种口径都参与比较。
  const posixRoots = workspaceRootsFor(rootText, options?.extraWorkspaceRoots, flavor)
    .map((root) => posixRootOfUnc(root))
    .filter((root) => root !== undefined)
  const raws = [...pathsInText(text, 'posix'), ...pathsInText(text, 'win')]
  for (const raw of raws) {
    const candidates = [normalizePath(raw, flavor), normalizePath(raw, flavor === 'win' ? 'posix' : 'win')]
      .filter((value) => typeof value === 'string')
    if (candidates.length === 0) continue
    const ok = candidates.some((value) => {
      if (withinAnyRoot(roots, flavor, value)) return true
      if (posixRoots.some((root) => value === root || value.startsWith(`${root}/`))) return true
      return isTrustedPath(value, {}, {})
    })
    if (!ok) return false
  }
  return true
}

/** 探测类命令头：只做对外连通性检查，不做写文件/上传/反向 shell。 */

/**
 * `ops_move` 是否会覆盖已存在的目标（等价于「删除 + 写入」）。
 * @param {unknown} args
 * @param {any} options
 * @returns {boolean}
 */
export function moveOverwrites(args, options) {
  const bag = (args !== null && typeof args === 'object') ? /** @type {Record<string, unknown>} */ (args) : {}
  let target
  for (const key of ['to', 'target', 'destination', 'dest', 'newPath', 'new_path']) {
    const value = bag[key]
    if (typeof value === 'string' && value.trim() !== '') { target = value.trim(); break }
  }
  if (target === undefined) return false
  const platform = options?.trash?.platform === 'win32' ? 'win32' : (process.platform === 'win32' ? 'win32' : 'posix')
  const root = typeof options?.cwd === 'string' && options.cwd.trim() !== ''
    ? options.cwd
    : (typeof options?.workspaceRoot === 'string' ? options.workspaceRoot : '')
  const absolute = isAbsoluteTarget(target, platform) ? target : resolveTarget(target, root, platform)
  try {
    return existsSync(absolute)
  } catch {
    // 无法判断时按「会覆盖」处理：宁可多一次审查，也不放过静默覆盖。
    return true
  }
}

/** 在文本里找第一条内置危险模式；返回 { index, entry } 或 undefined。 */
