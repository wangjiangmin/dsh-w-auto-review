/**
 * src/ast/aststat.ts —— AST 灰度统计（`/auto-review aststat`）。
 *
 * 只读审计日志里的 `astShadow` 字段，回答「如果 AST 说了算，会怎样」：
 * signal/shadow 模式下每行都记一份反事实（AST 想放行/想拒绝 vs 实际判定），
 * 用来判断是否值得把 `ast.mode` 切成 gate（省掉只读命令的模型调用）。
 *   - 一致：AST 想放行且实际放行 / AST 想拒绝且实际拒绝
 *   - 误放行（危险）：AST 想放行，但实际判定是 deny/ask
 *   - 误拒绝（体验）：AST 想拒绝，但实际判定是 allow
 * 样本不足（<50 条）时不下结论。
 *
 * 迁移自旧 lib/aststat.js；`expandHome` 改用 shared/paths 的单一实现（基线 §1.3）。
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'

import { expandHome } from '../shared/paths.js'

/** 一条分歧样例（渲染时只取 args 前 100 字符）。 */
export interface AstStatSample {
  kind: string
  tool?: string
  args?: unknown
  ids?: string[]
}

/** collectAstStats 的累计结果；字段名是审计口径，改名会破坏 `/auto-review aststat` 与测试。 */
export interface AstStats {
  rows: number
  files: number
  withAst: number
  wouldAllow: number
  wouldDeny: number
  grayCount: number
  agreeAllow: number
  agreeDeny: number
  falseAllow: number
  falseDeny: number
  samples: AstStatSample[]
}

/** collectAstStats 的入参（`logDir` 走 expandHome，缺省为空串 → 由调用方配置决定）。 */
export interface AstStatOptions {
  logDir?: string
  days?: number
}

/** 读取最近 `days` 天的审计日志，统计 astShadow。 */
export async function collectAstStats(options: AstStatOptions = {}): Promise<AstStats> {
  const logDir = expandHome(options.logDir ?? '')
  const days = Number.isFinite(options.days) ? Math.max(1, Math.min(90, Math.trunc(options.days as number))) : 7
  const cutoff = Date.now() - days * 86400000
  const stats: AstStats = {
    rows: 0, files: 0, withAst: 0, wouldAllow: 0, wouldDeny: 0, grayCount: 0,
    agreeAllow: 0, agreeDeny: 0, falseAllow: 0, falseDeny: 0, samples: [],
  }
  let entries: import('node:fs').Dirent[] = []
  try {
    entries = await fsp.readdir(logDir, { withFileTypes: true })
  } catch {
    return stats
  }
  for (const dir of entries) {
    if (!dir.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/u.test(dir.name)) continue
    const dirDate = Date.parse(`${dir.name}T00:00:00Z`)
    if (Number.isFinite(dirDate) && dirDate < cutoff) continue
    let names: string[] = []
    try {
      names = await fsp.readdir(path.join(logDir, dir.name))
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      stats.files += 1
      let text = ''
      try {
        text = await fsp.readFile(path.join(logDir, dir.name, name), 'utf8')
      } catch {
        continue
      }
      for (const line of text.split(/\r?\n/u)) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        let row: any
        try {
          row = JSON.parse(trimmed)
        } catch {
          continue
        }
        stats.rows += 1
        const shadow = row?.astShadow
        if (shadow === undefined || shadow === null) continue
        stats.withAst += 1
        const decision = row.decision
        if (shadow.wouldAllow === true) {
          stats.wouldAllow += 1
          if (decision === 'allow') stats.agreeAllow += 1
          else {
            stats.falseAllow += 1
            if (stats.samples.length < 3) stats.samples.push({ kind: `would-allow-but-${decision}`, tool: row.tool, args: row.args, ids: shadow.ruleIds })
          }
          continue
        }
        if (shadow.wouldDeny === true) {
          stats.wouldDeny += 1
          if (decision === 'deny') stats.agreeDeny += 1
          else {
            stats.falseDeny += 1
            if (stats.samples.length < 3) stats.samples.push({ kind: `would-deny-but-${decision}`, tool: row.tool, args: row.args, ids: shadow.ruleIds })
          }
          continue
        }
        stats.grayCount += 1
      }
    }
  }
  return stats
}

/** 把统计渲染成中文报告（首行给结论，便于直接照做）。 */
export function renderAstStats(stats: AstStats, days: number = 7): string {
  const pct = (n: number) => (stats.withAst === 0 ? '0%' : `${Math.round((n / stats.withAst) * 1000) / 10}%`)
  let verdict
  if (stats.falseAllow > 0) verdict = `不建议开 gate：出现 ${stats.falseAllow} 次「AST 想放行、实际被拒/问」，先修规则`
  else if (stats.withAst < 50) verdict = `观察中：样本不足（${stats.withAst}/50 条），暂不下结论`
  else verdict = '可以考虑 gate：signal（默认）命中 deny/warn 级会直接打回、未命中才交 AI；gate 只在想吃掉只读命令的模型调用时才值得开（config.ast.mode = gate）'
  const lines = [
    `AST 统计（最近 ${days} 天）｜${verdict}`,
    `审计总行数 ${stats.rows}｜含 astShadow ${stats.withAst}｜文件 ${stats.files}`,
    `想放行 ${stats.wouldAllow}（一致 ${stats.agreeAllow}｜误放行 ${stats.falseAllow}）｜想拒绝 ${stats.wouldDeny}（一致 ${stats.agreeDeny}｜误拒绝 ${stats.falseDeny}）｜灰区 ${stats.grayCount}`,
    `占比：想放行 ${pct(stats.wouldAllow)}｜想拒绝 ${pct(stats.wouldDeny)}｜灰区 ${pct(stats.grayCount)}`,
  ]
  if (stats.samples.length > 0) {
    lines.push('分歧样例：')
    for (const sample of stats.samples) {
      const args = typeof sample.args === 'string' ? sample.args.slice(0, 100) : ''
      lines.push(`- ${sample.kind}｜${sample.tool ?? '?'}｜${args}｜规则 ${(sample.ids ?? []).join(',')}`)
    }
  }
  return lines.join('\n')
}
