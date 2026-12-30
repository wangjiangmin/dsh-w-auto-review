/**
 * src/review/payload.ts —— 迁移自旧 lib/review.js（1404-1731, 1937-2007）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { addSignals, createSignal, orderSignals } from '../shared/signals.js';
import { hasReasonTagOf } from './decision.js';
import { buildContextWindow } from './context-window.js';
import { DEFAULT_ARGS_BUDGET_BYTES, DEFAULT_SCRIPT_PREVIEW_BYTES } from './limits.js';
import { injectionFlags, renderPayload } from './prompt.js';
import { loadRules } from './rules-loader.js';
import { INTERPRETERS, referencedScriptsOf, shellTokens } from './script-refs.js';
import { collectScriptPreviews, readPreviewHead, resolveCwd } from './script-previews.js';

/**
 * 构造审查 payload（契约 §5 的字段集）。
 * @param {any} exec ToolExecution
 * @param {any} ctx 插件上下文
 * @param {any} config 插件配置
 * @param {AbortSignal} [signal] 可选；默认取 `exec.signal`
 * @returns {Promise<{
 *   tool: string,
 *   arguments: string,
 *   cwd: string,
 *   scriptPreview?: string,
 *   referencedScripts?: Array<{path: string, preview: string}>,
 *   recent: Array<{role: string, text: string}>,
 *   suspicious: string[],
 * }>}
 */
export async function buildPayload(exec, ctx, config, signal, hints) {
    const rules = await loadRules();
    const budget = Number(config?.argumentsBudgetBytes) > 0
        ? Math.floor(Number(config.argumentsBudgetBytes))
        : DEFAULT_ARGS_BUDGET_BYTES;
    const argsText = rules.safeJson(exec?.arguments, budget);
    const cwd = await resolveCwd(exec, ctx, signal ?? exec?.signal);
    const session = exec?.agent?.session ?? exec?.session;
    // v0.7.2（B）：意图线索只带「最近一条 assistant 可见文本」，不含思考；
    // 字符上限 600（config.contextIntentMaxChars），并从 recent 预算里借，不整体撑大 payload。
    const intentEnabled = config?.contextIntent !== false;
    const intentMaxRaw = config?.contextIntentMaxChars;
    const intentMax = Number.isFinite(intentMaxRaw) && intentMaxRaw > 0 ? Math.floor(intentMaxRaw) : 600;
    // 执行方自述的意图：ops_* 工具强制要求 description，官方 bash/pwsh 没有这个参数。
    const declared = declaredIntentOf(exec);
    const declaredText = declared !== undefined
        ? declared
        : (typeof hints?.declaredIntent === 'string' && hints.declaredIntent !== '' ? hints.declaredIntent : undefined);
    // v0.2 上下文窗口：消息归一化、预算裁剪、本轮工具调用摘要与意图候选一次构造。
    const contextWin = buildContextWindow(session, config, { exec, intentEnabled, intentMax, declaredText });
    const recent = contextWin.recent;
    /** @type {any} */
    const payload: Record<string, any> = {
        tool: typeof exec?.name === 'string' ? exec.name : '',
        arguments: argsText,
        cwd,
        recent,
        recentOmitted: contextWin.recentOmitted,
        latestRoundToolCalls: contextWin.latestRoundToolCalls,
        latestRoundToolCallsOmitted: contextWin.latestRoundToolCallsOmitted,
        suspicious: [],
    };
    if (contextWin.contextUnavailable)
        payload.contextUnavailable = true;
    // 规则层算出的越界路径：让模型知道「这次动作伸出了工作区」，必须给理由（用户策略 2026-12-04）。
    if (typeof hints?.workspaceRoot === 'string' && hints.workspaceRoot !== '') {
        payload.workspaceRoot = hints.workspaceRoot;
    }
    if (typeof hints?.riskSummary === 'string' && hints.riskSummary !== '') {
        payload.riskSummary = hints.riskSummary;
    }
    // 上一层的结构化事实原样下发（0.6.0）：不压缩成一句话，也不替换命令原文。
    if (hints?.facts !== undefined && hints.facts !== null) {
        payload.astFacts = hints.facts;
    }
    if (Array.isArray(hints?.outside) && hints.outside.length > 0) {
        payload.outsideWorkspace = hints.outside;
    }
    // 沙箱层无法静态确认效果时的观察记录（effect 恒为 unknown；不是「已放行」背书）。
    if (hints?.sandbox !== undefined && hints.sandbox !== null) {
        payload.sandbox = hints.sandbox;
    }
    /** @type {Array<{path: string, reason: string}>} */
    const unresolvedScripts = [];
    const scriptPath = rules.scriptPathOf(exec);
    if (typeof scriptPath === 'string' && scriptPath !== '') {
        const absolute = path.isAbsolute(scriptPath)
            ? scriptPath
            : path.resolve(cwd === '' ? process.cwd() : cwd, scriptPath);
        const preview = await readPreviewHead(absolute, config?.scriptPreviewBytes ?? DEFAULT_SCRIPT_PREVIEW_BYTES);
        if (preview !== undefined)
            payload.scriptPreview = preview;
        else {
            let stat;
            try {
                stat = await fsp.stat(absolute);
            }
            catch {
                stat = undefined;
            }
            // 与命令行推断同规则：不存在 = 命令会失败，不算盲审；存在但读不到才上报。
            if (stat !== undefined)
                unresolvedScripts.push({ path: absolute, reason: stat.isFile() ? 'unreadable' : 'not-a-file' });
        }
    }
    // `bash x.sh` / `node build.mjs` 这类：命令行只有文件名，正文必须一起送审，否则等于盲审。
    const { previews: scripts, unresolved, refs: scriptRefs, signals: scriptSignals, skipped: scriptsSkipped } = await collectScriptPreviews(exec, cwd, config, {}, {
        readonlyShell: hints?.readonlyShell,
        readonlyRuleId: hints?.readonlyRuleId,
    });
    if (scriptsSkipped !== undefined)
        payload.scriptsSkipped = scriptsSkipped;
    /** @type {Array<any>} */
    const signals = [];
    addSignals(signals, ...(Array.isArray(scriptSignals) ? scriptSignals : []));
    addSignals(signals, ...(Array.isArray(hints?.signals) ? hints.signals : []));
    // 「不删原始信息」：解析不出来/不存在/不是文件/为空的引用也照原样交给 AI。
    if (scriptRefs.length > 0)
        payload.scriptRefs = scriptRefs;
    const ledger = hints?.ledger;
    if (scripts.length > 0) {
        if (ledger !== undefined && ledger !== null && ledger.enabled === true) {
            /** @type {Array<any>} */
            const trusted = [];
            /** @type {Array<any>} */
            const fresh = [];
            for (const item of scripts) {
                const hit = ledger.lookup(item.sha256);
                if (hit === undefined) {
                    fresh.push(item);
                    continue;
                }
                // 档案复用只看内容哈希，不再比对「当时目标」：函数功能一致即可复用。
                trusted.push({
                    path: item.path,
                    sha256: item.sha256,
                    size: item.size,
                    source: hit.source,
                    reviewedAt: hit.reviewedAt,
                    reason: hit.reason,
                    summary: hit.summary,
                    hits: hit.hits,
                });
            }
            if (fresh.length > 0)
                payload.referencedScripts = fresh;
            if (trusted.length > 0)
                payload.trustedScripts = trusted;
            payload.scriptsReviewed = fresh.map((item) => ({
                path: item.path,
                sha256: item.sha256,
                size: item.size,
                hasReasonTag: hasReasonTagOf(item.text, config),
            }));
        }
        else {
            payload.referencedScripts = scripts;
            payload.scriptsReviewed = scripts.map((item) => ({
                path: item.path,
                sha256: item.sha256,
                size: item.size,
                hasReasonTag: hasReasonTagOf(item.text, config),
            }));
        }
    }
    unresolvedScripts.push(...unresolved);
    if (unresolvedScripts.length > 0)
        payload.unresolvedScripts = unresolvedScripts;
    if (declared !== undefined) {
        payload.declaredIntent = declared;
        // 0.6.0：意图**原文**交给 AI，插件自己不做任何"充分/空洞"的判断。
        const hint = intentHintOf(declared);
        if (hint !== undefined)
            payload.intentHint = { chars: hint.chars, hint: hint.hint };
    }
    else if (typeof hints?.declaredIntent === 'string') {
        payload.declaredIntent = hints.declaredIntent;
    }
    // 旧调用方可能仍传 intentNote（0.5.x 的硬门文案）：只作为原文保留，不再产生信号。
    const intentNote = hints?.intentNote;
    if (intentNote !== undefined)
        payload.intentNote = intentNote;
    // v0.7.2（B）：把「执行方打算做什么」带进 payload。优先用工具自述（declaredIntent），
    // 没有自述时用最近一条 assistant 可见文本；两者都在且重复时只留一份。
    const assistantCandidate = contextWin.intentCandidate;
    const assistantText = contextWin.intentLastAssistant;
    if (intentEnabled && (declaredText !== undefined || assistantCandidate !== undefined)) {
        payload.intentContext = { source: assistantCandidate !== undefined ? 'assistant' : 'declared', maxChars: intentMax };
        if (declaredText !== undefined)
            payload.intentContext.declaredIntent = declaredText.slice(0, intentMax);
        if (assistantText !== undefined)
            payload.intentContext.lastAssistantText = assistantText;
    }
    /** @type {Set<string>} */
    const suspicious = new Set();
    for (const label of injectionFlags(argsText))
        suspicious.add(label);
    if (typeof payload.scriptPreview === 'string') {
        for (const label of injectionFlags(payload.scriptPreview))
            suspicious.add(label);
    }
    for (const item of payload.referencedScripts ?? []) {
        for (const label of injectionFlags(item.preview))
            suspicious.add(label);
    }
    for (const item of recent) {
        for (const label of injectionFlags(item.text))
            suspicious.add(label);
    }
    if (typeof payload.intentContext?.lastAssistantText === 'string') {
        for (const label of injectionFlags(payload.intentContext.lastAssistantText))
            suspicious.add(label);
    }
    payload.suspicious = [...suspicious];
    // 各层「识别」到的可疑点：只上报，不参与判定（用户 2026-12-08：层是告警器，不是过滤器）。
    const ordered = orderSignals(signals);
    if (ordered.length > 0)
        payload.signals = ordered;
    return payload;
}
/**
 * 档案命中时的快速通道：命令就是「执行一个已审阅且未变更的脚本」时，不必再花一次模型调用。
 *
 * 保守条件（任一不满足就回到正常审查）：
 *   · 命令里出现管道 / 串联 / 命令替换 → 不是单纯执行；
 *   · 存在任何未建档或未读到的脚本；
 *   · 识别不到解释器（不是 `bash x.sh` 这类形态）。
 *
 * @param {any} exec
 * @param {any} payload
 * @param {any} config
 * @returns {{decision: 'allow', reason: string, trustedScripts: any[], bypass: true} | undefined}
 */
/**
 * 执行方自述意图（ops_* 工具强制要求 description；官方 bash/pwsh 没这个参数）。
 * @param {any} exec
 * @returns {string | undefined}
 */
export function declaredIntentOf(exec) {
    const args = exec?.arguments;
    if (args === null || typeof args !== 'object')
        return undefined;
    for (const key of ['description', 'intent', 'purpose']) {
        const value = args[key];
        if (typeof value === 'string' && value.trim() !== '')
            return value.trim().slice(0, 300);
    }
    return undefined;
}
/**
 * 执行方自述意图的**原文转述**（0.6.0 起）。
 *
 * 旧 `intentNoteOf()` 把「说明过短/太笼统」当成硬条件，宿主据此直接 return
 * `ask`（`【执行方说明过短】`），等于用一条正则替 AI 做了"该不该放行"的决定。
 * 用户 2026-12-08 明确要求：**意图判断交给 AI，不能靠正则。**
 *
 * 0.6.0 再收紧一步：连"有没有点名对象/有没有说目的"这种正则判断也不再做，
 * 只把原文和字数**原样**交给 AI —— 少一个正则，就少一处"用关键词判人品"。
 *
 * @param {string | undefined} declared
 * @returns {{ declared: string, chars: number, hint: string } | undefined}
 */
export function intentHintOf(declared) {
    const text = typeof declared === 'string' ? declared.trim() : '';
    if (text === '')
        return undefined;
    const clipped = text.length > 400 ? `${text.slice(0, 400)}…` : text;
    return { declared: text, chars: text.length, hint: `执行方自述意图（${text.length} 字，原文，未经判定）：「${clipped}」` };
}
/**
 * @deprecated 0.6.0 起不再参与判定，仅保留给旧调用方/测试。请用 `intentHintOf()`。
 * @param {string | undefined} declared
 * @param {number} [_minChars]
 */
export function intentNoteOf(declared, _minChars) {
    // 0.6.0 删除意图硬门后这里已无判定语义；保留导出只为不让旧调用方 import 报错。
    const hint = intentHintOf(declared);
    if (hint === undefined)
        return { chars: 0, tooThin: false, missing: [], hint: '执行方没有给出说明（工具 description 为空）' };
    return { chars: hint.chars, tooThin: false, missing: [], hint: hint.hint };
}
export function ledgerBypassOf(exec: any, payload: any, config: any): any {
    if (config?.scriptLedger?.bypassReview === false)
        return undefined;
    const trusted = Array.isArray(payload?.trustedScripts) ? payload.trustedScripts : [];
    if (trusted.length === 0)
        return undefined;
    if (Array.isArray(payload?.referencedScripts) && payload.referencedScripts.length > 0)
        return undefined;
    if (Array.isArray(payload?.unresolvedScripts) && payload.unresolvedScripts.length > 0)
        return undefined;
    const command = exec?.arguments?.command;
    if (typeof command !== 'string' || command === '')
        return undefined;
    if (/[|;&`]|\$\(/u.test(command))
        return undefined;
    const cwd = typeof payload?.cwd === 'string' ? payload.cwd : '';
    const files = referencedScriptsOf(exec?.arguments, cwd, 5);
    if (files.length === 0)
        return undefined;
    const known = new Set(trusted.map((item) => String(item?.path ?? '').toLowerCase()));
    for (const file of files) {
        if (!known.has(file.toLowerCase()))
            return undefined;
    }
    const tokens = shellTokens(command);
    const hasInterpreter = tokens.some((token) => {
        const bare = String(token).toLowerCase().replace(/\.(exe|cmd|bat)$/u, '');
        return INTERPRETERS.has(bare);
    });
    if (!hasInterpreter)
        return undefined;
    const names = trusted.map((item) => `${item.path}（sha256 ${String(item.sha256 ?? '').slice(0, 12)}…）`).join('、');
    return {
        decision: 'allow',
        bypass: true,
        trustedScripts: trusted,
        reason: `脚本档案命中：${names} 已审阅且内容未变更，本次只是执行该脚本，未重复送审全文。`,
    };
}
