/**
 * src/review/tool-calls.ts —— 迁移自旧 lib/probe.js（475-736）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import path from 'node:path';
import fsp from 'node:fs/promises';

import { createSignal } from '../shared/signals.js';
import { normalizeProbeOp } from './probe.js';
import { absoluteOf, decodeText, grepMatches, insideRoot, outsideReason, PATTERN_MAX_CHARS, readHead, rootsOf, runOne, sensitiveReasonOf } from './probe.js';

/**
 * 审查员可调用的只读工具名（t4）。语义与探测一致，但入口更贴近模型熟悉的 `read`/`grep`/`glob`：
 * - `read`：按行区间读文件正文（正文是判定的第一手证据，取代「凭文件名猜」）；
 * - `grep`：在单个文件内按正则找命中行（判断脚本里有没有危险动作）；
 * - `glob`：列出目录下匹配通配符的路径（找同目录的配套脚本/配置）。
 * @type {Set<string>}
 */
export const TOOL_OPS = new Set(['read', 'grep', 'glob']);
/**
 * 工具名别名表（t8 F3b-1）：probe 侧的写法（read_file/list_dir）与工具侧（read/glob）互通，
 * 模型混用两套协议时不再被判坏输出。
 */
export const TOOL_ALIASES = new Map([
    ['read', 'read'],
    ['read_file', 'read'],
    ['cat', 'read'],
    ['open', 'read'],
    ['grep', 'grep'],
    ['rg', 'grep'],
    ['glob', 'glob'],
    ['list', 'glob'],
    ['ls', 'glob'],
    ['dir', 'glob'],
    ['list_dir', 'glob'],
]);
/**
 * 把模型写的工具名归一到 TOOL_OPS；未知返回空串。
 * @param {unknown} tool
 * @returns {string}
 */
export function normalizeToolName(tool) {
    if (typeof tool !== 'string')
        return '';
    return TOOL_ALIASES.get(tool.trim().toLowerCase()) ?? '';
}
/** 单次工具调用的输出上限（默认 64 KB；用户要求「单文件读取 ≤ 64 KB」）。 */
export const TOOL_MAX_BYTES = 65536;
/** 一次审查里工具调用总量上限（默认 20 次）。 */
export const DEFAULT_TOOL_MAX_CALLS = 20;
/** `read` 单次最多返回的行数。 */
export const TOOL_READ_MAX_LINES = 400;
/** `glob` 最多返回的路径条数。 */
export const TOOL_GLOB_MAX_ENTRIES = 200;
/** `glob` 递归深度上限。 */
export const TOOL_GLOB_MAX_DEPTH = 4;
/**
 * 把 glob 通配符转成正则（只支持 `*` / `**` / `?`，其余字符按字面量转义）。
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegExp(pattern) {
    let out = '';
    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern[i];
        if (ch === '*') {
            if (pattern[i + 1] === '*') {
                out += '.*';
                i += 1;
            }
            else {
                out += '[^/]*';
            }
        }
        else if (ch === '?') {
            out += '[^/]';
        }
        else if ('\\^$+.()|{}[]'.includes(ch)) {
            out += `\\${ch}`;
        }
        else {
            out += ch;
        }
    }
    return new RegExp(`^${out}$`, 'iu');
}
/**
 * 按行区间读文件正文（有界：先只读文件头 maxBytes，再切行窗）。
 * @param {string} absolute
 * @param {number} offset 1 起的起始行
 * @param {number} limit 最多取多少行
 * @param {number} maxBytes
 */
export async function readToolWindow(absolute, offset, limit, maxBytes) {
    const head = await readHead(absolute, maxBytes);
    if (head.error !== undefined)
        return { ok: false, error: `read 失败：${head.error}` };
    const decoded = decodeText(head.buffer ?? Buffer.alloc(0));
    const lines = decoded.text.split(/\r?\n/u);
    const start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 1;
    const count = Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), TOOL_READ_MAX_LINES)
        : TOOL_READ_MAX_LINES;
    const slice = lines.slice(start - 1, start - 1 + count);
    const numbered = slice.map((line, index) => `${start + index}: ${line}`);
    return {
        ok: true,
        output: numbered.join('\n'),
        meta: {
            encoding: decoded.encoding,
            size: head.size,
            truncated: (head.size ?? 0) > (head.buffer?.length ?? 0),
            totalLines: lines.length,
            offset: start,
            returned: slice.length,
        },
    };
}
/**
 * 递归列目录并按 glob 过滤（有界：深度、条数、跳过点目录与凭据类路径）。
 * @param {string} base 绝对目录
 * @param {RegExp} matcher
 * @param {number} maxDepth
 * @param {string[]} out
 */
export async function globWalk(base, matcher, maxDepth, out) {
    /** @type {Array<{ dir: string, prefix: string, level: number }>} */
    const queue = [{ dir: base, prefix: '', level: 1 }];
    while (queue.length > 0 && out.length < TOOL_GLOB_MAX_ENTRIES) {
        const current = queue.shift();
        let entries;
        try {
            entries = await fsp.readdir(current.dir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (out.length >= TOOL_GLOB_MAX_ENTRIES)
                return;
            const rel = current.prefix === '' ? entry.name : `${current.prefix}/${entry.name}`;
            if (entry.isDirectory()) {
                if (entry.name.startsWith('.') || current.level >= maxDepth)
                    continue;
                if (sensitiveReasonOf(rel) !== undefined)
                    continue;
                queue.push({ dir: path.join(current.dir, entry.name), prefix: rel, level: current.level + 1 });
                continue;
            }
            if (sensitiveReasonOf(rel) !== undefined)
                continue;
            if (matcher.test(rel) || matcher.test(entry.name))
                out.push(rel);
        }
    }
}
/**
 * 执行一批审查员工具调用（只读、有界、可审计）。
 *
 * 安全边界与探测层完全一致：路径必须在 roots 内、凭据类路径一律拒、只读无子进程；
 * 每调用输出 ≤ maxBytes，调用总量 ≤ maxCalls，超出部分不执行并留信号。
 *
 * @param {unknown} calls 模型给出的工具调用列表
 * @param {{
 *   cwd?: string,
 *   roots?: string[],
 *   maxBytes?: number,
 *   maxCalls?: number,
 *   deadline?: number,
 * }} [options]
 * @returns {Promise<{
 *   results: Array<{ call: any, ok: boolean, output?: string, error?: string, blocked?: string, meta?: any }>,
 *   reads: Array<{ path: string, bytes: number }>,
 *   bytes: number,
 *   signals: any[],
 *   limitHit: boolean,
 * }>}
 */
export async function runToolCalls(calls: any, options: any = {}) {
    const list = Array.isArray(calls) ? calls : [];
    const maxCalls = Number.isFinite(options.maxCalls) && options.maxCalls > 0
        ? Math.floor(options.maxCalls)
        : DEFAULT_TOOL_MAX_CALLS;
    const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : TOOL_MAX_BYTES;
    const cwd = typeof options.cwd === 'string' ? options.cwd : '';
    const deadline = Number.isFinite(options.deadline) ? Number(options.deadline) : undefined;
    const roots = rootsOf(options);
    /** @type {Array<{ call: any, ok: boolean, output?: string, error?: string, blocked?: string, meta?: any }>} */
    const results = [];
    /** @type {Array<{ path: string, bytes: number }>} */
    const reads = [];
    /** @type {any[]} */
    const signals = [];
    let bytes = 0;
    let limitHit = false;
    if (list.length > maxCalls) {
        limitHit = true;
        signals.push(createSignal('tool', 'tool.truncated', 'info', `一次提出 ${list.length} 条工具调用，只执行前 ${maxCalls} 条`, { requested: list.length, executed: maxCalls }));
    }
    for (const call of list.slice(0, maxCalls)) {
        if (deadline !== undefined && Date.now() >= deadline) {
            limitHit = true;
            signals.push(createSignal('tool', 'tool.out-of-time', 'info', '审查总耗时预算已用尽，剩余工具调用未执行'));
            break;
        }
        const rawTool = typeof call?.tool === 'string' ? call.tool : '';
        const tool = normalizeToolName(rawTool);
        if (tool === '') {
            results.push({ call, ok: false, error: `不支持的工具 ${rawTool || '(空)'}；允许：${[...TOOL_OPS].join('/')}（别名 read_file/list_dir 亦可）` });
            continue;
        }
        const target = absoluteOf(call?.path, cwd);
        if (target === '') {
            // glob 允许不给 path（默认在第一个根目录下找）
            if (tool !== 'glob') {
                results.push({ call, ok: false, error: `${tool} 缺少 path` });
                continue;
            }
        }
        if (target !== '') {
            const sensitive = sensitiveReasonOf(target);
            if (sensitive !== undefined) {
                results.push({ call, ok: false, error: `拒绝读取凭据类路径（命中「${sensitive}」）：审查不需要读取密钥/凭据` });
                signals.push(createSignal('tool', 'tool.sensitive-path', 'warn', `工具拒读凭据类路径（命中「${sensitive}」）`, { tool, path: target }));
                continue;
            }
            const outside = outsideReason(target, roots);
            if (outside !== undefined) {
                results.push({ call, ok: false, blocked: 'outside-root', error: `拒绝读取允许范围外的路径：${target} —— ${outside}` });
                signals.push(createSignal('tool', 'tool.path-outside', 'warn', `工具越界被拒：${target}`, { tool, path: target }));
                continue;
            }
        }
        let outcome;
        if (tool === 'read') {
            outcome = await readToolWindow(target, Number(call?.offset), Number(call?.limit), maxBytes);
        }
        else if (tool === 'grep') {
            const pattern = typeof call?.pattern === 'string' ? call.pattern : '';
            if (pattern === '') {
                results.push({ call, ok: false, error: 'grep 缺少 pattern' });
                continue;
            }
            if (pattern.length > PATTERN_MAX_CHARS) {
                results.push({ call, ok: false, error: `grep pattern 过长（>${PATTERN_MAX_CHARS} 字符）` });
                continue;
            }
            const head = await readHead(target, maxBytes);
            if (head.error !== undefined) {
                outcome = { ok: false, error: `grep 失败：${head.error}` };
            }
            else {
                const decoded = decodeText(head.buffer ?? Buffer.alloc(0));
                const matched = await grepMatches(pattern, decoded.text);
                outcome = matched.ok === true
                    ? { ok: true, output: matched.hits.length === 0 ? '(无匹配)' : matched.hits.join('\n'), meta: { encoding: decoded.encoding, size: head.size, matches: matched.hits.length } }
                    : { ok: false, error: `grep 失败：${matched.error}` };
            }
        }
        else {
            const pattern = typeof call?.pattern === 'string' && call.pattern.trim() !== '' ? call.pattern.trim() : '*';
            const base = target !== '' ? target : (roots[0] ?? cwd);
            const baseRoot = roots.find((root) => insideRoot(root, base)) ?? roots[0];
            const rel = baseRoot !== undefined ? path.relative(baseRoot, base).replace(/\\/gu, '/') : '';
            const matcher = globToRegExp(pattern);
            /** @type {string[]} */
            const found = [];
            await globWalk(base, matcher, TOOL_GLOB_MAX_DEPTH, found);
            const rendered = found.map((item) => (rel === '' || rel === '.' ? item : `${rel}/${item}`));
            outcome = { ok: true, output: rendered.length === 0 ? '(无匹配)' : rendered.join('\n'), meta: { pattern, matches: rendered.length } };
        }
        const size = Buffer.byteLength(outcome.output ?? outcome.error ?? '', 'utf8');
        bytes += size;
        results.push({ call, ...outcome });
        if (outcome.ok === true && (tool === 'read' || tool === 'grep') && target !== '') {
            reads.push({ path: target, bytes: size });
        }
    }
    return { results, reads, bytes, signals, limitHit };
}
