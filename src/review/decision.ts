/**
 * src/review/decision.ts —— 迁移自旧 lib/review.js（307-402, 1732-1739, 2340-2352）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import { DEFAULT_REASON_MAX_CHARS } from './limits.js';
import { ReviewError } from './errors.js';
import { normalizeProbeOp } from './probe.js';
import { normalizeToolName } from './tool-calls.js';

/**
 * 去掉模型可能加上的 Markdown 代码围栏。
 * @param {string} text
 * @returns {string}
 */
export function stripCodeFence(text) {
    const trimmed = text.trim();
    if (!trimmed.startsWith('```'))
        return trimmed;
    const fenced = /^```[^\n]*\n?([\s\S]*?)\n?```\s*$/.exec(trimmed);
    if (fenced !== null)
        return fenced[1].trim();
    // 只有开头围栏（模型忘了收尾）：丢掉第一行后按原样解析。
    const firstBreak = trimmed.indexOf('\n');
    return (firstBreak < 0 ? '' : trimmed.slice(firstBreak + 1)).trim();
}
/**
 * 从模型输出里取第一个**完整**的 JSON 对象（字符串感知，不受 `{`/`}` 字面量与转义影响）。
 *
 * 存在的理由（v0.8.3）：reviewer 偶尔先给 JSON 再追加说明文字（实测
 * `Unexpected non-whitespace character after JSON at position 327`），严格 `JSON.parse`
 * 会把它当成坏输出 → reviewFailure=ask → 无人通道下等于 deny，把一条本就合规的调用白白卡死一次。
 * 只做「截出首个对象」这一步，字段校验仍由调用方严格完成，不放宽判定语义。
 *
 * @param {string} raw 已去除代码围栏的正文
 * @returns {unknown} 解析成功的对象
 * @throws {SyntaxError} 找不到完整对象或对象内仍非法时抛出（由调用方包装成 bad-output）
 */
export function parseFirstJsonObject(raw) {
    const start = raw.indexOf('{');
    if (start < 0)
        throw new SyntaxError('输出里没有 JSON 对象');
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i += 1) {
        const ch = raw[i];
        if (inString) {
            if (escaped)
                escaped = false;
            else if (ch === '\\')
                escaped = true;
            else if (ch === '"')
                inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{')
            depth += 1;
        else if (ch === '}') {
            depth -= 1;
            if (depth === 0)
                return JSON.parse(raw.slice(start, i + 1));
        }
    }
    throw new SyntaxError('JSON 对象没有闭合');
}
/**
 * 把 reviewer 的 text 解析成对象：先按原样严格解析，失败再截取首个完整对象。
 * 两段都给出各自的错误信息，便于日志定位。
 *
 * @param {string} raw 已去除代码围栏的正文
 * @returns {unknown}
 * @throws {ReviewError} code = 'bad-output'
 */
export function parseJsonPayload(raw) {
    try {
        return JSON.parse(raw);
    }
    catch (strictError) {
        const strictDetail = strictError instanceof Error ? strictError.message : String(strictError);
        try {
            return parseFirstJsonObject(raw);
        }
        catch (looseError) {
            const looseDetail = looseError instanceof Error ? looseError.message : String(looseError);
            throw new ReviewError(`reviewer 输出不是合法 JSON：${strictDetail}；截取首个对象后仍失败：${looseDetail}`, 'bad-output');
        }
    }
}
/**
 * 按字符数截断（保留头部），并标记截断。
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
export function clipText(text, maxChars) {
    if (!Number.isFinite(maxChars) || maxChars <= 0)
        return '';
    if (text.length <= maxChars)
        return text;
    return `${text.slice(0, maxChars)}…[truncated]`;
}
/**
 * 解析模型输出为审查判定。严格键集：只认 `decision` / `reason`。
 * @param {string} text 模型 text block 的完整内容
 * @param {{reasonMaxChars?: number}} [config] 可选，用于 reason 截断（契约里 parseDecision 只有一个参数）
 * @returns {{decision: 'allow'|'deny'|'ask', reason?: string}}
 * @throws {ReviewError} code = 'bad-output'
 */
export function parseDecision(text, config) {
    if (typeof text !== 'string') {
        throw new ReviewError('reviewer 输出不是字符串', 'bad-output');
    }
    const maxChars = Number.isFinite(config?.reasonMaxChars) && config.reasonMaxChars > 0
        ? config.reasonMaxChars
        : DEFAULT_REASON_MAX_CHARS;
    const raw = stripCodeFence(text);
    if (raw === '')
        throw new ReviewError('reviewer 输出为空', 'bad-output');
    /** @type {unknown} */
    const parsed = parseJsonPayload(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ReviewError('reviewer 输出不是 JSON 对象', 'bad-output');
    }
    const record = /** @type {Record<string, unknown>} */ (parsed);
    const decision = record.decision;
    if (decision !== 'allow' && decision !== 'deny' && decision !== 'ask') {
        throw new ReviewError('reviewer 输出的 decision 必须是 "allow"、"deny" 或 "ask"', 'bad-output');
    }
    /** @type {{decision: 'allow'|'deny'|'ask', reason?: string}} */
    const result: Record<string, any> = { decision };
    // 非字符串 reason 直接丢弃（不让它污染后续 deny 文本），超长按 reasonMaxChars 截断。
    if (typeof record.reason === 'string' && record.reason.trim() !== '') {
        result.reason = clipText(record.reason.trim(), maxChars);
    }
    return result;
}
/**
 * 解析「含探测请求」的审查输出（0.6.0）。`parseDecision` 的严格键集保持不变，
 * 这里额外接受 `{"decision":"probe","probes":[...]}`——审查模型可以要求先看证据再判。
 *
 * 注意：`probes` 里的 op 只允许 `PROBE_OPS` 白名单内的只读操作；未知 op 会被丢弃，
 * 而不是让整条 verdict 变成 bad-output（少一条证据 ≠ 判不了）。
 *
 * @param {string} text
 * @param {{reasonMaxChars?: number}} [config]
 * @returns {{decision: 'allow'|'deny'|'ask'|'probe', reason?: string, probes?: Array<Record<string, any>>}}
 * @throws {ReviewError} code = 'bad-output'
 */
export function parseVerdict(text, config) {
    const base = parseDecisionOrProbe(text, config);
    return base;
}
/**
 * v0.9.0（t4）：解析「reviewer 想先读文件」的协议输出。
 *
 * 协议（与 probe 同构，走同一套文本 JSON 通道，不依赖 provider 的原生 function calling）：
 *   {"decision":"tool","reason":"...","calls":[{"tool":"read","path":"a.js","offset":1,"limit":200},
 *                                             {"tool":"grep","path":"a.js","pattern":"rm -rf"},
 *                                             {"tool":"glob","pattern":"*.sh"}]}
 * 工具白名单只认 `TOOL_OPS`（read/grep/glob）；未知工具被丢弃，全丢光按坏输出处理（fail-closed）。
 *
 * @param {Record<string, unknown>} record
 * @param {{reasonMaxChars?: number} | undefined} config
 * @returns {{decision: 'tool', reason?: string, calls: Array<Record<string, any>>}}
 */
export function parseToolDecision(record, config) {
    const maxChars = Number.isFinite(config?.reasonMaxChars) && config.reasonMaxChars > 0
        ? config.reasonMaxChars
        : DEFAULT_REASON_MAX_CHARS;
    /** @type {Array<Record<string, any>>} */
    const calls = [];
    if (Array.isArray(record.calls)) {
        for (const item of record.calls) {
            if (item === null || typeof item !== 'object' || Array.isArray(item))
                continue;
            const call = /** @type {Record<string, any>} */ ({ ...item });
            // t8 F3b-1：工具名与探测 op 互通（read_file→read、list_dir→glob），模型混用不再算坏输出。
            const raw = typeof call.tool === 'string' ? call.tool : (typeof call.op === 'string' ? call.op : '');
            const tool = normalizeToolName(raw);
            if (tool === '')
                continue;
            call.tool = tool;
            delete call.op;
            calls.push(call);
        }
    }
    if (calls.length === 0) {
        // 说了要工具却没给可用调用：当成坏输出，交给上层 fail-closed（不会静默放行）。
        throw new ReviewError('reviewer 输出 decision="tool" 但没有可用的 calls', 'bad-output');
    }
    /** @type {{decision: 'tool', reason?: string, calls: Array<Record<string, any>>}} */
    const result: Record<string, any> = { decision: 'tool', calls };
    if (typeof record.reason === 'string' && record.reason.trim() !== '') {
        result.reason = clipText(record.reason.trim(), maxChars);
    }
    return result;
}
/**
 * t10：`decision:"probe"` 却没给可用探测项时的纠正提示（只重问一次）。
 */
export const PROBE_EMPTY_HINT = '你上一轮要求探测（decision:"probe"）但没有给出任何可用的探测项。'
    + '请给出以下之一：① 直接给 {"decision":"allow"|"deny"|"ask","reason":"..."}；'
    + '② 按 {"op":"read_file|list_dir|stat|grep","path":"..."}（也接受工具名 read/glob）给出一条可用探测。'
    + '只输出一个 JSON 对象，不要输出其它文字或代码块。';
/**
 * @param {string} text
 * @param {{reasonMaxChars?: number} | undefined} config
 */
export function parseDecisionOrProbe(text, config) {
    if (typeof text !== 'string')
        throw new ReviewError('reviewer 输出不是字符串', 'bad-output');
    const raw = stripCodeFence(text);
    if (raw === '')
        throw new ReviewError('reviewer 输出为空', 'bad-output');
    /** @type {unknown} */
    const parsed = parseJsonPayload(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ReviewError('reviewer 输出不是 JSON 对象', 'bad-output');
    }
    const record = /** @type {Record<string, unknown>} */ (parsed);
    if (record.decision === 'tool')
        return parseToolDecision(record, config);
    if (record.decision !== 'probe')
        return parseDecision(text, config);
    const maxChars = Number.isFinite(config?.reasonMaxChars) && config.reasonMaxChars > 0
        ? config.reasonMaxChars
        : DEFAULT_REASON_MAX_CHARS;
    /** @type {Array<Record<string, any>>} */
    const probes = [];
    /** @type {Array<Record<string, any>>} */
    const toolCalls = [];
    if (Array.isArray(record.probes)) {
        for (const item of record.probes) {
            if (item === null || typeof item !== 'object' || Array.isArray(item))
                continue;
            const probe = /** @type {Record<string, any>} */ ({ ...item });
            // t8 F3b-1：op 认工具别名（read/list/ls/cat）；纯工具形态（glob）投影成工具轮，不丢证据。
            const rawShape = typeof probe.op === 'string' ? probe.op : (typeof probe.tool === 'string' ? probe.tool : '');
            const op = normalizeProbeOp(rawShape);
            if (op !== '') {
                probe.op = op;
                delete probe.tool;
                probes.push(probe);
                continue;
            }
            const tool = normalizeToolName(rawShape);
            if (tool === '')
                continue;
            probe.tool = tool;
            delete probe.op;
            toolCalls.push(probe);
        }
    }
    if (probes.length === 0 && toolCalls.length > 0) {
        /** @type {{decision: 'tool', reason?: string, calls: Array<Record<string, any>>}} */
        const projected: Record<string, any> = { decision: 'tool', calls: toolCalls };
        if (typeof record.reason === 'string' && record.reason.trim() !== '') {
            projected.reason = clipText(record.reason.trim(), maxChars);
        }
        return projected;
    }
    if (probes.length === 0) {
        // t10：说了要 probe 却没给可用探测项——可能是协议能纠正的（模型漏写 probes）。
        // 保持 bad-output 码不变（外部契约），另挂 probeEmpty 标志让上层区分「可纠正」与「乱写」。
        const empty = new ReviewError('reviewer 输出 decision="probe" 但没有可用的 probes（probes/calls 归一后都为空）', 'bad-output');
        empty.probeEmpty = true;
        throw empty;
    }
    /** @type {{decision: 'probe', reason?: string, probes: Array<Record<string, any>>}} */
    const result: Record<string, any> = { decision: 'probe', probes };
    if (typeof record.reason === 'string' && record.reason.trim() !== '') {
        result.reason = clipText(record.reason.trim(), maxChars);
    }
    return result;
}
/**
 * 校验「零或多个 reasoning + 恰好一个 text」并解析判定。
 * @param {Array<{type: string, text: string}>} blocks
 * @param {any} config
 * @returns {{decision: 'allow'|'deny'|'ask', reason?: string}}
 */
/**
 * 脚本正文里是否包含「必要原因」标记（无人监管模式的脚本化约定）。
 * @param {string|undefined} text
 * @param {any} config
 * @returns {boolean}
 */
export function hasReasonTagOf(text, config) {
    const tag = String(config?.autonomy?.scriptReasonTag ?? 'AUTO-REVIEW-REASON').trim();
    if (tag === '' || typeof text !== 'string' || text === '')
        return false;
    return text.toLowerCase().includes(tag.toLowerCase());
}
