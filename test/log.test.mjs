// test/log.test.mjs —— lib/log.js 的单元测试（审计日志）
// 覆盖 CONTRACT.md §6 与方案 §15.4：JSONL 追加、按「日期目录/会话文件」两级切分、
// 并发不撕行、目录懒创建、tail/tailDate/tailSession、保留策略（按天 + 按总量）、
// 会话名清洗、旧版单文件兼容、坏行跳过、写失败只 warn。
// 运行：node --test --experimental-test-isolation=none test/log.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createAuditLog, expandHome } from '../dist/audit/log.js'

/** 建一个独立临时目录，测试之间互不影响。 */
async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'wjm-ar-log-'))
}

/** 记录 warn 的 logger 桩。 */
function makeLogger() {
  /** @type {any[][]} */
  const warns = []
  return { warns, warn: (...args) => { warns.push(args) }, debug: () => {} }
}

/** 本地日期 YYYY-MM-DD。 */
function localDate(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 递归列出目录下所有 .jsonl（相对路径，排序后返回）。 */
async function listJsonl(dir) {
  /** @type {string[]} */
  const out = []
  /** @type {Array<{abs: string, rel: string}>} */
  const stack = [{ abs: dir, rel: '' }]
  while (stack.length > 0) {
    const current = /** @type {{abs: string, rel: string}} */ (stack.pop())
    let names
    try {
      names = await fs.readdir(current.abs)
    } catch {
      continue
    }
    for (const name of names) {
      const abs = path.join(current.abs, name)
      const rel = current.rel === '' ? name : `${current.rel}/${name}`
      const info = await fs.lstat(abs)
      if (info.isDirectory()) stack.push({ abs, rel })
      else if (name.endsWith('.jsonl')) out.push(rel)
    }
  }
  return out.sort()
}

test('record：落一行 JSONL，路径为 <date>/<sid>.jsonl，字段完整可回读', async () => {
  const dir = await tmpDir()
  const logger = makeLogger()
  const log = createAuditLog({ dir, logger, keepDays: 30 })

  const entry = {
    sid: 'sess-1',
    scope: 'main',
    tool: 'ops_write_file',
    decision: 'deny',
    source: 'ai',
    ms: 1830,
    argsSha: '9f2c1b4d5e6f7a8b',
    reason: '命中危险模式',
    promptHash: 'ab12cd34ef56ab78',
  }
  await log.record(entry)

  const today = localDate(new Date())
  assert.deepEqual(await listJsonl(dir), [`${today}/sess-1.jsonl`], '日志必须按日期目录 + 会话文件落盘')

  const text = await fs.readFile(path.join(dir, today, 'sess-1.jsonl'), 'utf8')
  assert.ok(text.endsWith('\n'), '每行以 \\n 结尾')
  const lines = text.trimEnd().split('\n')
  assert.equal(lines.length, 1)
  const parsed = JSON.parse(lines[0])
  assert.equal(parsed.sid, 'sess-1')
  assert.equal(parsed.scope, 'main')
  assert.equal(parsed.tool, 'ops_write_file')
  assert.equal(parsed.decision, 'deny')
  assert.equal(parsed.source, 'ai')
  assert.equal(parsed.ms, 1830)
  assert.equal(parsed.argsSha, '9f2c1b4d5e6f7a8b')
  assert.equal(parsed.promptHash, 'ab12cd34ef56ab78')
  assert.equal(typeof parsed.ts, 'string')
  assert.ok(!Number.isNaN(Date.parse(parsed.ts)), 'ts 必须是可解析的 ISO 时间')
})

test('不同会话写不同文件；同一会话同一天追加到同一文件', async () => {
  const dir = await tmpDir()
  const log = createAuditLog({ dir, logger: makeLogger() })

  await log.record({ sid: 'alpha', index: 1 })
  await log.record({ sid: 'alpha', index: 2 })
  await log.record({ sid: 'beta', index: 3 })
  await log.record({ sid: undefined, index: 4 }) // 无会话 → _unknown.jsonl

  const today = localDate(new Date())
  assert.deepEqual(await listJsonl(dir), [
    `${today}/_unknown.jsonl`,
    `${today}/alpha.jsonl`,
    `${today}/beta.jsonl`,
  ])
  const alpha = (await fs.readFile(path.join(dir, today, 'alpha.jsonl'), 'utf8')).trimEnd().split('\n')
  assert.equal(alpha.length, 2)
  assert.deepEqual(alpha.map((line) => JSON.parse(line).index), [1, 2])
})

test('会话 id 清洗：非法字符不回落到目录穿越', async () => {
  const dir = await tmpDir()
  const log = createAuditLog({ dir, logger: makeLogger() })

  await log.record({ sid: '../../etc/passwd', index: 1 })
  await log.record({ sid: 'a b/c', index: 2 })
  await log.record({ sid: '.hidden', index: 3 })

  const files = await listJsonl(dir)
  assert.equal(files.length, 3, '三条记录各写一个文件')
  for (const rel of files) {
    assert.equal(rel.split('/').length, 2, `文件必须直接位于日期目录下：${rel}`)
    assert.match(rel.split('/')[1], /^_h[0-9a-f]{16}\.jsonl$/, '非法会话名必须被哈希成 _h<hex>')
  }
  const escape = path.join(dir, '..', 'passwd')
  await assert.rejects(() => fs.access(escape), '绝不能写出日志目录')
})

test('并发 20 条不撕行，且顺序与调用顺序一致', async () => {
  const dir = await tmpDir()
  const log = createAuditLog({ dir, logger: makeLogger() })

  const jobs = []
  for (let i = 0; i < 20; i += 1) jobs.push(log.record({ sid: 's', index: i }))
  await Promise.all(jobs)

  const today = localDate(new Date())
  const text = await fs.readFile(path.join(dir, today, 's.jsonl'), 'utf8')
  const lines = text.trimEnd().split('\n')
  assert.equal(lines.length, 20, '每一行都必须完整成行')
  const indexes = lines.map((line) => JSON.parse(line).index)
  assert.deepEqual(indexes, Array.from({ length: 20 }, (_, i) => i))

  const tailed = await log.tail(20)
  assert.equal(tailed.length, 20)
  assert.deepEqual(tailed.map((entry) => entry.index), indexes)
})

test('目录不存在时懒创建（多层嵌套）', async () => {
  const root = await tmpDir()
  const dir = path.join(root, 'deep', 'nested', 'logs')
  const log = createAuditLog({ dir, logger: makeLogger() })
  await log.record({ sid: 's', tool: 'ops_bash' })

  const files = await listJsonl(dir)
  assert.equal(files.length, 1)
  assert.equal((await log.tail(1)).length, 1)
})

test('按本地日期切目录，tail 跨目录/跨会话合并取末尾 n 条', async () => {
  const dir = await tmpDir()
  let clock = new Date(2026, 11, 1, 23, 59, 0) // 本地 2026-12-01 23:59
  const log = createAuditLog({ dir, logger: makeLogger(), keepDays: 30, now: () => clock })

  await log.record({ sid: 'a', index: 0 })
  clock = new Date(2026, 11, 2, 0, 0, 1) // 跨零点
  await log.record({ sid: 'a', index: 1 })
  await log.record({ sid: 'b', index: 2 })

  assert.deepEqual(await listJsonl(dir), ['2026-12-01/a.jsonl', '2026-12-02/a.jsonl', '2026-12-02/b.jsonl'])

  assert.deepEqual((await log.tail(2)).map((entry) => entry.index), [1, 2])
  assert.deepEqual((await log.tail(10)).map((entry) => entry.index), [0, 1, 2])
  assert.deepEqual((await log.tailDate('2026-12-01', 10)).map((entry) => entry.index), [0])
  assert.deepEqual((await log.tailDate('2026-12-02', 1)).map((entry) => entry.index), [2])
  assert.deepEqual(await log.tailDate('2020-01-01', 10), [])
  assert.deepEqual(await log.tailDate('not-a-date', 10), [])

  // 按会话查：跨日期合并
  assert.deepEqual((await log.tailSession('a', 10)).map((entry) => entry.index), [0, 1])
  assert.deepEqual((await log.tailSession('b', 1)).map((entry) => entry.index), [2])
  assert.deepEqual(await log.tailSession('nobody', 5), [])
})

test('旧版 YYYY-MM-DD.jsonl 仍可读（tail / tailDate）', async () => {
  const dir = await tmpDir()
  const log = createAuditLog({ dir, logger: makeLogger(), now: () => new Date(2026, 11, 4, 10, 0, 0) })
  await fs.writeFile(path.join(dir, '2026-12-03.jsonl'), `${JSON.stringify({ ts: '2026-12-03T01:00:00.000Z', index: 0 })}\n`, 'utf8')
  await log.record({ sid: 's', index: 1 })

  assert.deepEqual((await log.tail(2)).map((entry) => entry.index), [0, 1])
  assert.deepEqual((await log.tailDate('2026-12-03', 5)).map((entry) => entry.index), [0])
})

test('坏行跳过，不影响其余记录', async () => {
  const dir = await tmpDir()
  const today = localDate(new Date())
  const log = createAuditLog({ dir, logger: makeLogger() })
  await fs.mkdir(path.join(dir, today), { recursive: true })
  await fs.writeFile(
    path.join(dir, today, 's.jsonl'),
    `${JSON.stringify({ index: 0 })}\n{ 半行\n\n${JSON.stringify({ index: 1 })}\n`,
    'utf8',
  )
  const entries = await log.tail(10)
  assert.deepEqual(entries.map((entry) => entry.index), [0, 1])
})

test('写失败只 warn，不抛错；tail 读不了目录也只是空数组', async () => {
  const root = await tmpDir()
  const notADir = path.join(root, 'actually-a-file')
  await fs.writeFile(notADir, 'x', 'utf8')
  const logger = makeLogger()
  const log = createAuditLog({ dir: notADir, logger })

  await assert.doesNotReject(() => log.record({ sid: 's', tool: 'ops_write_file' }))
  assert.ok(logger.warns.length >= 1, '写失败必须经过 logger.warn')
  assert.deepEqual(await log.tail(5), [])
  await assert.doesNotReject(() => log.dispose())
})

test('按时间保留（keepDays）：删除过期日期目录，保留近期与今天，绝不删非本模块文件', async () => {
  const dir = await tmpDir()
  await fs.mkdir(path.join(dir, '2020-01-01'), { recursive: true })
  await fs.writeFile(path.join(dir, '2020-01-01', 'old.jsonl'), `${JSON.stringify({ index: 0 })}\n`, 'utf8')
  await fs.mkdir(path.join(dir, '2026-11-20'), { recursive: true })
  await fs.writeFile(path.join(dir, '2026-11-20', 'keep.jsonl'), `${JSON.stringify({ index: 1 })}\n`, 'utf8')
  await fs.mkdir(path.join(dir, '2026-12-04'), { recursive: true })
  await fs.writeFile(path.join(dir, '2026-12-04', 'today.jsonl'), `${JSON.stringify({ index: 2 })}\n`, 'utf8')
  await fs.writeFile(path.join(dir, '2020-01-01.jsonl'), `${JSON.stringify({ index: 3 })}\n`, 'utf8')
  await fs.writeFile(path.join(dir, 'notes.txt'), 'not ours', 'utf8')

  const log = createAuditLog({
    dir,
    logger: makeLogger(),
    keepDays: 30,
    maxTotalBytes: 0,
    now: () => new Date(2026, 11, 4, 12, 0, 0), // 2026-12-04
  })
  await log.dispose()

  const names = (await fs.readdir(dir)).sort()
  assert.deepEqual(names, ['2026-11-20', '2026-12-04', 'notes.txt'], '过期目录与旧单文件必须删除，其它文件必须保留')
  const keptOld = await fs.readFile(path.join(dir, '2026-11-20', 'keep.jsonl'), 'utf8')
  assert.ok(keptOld.includes('"index":1'))
})

test('按大小保留（maxTotalBytes）：从最旧目录开始删，今天的不删', async () => {
  const dir = await tmpDir()
  const big = 'x'.repeat(2000)
  for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) {
    await fs.mkdir(path.join(dir, day), { recursive: true })
    await fs.writeFile(path.join(dir, day, 's.jsonl'), `${JSON.stringify({ day, big })}\n`, 'utf8')
  }
  // 今天（2026-11-05）单独保留，即使超限也不删
  await fs.mkdir(path.join(dir, '2026-11-05'), { recursive: true })
  await fs.writeFile(path.join(dir, '2026-11-05', 's.jsonl'), `${JSON.stringify({ day: '2026-11-05', big })}\n`, 'utf8')

  const log = createAuditLog({
    dir,
    logger: makeLogger(),
    keepDays: 0, // 只按大小
    maxTotalBytes: 5000,
    now: () => new Date(2026, 10, 5, 12, 0, 0),
  })
  await log.prune()

  const names = (await fs.readdir(dir)).sort()
  assert.deepEqual(names, ['2026-11-04', '2026-11-05'], '保留最新的两天，今天永不删')
})

test('stats：报总量、文件数、日期与保留策略', async () => {
  const dir = await tmpDir()
  const log = createAuditLog({
    dir,
    logger: makeLogger(),
    keepDays: 7,
    maxTotalBytes: 1024,
    now: () => new Date(2026, 11, 4, 9, 0, 0),
  })
  await log.record({ sid: 'a', index: 0 })
  await log.record({ sid: 'b', index: 1 })

  const stats = await log.stats()
  assert.equal(stats.dir, dir)
  assert.equal(stats.files, 2)
  assert.deepEqual(stats.dates, ['2026-12-04'])
  assert.ok(stats.totalBytes > 0)
  assert.equal(stats.keepDays, 7)
  assert.equal(stats.maxTotalBytes, 1024)
})

test('record 非对象入参降级为 note，不抛错', async () => {
  const dir = await tmpDir()
  const log = createAuditLog({ dir, logger: makeLogger() })
  await log.record(/** @type {any} */ ('裸字符串'))
  const entries = await log.tail(1)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].note, '裸字符串')
})

test('expandHome：~ 展开到主目录，普通路径原样返回', () => {
  assert.equal(expandHome('~'), os.homedir())
  assert.ok(expandHome('~/a/b').startsWith(os.homedir()))
  assert.ok(expandHome('~\\a\\b').startsWith(os.homedir()))
  assert.equal(expandHome('C:\\logs\\wjm'), 'C:\\logs\\wjm')
  assert.equal(expandHome(''), '')
  assert.equal(expandHome(undefined), '')
})
test('countDate：超过 tailDate 上限仍统计全部行，并按 decision 分桶', async () => {
  const dir = await tmpDir()
  try {
    const log = createAuditLog({ dir, keepDays: 30, maxTotalBytes: 1 << 20 })
    for (let i = 0; i < 14; i += 1) {
      await log.record({
        sid: 'sess-1',
        scope: 'main',
        tool: 'bash',
        decision: i === 0 ? 'deny' : i === 1 ? 'ask' : 'allow',
        source: 'rules',
      })
    }
    const counted = await log.countDate(localDate(new Date()))
    assert.equal(counted.total, 14, 'today 不应被 tailDate 的 10 条上限截断')
    assert.equal(counted.deny, 1)
    assert.equal(counted.ask, 1)
    await log.dispose()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
