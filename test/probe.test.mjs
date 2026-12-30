/**
 * test/probe.test.mjs —— 审查 AI 的只读探测能力（0.6.0，用户要求「允许审核 AI 使用探测类工具命令」）
 *
 * 安全边界：只有四个文件类只读动作（v0.7.1 方案 A 移除 run_readonly，插件进程内无子进程执行路径）；凭据类路径一律拒绝。
 */
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  PROBE_OPS,
  probeCapabilities,
  decodeText,
  sensitiveReasonOf,
  setProbeRoots,
  runProbes,
} from '../dist/review/probe.js'

// 单进程跑全量测试时，别的测试文件里的插件实例会把模块级探测根设成它们自己的临时工作区，
// 导致后续 probe 的 mkdtemp 目录被判「工作区外」；每个用例前复位，保证用例之间互不串味。
beforeEach(() => setProbeRoots([]))

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wjm-probe-'))
  try {
    return await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('PROBE_OPS：只包含只读动作', () => {
  assert.deepEqual([...PROBE_OPS].sort(), ['grep', 'list_dir', 'read_file', 'stat'])
  assert.match(probeCapabilities().note, /只读/)
})

test('sensitiveReasonOf：命中凭据类路径，普通项目文件不命中', () => {
  assert.ok(sensitiveReasonOf('C:\\Users\\wjm\\.ssh\\id_rsa') !== undefined)
  assert.ok(sensitiveReasonOf('/root/.aws/credentials') !== undefined)
  assert.ok(sensitiveReasonOf('/proj/.env') !== undefined)
  assert.ok(sensitiveReasonOf('/proj/server.pem') !== undefined)
  assert.equal(sensitiveReasonOf('/proj/src/index.js'), undefined)
  assert.equal(sensitiveReasonOf('/proj/.envrc'), undefined)
})

test('decodeText：UTF-8 / GBK 都能还原（中文脚本不再是乱码）', () => {
  assert.equal(decodeText(Buffer.from('你好', 'utf8')).text, '你好')
  assert.equal(decodeText(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])).text, '你好')
  assert.equal(decodeText(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])).encoding, 'gbk')
})

test('read_file：返回文件头，预算外的内容被截断', async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'a.py'), 'print("hi")\n# 中文注释\n', 'utf8')
    const out = await runProbes([{ op: 'read_file', path: 'a.py' }], { cwd: dir, maxBytes: 4096 })
    assert.equal(out.results.length, 1)
    assert.equal(out.results[0].ok, true)
    assert.match(out.results[0].output, /print\("hi"\)/)
    assert.match(out.results[0].output, /中文注释/)
  })
})

test('read_file：凭据类路径被拒（不是"读了没给看"）', async () => {
  await withTempDir(async (dir) => {
    await fs.mkdir(path.join(dir, '.ssh'), { recursive: true })
    await fs.writeFile(path.join(dir, '.ssh', 'id_rsa'), 'PRIVATE KEY\n', 'utf8')
    const out = await runProbes([{ op: 'read_file', path: '.ssh/id_rsa' }], { cwd: dir })
    assert.equal(out.results[0].ok, false)
    assert.match(out.results[0].error, /凭据类路径/)
  })
})

test('stat / list_dir / grep 各自返回结构化证据', async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'deploy.sh'), '#!/bin/sh\nrm -rf /var/backups\n', 'utf8')
    await fs.mkdir(path.join(dir, 'sub'), { recursive: true })
    const out = await runProbes([
      { op: 'stat', path: 'deploy.sh' },
      { op: 'list_dir', path: '.' },
      { op: 'grep', path: 'deploy.sh', pattern: 'rm -rf' },
    ], { cwd: dir, maxPerRound: 4 })
    assert.equal(out.results.length, 3)
    assert.match(out.results[0].output, /"kind":"file"/)
    assert.match(out.results[1].output, /deploy\.sh/)
    assert.match(out.results[1].output, /sub\//)
    assert.match(out.results[2].output, /rm -rf/)
  })
})

test('P0-3 方案 A：run_readonly 已移除，命令级探测一律拒绝', async () => {
  assert.equal(PROBE_OPS.has('run_readonly'), false)
  const out = await runProbes([{ op: 'run_readonly', command: 'cat a.txt' }], { cwd: process.cwd(), ast: async () => true })
  assert.equal(out.results[0].ok, false)
  assert.match(out.results[0].error, /不支持的探测动作 run_readonly/)
})

test('P0-3 方案 A：探测层不提供任何执行入口（exec/shell 同样被拒）', async () => {
  for (const op of ['exec', 'shell', 'run_command']) {
    const out = await runProbes([{ op, command: 'sort --version' }], { cwd: process.cwd() })
    assert.equal(out.results[0].ok, false, op)
    assert.match(out.results[0].error, /不支持的探测动作/, op)
  }
})

test('未知 op 被丢弃且不抛错', async () => {
  const out = await runProbes([{ op: 'write_file', path: 'a' }], { cwd: process.cwd() })
  assert.equal(out.results.length, 1)
  assert.equal(out.results[0].ok, false)
  assert.match(out.results[0].error, /不支持的探测动作/)
})

test('超出 maxPerRound 与 roundBytes 时截断并给 info 信号', async () => {
  await withTempDir(async (dir) => {
    for (const name of ['a.sh', 'b.sh', 'c.sh']) await fs.writeFile(path.join(dir, name), 'echo hi\n', 'utf8')
    const out = await runProbes([
      { op: 'read_file', path: 'a.sh' },
      { op: 'read_file', path: 'b.sh' },
      { op: 'read_file', path: 'c.sh' },
    ], { cwd: dir, maxPerRound: 2 })
    assert.equal(out.results.length, 2)
    assert.ok(out.signals.some((item) => item.code === 'probe.truncated'))

    const budget = await runProbes([
      { op: 'read_file', path: 'a.sh' },
      { op: 'read_file', path: 'b.sh' },
    ], { cwd: dir, roundBytes: 1 })
    assert.equal(budget.results.length, 1)
    assert.ok(budget.signals.some((item) => item.code === 'probe.budget-exhausted'))
  })
})

test('P0-3：写参数不再有授权效果（AST 层参数级判定，见 ast-rules 用例）', async () => {
  // 命令级探测已移除；此处只锁定「探测层不再接受 command 字段」这一事实。
  const out = await runProbes([{ op: 'stat', command: 'sort -o out.txt in.txt', path: 'package.json' }], { cwd: process.cwd() })
  assert.equal(out.results[0].ok, true) // command 字段被忽略，只做只读 stat
})

test('P0-3：越界探测被拒，并给出 probe.path-outside 信号', async () => {
  const inside = path.join(process.cwd(), 'lib')
  const out = await runProbes([{ op: 'read_file', path: path.join(process.cwd(), 'package.json') }], {
    cwd: process.cwd(),
    roots: [inside],
  })
  assert.equal(out.results[0].ok, false)
  assert.match(out.results[0].error, /工作区外/)
  assert.ok(out.signals.some((item) => item.code === 'probe.path-outside'))
})

test('P0-3：超长 grep pattern 被拒（不进正则引擎）', async () => {
  const out = await runProbes([{ op: 'grep', pattern: 'a'.repeat(600), path: 'package.json' }], { cwd: process.cwd() })
  assert.equal(out.results[0].ok, false)
  assert.match(out.results[0].error, /过长/)
})
test('deadline 已过：一条都不执行，给出 out-of-time 信号', async () => {
  const out = await runProbes([{ op: 'stat', path: '.' }], { cwd: process.cwd(), deadline: Date.now() - 1 })
  assert.equal(out.results.length, 0)
  assert.ok(out.signals.some((item) => item.code === 'probe.out-of-time'))
})