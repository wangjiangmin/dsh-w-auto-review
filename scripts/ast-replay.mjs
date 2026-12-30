/**
 * tools/ast-replay.mjs —— AST 离线回放（转正证据）。
 *
 * 读审计日志里历史 AI 审查过的命令（args 字段），用 AST L1 重新判定，
 * 与当时的人工/AI 决策对比，估算「转正后会拦什么、会放什么」。
 * 只读：不执行任何命令，只调用 analyze()。
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'

import { analyze } from '../dist/ast/index.js'

const logDir = process.argv[2] ?? path.join(homedir(), '.dsh', 'logs', 'wjm-auto-review')
const days = Number.parseInt(process.argv[3] ?? '7', 10)
const SHELL = new Set(['bash', 'pwsh', 'powershell', 'ops_bash', 'shell', 'exec', 'command'])
const PS = new Set(['pwsh', 'powershell'])

const cutoff = Date.now() - (Number.isFinite(days) ? days : 7) * 86400000
const stats = { rows: 0, shell: 0, empty: 0, allow: 0, deny: 0, review: 0, skip: 0, agreeAllow: 0, agreeDeny: 0, falseAllow: [], strict: [], noAst: [] }

let dirs = []
try {
  dirs = await fsp.readdir(logDir, { withFileTypes: true })
} catch {
  console.log(`日志目录不可读：${logDir}`)
  process.exit(0)
}

for (const dir of dirs) {
  if (!dir.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/u.test(dir.name)) continue
  const dirDate = Date.parse(`${dir.name}T00:00:00Z`)
  if (Number.isFinite(dirDate) && dirDate < cutoff) continue
  let names = []
  try {
    names = await fsp.readdir(path.join(logDir, dir.name))
  } catch {
    continue
  }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const text = await fsp.readFile(path.join(logDir, dir.name, name), 'utf8')
    for (const line of text.split(/\r?\n/u)) {
      const t = line.trim()
      if (t === '') continue
      let row
      try {
        row = JSON.parse(t)
      } catch {
        continue
      }
      stats.rows += 1
      if (!SHELL.has(row.tool)) continue
      stats.shell += 1
      const command = typeof row.args === 'string' ? row.args : ''
      if (command.trim() === '') {
        stats.empty += 1
        continue
      }
      const r = await analyze(command, { language: PS.has(row.tool) ? 'powershell' : 'bash' })
      const decision = row.decision
      if (r.verdict === 'allow') {
        stats.allow += 1
        if (decision === 'allow') stats.agreeAllow += 1
        else stats.falseAllow.push({ decision, command: command.slice(0, 120), ids: r.ruleIds })
      } else if (r.verdict === 'deny') {
        stats.deny += 1
        if (decision === 'deny') stats.agreeDeny += 1
        else stats.strict.push({ decision, command: command.slice(0, 120), ids: r.ruleIds })
      } else if (r.verdict === 'review') stats.review += 1
      else stats.skip += 1
    }
  }
}

const pct = (n) => (stats.shell === 0 ? '0%' : `${((n / stats.shell) * 100).toFixed(1)}%`)
console.log(`AST 回放（最近 ${days} 天，${logDir}）`)
console.log(`审计行 ${stats.rows}｜shell 调用 ${stats.shell}（空命令 ${stats.empty}）`)
console.log(`AST 判定：allow ${stats.allow}(${pct(stats.allow)})｜deny ${stats.deny}(${pct(stats.deny)})｜review ${stats.review}(${pct(stats.review)})｜skip ${stats.skip}`)
console.log(`一致：放行 ${stats.agreeAllow}｜拒绝 ${stats.agreeDeny}`)
console.log(`误放行(AST allow 但历史 deny/ask) ${stats.falseAllow.length}｜偏严(AST deny 但历史未拒) ${stats.strict.length}`)
for (const s of stats.falseAllow.slice(0, 30)) console.log(`  误放行样例 [${s.decision}] ${s.command}`)
for (const s of stats.strict.slice(0, 5)) console.log(`  偏严样例 [${s.decision}] ${s.command}`)