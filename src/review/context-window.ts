/**
 * src/review/context-window.ts —— 迁移自旧 lib/context-window.js（130-483）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import { describeCall, redactSecrets } from '../shared/describe-call.js';

import { trimMiddle } from '../shared/text.js';

export { trimMiddle };

/** 与 config.js 默认值保持一致；仅在缺少 config 字段时兜底。 */
export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
    messages: 10,
    dialogChars: 16000,
    toolChars: 4000,
    toolCalls: 10,
    maxChars: 24000,
});
export const DEFAULT_CONTEXT_MESSAGE_MAX_CHARS = 1200;
export const DEFAULT_CONTEXT_CODE_BLOCK_MAX_LINES = 20;
/** 人类消息来源白名单（DSH 宿主 user/message 的 source.kind）。 */
export const HUMAN_SOURCE_KINDS = new Set(['user', 'schedule']);
/** 每个会话一次性的 warn 去重（避免 deriveMessages 失败每轮刷屏）。 */
const warned = new WeakMap();
function warnOnce(session, key, text) {
    const target = session !== null && (typeof session === 'object' || typeof session === 'function') ? session : null;
    if (target !== null) {
        let set = warned.get(target);
        if (set === undefined) {
            set = new Set();
            warned.set(target, set);
        }
        if (set.has(key))
            return;
        set.add(key);
    }
    try {
        console.warn(`[wjm-auto-review] ${text}`);
    }
    catch {
        // 日志失败不影响审查
    }
}
/**
 * 判断 user 消息是否来自「人类用户」。
 * 有 source 时必须在白名单内（fail-closed：新注入通道默认排除）；无 source 的旧会话/桩按人类处理。
 * @param {any} message
 * @returns {boolean}
 */
export function isHumanSource(message) {
    if (message?.source === undefined)
        return message?.role === 'user';
    return HUMAN_SOURCE_KINDS.has(message.source?.kind);
}
/**
 * 从一条消息里抽取纯文本内容（只保留 text 部分）。
 * @param {any} message
 * @returns {string}
 */
export function messageText(message) {
    if (message === null || typeof message !== 'object')
        return '';
    if (typeof message.text === 'string')
        return message.text;
    const content = message.content;
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    /** @type {string[]} */
    const parts = [];
    for (const part of content) {
        if (part === null || typeof part !== 'object')
            continue;
        if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string') {
            parts.push(part.text);
        }
    }
    return parts.join('\n');
}
/**
 * 解析预算配置，兼容旧字段 turns（仅当 messages 未显式配置时生效：messages = turns × 2）。
 * @param {any} config
 */
export function resolveContextBudget(config) {
    const raw = config?.contextBudget ?? {};
    const nonNegative = (value) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined);
    const positive = (value) => {
        const n = nonNegative(value);
        return n !== undefined && n > 0 ? n : undefined;
    };
    let messages = positive(raw.messages);
    if (messages === undefined) {
        const turns = positive(raw.turns);
        messages = turns === undefined ? DEFAULT_CONTEXT_BUDGET.messages : turns * 2;
    }
    const maxChars = positive(raw.maxChars) ?? DEFAULT_CONTEXT_BUDGET.maxChars;
    const dialogChars = positive(raw.dialogChars) ?? DEFAULT_CONTEXT_BUDGET.dialogChars;
    const toolChars = nonNegative(raw.toolChars) ?? DEFAULT_CONTEXT_BUDGET.toolChars;
    const toolCalls = nonNegative(raw.toolCalls) ?? DEFAULT_CONTEXT_BUDGET.toolCalls;
    const messageMaxChars = nonNegative(config?.contextMessageMaxChars) ?? DEFAULT_CONTEXT_MESSAGE_MAX_CHARS;
    const codeBlockMaxLines = nonNegative(config?.contextCodeBlockMaxLines) ?? DEFAULT_CONTEXT_CODE_BLOCK_MAX_LINES;
    return { messages, dialogChars, toolChars, toolCalls, maxChars, messageMaxChars, codeBlockMaxLines };
}
/**
 * 折叠过长的围栏代码块（```lang\n...\n```，支持未闭合到文末）。
 * 仅支持反引号围栏；波浪线/嵌套围栏不处理；普通文本中的行内反引号不视为围栏。
 * @param {string} text
 * @param {number} maxLines
 * @returns {string}
 */
export function foldCodeBlocks(text, maxLines) {
    const source = typeof text === 'string' ? text : '';
    if (source === '')
        return source;
    const limit = Number.isFinite(maxLines) ? Math.max(0, Math.floor(maxLines)) : DEFAULT_CONTEXT_CODE_BLOCK_MAX_LINES;
    const fence = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/gu;
    return source.replace(fence, (whole, langRaw, body) => {
        const lines = body.replace(/\n$/u, '').split('\n').length;
        if (lines <= limit)
            return whole;
        const lang = String(langRaw ?? '').trim();
        return `[code block · ${lang === '' ? 'plain' : lang} · ${lines} 行，已省略]`;
    });
}
/** 原始参数兜底摘要：脱敏 → 折单行 → trim → 截断 240 + '…'。 */
export function summarizeRawArgs(rawArgs) {
    let text = '';
    try {
        text = typeof rawArgs === 'string' ? rawArgs : String(rawArgs ?? '');
    }
    catch {
        text = '';
    }
    try {
        text = redactSecrets(text);
    }
    catch {
        // 脱敏失败时保留原文，至少保证单行可读
    }
    text = text.replace(/\s+/gu, ' ').trim();
    return text.length > 240 ? text.slice(0, 240) + '…' : text;
}
/** 把工具调用的 arguments 转成单行脱敏摘要（≤240 字符，可能带 1 个省略号）。 */
export function summarizeArgs(name, rawArgs) {
    if (typeof rawArgs === 'string') {
        let parsed;
        try {
            parsed = JSON.parse(rawArgs);
        }
        catch {
            return summarizeRawArgs(rawArgs);
        }
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            try {
                return describeCall(name, parsed, 240) ?? '';
            }
            catch {
                return summarizeRawArgs(rawArgs);
            }
        }
        return summarizeRawArgs(rawArgs);
    }
    if (rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        try {
            return describeCall(name, rawArgs, 240) ?? '';
        }
        catch {
            return summarizeRawArgs(rawArgs);
        }
    }
    return rawArgs === undefined || rawArgs === null ? '' : summarizeRawArgs(rawArgs);
}
/** 按预算与条数裁剪工具摘要（先丢最旧；最新一条超预算时截 args，连 name 都放不下则丢）。 */
function limitToolSummaries(samples, failedIds, budget) {
    const entries = samples.map((sample) => {
        const item: Record<string, any> = { name: sample.name, args: summarizeArgs(sample.name, sample.rawArgs) };
        if (sample.id !== '' && failedIds.has(sample.id))
            item.failed = true;
        return item;
    });
    const omitted = { toolCalls: 0, chars: 0 };
    const costOf = (item) => item.name.length + item.args.length;
    if (budget.toolCalls <= 0 || entries.length === 0) {
        for (const item of entries) {
            omitted.toolCalls += 1;
            omitted.chars += costOf(item);
        }
        return { list: [], omitted };
    }
    let list = entries;
    let total = list.reduce((sum, item) => sum + costOf(item), 0);
    while (list.length > 1 && (list.length > budget.toolCalls || total > budget.toolBudget)) {
        const dropped = list.shift();
        omitted.toolCalls += 1;
        omitted.chars += costOf(dropped);
        total -= costOf(dropped);
    }
    if (list.length === 1) {
        const only = list[0];
        const cost = costOf(only);
        if (cost > budget.toolBudget) {
            const avail = Math.max(0, budget.toolBudget - only.name.length);
            if (avail <= 0) {
                omitted.toolCalls += 1;
                omitted.chars += cost;
                list = [];
            }
            else if (only.args.length > avail) {
                only.args = only.args.slice(0, avail);
            }
        }
    }
    return { list, omitted };
}
/**
 * 构造送审上下文：对话条目（人类 + assistant 文本）、本轮工具调用摘要、意图候选。
 *
 * @param {any} session
 * @param {any} config
 * @param {{
 *   exec?: any,
 *   intentEnabled?: boolean,
 *   intentMax?: number,
 *   declaredText?: string,
 * }} [options]
 */
export function buildContextWindow(session: any, config: any, options: any = {}) {
    const budget = resolveContextBudget(config);
    const intentEnabled = options.intentEnabled !== false;
    const intentMax = Number.isFinite(options.intentMax) && options.intentMax > 0
        ? Math.floor(options.intentMax)
        : 600;
    const declaredText = options.declaredText;
    /** @type {any[]} */
    let messages = [];
    let contextUnavailable = false;
    if (typeof session?.deriveMessages === 'function') {
        try {
            const derived = session.deriveMessages();
            if (Array.isArray(derived))
                messages = derived;
            else {
                contextUnavailable = true;
                warnOnce(session, 'derive', `deriveMessages 未返回数组（session=${String(session?.id ?? 'unknown')}）`);
            }
        }
        catch (error) {
            contextUnavailable = true;
            warnOnce(session, 'derive', `deriveMessages 失败（session=${String(session?.id ?? 'unknown')}）: ${String(error?.message ?? error)}`);
        }
    }
    const sessionId = String(session?.id ?? 'unknown');
    const hasNonTextBlock = (message) => Array.isArray(message?.content)
        && message.content.some((part) => part !== null && typeof part === 'object' && (part.type === 'image' || part.type === 'file'));
    let lastHumanIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m?.role === 'user' && isHumanSource(m)) {
            lastHumanIndex = i;
            break;
        }
    }
    /** @type {Array<{role: 'user' | 'assistant', text: string, sourceIndex: number}>} */
    const entries = [];
    if (!contextUnavailable) {
        for (let i = 0; i < messages.length; i += 1) {
            const m = messages[i];
            const role = typeof m?.role === 'string' ? m.role : '';
            if (role === 'system' || role === 'developer' || role === 'tool')
                continue;
            if (role === 'user') {
                if (!isHumanSource(m))
                    continue;
                let text = messageText(m);
                if (text === '') {
                    if (i === lastHumanIndex)
                        text = '[空消息]';
                    else if (hasNonTextBlock(m))
                        text = '[非文本消息]';
                    else
                        continue;
                }
                entries.push({ role: 'user', text, sourceIndex: i });
                continue;
            }
            if (role === 'assistant') {
                const text = messageText(m);
                if (text.trim() === '')
                    continue;
                entries.push({ role: 'assistant', text, sourceIndex: i });
                continue;
            }
            warnOnce(session, `role:${role || 'missing'}`, `忽略未知角色消息（session=${sessionId}, role=${role || 'missing'}）`);
        }
    }
    // 锚点：最后一个人类消息；无人类消息时取最后一个归一化条目。
    let anchorEntryIndex = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i].role === 'user') {
            anchorEntryIndex = i;
            break;
        }
    }
    const humanAnchorIndex = anchorEntryIndex >= 0 ? entries[anchorEntryIndex].sourceIndex : -1;
    if (anchorEntryIndex < 0 && entries.length > 0)
        anchorEntryIndex = entries.length - 1;
    // —— 本轮工具调用摘要 ——
    /** @type {Array<{id: string, name: string, rawArgs: any}>} */
    let samples = [];
    if (!contextUnavailable) {
        const collectFrom = (message) => {
            const content = message?.content;
            if (!Array.isArray(content))
                return;
            for (const block of content) {
                if (block === null || typeof block !== 'object')
                    continue;
                if (block.type !== 'tool-call')
                    continue;
                samples.push({
                    id: block.id === undefined || block.id === null ? '' : String(block.id),
                    name: block.name === undefined || block.name === null ? '' : String(block.name),
                    rawArgs: block.arguments,
                });
            }
        };
        if (humanAnchorIndex >= 0) {
            for (let i = humanAnchorIndex + 1; i < messages.length; i += 1) {
                if (messages[i]?.role === 'assistant')
                    collectFrom(messages[i]);
            }
        }
        else {
            for (let i = messages.length - 1; i >= 0; i -= 1) {
                const m = messages[i];
                if (m?.role !== 'assistant' || !Array.isArray(m.content))
                    continue;
                const hasCall = m.content.some((b) => b !== null && typeof b === 'object' && b.type === 'tool-call');
                if (!hasCall)
                    continue;
                samples = [];
                collectFrom(m);
                break;
            }
        }
        // 排除当前审核调用自身（无 id 的旧桩不排除；不计入 omitted）。
        const selfId = String(options.exec?.callId ?? options.exec?.token ?? '');
        if (selfId !== '')
            samples = samples.filter((sample) => sample.id !== selfId);
    }
    /** @type {Set<string>} 仅读取布尔元数据，不读输出正文。 */
    const failedIds = new Set();
    if (!contextUnavailable) {
        for (const m of messages) {
            if (m?.role !== 'tool')
                continue;
            const callId = m?.toolCallId ?? m?.source?.callId;
            if (callId !== undefined && callId !== null && m?.isError === true)
                failedIds.add(String(callId));
        }
    }
    const toolBudgetCap = Math.min(budget.toolChars, budget.maxChars);
    const toolResult = limitToolSummaries(samples, failedIds, {
        toolBudget: toolBudgetCap,
        toolCalls: budget.toolCalls,
    });
    const latestRoundToolCalls = toolResult.list;
    const latestRoundToolCallsOmitted = toolResult.omitted;
    const toolCharge = latestRoundToolCalls.reduce((sum, item) => sum + item.name.length + item.args.length, 0);
    const dialogBudget = Math.min(budget.dialogChars, Math.max(0, budget.maxChars - toolCharge));
    // —— 意图候选（最近一条 assistant 可见文本），先按声明意图与历史窗口去重 ——
    let intentCandidate;
    if (intentEnabled && !contextUnavailable) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i]?.role !== 'assistant')
                continue;
            const text = messageText(messages[i]).trim();
            if (text === '')
                continue;
            intentCandidate = text.length > intentMax ? text.slice(0, intentMax) : text;
            break;
        }
        if (intentCandidate !== undefined && declaredText !== undefined && intentCandidate.startsWith(declaredText.slice(0, 40))) {
            intentCandidate = undefined;
        }
    }
    // —— 对话窗口 ——
    const recentOmitted = { messages: 0, chars: 0 };
    const totalEntries = entries.length;
    /** @type {Array<{role: string, text: string, normalizedText: string, normalizedLength: number, isAnchor: boolean, rendered: string}>} */
    let work = [];
    if (anchorEntryIndex >= 0) {
        const after = entries.slice(anchorEntryIndex + 1);
        const keepAfter = budget.messages > 1 ? after.slice(-(budget.messages - 1)) : [];
        const beforeCount = budget.messages - keepAfter.length - 1;
        const before = beforeCount > 0 ? entries.slice(Math.max(0, anchorEntryIndex - beforeCount), anchorEntryIndex) : [];
        const windowEntries = [...before, entries[anchorEntryIndex], ...keepAfter];
        const selected = new Set(windowEntries);
        for (const entry of entries) {
            if (selected.has(entry))
                continue;
            recentOmitted.messages += 1;
            recentOmitted.chars += entry.text.length;
        }
        work = windowEntries.map((entry) => ({
            role: entry.role,
            normalizedText: entry.text,
            normalizedLength: entry.text.length,
            isAnchor: entry === entries[anchorEntryIndex],
            rendered: entry.text,
        }));
    }
    else if (totalEntries > 0) {
        // 理论上 entries 为空时走不到这里；保险计入未发送条目。
        for (const entry of entries) {
            recentOmitted.messages += 1;
            recentOmitted.chars += entry.text.length;
        }
    }
    // 代码块折叠（仅 assistant）+ 单条裁剪（非锚点）。
    for (const item of work) {
        let text = item.rendered;
        if (item.role === 'assistant')
            text = foldCodeBlocks(text, budget.codeBlockMaxLines);
        if (!item.isAnchor && text.length > budget.messageMaxChars) {
            text = trimMiddle(text, budget.messageMaxChars).text;
        }
        item.rendered = text;
    }
    /** 从最旧的非锚点条目开始整条丢弃；只剩锚点时对其文本做头尾裁剪。 */
    const applyBudget = (limit) => {
        let total = work.reduce((sum, item) => sum + item.rendered.length, 0);
        const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
        while (total > cap && work.length > 1) {
            const index = work.findIndex((item) => !item.isAnchor);
            if (index < 0)
                break;
            const [dropped] = work.splice(index, 1);
            recentOmitted.messages += 1;
            recentOmitted.chars += dropped.normalizedLength;
            total -= dropped.rendered.length;
        }
        if (total > cap && work.length === 1 && work[0].isAnchor) {
            const anchor = work[0];
            const trimmed = trimMiddle(anchor.rendered, cap);
            total -= anchor.rendered.length - trimmed.text.length;
            anchor.rendered = trimmed.text;
        }
        return total;
    };
    applyBudget(dialogBudget);
    let intentLastAssistant;
    if (intentCandidate !== undefined && intentCandidate !== '') {
        const duplicate = work.some((item) => item.role === 'assistant' && item.rendered.includes(intentCandidate));
        if (!duplicate && dialogBudget > 0) {
            const reserve = Math.min(intentCandidate.length, Math.max(0, dialogBudget - 1));
            if (reserve > 0) {
                applyBudget(dialogBudget - reserve);
                intentLastAssistant = intentCandidate.slice(0, reserve);
            }
        }
    }
    const recent = work.map((item) => {
        const out: Record<string, any> = { role: item.role, text: item.rendered };
        const omittedChars = item.normalizedLength - item.rendered.length;
        if (omittedChars > 0)
            out.omittedChars = omittedChars;
        return out;
    });
    return {
        recent,
        recentOmitted,
        latestRoundToolCalls,
        latestRoundToolCallsOmitted,
        intentCandidate,
        intentLastAssistant,
        contextUnavailable,
    };
}
