/**
 * src/ast/readonly.ts —— 只读判定与破坏性形态（AST 层的 allow 依据）
 *
 * isReadonlyBash / isReadonlyPowerShell 是 allow 的唯一入口：两者都要求结构层「干净」（无写文件、
 * 无 heredoc、无动态片段、无语法错误）之后再看命令名与标志位。逐字符迁移旧判定，含 git/find/sed/docker/
 * kubectl/package manager 的特例与 writesViaArgs 的「名字只读、参数会写」补拦。
 */

import { commandNames } from './structure.js'
import { READONLY_BASH, READONLY_BASH_GIT, READONLY_PS, baseName, dockerReadonly, isRootLike, kubectlReadonly, packageReadonly, parseFlags } from './rules/predicates.js'

export const CALLEE_PROC = /(?:^|\.)(exec|execSync|spawn|spawnSync|execFile|execFileSync)$/
export const CALLEE_FILE = /(?:^|\.)(rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|rimraf|remove)$/

export const PY_WRITE_RE = /^(['"])(?:[rb]*[wax][rb]*(?:\+)?|r\+)\1$/

// 字符串式 shell 里的「破坏性」判定：只有删根/抹盘/管道执行才算，删普通目录不算
export function destructiveShell(text) {
  const s = String(text ?? '')
  const rm = s.match(/\brm\s+(-\S+\s+)*([^\s;&|"']+)/)
  if (rm && isRootLike(rm[2])) return true
  return /curl[^\n]*\|\s*(?:ba|z)?sh\b|\bmkfs(?:\.\w+)?\s|dd\s+[^\n]*of=\/dev\/|:\(\)\s*\{\s*:\|:&\s*\};:/i.test(s)
}

/** diff/log/show 的副作用选项：`--output` 写盘、`--ext-diff` 调外部 diff 程序、`-O/--open-files-in-pager` 调分页器（t8）。 */
export const GIT_SIDE_EFFECT_SUBS = new Set(['diff', 'log', 'show'])
export const GIT_SIDE_EFFECT_LONG = new Set(['output', 'ext-diff', 'open-files-in-pager'])

export function gitHasSideEffectOption(sub, short, long) {
  if (!GIT_SIDE_EFFECT_SUBS.has(sub)) return false
  if (short.has('O')) return true
  for (const option of GIT_SIDE_EFFECT_LONG) if (long.has(option)) return true
  return false
}

export function gitReadonly(args) {
  const { short, long, positional } = parseFlags(args)
  const sub = positional[0]?.toLowerCase()
  if (!sub) return false
  // diff/log/show 默认只读，但这些选项会写盘/执行外部程序：不给 readonly（review 送 AI，不新增 deny）。
  if (gitHasSideEffectOption(sub, short, long)) return false
  if (READONLY_BASH_GIT.has(sub)) return true
  if (sub === 'branch') {
    const destructive = ['d', 'D', 'm', 'M', 'f', 'C'].some((f) => short.has(f)) || long.has('delete') || long.has('force') || long.has('move')
    return !destructive
  }
  if (sub === 'tag') {
    const destructive = short.has('d') || short.has('a') || short.has('f') || short.has('m') || long.has('delete')
    return !destructive
  }
  if (sub === 'stash') {
    const op = positional[1]?.toLowerCase()
    // 裸 `git stash` 等于 `git stash push`（会改工作区），只有显式 list/show/diff 才算只读。
    return op !== undefined && ['list', 'show', 'diff'].includes(op)
  }
  if (sub === 'remote') {
    const op = positional[1]?.toLowerCase()
    return op === undefined || ['show', 'get-url'].includes(op) || short.has('v')
  }
  return false
}

export function findReadonly(args) {
  // GNU find 的长选项也用单横线（-delete / -exec …），不能按短标志字符拆
  const action = (args ?? []).some((arg) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b/.test(String(arg)))
  const hasPath = (args ?? []).some((arg) => !String(arg).startsWith('-'))
  return !action && hasPath
}

/**
 * 参数级写判定：这些命令在 READONLY_BASH 里，但特定参数会写文件/改状态。
 * 只看「参数实际会做什么」，不靠命令名定性（P0-3/P0-4）。
 * @param {string} name
 * @param {unknown[]} args
 * @returns {boolean}
 */
export function writesViaArgs(name, args) {
  const { short, long, positional } = parseFlags(args)
  if (name === 'sort' || name === 'tree') {
    // -o / -oFILE / --output=FILE / --output-dir：输出写盘
    return short.has('o') || long.has('output') || long.has('output-file') || long.has('output-dir') || long.has('compress-program')
  }
  if (name === 'date') return short.has('s') || long.has('set')
  // uniq 的第二个位置参数就是输出文件（uniq in.txt out.txt）
  if (name === 'uniq') return positional.length > 1
  if (name === 'sed') {
    if (short.has('i') || long.has('in-place')) return true
    const script = String(positional[0] ?? '').replace(/^['"]|['"]$/gu, '')
    // sed 的 w/W（写文件）与 e（执行命令）是一级命令，可能藏在任意脚本位置
    return /(?:^|[;{}\n]|\/)[ \t]*[wW][ \t]+\S/u.test(script) || /(?:^|[;{}\n]|\/)[ \t]*e(?:[ \t]|$)/u.test(script)
  }
  return false
}

export function isReadonlyBash(info, workspaceRoot) {
  const names = commandNames(info)
  if (names.length === 0) return false
  for (const command of info.commands) {
    const name = baseName(command.name)
    if (name === 'git') {
      if (!gitReadonly(command.args)) return false
      continue
    }
    if (name === 'find') {
      if (!findReadonly(command.args)) return false
      continue
    }
    if (name === 'sed') {
      // -i / in-place / 脚本里的 w、W、e 命令都会写盘或执行命令，交给 writesViaArgs 统一判定
      if (writesViaArgs(name, command.args)) return false
      continue
    }
    // 只读的容器/集群查询（docker ps / kubectl get pods / describe / logs）是用户高频命令，必须直通。
    if (name === 'docker') {
      if (!dockerReadonly(command.args)) return false
      continue
    }
    if (name === 'kubectl') {
      if (!kubectlReadonly(command.args)) return false
      continue
    }
    // 版本号 / 看依赖树这类纯查询（node -v、npm ls）必须直通。
    if (name === 'node') {
      const f = parseFlags(command.args)
      if (f.short.has('v') || f.long.has('version')) continue
      return false
    }
    if (/^(npm|pnpm|yarn|bun)$/u.test(name)) {
      if (!packageReadonly(command.args)) return false
      continue
    }
    if (name === 'test') continue
    if (writesViaArgs(name, command.args)) return false
    if (!READONLY_BASH.has(name)) return false
  }
  return true
}

export function isReadonlyPowerShell(info) {
  const names = commandNames(info)
  if (names.length === 0) return false
  for (const name of names) {
    if (!READONLY_PS.has(String(name).toLowerCase())) return false
  }
  return true
}
