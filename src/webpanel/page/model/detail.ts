/**
 * src/webpanel/page/model/detail.ts —— 详情视图模型、送审上下文与脚本验证视图
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
import { CONTEXT_PREVIEW_LIMIT, FORBIDDEN_TEXT } from './constants.js'
import { text, num, numOrDash } from './util.js'
import { decisionLabel, sourceLabel, modeLabel, clipText, formatStamp } from './format.js'
import { sessionDisplay } from './stats.js'

/**
 * context 展示态：默认只给预览，截断时可展开全文（§6.2 / WP-B4）。
 * @param {object} [entry]
 * @param {object|null} [fullEntry] `?context=full` 拿到的条目
 * @returns {{text: string, chars: number, truncated: boolean, canExpand: boolean, expandLabel: string}}
 */
export function contextView(entry: any = {}, fullEntry: any = null) {
  const item = (entry !== null && typeof entry === 'object') ? entry : {}
  const full = (fullEntry !== null && typeof fullEntry === 'object') ? fullEntry : null
  if (full !== null && typeof full.context === 'string' && full.context !== '') {
    const whole = clipText(full.context, 0)
    return { text: whole.text, chars: whole.chars, truncated: false, canExpand: false, expandLabel: '' }
  }
  const preview = typeof item.contextPreview === 'string' ? item.contextPreview : ''
  const declared = Number(item.contextChars)
  const chars = (Number.isFinite(declared) && declared > 0) ? Math.trunc(declared) : preview.length
  const clipped = clipText(preview, CONTEXT_PREVIEW_LIMIT)
  const truncated = item.contextTruncated === true || chars > clipped.chars
  const totalChars = Math.max(chars, clipped.chars)
  return {
    text: clipped.text,
    chars: totalChars,
    truncated,
    canExpand: truncated,
    expandLabel: truncated ? `展开全文（${totalChars} 字符）` : '',
  }
}

/**
 * AST 事实展示态；缺失时返回 present:false，不抛错（WP-B4）。
 * @param {object} [ast]
 * @returns {{present: boolean, rows: {label: string, value: string}[], factsText: string}}
 */
export function describeAst(ast?: any) {
  if (ast === null || typeof ast !== 'object') return { present: false, rows: [], factsText: '' }
  const ruleIds = Array.isArray(ast.ruleIds) ? ast.ruleIds.map((item?: any) => text(item)).filter((item?: any) => item !== '') : []
  const rows: any = [
    { label: '引擎', value: text(ast.engine) || '—' },
    { label: '结论', value: text(ast.verdict) !== '' ? decisionLabel(ast.verdict) : '—' },
    { label: '规则', value: ruleIds.length > 0 ? ruleIds.join('、') : '—' },
    { label: '只读', value: ast.readonly === true ? '是' : (ast.readonly === false ? '否' : '—') },
  ]
  let factsText = ''
  if (ast.facts !== null && typeof ast.facts === 'object') {
    try {
      factsText = JSON.stringify(ast.facts, null, 2)
    } catch {
      factsText = ''
    }
  }
  return { present: true, rows, factsText }
}

/**
 * usage 展示文案；缺失时返回 `—`（WP-B4）。
 * @param {object} [usage]
 * @returns {string}
 */
export function usageText(usage?: any) {
  if (usage === null || typeof usage !== 'object') return '—'
  const prompt = numOrDash(usage.promptTokens)
  const completion = numOrDash(usage.completionTokens)
  const total = numOrDash(usage.totalTokens)
  if (prompt === '—' && completion === '—' && total === '—') return '—'
  return `提示 ${prompt} / 完成 ${completion} / 合计 ${total}`
}

/** 送审上下文 payload 解析（旧日志没有顶层脚本核验字段时兜底；解析失败返回 null）。 */
export function parseContextPayload(entry?: any, fullEntry?: any) {
  const candidates: any = [fullEntry?.context, entry?.context]
  for (const raw of candidates) {
    if (typeof raw !== 'string' || raw === '') continue
    const matched = /<tool-call-data>\s*([\s\S]*?)\s*<\/tool-call-data>/u.exec(raw)
    if (matched === null) continue
    try {
      const parsed = JSON.parse(matched[1])
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // 该候选解析失败，尝试下一个
    }
  }
  return null
}

/** 只保留普通对象数组（缺失返回空数组）。 */
export function objectList(value?: any) {
  return Array.isArray(value)
    ? value.filter((row?: any) => row !== null && typeof row === 'object' && !Array.isArray(row))
    : []
}

/** 脚本路径归一化键（大小写 / 分隔符 / 末尾斜杠不敏感）。 */
export function scriptKeyOf(value?: any) {
  return text(value).trim().replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
}

/** 从核验条目里取脚本路径（兼容 path / absolute / raw 三种写法）。 */
export function scriptPathOf(row?: any) {
  return text(row?.path) || text(row?.absolute) || text(row?.raw)
}

/** 脚本引用 kind → 中文说明。 */
export const SCRIPT_KIND_LABELS: any = {
  file: '脚本文件',
  missing: '文件不存在',
  dynamic: '动态路径',
  'not-a-file': '不是普通文件',
}

/** 长文本截断（详情行避免整段理由撑爆抽屉）。 */
export function shorten(value?: any, maxChars?: any) {
  const raw = text(value)
  return raw.length > maxChars ? `${raw.slice(0, maxChars)}…` : raw
}

/**
 * 脚本核验展示态（v0.9.43）：把「审查对脚本的核验结论」整理成面板可渲染结构。
 *
 * 顶层字段（scripts / trustedScripts / unresolvedScripts / reviewerReads / probe）优先；
 * 旧日志缺少顶层字段时，从完整送审上下文的 payload（scriptsReviewed / trustedScripts /
 * unresolvedScripts / referencedScripts / scriptRefs）兜底解析。
 * 沙箱把 AI 放行覆写为拒绝时，显示原结论（新日志读 sandbox.original，旧日志按覆写规则推断）。
 * @param {object} [entry]
 * @param {object|null} [fullEntry]
 * @returns {object}
 */
export function scriptVerificationView(entry: any = {}, fullEntry: any = null) {
  const item = (entry !== null && typeof entry === 'object') ? entry : {}
  const payload = parseContextPayload(item, fullEntry)
  const pickList = (top?: any, nested?: any) => {
    const topRows = objectList(top)
    return topRows.length > 0 ? topRows : objectList(nested)
  }
  const reviewed = pickList(item.scripts, payload?.scriptsReviewed)
  const trusted = pickList(item.trustedScripts, payload?.trustedScripts)
  const unresolved = pickList(item.unresolvedScripts, payload?.unresolvedScripts)
  const referenced = objectList(payload?.referencedScripts)
  const refs = objectList(item.scriptRefs).length > 0 ? objectList(item.scriptRefs) : objectList(payload?.scriptRefs)
  const reviewerReads = objectList(item.reviewerReads)
  // v0.9.44：长脚本子会话只读分析报告（顶层字段优先，旧日志从送审上下文 payload 兜底）。
  const analyses = pickList(item.scriptAnalyses, payload?.scriptAnalyses)
  const analysisFailures = pickList(item.scriptAnalysisFailures, payload?.scriptAnalysisFailures)
  const analysisBudgetMs = Number.isFinite(item.scriptAnalysisBudgetMs)
    ? Math.trunc(item.scriptAnalysisBudgetMs)
    : (Number.isFinite(payload?.scriptAnalysisBudgetMs) ? Math.trunc(payload.scriptAnalysisBudgetMs) : null)
  const probe = (item.probe !== null && typeof item.probe === 'object') ? item.probe : null
  const probeRounds = num(probe?.rounds)
  const probeSignals = objectList(probe?.signals)
  const reviewerRounds = num(item.reviewerToolRounds)
  const reviewerLimitHit = item.reviewerToolLimitHit === true
  const source = text(item.source)
  const usage = (item.usage !== null && typeof item.usage === 'object') ? item.usage : null
  const hasAiEvidence = usage !== null
    || reviewed.length > 0 || trusted.length > 0 || unresolved.length > 0
    || reviewerRounds > 0 || reviewerReads.length > 0 || probeRounds > 0
    || source === 'ai' || source === 'cache' || source === 'ledger'
  const sandbox = (item.sandbox !== null && typeof item.sandbox === 'object') ? item.sandbox : null
  const originalRecord = (sandbox?.original !== null && typeof sandbox?.original === 'object'
    && typeof sandbox?.original?.decision === 'string')
    ? {
        decision: text(sandbox.original.decision),
        source: text(sandbox.original.source),
        reason: text(sandbox.original.reason),
      }
    : null
  const overriddenBySandbox = originalRecord !== null || (source === 'sandbox' && hasAiEvidence)
  const inferredOriginal = originalRecord === null && overriddenBySandbox
  const original = originalRecord !== null
    ? originalRecord
    : (source === 'ai' || source === 'cache' || source === 'ledger')
      ? { decision: text(item.decision), source, reason: text(item.reason) }
      : (inferredOriginal ? { decision: 'allow', source: 'ai', reason: '' } : null)

  const present = hasAiEvidence || reviewed.length > 0 || trusted.length > 0 || unresolved.length > 0
    || referenced.length > 0 || refs.length > 0 || reviewerReads.length > 0 || probeRounds > 0
    || analyses.length > 0 || analysisFailures.length > 0 || source === 'review-failure'
  const summary: any = {
    reviewed: reviewed.length,
    trusted: trusted.length,
    unresolved: unresolved.length,
    referenced: referenced.length,
    refs: refs.length,
    reviewerRounds,
    reviewerReads: reviewerReads.length,
    reviewerLimitHit,
    probeRounds,
    probeSignals: probeSignals.length,
    analyses: analyses.length,
    analysisReused: analyses.filter((row?: any) => row !== null && typeof row === 'object' && row.reused === true).length,
    analysisFailures: analysisFailures.length,
  }
  if (!present) {
    return {
      present: false,
      original: null,
      overriddenBySandbox: false,
      inferredOriginal: false,
      rows: [],
      scripts: [],
      summary,
      analysis: { analyses: [], failures: [], budgetMs: null },
    }
  }

  /** @type {Map<string, any>} */
  const map = new Map()
  const ensure = (path?: any) => {
    const key = scriptKeyOf(path)
    if (key === '') return null
    let row = map.get(key)
    if (row === undefined) {
      row = {
        path: text(path),
        methods: [],
        sha256: '',
        size: null,
        hasReasonTag: null,
        detail: '',
        reviewerRead: false,
        unresolved: false,
        analysis: null,
        analysisFailure: '',
      }
      map.set(key, row)
    }
    return row
  }
  const addMethod = (row?: any, label?: any) => {
    if (row !== null && label !== '' && !row.methods.includes(label)) row.methods.push(label)
  }
  const takeHash = (row?: any, target?: any) => {
    if (typeof row?.sha256 === 'string' && row.sha256 !== '' && target.sha256 === '') target.sha256 = row.sha256
    const size = Number(row?.size)
    if (Number.isFinite(size) && size >= 0 && target.size === null) target.size = Math.trunc(size)
    if (typeof row?.hasReasonTag === 'boolean' && target.hasReasonTag === null) target.hasReasonTag = row.hasReasonTag
  }

  for (const row of reviewed) {
    const target = ensure(scriptPathOf(row))
    if (target === null) continue
    addMethod(target, '正文随送审（自动读取）')
    takeHash(row, target)
  }
  for (const row of trusted) {
    const target = ensure(scriptPathOf(row))
    if (target === null) continue
    addMethod(target, '脚本档案复用（哈希未变）')
    takeHash(row, target)
    const why = text(row?.reason) || text(row?.summary)
    if (why !== '' && target.detail === '') target.detail = shorten(why, 160)
  }
  for (const row of referenced) {
    const target = ensure(scriptPathOf(row))
    if (target === null) continue
    if (!target.methods.includes('正文随送审（自动读取）') && !target.methods.includes('脚本档案复用（哈希未变）')) {
      addMethod(target, '正文随送审（自动读取）')
    }
    takeHash(row, target)
  }
  for (const row of unresolved) {
    const target = ensure(scriptPathOf(row))
    if (target === null) continue
    target.unresolved = true
    const why = text(row?.reason)
    if (why !== '' && target.detail === '') target.detail = `正文读不到（${why}）`
    addMethod(target, why === '' ? '正文读不到' : `正文读不到（${why}）`)
  }
  for (const ref of refs) {
    const target = ensure(scriptPathOf(ref))
    if (target === null) continue
    if (target.methods.length === 0) {
      const kind = text(ref?.kind)
      addMethod(target, kind === '' ? '仅识别到引用' : `仅识别到引用（${SCRIPT_KIND_LABELS[kind] ?? kind}）`)
    }
  }
  for (const read of reviewerReads) {
    // 只给已识别的脚本打标；审查员读的非脚本文件由「工具读取的文件」一行单列。
    const target = map.get(scriptKeyOf(scriptPathOf(read)))
    if (target === undefined) continue
    target.reviewerRead = true
    const bytes = Number(read?.bytes)
    if (Number.isFinite(bytes) && bytes >= 0 && target.size === null) target.size = Math.trunc(bytes)
  }
  for (const row of analyses) {
    if (row === null || typeof row !== 'object') continue
    const target = ensure(scriptPathOf(row))
    if (target === null) continue
    const detail = (row.analysis !== null && typeof row.analysis === 'object') ? row.analysis : {}
    const reused = row.reused === true
    addMethod(target, reused ? '子会话分析复用（档案未过期）' : '子会话只读分析完成')
    takeHash(row, target)
    target.analysis = {
      reused,
      analyzedAt: text(row.analyzedAt),
      expiresAt: text(row.expiresAt),
      purpose: shorten(detail.purpose, 600),
      mechanism: shorten(detail.mechanism, 2500),
      summary: shorten(detail.summary, 500),
      risks: Array.isArray(detail.risks)
        ? detail.risks.filter((item?: any) => typeof item === 'string' && item !== '').slice(0, 8).map((item?: any) => shorten(item, 300))
        : [],
      model: shorten(detail.model, 120),
    }
  }
  for (const row of analysisFailures) {
    if (row === null || typeof row !== 'object') continue
    const target = ensure(scriptPathOf(row))
    if (target === null) continue
    const why = shorten(row.error, 300)
    target.analysisFailure = why === '' ? '未知错误' : why
    addMethod(target, '子会话分析失败')
    if (why !== '' && target.detail === '') target.detail = `分析失败（${why}）`
  }

  const conclusionOf = (row?: any) => {
    if (original === null) return row.unresolved ? '未核验' : '—'
    if (row.unresolved) return '未核验（正文读不到）'
    const base = `${decisionLabel(original.decision)}（${sourceLabel(original.source)}）`
    return overriddenBySandbox ? `${base} → 沙箱拒绝` : base
  }
  const scripts = [...map.values()].map((row?: any) => {
    const segments = [
      row.path,
      row.methods.length > 0 ? row.methods.join('、') : '未核验',
      row.sha256 !== '' ? `sha256 ${row.sha256.slice(0, 12)}…` : '',
      row.size !== null ? `${row.size} 字节` : '',
      row.hasReasonTag === true ? '含原因标记' : (row.hasReasonTag === false ? '无原因标记' : ''),
      `结论：${conclusionOf(row)}`,
      row.reviewerRead && !row.methods.some((method?: any) => method.indexOf('审查员工具') >= 0) ? '另经审查员工具读取' : '',
      row.detail,
    ].filter((part?: any) => part !== '')
    return {
      path: row.path,
      methods: row.methods,
      sha256: row.sha256,
      size: row.size,
      hasReasonTag: row.hasReasonTag,
      reviewerRead: row.reviewerRead,
      unresolved: row.unresolved,
      conclusion: conclusionOf(row),
      analysis: row.analysis,
      analysisFailure: row.analysisFailure,
      label: segments.join(' · '),
    }
  })

  const rows: any = []
  if (original !== null) {
    let verdict = `${decisionLabel(original.decision)}（${sourceLabel(original.source)}）`
    if (inferredOriginal) verdict += '；旧日志未单独记录原结论，由沙箱覆写规则推断'
    if (overriddenBySandbox) verdict += `；最终 ${decisionLabel(text(item.decision))}（${sourceLabel(text(item.source))}）；沙箱覆写，最终理由见判定理由`
    rows.push({ label: '审查结论', value: verdict })
    if (original.reason !== '') rows.push({ label: '原审查理由', value: shorten(original.reason, 400) })
  } else if (source === 'review-failure') {
    rows.push({ label: '审查结论', value: '审查失败，未产生脚本核验结论' })
  } else {
    rows.push({ label: '审查结论', value: '未经过 AI 审查（规则层直判），无脚本核验结论' })
  }
  const methodParts: any = []
  if (reviewed.length > 0) methodParts.push(`正文随送审 ${reviewed.length} 个（自动读取，无需审查员调用工具）`)
  if (trusted.length > 0) methodParts.push(`脚本档案复用 ${trusted.length} 个（内容哈希未变，未重复送审）`)
  if (unresolved.length > 0) methodParts.push(`正文读不到 ${unresolved.length} 个`)
  if (referenced.length > 0 && reviewed.length === 0) methodParts.push(`正文随送审 ${referenced.length} 个（旧日志记录）`)
  if (methodParts.length > 0) rows.push({ label: '脚本核验', value: methodParts.join('；') })
  else if (hasAiEvidence) rows.push({ label: '脚本核验', value: '未识别到脚本引用（本次调用没有指向脚本文件）' })
  if (hasAiEvidence) {
    rows.push({
      label: '审查员工具读取',
      value: reviewerRounds > 0
        ? `只读工具 ${reviewerRounds} 轮，读取 ${reviewerReads.length} 个文件${reviewerLimitHit ? '（已触顶）' : ''}`
        : '未使用（0 轮）',
    })
    if (reviewerReads.length > 0) {
      rows.push({
        label: '工具读取的文件',
        value: reviewerReads
          .map((read?: any) => {
            const bytes = Number(read?.bytes)
            return `${scriptPathOf(read) || '未知路径'}${Number.isFinite(bytes) ? `（${Math.trunc(bytes)} 字节）` : ''}`
          })
          .join('、'),
      })
    }
    rows.push({
      label: '只读探测',
      value: probeRounds > 0 ? `${probeRounds} 轮，信号 ${probeSignals.length} 条` : '未使用（0 轮）',
    })
    if (probeSignals.length > 0) {
      rows.push({
        label: '探测信号',
        value: probeSignals
          .map((signal?: any) => `[${text(signal?.level) || 'info'}] ${shorten(signal?.message, 120)}`)
          .join('；'),
      })
    }
  }
  if (analyses.length > 0 || analysisFailures.length > 0) {
    const reused = analyses.filter((row?: any) => row !== null && typeof row === 'object' && row.reused === true).length
    const fresh = analyses.length - reused
    const parts: any = [`子会话只读分析 ${analyses.length} 个（新分析 ${fresh}、复用缓存 ${reused}）`]
    if (analysisFailures.length > 0) parts.push(`失败 ${analysisFailures.length} 个`)
    if (analysisBudgetMs !== null) parts.push(`放宽审查超时预算 ${analysisBudgetMs} ms`)
    rows.push({ label: '长脚本分析', value: parts.join('；') })
    for (const row of analyses) {
      if (row === null || typeof row !== 'object') continue
      const detail = (row.analysis !== null && typeof row.analysis === 'object') ? row.analysis : {}
      const flags = [
        row.reused === true ? '复用缓存' : '新分析',
        row.expiresAt ? `有效期至 ${text(row.expiresAt)}` : '',
      ].filter((part?: any) => part !== '')
      const risks = Array.isArray(detail.risks) && detail.risks.length > 0 ? detail.risks.join('；') : '未列明'
      rows.push({
        label: `脚本分析：${shorten(row.path, 120)}`,
        value: [
          flags.length > 0 ? `[${flags.join('，')}]` : '',
          detail.purpose ? `用途：${shorten(detail.purpose, 300)}` : '',
          detail.mechanism ? `机制：${shorten(detail.mechanism, 600)}` : '',
          detail.summary ? `摘要：${shorten(detail.summary, 300)}` : '',
          `风险：${shorten(risks, 400)}`,
        ].filter((part?: any) => part !== '').join('；'),
      })
    }
    for (const row of analysisFailures) {
      if (row === null || typeof row !== 'object') continue
      rows.push({
        label: `分析失败：${shorten(row.path, 120)}`,
        value: shorten(row.error, 300) || '未知错误',
      })
    }
  }

  return {
    present: true,
    original: original === null ? null : { decision: original.decision, source: original.source, reason: original.reason },
    overriddenBySandbox,
    inferredOriginal,
    rows,
    scripts,
    summary,
    analysis: { analyses, failures: analysisFailures, budgetMs: analysisBudgetMs },
  }
}

/**
 * 审计记录里的原始参数（argsRaw）→ 抽屉展示文本。
 * 记录时若被 auditArgsMaxChars 截断，则展示截断文本并标记；否则按原值美化。
 * @param {unknown} value
 * @returns {{text: string, chars: number, truncated: boolean}}
 */
export function rawArgsText(value?: any) {
  if (value !== null && typeof value === 'object' && value.truncated === true && typeof value.text === 'string') {
    const chars = Number.isFinite(Number(value.chars)) ? Math.trunc(Number(value.chars)) : value.text.length
    return { text: value.text, chars, truncated: true }
  }
  if (typeof value === 'string') return { text: value, chars: value.length, truncated: false }
  try {
    const out = JSON.stringify(value, null, 2) ?? text(value)
    return { text: out, chars: out.length, truncated: false }
  } catch {
    const out = text(value)
    return { text: out, chars: out.length, truncated: false }
  }
}

/**
 * 审计行 + 服务端补充字段 → 详情抽屉视图模型（ast/usage/marks/trust/ledger 缺失均不报错）。
 * @param {object} [entry]
 * @param {{marks?: object, related?: object, full?: object|null, offsetMinutes?: number|null}} [extras]
 * @returns {object}
 */
/** 沙箱层的判定摘要：确定写/删与拒绝原因，或「无法判定（交后续层）」。 */
function describeSandboxVerdict(sandbox?: any): string {
  if (sandbox === null || typeof sandbox !== 'object') return '—'
  const effect = text(sandbox.effect)
  const base = effect === 'write'
    ? '写入'
    : effect === 'delete'
      ? '删除'
      : effect === 'unknown'
        ? '无法判定（不拦截，交后续层）'
        : (effect || '—')
  const reject = text(sandbox.wouldReject)
  if (reject === 'read-only') return `${base} · 只读模式必拒`
  if (reject === 'outside-write') return `${base} · 工作区外写将拒`
  const outside = Array.isArray(sandbox.outside)
    ? sandbox.outside.map((value?: any) => text(value)).filter((value?: any) => value !== '')
    : []
  return outside.length > 0 ? `${base} · 候选越界 ${outside.slice(0, 3).join('、')}` : base
}

export function toDetailVM(entry: any = {}, extras: any = {}) {
  const item = (entry !== null && typeof entry === 'object') ? entry : {}
  const offset = extras.offsetMinutes === undefined ? null : extras.offsetMinutes
  const related = (extras.related !== null && typeof extras.related === 'object') ? extras.related : {}
  const marks = (extras.marks !== null && typeof extras.marks === 'object')
    ? extras.marks
    : ((item.marks !== null && typeof item.marks === 'object') ? item.marks : {})
  const trust = (related.trust !== null && typeof related.trust === 'object')
    ? related.trust
    : ((item.trust !== null && typeof item.trust === 'object') ? item.trust : {})
  const ledger = (related.ledger !== null && typeof related.ledger === 'object')
    ? related.ledger
    : ((item.ledger !== null && typeof item.ledger === 'object') ? item.ledger : {})
  const args = clipText(item.args, 0)
  const rawArgs = (item.argsRaw === undefined || item.argsRaw === null) ? null : rawArgsText(item.argsRaw)
  const reason = clipText(item.reason, 0)
  const index = Number.isInteger(item.i) ? item.i : (Number.isFinite(Number(item.i)) ? Math.trunc(Number(item.i)) : -1)
  const ms = Number(item.ms)
  return {
    id: `${text(item.sid)}:${index}`,
    title: `${text(item.tool) || '—'} · ${decisionLabel(text(item.decision))}`,
    subtitle: `${text(item.date) || '—'} ${formatStamp(item.ts, offset)} · ${sessionDisplay(item)} #${index}`,
    rows: [
      { label: '时间', value: formatStamp(item.ts, offset) },
      { label: '工具', value: text(item.tool) || '—' },
      { label: '会话', value: sessionDisplay(item) },
      { label: '作用域', value: text(item.scope) || '—' },
      { label: '决策', value: decisionLabel(text(item.decision)) },
      { label: '来源', value: sourceLabel(text(item.source)) },
      { label: '插件模式', value: modeLabel(item.mode) },
      { label: '沙箱模式', value: text(item.sandboxMode) || '—' },
      { label: '沙箱判定', value: describeSandboxVerdict(item.sandbox) },
      { label: '耗时', value: Number.isFinite(ms) ? `${Math.trunc(ms)} ms` : '—' },
      { label: '规则', value: text(item.rule) || text(item.ruleId) || '—' },
      { label: '参数哈希', value: text(item.argsSha) || '—' },
      { label: '误判标记', value: marks.misjudge === true ? '已标记' : '未标记' },
      { label: '信任规则', value: trust.covered === true ? '已覆盖' : '未覆盖' },
      { label: '脚本档案', value: ledger.exists === true ? '已建档' : '未建档' },
      { label: '用量', value: usageText(item.usage) },
    ],
    args: rawArgs !== null
      ? { label: rawArgs.truncated ? '参数（原始，已截断）' : '参数（原始）', text: rawArgs.text, chars: rawArgs.chars, empty: rawArgs.text === '' }
      : { label: '参数（已打码）', text: args.text, chars: args.chars, empty: args.text === '' },
    reason: { label: '判定理由', text: reason.text, chars: reason.chars, empty: reason.text === '' },
    context: contextView(item, extras.full ?? null),
    ast: describeAst(item.ast),
    outside: Array.isArray(item.outside) ? item.outside.map((value?: any) => text(value)).filter((value?: any) => value !== '') : [],
    // v0.9.8：审查识别到的脚本/路径（raw/absolute/kind），用来复查「是否读对了脚本位置」。
    scriptRefs: Array.isArray(item.scriptRefs)
      ? item.scriptRefs
        .map((ref?: any) => {
          const row = (ref !== null && typeof ref === 'object') ? ref : {}
          const path = text(row.absolute) || text(row.raw)
          if (path === '') return null
          const kind = text(row.kind)
          return { path, kind, label: kind === '' ? path : `${path}（${kind}）` }
        })
        .filter((row?: any) => row !== null)
      : [],
    // v0.9.43：脚本核验结论（正文随送审 / 档案复用 / 正文读不到 / 审查员工具与探测）。
    scriptVerification: scriptVerificationView(item, extras.full ?? null),
    marks: { misjudge: marks.misjudge === true, note: text(marks.note), at: text(marks.at) },
    trust: { covered: trust.covered === true, rules: num(trust.rules) },
    ledger: { exists: ledger.exists === true, decision: text(ledger.decision), path: text(ledger.path), sha256: text(ledger.sha256) },
  }
}

/**
 * 解包统一 envelope（§5.1）。
 * @param {unknown} payload
 * @returns {{ok: boolean, data: object|null, page: object|null, error: {code: string, message: string, detail: unknown}|null}}
 */
export function unwrapEnvelope(payload?: any) {
  if (payload !== null && typeof payload === 'object') {
    const body = payload
    if (body.ok === true) {
      return {
        ok: true,
        data: (body.data !== null && typeof body.data === 'object') ? body.data : {},
        page: (body.page !== null && typeof body.page === 'object') ? body.page : null,
        error: null,
      }
    }
    const error = (body.error !== null && typeof body.error === 'object') ? body.error : {}
    return {
      ok: false,
      data: null,
      page: null,
      error: {
        code: text(error.code) || 'internal',
        message: text(error.message),
        detail: error.detail ?? null,
      },
    }
  }
  return { ok: false, data: null, page: null, error: { code: 'internal', message: '响应格式不正确', detail: null } }
}

/**
 * 错误 → 中文提示（§5.2 错误码全覆盖）。
 * @param {{code?: string, message?: string, detail?: unknown}} [error]
 * @returns {string}
 */
export function errorText(error: any = {}) {
  const source = (error !== null && typeof error === 'object') ? error : {}
  const code = text(source.code)
  const message = text(source.message)
  const detail = (source.detail !== null && typeof source.detail === 'object') ? source.detail : {}
  const hint = text(detail.hint)
  if (code === 'forbidden') return FORBIDDEN_TEXT
  if (code === 'bad_request') return `参数不合法：${hint || message || '请检查筛选条件'}`
  if (code === 'need_path') return '需要脚本绝对路径：请粘贴该脚本的完整路径后重试'
  if (code === 'not_found') return '记录不存在或已被清理'
  if (code === 'conflict') return message || '操作冲突，请刷新后重试'
  if (code === 'method_not_allowed') return '请求方法不被允许'
  if (code === 'unsupported_media_type') return '请求体必须为 JSON'
  if (code === 'internal') return `服务端读取失败：${message || '未知错误'}`
  return message || '请求失败'
}

/** 从「送审上下文」文本里拆出 `<tool-call-data>` 里的 JSON（解析失败返回 null）。 */
export function parseReviewContext(text?: any) {
  const raw = typeof text === 'string' ? text : ''
  const match = /<tool-call-data>\s*([\s\S]*?)\s*<\/tool-call-data>/u.exec(raw)
  if (match === null) return null
  try {
    const data = JSON.parse(match[1])
    return (data !== null && typeof data === 'object') ? data : null
  } catch {
    return null
  }
}
