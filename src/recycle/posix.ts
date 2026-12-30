/**
 * src/recycle/posix.ts —— POSIX 侧「移入回收站」（旧 lib/recycle.js 的 FreeDesktop/macOS
 * 分支逐字符迁移）：Node 直接实现 FreeDesktop 回收站规范（XDG_DATA_HOME/Trash 或同挂载点
 * `.Trash-<uid>`），写入 `.trashinfo` 后 rename；macOS 移动到 `~/.Trash`（异挂载点走
 * `<挂载根>/.Trashes/<uid>`）。不依赖外部 trash-cli/gio；无法移入时报 refused，绝不回退 rm。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { normalizeLimits, type RecycleOutcome } from './limits.js'

/** 目标体积/条目测量结果。 */
interface MeasureResult {
  bytes: number
  files: number
  tooBig: boolean
}

function encodeTrashPath(value: string): string {
  return value.split('/').map((segment, index) => (index === 0 && segment === '' ? '' : encodeURIComponent(segment))).join('/')
}

/** FreeDesktop `.trashinfo` 内容（本地时间戳、路径按 URL 百分号编码）。 */
export function trashInfoContent(target: string, now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  return `[Trash Info]\nPath=${encodeTrashPath(target)}\nDeletionDate=${stamp}\n`
}

async function measureTargetPosix(target: string, maxBytes: number, maxEntries: number): Promise<MeasureResult> {
  const stat = await fsp.lstat(target)
  if (stat.isSymbolicLink()) return { bytes: 0, files: 1, tooBig: false }
  if (!stat.isDirectory()) return { bytes: stat.size, files: 1, tooBig: stat.size > maxBytes || 1 > maxEntries }
  let bytes = 0
  let files = 0
  const stack = [target]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      let info
      try {
        info = await fsp.lstat(full)
      } catch {
        continue
      }
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) {
        stack.push(full)
      } else {
        files += 1
        bytes += info.size
        if (files > maxEntries || bytes > maxBytes) return { bytes, files, tooBig: true }
      }
    }
  }
  return { bytes, files, tooBig: false }
}

/** 目标所在挂载点的根（向上找 dev 变化的第一层）。 */
async function findMountRoot(target: string): Promise<string> {
  let dir = path.dirname(target)
  const startStat = await fsp.stat(dir)
  for (;;) {
    const parent = path.dirname(dir)
    if (parent === dir) return dir
    let parentStat
    try {
      parentStat = await fsp.stat(parent)
    } catch {
      return dir
    }
    if (parentStat.dev !== startStat.dev) return dir
    dir = parent
  }
}

/** 选择回收站目录：同挂载点用家目录回收站，跨挂载点用卷根 per-volume 回收站。 */
async function chooseTrashDir(target: string, platform: string, env: NodeJS.ProcessEnv): Promise<{ dir: string; kind: 'mac' | 'xdg' }> {
  const home = env.HOME || env.USERPROFILE || os.homedir()
  if (platform === 'darwin') {
    const homeTrash = path.join(home, '.Trash')
    await fsp.mkdir(homeTrash, { recursive: true, mode: 0o700 })
    const targetStat = await fsp.stat(target)
    const homeStat = await fsp.stat(homeTrash)
    if (targetStat.dev === homeStat.dev) return { dir: homeTrash, kind: 'mac' }
    const mountRoot = await findMountRoot(target)
    const perVolume = path.join(mountRoot, '.Trashes', String(typeof process.getuid === 'function' ? process.getuid() : 0))
    await fsp.mkdir(perVolume, { recursive: true, mode: 0o700 })
    return { dir: perVolume, kind: 'mac' }
  }
  const dataHome = env.XDG_DATA_HOME || path.join(home, '.local', 'share')
  const homeTrash = path.join(dataHome, 'Trash')
  await fsp.mkdir(homeTrash, { recursive: true, mode: 0o700 })
  const targetStat = await fsp.stat(target)
  const homeStat = await fsp.stat(homeTrash)
  if (targetStat.dev === homeStat.dev) return { dir: homeTrash, kind: 'xdg' }
  const mountRoot = await findMountRoot(target)
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const perVolume = path.join(mountRoot, `.Trash-${uid}`)
  await fsp.mkdir(perVolume, { recursive: true, mode: 0o700 })
  return { dir: perVolume, kind: 'xdg' }
}

/** 根目录与家目录本身一律拒绝。 */
function isProtectedTarget(target: string): boolean {
  const resolved = path.resolve(target)
  if (resolved === path.parse(resolved).root) return true
  try {
    if (resolved === path.resolve(os.homedir())) return true
  } catch {
    // ignore
  }
  return false
}

/**
 * 在 POSIX 上按 FreeDesktop 回收站规范移动目标（macOS 移动到 ~/.Trash）。
 * 导出供测试直接验证（不依赖外部 trash-cli/gio）。
 */
export async function recyclePosix({ paths, maxBytes, maxEntries, platform = 'linux', env = process.env }: {
  paths: string[]
  maxBytes?: number
  maxEntries?: number
  platform?: string
  env?: NodeJS.ProcessEnv
}): Promise<RecycleOutcome> {
  const result: RecycleOutcome = { moved: [], refused: [], notes: [] }
  const limits = normalizeLimits({ maxBytes, maxEntries })
  for (const raw of paths) {
    const target = path.resolve(String(raw))
    try {
      if (isProtectedTarget(target)) {
        result.refused.push({ path: target, reason: '拒绝删除根目录或家目录本身' })
        continue
      }
      let stat
      try {
        stat = await fsp.lstat(target)
      } catch {
        result.refused.push({ path: target, reason: '目标不存在' })
        continue
      }
      const measure = await measureTargetPosix(target, limits.maxBytes, limits.maxEntries)
      if (measure.tooBig) {
        result.refused.push({
          path: target,
          reason: `超出上限（${measure.files} 个文件 / ${measure.bytes} 字节；上限 ${limits.maxEntries} 个 / ${limits.maxBytes} 字节）`,
        })
        continue
      }
      const trash = await chooseTrashDir(target, platform, env)
      const baseName = path.basename(target) || 'deleted'
      let chosen: { name: string; dest: string; infoPath: string | null } | null = null
      for (let attempt = 0; attempt < 10000; attempt += 1) {
        const name = attempt === 0 ? baseName : `${baseName}.${attempt}`
        if (trash.kind === 'mac') {
          const dest = path.join(trash.dir, name)
          if (fs.existsSync(dest)) continue
          chosen = { name, dest, infoPath: null }
          break
        }
        const filesDir = path.join(trash.dir, 'files')
        const infoDir = path.join(trash.dir, 'info')
        await fsp.mkdir(filesDir, { recursive: true, mode: 0o700 })
        await fsp.mkdir(infoDir, { recursive: true, mode: 0o700 })
        const dest = path.join(filesDir, name)
        const infoPath = path.join(infoDir, `${name}.trashinfo`)
        if (fs.existsSync(dest) || fs.existsSync(infoPath)) continue
        chosen = { name, dest, infoPath }
        break
      }
      if (chosen === null) {
        result.refused.push({ path: target, reason: '回收站中同名条目过多，无法分配唯一名称' })
        continue
      }
      if (chosen.infoPath !== null) {
        try {
          await fsp.writeFile(chosen.infoPath, trashInfoContent(target), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        } catch {
          result.refused.push({ path: target, reason: '无法写入回收站索引文件（可能同名冲突或权限不足）' })
          continue
        }
      }
      try {
        await fsp.rename(target, chosen.dest)
      } catch (error: any) {
        if (chosen.infoPath !== null) await fsp.rm(chosen.infoPath, { force: true }).catch(() => {})
        const code = error !== null && typeof error === 'object' ? error.code : undefined
        result.refused.push({
          path: target,
          reason: code === 'EXDEV' ? '目标与回收站不在同一文件系统，无法安全移入回收站' : '移入回收站失败（权限不足或目标被占用）',
        })
        continue
      }
      result.moved.push(target)
      if (stat.isSymbolicLink()) result.notes.push(`符号链接本身已移入回收站：${target}`)
    } catch (error) {
      result.refused.push({ path: target, reason: `回收站删除失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }
  return result
}
