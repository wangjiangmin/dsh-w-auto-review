/**
 * src/state/store.ts —— stateFile 的读写（迁移自旧 lib/store.js；契约 CONTRACT.md §3，方案 §17-A3）。
 *
 * 写入是固定流水线，任何一步失败都要回滚：
 *   备份旧文件 `<file>.bak.<yyyyMMdd-HHmmss>` → 写 `<file>.tmp` → fsync + close
 *   → rename 原子替换 → 回读校验（字节数一致 + 首字符 `{`）→ 失败则用备份还原并抛错。
 *
 * 只碰传入的那一个文件（外加它的 .tmp / .bak.*）；不建目录、不写 ~/.dsh 下其它路径。
 * 无顶层副作用：路径展开与磁盘操作都发生在函数内。
 *
 * 兼容约束：文件形状与旧版完全一致（`JSON.stringify(data, null, 2)` + 尾换行、UTF-8 无 BOM），
 * 因此旧插件写下的 stateFile 可被新项目直接读取，反之亦然。
 * `resolveFile` 用 `path.resolve` 而非 `shared/paths.expandHome`（后者是 `path.join`，
 * 对相对路径的口径不同）——这是旧行为，保持不动。
 */

import { copyFile, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** saveSaved 的可选参数。 */
export interface SaveOptions {
  /** 自定义回读校验（默认比对字节数 + 首字符）；测试用它稳定触发回滚分支。 */
  verify?: (target: string, expected: string) => boolean | Promise<boolean>
}

/**
 * 展开 `~` 并解析为绝对路径（相对路径按进程 cwd 解析）。
 * @throws TypeError 非空字符串以外的入参
 */
function resolveFile(file: string): string {
  if (typeof file !== 'string' || file.trim().length === 0) {
    throw new TypeError('store: 文件路径必须是非空字符串')
  }
  const raw = file.trim()
  const home = os.homedir()
  if (raw === '~') return path.resolve(home)
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.resolve(home, raw.slice(2))
  return path.resolve(raw)
}

/** 本地时间戳 `yyyyMMdd-HHmmss`（备份文件名用）。 */
function timestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

/** 删除文件；文件本来就不在也算成功。 */
async function removeQuiet(file: string): Promise<void> {
  try {
    await unlink(file)
  } catch {
    // 已经不存在 / 是目录：回滚阶段不再叠加噪音
  }
}

/** 备份名在同一秒重复时追加 `-2`、`-3`…，避免覆盖更早的备份。 */
async function uniqueBackupName(desired: string): Promise<string> {
  if (!(await exists(desired))) return desired
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${desired}-${i}`
    if (!(await exists(candidate))) return candidate
  }
  throw new Error(`store: 无法为 ${desired} 找到空闲的备份文件名`)
}

/** 默认回读校验：去掉 BOM 后字节数一致且首字符是 `{`（A3 要求「回读校验字节数与前缀」）。 */
async function defaultVerify(target: string, expected: string): Promise<boolean> {
  const raw = await readFile(target, 'utf8')
  const body = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  if (body.length === 0 || body[0] !== '{') return false
  return Buffer.byteLength(body, 'utf8') === Buffer.byteLength(expected, 'utf8')
}

/**
 * 读持久化文件。不存在、不可读、坏 JSON、非对象 → 一律 null（调用方回落 config.enabled）。
 */
export async function loadSaved(file: string): Promise<Record<string, any> | null> {
  let target: string
  try {
    target = resolveFile(file)
  } catch {
    return null
  }
  try {
    const raw = await readFile(target, 'utf8')
    const body = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const parsed = JSON.parse(body)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * 安全写持久化文件：备份 → 临时文件 + fsync → rename → 回读校验；失败回滚并抛错。
 * @param data 只允许普通对象（会被 `JSON.stringify(data, null, 2)` 加尾换行）
 */
export async function saveSaved(file: string, data: Record<string, any>, options: SaveOptions = {}): Promise<void> {
  const target = resolveFile(file)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError('store: saveSaved 的数据必须是普通对象')
  }
  const text = `${JSON.stringify(data, null, 2)}\n`
  const tmp = `${target}.tmp`
  const backup = await uniqueBackupName(`${target}.bak.${timestamp(new Date())}`)

  /** 是否真的产生了备份（旧文件存在才备份）。 */
  let backupCreated = false
  /** rename 是否已执行（决定回滚时要不要动 target）。 */
  let replaced = false

  try {
    // 1) 备份旧文件；旧文件不存在则跳过（首写场景）
    if (await exists(target)) {
      await copyFile(target, backup)
      backupCreated = true
    }

    // 2) 写临时文件：父目录不存在会在 open 处直接失败（不做 mkdir）
    const handle = await open(tmp, 'w')
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } finally {
      await handle.close().catch(() => {})
    }

    // 3) 原子替换（Windows 上 rename 走 ReplaceExisting）
    await rename(tmp, target)
    replaced = true

    // 4) 回读校验
    const verify = typeof options.verify === 'function' ? options.verify : defaultVerify
    const ok = await verify(target, text)
    if (!ok) throw new Error(`store: 回读校验失败，已回滚 ${target}`)
  } catch (error) {
    const rollbackError = await rollback(target, backup, backupCreated, replaced)
    await removeQuiet(tmp)
    if (rollbackError !== null) {
      throw new Error(
        `store: 写入 ${target} 失败（${messageOf(error)}），且回滚也失败（${messageOf(rollbackError)}）`,
        { cause: error },
      )
    }
    throw error instanceof Error ? error : new Error(messageOf(error))
  }
}

/**
 * 回滚：有备份就还原备份内容；没有备份但已经覆盖写过，则删掉新文件（首写失败不留半成品）。
 * @returns 回滚自身的错误，null 表示回滚成功
 */
async function rollback(target: string, backup: string, backupCreated: boolean, replaced: boolean): Promise<Error | null> {
  if (backupCreated) {
    try {
      await copyFile(backup, target)
      return null
    } catch (error) {
      return error instanceof Error ? error : new Error(messageOf(error))
    }
  }
  if (replaced) await removeQuiet(target)
  return null
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
