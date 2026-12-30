/**
 * src/integrations/git-update.ts —— 「GitHub 固定 commit 的 git 安装」更新查询（旧 lib/git-update.js，v0.9.21）
 *
 * 背景：DSH 的官方更新通道（pluginManager.updateBundle）允许 git 副本按版本更新，
 * 但要求调用方传入一个固定到完整 commit 的 git spec（options.spec），且该 spec 的
 * 仓库必须与已安装副本一致（同一仓库目录）。DSH 自身不查询 GitHub 上是否有新提交：
 * registry 副本走 listVersions，git 副本由调用方给出目标 spec。
 *
 * 本模块负责把 profile 里记录的安装 source（如 `github:owner/repo#<40位commit>`）
 * 解析成仓库地址，用本机 git（沿用用户既有凭证配置，不读、不保存任何 token）查询：
 *   1. 远端 tags（`refs/tags/vX.Y.Z`，annotated tag 取 peeled commit）；
 *   2. 默认分支 HEAD 的 package.json 版本（仅当 HEAD 与已安装 commit 不同、
 *      且未被更高 tag 覆盖时，才做一次浅取，避免每次检查都多花几秒）。
 *
 * 所有外部命令通过可注入的 `run(args, options)` 执行，测试可完全离线。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const execFileAsync = promisify(execFile)

/** 完整 commit（40 位十六进制）。DSH pinnedGitOrigin 的同一判据。 */
const FULL_COMMIT = /^[0-9a-f]{40}$/iu

/** pnpm 支持的托管平台简写 → 主机名。 */
const GIT_SHORTHAND_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
  gist: 'gist.github.com',
})

/** semver（含可选 v 前缀与 prerelease/build 后缀）。 */
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u

/** git 执行器签名（测试注入用）。 */
export type GitRun = (args: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<{ stdout: string; stderr?: string }>

/** 更新查询的结构化错误码。 */
export type GitUpdateErrorCode = 'unsupported-source' | 'repo-unreachable' | 'timeout' | 'fetch-failed' | 'unsupported-version'

/**
 * Git 更新查询的结构化错误。
 * @param code 稳定的错误码（unsupported-source / repo-unreachable / timeout / fetch-failed / unsupported-version）
 * @param message 面向用户的中文说明
 */
export class GitUpdateError extends Error {
  code: GitUpdateErrorCode
  constructor(code: GitUpdateErrorCode, message: string) {
    super(message)
    this.name = 'GitUpdateError'
    this.code = code
  }
}

/**
 * 默认的 git 命令执行器：关闭交互式提示（不阻塞桌面端），超时终止，返回 stdout。
 * @param args git 参数（不含 `git` 本身）
 */
export async function defaultGitRun(args: string[], { cwd, timeoutMs = 15_000 }: { cwd?: string; timeoutMs?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return { stdout, stderr }
  } catch (error: any) {
    if (error?.killed === true || error?.code === 'ETIMEDOUT' || /timed out/iu.test(String(error?.message ?? ''))) {
      throw new GitUpdateError('timeout', 'git 命令超时（网络或认证无响应）')
    }
    if (error?.code === 'ENOENT') {
      throw new GitUpdateError('repo-unreachable', '本机找不到 git 命令，无法检查 git 安装的更新')
    }
    const stderr = String(error?.stderr ?? '').trim()
    const detail = stderr !== '' ? stderr.split(/\r?\n/u).slice(-2).join(' ') : String(error?.message ?? error)
    throw new GitUpdateError('repo-unreachable', `git 命令失败：${detail}`)
  }
}

interface GitBase {
  repo: string
  host: string
  path: string
  urls: string[]
}

/**
 * 把 source 的 base 部分（`#` 之前）分析成 git 仓库形式。
 */
function analyzeGitBase(base: string): GitBase | null {
  const shorthand = /^(github|gitlab|bitbucket|gist):(.+)$/iu.exec(base)
  if (shorthand !== null) {
    const host = GIT_SHORTHAND_HOSTS[shorthand[1].toLowerCase()]
    const repoPath = shorthand[2].replace(/^\/+|\/+$/gu, '').replace(/\.git$/iu, '')
    if (repoPath === '' || !repoPath.includes('/')) return null
    return {
      repo: `${host}/${repoPath}`,
      host,
      path: repoPath,
      urls: [`https://${host}/${repoPath}.git`, `git@${host}:${repoPath}.git`],
    }
  }
  const scp = /^git@([^:]+):(.+)$/u.exec(base)
  if (scp !== null) {
    const host = scp[1].toLowerCase()
    const repoPath = scp[2].replace(/^\/+|\/+$/gu, '')
    if (repoPath === '') return null
    return {
      repo: `${host}/${repoPath.replace(/\.git$/iu, '')}`,
      host,
      path: repoPath,
      urls: [`git@${host}:${repoPath}`, `https://${host}/${repoPath.replace(/\.git$/iu, '')}.git`],
    }
  }
  const urlMatch = /^(?:git\+)?(https?|ssh|git):\/\/(.+)$/iu.exec(base)
  if (urlMatch !== null) {
    const scheme = urlMatch[1].toLowerCase()
    const rawUrl = base.replace(/^git\+/iu, '')
    if (/\.(?:tgz|tar\.gz)(?:#.*)?$/iu.test(rawUrl)) return null
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      return null
    }
    const repoPath = url.pathname.replace(/^\/+|\/+$/gu, '')
    if (repoPath === '' || !repoPath.includes('/')) return null
    const cleanPath = repoPath.replace(/\.git$/iu, '')
    const https = `https://${url.hostname}/${cleanPath}.git`
    const ssh = scheme === 'ssh' || scheme === 'git'
      ? rawUrl
      : `git+ssh://git@${url.hostname}/${cleanPath}.git`
    return {
      repo: `${url.hostname.toLowerCase()}/${cleanPath}`,
      host: url.hostname.toLowerCase(),
      path: cleanPath,
      urls: scheme === 'https' || scheme === 'http' ? [rawUrl, ssh] : [rawUrl, https],
    }
  }
  return null
}

export interface PinnedGitSource {
  source: string
  base: string
  commit: string
  dir: string
  pathSuffix: string
  repo: string
  urls: string[]
}

/**
 * 解析一个固定到完整 commit 的 git 安装 source。
 *
 * 只接受 `#<40位commit>` 或 `#<40位commit>&path:<子目录>` 这两种 fragment 形式（与
 * DSH `pinnedGitOrigin` 的判据一致）；不接受分支/tag 等其他 fragment。返回的 `base`
 * 保持原始写法，便于生成与已安装副本 origin 一致的新 spec。
 * @param source profile 记录的 source
 */
export function parsePinnedGitSource(source: unknown): PinnedGitSource | null {
  if (typeof source !== 'string') return null
  const trimmed = source.trim()
  const hash = trimmed.indexOf('#')
  if (hash <= 0) return null
  const base = trimmed.slice(0, hash)
  const fragment = trimmed.slice(hash + 1)
  const parts = fragment.split('&')
  const paths = parts.filter((part) => part.startsWith('path:'))
  const others = parts.filter((part) => !part.startsWith('path:'))
  if (paths.length > 1 || others.length !== 1 || !FULL_COMMIT.test(others[0])) return null
  const analyzed = analyzeGitBase(base)
  if (analyzed === null) return null
  const dir = (paths[0]?.slice(5) ?? '').replace(/^\/+|\/+$/gu, '')
  return {
    source: trimmed,
    base,
    commit: others[0].toLowerCase(),
    dir,
    pathSuffix: dir === '' ? '' : `&path:${dir}`,
    repo: analyzed.repo,
    urls: analyzed.urls,
  }
}

/**
 * 生成固定到指定 commit 的新 spec（保留原 base 写法与 path 子目录）。
 * @param commit 完整 commit
 */
export function withPinnedCommit(parsed: PinnedGitSource | null, commit: unknown): string {
  if (parsed === null || !FULL_COMMIT.test(String(commit))) throw new Error('invalid git commit')
  return `${parsed.base}#${String(commit).toLowerCase()}${parsed.pathSuffix}`
}

export interface SemVersion {
  major: number
  minor: number
  patch: number
  pre: string[]
}

/**
 * 解析版本号；不合法返回 null。
 */
export function parseVersion(value: unknown): SemVersion | null {
  if (typeof value !== 'string') return null
  const match = VERSION_RE.exec(value.trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/**
 * semver 优先级比较（build 元数据忽略）。
 * @returns a > b 为 1，a < b 为 -1，相等为 0
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (pa === null || pb === null) throw new Error(`invalid version: ${String(pa === null ? a : b)}`)
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1
  }
  if (pa.pre.length === 0 || pb.pre.length === 0) {
    if (pa.pre.length === pb.pre.length) return 0
    return pa.pre.length === 0 ? 1 : -1
  }
  const length = Math.max(pa.pre.length, pb.pre.length)
  for (let index = 0; index < length; index += 1) {
    const x = pa.pre[index]
    const y = pb.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/u.test(x)
    const ny = /^\d+$/u.test(y)
    if (nx && ny) {
      const dx = Number(x)
      const dy = Number(y)
      if (dx !== dy) return dx > dy ? 1 : -1
    } else if (nx !== ny) {
      return nx ? -1 : 1
    } else if (x !== y) {
      return x > y ? 1 : -1
    }
  }
  return 0
}

interface TagEntry {
  direct: string | null
  peeled: string | null
}

/**
 * 解析 `git ls-remote` 输出：HEAD 与所有 tags（annotated tag 的记录 peeled commit）。
 */
function parseLsRemote(stdout: string): { head: string | null; tags: Map<string, TagEntry> } {
  const tags = new Map<string, TagEntry>()
  let head: string | null = null
  for (const line of String(stdout).split(/\r?\n/u)) {
    const [sha, ref] = line.trim().split(/\s+/u)
    if (!FULL_COMMIT.test(String(sha)) || !ref) continue
    if (ref === 'HEAD') {
      head = sha.toLowerCase()
      continue
    }
    const match = /^refs\/tags\/(.+?)(\^\{\})?$/u.exec(ref)
    if (match === null) continue
    const name = match[1]
    const entry = tags.get(name) ?? { direct: null, peeled: null }
    if (match[2] !== undefined) entry.peeled = sha.toLowerCase()
    else entry.direct = sha.toLowerCase()
    tags.set(name, entry)
  }
  return { head, tags }
}

/**
 * 浅取默认分支 HEAD 的 package.json 版本（只在必要时调用，避免每次检查都多花几秒）。
 * @param repository 成功连通的仓库地址
 * @param dir 仓库内子目录（path: 参数，空串表示根）
 */
async function readHeadPackageVersion(
  repository: string,
  dir: string,
  run: GitRun,
  timeoutMs: number,
): Promise<{ commit: string; version: string }> {
  const workdir = await mkdtemp(path.join(tmpdir(), 'wjm-git-update-'))
  try {
    await run(['init', '-q'], { cwd: workdir, timeoutMs: 10_000 })
    await run(['remote', 'add', 'origin', repository], { cwd: workdir, timeoutMs: 10_000 })
    try {
      await run(['fetch', '-q', '--depth', '1', 'origin', 'HEAD'], { cwd: workdir, timeoutMs })
    } catch (error: any) {
      throw new GitUpdateError('fetch-failed', `无法读取远端默认分支：${String(error?.message ?? error)}`)
    }
    const rev = await run(['rev-parse', 'FETCH_HEAD'], { cwd: workdir, timeoutMs: 10_000 })
    const commit = String(rev.stdout ?? '').trim().split(/\s+/u)[0].toLowerCase()
    const file = dir === '' ? 'FETCH_HEAD:package.json' : `FETCH_HEAD:${dir}/package.json`
    let raw: string
    try {
      const shown = await run(['show', file], { cwd: workdir, timeoutMs: 10_000 })
      raw = String(shown.stdout ?? '')
    } catch (error: any) {
      throw new GitUpdateError('fetch-failed', `远端默认分支没有可读的 package.json（${dir === '' ? '仓库根' : dir}）：${String(error?.message ?? error)}`)
    }
    let pkg: any
    try {
      pkg = JSON.parse(raw)
    } catch {
      throw new GitUpdateError('fetch-failed', '远端 package.json 不是合法 JSON')
    }
    const version = typeof pkg?.version === 'string' ? pkg.version.trim() : ''
    if (parseVersion(version) === null) throw new GitUpdateError('fetch-failed', '远端 package.json 没有合法 version 字段')
    return { commit, version }
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => {})
  }
}

export interface GitUpdateResult {
  latest: string
  latestCommit: string
  available: boolean
  spec: string | null
  source: string
  repo: string
  installedVersion: string
  installedCommit: string
}

/**
 * 查询固定 commit 的 git 安装是否有新版本。
 *
 * 规则：远端 tag（vX.Y.Z / X.Y.Z）与默认分支 HEAD 的 package.json 版本都参与比较；
 * 已安装 commit 就是 HEAD 时不额外浅取；只有 HEAD 与已安装 commit 不同且未被更高 tag
 * 指向同一 commit 时，才读取 HEAD 的 package.json。版本必须严格大于已安装版本才算可更新
 * （与 DSH `updateBundle` 的 semver.gt 约束一致）。
 */
export async function checkGitUpdate({
  source,
  installedVersion,
  run = defaultGitRun,
  timeoutMs = 15_000,
  fetchTimeoutMs = 30_000,
}: {
  source: string
  installedVersion: string
  run?: GitRun
  timeoutMs?: number
  fetchTimeoutMs?: number
}): Promise<GitUpdateResult> {
  const parsed = parsePinnedGitSource(source)
  if (parsed === null) {
    throw new GitUpdateError('unsupported-source', '已安装副本的 git source 不是固定到完整 commit 的格式，无法自动检查更新')
  }
  const installed = parseVersion(installedVersion) === null ? null : installedVersion
  if (installed === null) {
    throw new GitUpdateError('unsupported-version', `已安装版本 ${String(installedVersion)} 不是合法 semver，无法检查更新`)
  }

  let refs: { head: string | null; tags: Map<string, TagEntry> } | null = null
  let repository = ''
  let lastError: any = null
  for (const url of parsed.urls) {
    try {
      const listed = await run(['-c', 'core.askPass=', 'ls-remote', '--', url, 'HEAD', 'refs/tags/*'], { timeoutMs })
      refs = parseLsRemote(listed.stdout)
      repository = url
      break
    } catch (error) {
      lastError = error
    }
  }
  if (refs === null) {
    const message = lastError?.message !== undefined && lastError?.message !== ''
      ? lastError.message
      : '无法连接远端仓库'
    throw new GitUpdateError('repo-unreachable', `无法查询远端 git 仓库：${message}`)
  }

  let best: { version: string; commit: string } | null = null
  for (const [name, entry] of refs.tags) {
    const version = parseVersion(name) === null ? null : name.replace(/^v/u, '')
    if (version === null) continue
    const commit = entry.peeled ?? entry.direct
    if (commit === null) continue
    if (compareVersions(version, installed) <= 0) continue
    if (best === null || compareVersions(version, best.version) > 0) best = { version, commit }
  }
  const tagBest = best

  const head = refs.head
  if (head !== null && head !== parsed.commit && (best === null || best.commit !== head)) {
    try {
      const headPkg = await readHeadPackageVersion(repository, parsed.dir, run, fetchTimeoutMs)
      // 浅取得到的 HEAD 可能与 ls-remote 瞬间的 HEAD 不同步：以 fetch 到的 commit 为准。
      const commit = headPkg.commit !== '' ? headPkg.commit : head
      if (parseVersion(headPkg.version) !== null && compareVersions(headPkg.version, installed) > 0) {
        if (best === null || compareVersions(headPkg.version, best.version) > 0) {
          best = { version: headPkg.version, commit }
        }
      }
    } catch (error: any) {
      // 已有更高 tag 时，HEAD 读取失败不影响更新判定；否则明确报错，避免误报「已是最新」。
      if (tagBest === null) {
        if (error instanceof GitUpdateError) throw error
        throw new GitUpdateError('fetch-failed', `无法读取远端默认分支版本：${String(error?.message ?? error)}`)
      }
    }
  }

  if (best === null) {
    return {
      latest: installed,
      latestCommit: parsed.commit,
      available: false,
      spec: null,
      source: parsed.source,
      repo: parsed.repo,
      installedVersion: installed,
      installedCommit: parsed.commit,
    }
  }
  return {
    latest: best.version,
    latestCommit: best.commit,
    available: compareVersions(best.version, installed) > 0,
    spec: withPinnedCommit(parsed, best.commit),
    source: parsed.source,
    repo: parsed.repo,
    installedVersion: installed,
    installedCommit: parsed.commit,
  }
}
