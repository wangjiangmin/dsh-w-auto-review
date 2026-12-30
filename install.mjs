#!/usr/bin/env node
// 安装 dsh-w-auto-review 到 profile（默认 desktop）：
//   备份 → package.json 加依赖 → 登记进 dsh.profile.bundles → 清理旧插件痕迹 → pnpm install
// 关键：DSH 的第三方插件是「bundle」机制，插件包自带 dsh.bundle.patch 指向自己的
// cordis.patch.yml（里面用 `- insert:` 插入行），并在 profile 的 dsh.profile.bundles 登记。
// 只在 profile 的 cordis.patch.yml 里写一条顶层 `- id: xxx` 是「按 id 覆盖已有条目」的
// 语法，目标条目不存在时会被静默忽略 —— 这是旧版首装失败的根因。
//
// v1.0.0 新增（RISK-005）：旧包 dsh-wjm-auto-review 的 bundle 行 id 是 wjm-auto-review，
// 与本项目 w-auto-review 是**两条不同的行**，两者同时启用会双跑审查（每个工具调用送两次审）。
// 因此本脚本会移除 profile 里旧包的依赖、bundle 登记与 `- id: wjm-auto-review` 覆盖块，
// 并顺带清掉更早年 `- id: auto-review` 的失效残留。默认 dry-run，只打印计划；加 --apply 执行。
// 用法：node install.mjs [--apply] [--profile <dir>] [--backup-dir <dir>] [--skip-install]
//   --backup-dir   备份落到指定目录（默认 ~/.dsh/backups；受限沙箱里 ~/.dsh 不可写时用）
//   --skip-install 跳过 pnpm install（沙箱禁止 node 派生子进程；改由外壳 shell 补跑）

import { access, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

const APPLY = process.argv.includes('--apply')
const SKIP_INSTALL = process.argv.includes('--skip-install')
const PROFILE_ARG = (() => {
  const i = process.argv.indexOf('--profile')
  return i >= 0 ? process.argv[i + 1] : undefined
})()

const WORKSPACE = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const PROFILE = PROFILE_ARG ?? join(homedir(), '.dsh', 'profiles', 'desktop')
const PLUGIN_NAME = 'dsh-w-auto-review'
const PLUGIN_SPEC = `link:${WORKSPACE.replaceAll('\\', '/')}`
// 新 bundle 放在 dev 预设之前，保持 profile 原有的「官方 → 第三方 → 本地」顺序
const BUNDLE_ANCHOR = '@local/dsh-dev-preset'
/** 需要彻底移除的旧包（依赖 + bundle 登记）与旧覆盖块 id（按年代排列）。 */
const LEGACY_PACKAGES = ['dsh-wjm-auto-review']
const LEGACY_PATCH_IDS = ['wjm-auto-review', 'auto-review']

const log = (msg) => console.log(msg)
const die = (msg) => {
  console.error(`✗ ${msg}`)
  process.exit(1)
}

const exists = async (p) => {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

// ── 0. 前置检查 ─────────────────────────────────────────────────────────────
if (!(await exists(join(PROFILE, 'package.json')))) die(`profile 不存在或缺少 package.json：${PROFILE}`)
if (!(await exists(join(PROFILE, 'cordis.patch.yml')))) die(`profile 缺少 cordis.patch.yml：${PROFILE}`)
if (!(await exists(join(WORKSPACE, 'cordis.patch.yml')))) die(`插件包缺少 cordis.patch.yml（bundle 行）：${WORKSPACE}`)

const pkgPath = join(PROFILE, 'package.json')
const patchPath = join(PROFILE, 'cordis.patch.yml')
const lockPath = join(PROFILE, 'pnpm-lock.yaml')

const pkgText = await readFile(pkgPath, 'utf8')
const pkg = JSON.parse(pkgText)
const patchText = await readFile(patchPath, 'utf8')

const deps = pkg.dependencies ?? {}
const bundles = pkg.dsh?.profile?.bundles
if (!Array.isArray(bundles)) die('profile package.json 缺少 dsh.profile.bundles 数组，无法登记 bundle')

if (deps[PLUGIN_NAME] === undefined) log(`+ package.json dependencies 增加 "${PLUGIN_NAME}": "${PLUGIN_SPEC}"`)
else if (deps[PLUGIN_NAME] !== PLUGIN_SPEC) log(`- package.json 依赖由 "${deps[PLUGIN_NAME]}" 改为 "${PLUGIN_SPEC}"（本地联调走 link，改完需重启 DSH）`)
else log(`ℹ package.json 已存在依赖 ${PLUGIN_NAME}：${deps[PLUGIN_NAME]}`)

if (bundles.includes(PLUGIN_NAME)) log(`ℹ dsh.profile.bundles 已包含 ${PLUGIN_NAME}`)
else log(`+ dsh.profile.bundles 插入 ${PLUGIN_NAME}（${BUNDLE_ANCHOR} 之前）`)

for (const legacy of LEGACY_PACKAGES) {
  if (deps[legacy] !== undefined) log(`- package.json dependencies 移除旧包 "${legacy}": "${deps[legacy]}"（与新版双跑审查）`)
  if (bundles.includes(legacy)) log(`- dsh.profile.bundles 移除旧包 ${legacy}`)
}

/**
 * 从 patch 文本里摘掉 `- id: <id>` 整块（含块内 config 子树与其后空行）。
 * 边界 = 第一个缩进不比本项更深的行。旧实现只处理顶层 `- id:` 且把块内行留下
 * （孤儿 `name:`/`config:` 会让 YAML 解析错位），这里按缩进扫描，两种形态都能清；
 * 逐行按 offset 切片，不改写文件原有的换行风格。
 */
function stripPatchBlock(text, id) {
  const idRe = new RegExp(`^([ \\t]*)- id: ${id}[ \\t]*$`)
  const lines = []
  let at = 0
  for (;;) {
    const nl = text.indexOf('\n', at)
    lines.push({ start: at, text: nl < 0 ? text.slice(at) : text.slice(at, nl) })
    if (nl < 0) break
    at = nl + 1
  }
  const startIdx = lines.findIndex((l) => idRe.test(l.text))
  if (startIdx < 0) return undefined
  const indent = idRe.exec(lines[startIdx].text)[1].length
  let endIdx = startIdx + 1
  for (; endIdx < lines.length; endIdx++) {
    const line = lines[endIdx].text
    if (line.trim() === '') continue
    if ((line.match(/^[ \t]*/)[0] ?? '').length <= indent) break
  }
  while (endIdx > startIdx + 1 && lines[endIdx - 1].text.trim() === '') endIdx--
  const from = lines[startIdx].start
  const to = endIdx >= lines.length ? text.length : lines[endIdx].start
  return text.slice(0, from) + text.slice(to)
}

let plannedPatch = patchText
const removedIds = []
for (const id of LEGACY_PATCH_IDS) {
  const stripped = stripPatchBlock(plannedPatch, id)
  if (stripped === undefined) continue
  plannedPatch = stripped
  removedIds.push(id)
  log(`- cordis.patch.yml 删除旧覆盖块：- id: ${id}`)
}
if (!removedIds.length) log(`ℹ cordis.patch.yml 里没有旧覆盖块（${LEGACY_PATCH_IDS.join(' / ')}）`)

const now = new Date()
const pad = (n) => String(n).padStart(2, '0')
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
// 备份根目录可改：受限沙箱里 ~/.dsh 不可写（插件本身也不该写那里），
// 自测时用 --backup-dir 指到工作区内，避免把 profile 改坏了却没有回滚点。
const BACKUP_ARG = (() => {
  const i = process.argv.indexOf('--backup-dir')
  return i >= 0 ? process.argv[i + 1] : undefined
})()
const backupDir = BACKUP_ARG ? join(resolve(BACKUP_ARG), `manual-${stamp}-w-auto-review`) : join(homedir(), '.dsh', 'backups', `manual-${stamp}-w-auto-review`)
log(`\n备份目录：${backupDir}`)
log(`  备份文件：package.json / cordis.patch.yml / ${(await exists(lockPath)) ? 'pnpm-lock.yaml' : '（无 pnpm-lock.yaml）'}`)
log('\n安装后需要重启 DSH 桌面端；重启前插件不会生效。')

if (!APPLY) {
  log('\n[dry-run] 未做任何改动。确认无误后加 --apply 执行。')
  process.exit(0)
}

// ── 1. 备份 ────────────────────────────────────────────────────────────────
if (await exists(backupDir)) die(`备份目录已存在，拒绝覆盖：${backupDir}`)
await mkdir(backupDir, { recursive: true })
await copyFile(pkgPath, join(backupDir, 'package.json'))
await copyFile(patchPath, join(backupDir, 'cordis.patch.yml'))
if (await exists(lockPath)) await copyFile(lockPath, join(backupDir, 'pnpm-lock.yaml'))
log(`✓ 已备份到 ${backupDir}`)

// ── 2. package.json：依赖 + bundle 登记 + 清旧包 ───────────────────────────
let pkgChanged = false
if (deps[PLUGIN_NAME] !== PLUGIN_SPEC) {
  pkg.dependencies = { ...deps, [PLUGIN_NAME]: PLUGIN_SPEC }
  pkgChanged = true
}
for (const legacy of LEGACY_PACKAGES) {
  if (pkg.dependencies?.[legacy] !== undefined) {
    delete pkg.dependencies[legacy]
    pkgChanged = true
  }
  const at = bundles.indexOf(legacy)
  if (at >= 0) {
    bundles.splice(at, 1)
    pkgChanged = true
  }
}
if (!bundles.includes(PLUGIN_NAME)) {
  const anchor = bundles.indexOf(BUNDLE_ANCHOR)
  bundles.splice(anchor < 0 ? bundles.length : anchor, 0, PLUGIN_NAME)
  pkgChanged = true
}
if (pkgChanged) {
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  const back = JSON.parse(await readFile(pkgPath, 'utf8'))
  if (back.dependencies?.[PLUGIN_NAME] !== PLUGIN_SPEC) die('package.json 依赖回读校验失败，请从备份恢复')
  if (!back.dsh?.profile?.bundles?.includes(PLUGIN_NAME)) die('package.json bundles 回读校验失败，请从备份恢复')
  for (const legacy of LEGACY_PACKAGES) {
    if (back.dependencies?.[legacy] !== undefined || back.dsh?.profile?.bundles?.includes(legacy)) {
      die(`package.json 仍含旧包 ${legacy}，请从备份恢复并人工处理`)
    }
  }
  log('✓ package.json 已写入（依赖 + bundle 登记 + 清旧包）并通过回读校验')
}

// ── 3. cordis.patch.yml：清理旧插件条目 ───────────────────────────────────
if (plannedPatch !== patchText) {
  await writeFile(patchPath, plannedPatch, 'utf8')
  const back = await readFile(patchPath, 'utf8')
  for (const id of removedIds) {
    if (new RegExp(`^[ \\t]*- id: ${id}[ \\t]*$`, 'm').test(back)) {
      die(`cordis.patch.yml 仍含 - id: ${id}，请从备份恢复并人工处理`)
    }
  }
  log('✓ cordis.patch.yml 已清理旧条目并通过回读校验')
} else {
  log('ℹ cordis.patch.yml 无需改动（插件行由 bundle patch 插入）')
}

// ── 4. pnpm install ────────────────────────────────────────────────────────
// 沙箱（DSH 的 workspace-write）禁止 node 派生子进程，pnpm 起不来时会得到
// spawn EPERM。此时前两步已落盘且校验通过，在**外壳 shell**补跑一次 pnpm 即可。
if (SKIP_INSTALL) {
  log('\nℹ 已跳过 pnpm install（--skip-install）。在**外壳 shell**执行：')
  log(`   cd "${PROFILE}" && pnpm install --prefer-offline`)
} else {
  log('\n执行 pnpm install（可能需要几十秒）…')
  const code = await new Promise((resolveCode) => {
    const child = spawn('pnpm', ['install', '--prefer-offline'], {
      cwd: PROFILE,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    child.on('exit', (c) => resolveCode(c ?? 1))
    child.on('error', (e) => {
      console.error(`✗ 无法启动 pnpm：${e.message}`)
      resolveCode(1)
    })
  })
  if (code !== 0) die(`pnpm install 退出码 ${code}，请检查后从 ${backupDir} 回滚`)
  const installed = join(PROFILE, 'node_modules', PLUGIN_NAME)
  log(`✓ pnpm install 完成，依赖位置：${installed}`)
}
log('\n下一步：重启 DSH 桌面端，然后在设置 → 插件页应能看到 w-auto-review 行；')
log('       新会话里执行 /auto-review doctor 与 /auto-review status 验证。')
log(`回滚：把 ${backupDir} 下的文件还原回 profile 后执行 pnpm install 并重启。`)
