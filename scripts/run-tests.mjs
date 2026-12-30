#!/usr/bin/env node
// 跨平台测试入口（t17）：不依赖 shell glob 展开。
// 背景：`node --test "test/*.test.mjs"` 在 Node 24 下带引号 glob 不展开，实测 0 用例仍
// exit 0 —— 假绿。本脚本用 fs 枚举 test/*.test.mjs 后把具体文件清单交给 node --test，
// 枚举结果为空按失败退出。isolation=none 单进程执行：Windows 受限沙箱禁止 test runner
// 派生子进程（spawn EPERM），该模式同时规避，且在 Linux/WSL2 上行为一致。
// 用法：node scripts/run-tests.mjs [--root <dir>] [名称过滤子串 ...]
//   --root      指定项目根（默认脚本所在仓库；自测失败传播用）
//   过滤子串    只运行路径包含任一子串的测试文件（开发期筛选用）
import { existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const die = (msg) => {
  console.error(`✗ ${msg}`)
  process.exit(1)
}

const argv = process.argv.slice(2)
let root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const filters = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--root') {
    const next = argv[++i]
    if (!next) die('--root 需要一个目录参数')
    root = resolve(next)
    continue
  }
  filters.push(argv[i])
}

const testDir = join(root, 'test')
if (!existsSync(testDir)) die(`测试目录不存在：${testDir}`)
let files = readdirSync(testDir)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()
  .map((f) => join(testDir, f))
if (filters.length) files = files.filter((f) => filters.some((s) => f.includes(s)))
// 0 文件 = 失败而不是空跑退出 0：这是本脚本存在的理由（防假绿）。
if (!files.length) die(`未找到测试文件：${testDir}（过滤：${filters.join(', ') || '无'}）`)

console.log(`▶ node --test --experimental-test-isolation=none（${files.length} 个测试文件，root=${root}）`)
const res = spawnSync(process.execPath, ['--test', '--experimental-test-isolation=none', ...files], {
  stdio: 'inherit',
  cwd: root,
})
if (res.error) die(`node --test 启动失败：${res.error.message}`)
// 被信号杀死时 status 为 null：同样按失败退出，不产生 exit 0 假绿。
process.exit(res.status ?? 1)
