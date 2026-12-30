/**
 * src/review/probe.ts —— 迁移自旧 lib/probe.js（33-474）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { createSignal } from '../shared/signals.js';

/** 允许的探测动作。 */
export const PROBE_OPS = new Set(['read_file', 'list_dir', 'stat', 'grep']);
/**
 * 探测 op 的别名表（t8 F3b-1）：提示词同时教了 `decision:"probe"`（op=read_file/list_dir/stat/grep）
 * 与 `decision:"tool"`（tool=read/grep/glob）两套写法，模型会混用；这里把工具侧写法投影成
 * 同一套执行器，避免「模型写了 read，被当成没有可用探测」的坏输出。
 */
export const PROBE_OP_ALIASES = new Map([
    ['read_file', 'read_file'],
    ['read', 'read_file'],
    ['cat', 'read_file'],
    ['open', 'read_file'],
    ['list_dir', 'list_dir'],
    ['list', 'list_dir'],
    ['ls', 'list_dir'],
    ['dir', 'list_dir'],
    ['stat', 'stat'],
    ['info', 'stat'],
    ['grep', 'grep'],
    ['rg', 'grep'],
]);
/**
 * 把模型写的探测 op 归一成 PROBE_OPS 里的规范名；未知返回空串。
 * @param {unknown} op
 * @returns {string}
 */
export function normalizeProbeOp(op) {
    if (typeof op !== 'string')
        return '';
    return PROBE_OP_ALIASES.get(op.trim().toLowerCase()) ?? '';
}
/** 单条探测输出的字节上限（默认 8 KB）。 */
export const DEFAULT_MAX_BYTES = 8192;
/** 单轮探测总输出上限（默认 24 KB）。 */
export const DEFAULT_ROUND_BYTES = 24576;
/** 单轮最多几条探测（默认 4）。 */
export const DEFAULT_MAX_PER_ROUND = 4;
/** 单条探测的执行超时（默认 4 s）。 */
export const DEFAULT_TIMEOUT_MS = 4000;
/** grep 正则匹配的超时（worker 内执行，超时直接终止线程）。 */
export const GREP_TIMEOUT_MS = 1500;
/** grep pattern 的字符上限（避免把超长正则丢进正则引擎）。 */
export const PATTERN_MAX_CHARS = 512;
/**
 * 允许探测的根目录。由 index.js 在送审前用
 * `workspaceRoot + reviewer.probe.allowedProbeRoots` 注入；tests 可直接调用。
 * @type {string[]}
 */
let allowedRoots = [];
/**
 * 设置允许探测的根目录（workspaceRoot + 显式配置）。
 * @param {string[]} roots
 */
export function setProbeRoots(roots) {
    allowedRoots = (Array.isArray(roots) ? roots : [])
        .filter((root) => typeof root === 'string' && root.trim() !== '')
        .map((root) => path.resolve(root));
}
/**
 * 凭据类路径黑名单：审查员不需要读这些就能判断，读到反而是泄漏。
 * 匹配规则：路径段或文件名（不区分大小写）。
 */
export const SENSITIVE_SEGMENTS = new Set([
    '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.git-credentials', '.netrc', '.npmrc',
    '.password-store', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'credentials', 'secrets',
    'login data', 'cookies', 'keychain', 'shadow', 'gshadow', 'sudoers', '.env',
]);
export const SENSITIVE_NAME_RE = /(?:^|[._-])(?:secret|token|credential|passwd|password|apikey|api[_-]?key|private[_-]?key)(?:[._-]|$)/iu;
/**
 * 判断路径是否属于「审查员不该读」的凭据类路径。
 * @param {string} absolute
 * @returns {string | undefined} 命中的敏感标识（用于拒绝理由）；未命中返回 undefined
 */
export function sensitiveReasonOf(absolute) {
    const text = String(absolute ?? '');
    if (text === '')
        return undefined;
    const parts = text.replace(/\\/gu, '/').split('/');
    for (const part of parts) {
        const lower = part.toLowerCase();
        if (lower === '')
            continue;
        if (SENSITIVE_SEGMENTS.has(lower))
            return part;
        if (SENSITIVE_NAME_RE.test(lower))
            return part;
    }
    if (/\.pem$|\.pfx$|\.p12$|\.key$/iu.test(text))
        return path.basename(text);
    return undefined;
}
/**
 * 把探测参数里的路径解析成绝对路径（相对路径按会话 cwd）。
 * @param {unknown} value
 * @param {string} cwd
 * @returns {string}
 */
export function absoluteOf(value, cwd) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (raw === '')
        return '';
    const expanded = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;
    const base = cwd === '' ? process.cwd() : cwd;
    return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(base, expanded);
}
/**
 * 判断 target 是否在 root 之内（先归一化，Windows 不区分大小写）。
 * @param {string} root
 * @param {string} target
 */
export function insideRoot(root, target) {
    const base = path.resolve(root);
    const full = path.resolve(target);
    const rel = path.relative(base, full);
    if (rel === '')
        return true;
    const normal = process.platform === 'win32' ? rel.toLowerCase() : rel;
    const baseNormal = process.platform === 'win32' ? base.toLowerCase() : base;
    const fullNormal = process.platform === 'win32' ? full.toLowerCase() : full;
    if (fullNormal === baseNormal)
        return true;
    return !normal.startsWith('..') && !path.isAbsolute(rel);
}
/**
 * 探测根目录：显式 options.roots > index.js 注入 > 会话 cwd。
 * @param {{ cwd?: string, roots?: string[] }} context
 * @returns {string[]}
 */
export function rootsOf(context) {
    if (Array.isArray(context.roots) && context.roots.length > 0) {
        return context.roots.map((root) => path.resolve(String(root)));
    }
    if (allowedRoots.length > 0)
        return allowedRoots.slice();
    return typeof context.cwd === 'string' && context.cwd !== '' ? [path.resolve(context.cwd)] : [];
}
/**
 * 越界判定：返回拒绝理由（undefined 表示在允许范围内）。
 * @param {string} target
 * @param {string[]} roots
 * @returns {string | undefined}
 */
export function outsideReason(target, roots) {
    if (target === '')
        return undefined;
    if (roots.length === 0)
        return `没有可用的探测根目录（workspaceRoot 为空）`;
    if (roots.some((root) => insideRoot(root, target)))
        return undefined;
    return `不在允许探测的目录内（允许：${roots.join('、')}）`;
}
// —————————————————— grep：正则匹配放到 worker ——————————————————
export const GREP_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
try {
  const re = new RegExp(workerData.pattern, 'iu')
  const lines = String(workerData.text).split(/\\r?\\n/u)
  const hits = []
  for (let i = 0; i < lines.length && hits.length < 60; i += 1) {
    if (re.test(lines[i])) hits.push((i + 1) + ': ' + String(lines[i]).trim().slice(0, 240))
  }
  parentPort.postMessage({ ok: true, hits })
} catch (error) {
  parentPort.postMessage({ ok: false, error: error && error.message ? error.message : String(error) })
}
`;
/**
 * 在 worker 线程里编译并匹配正则：主线程不再 `new RegExp(用户输入)`。
 * 超时/异常都返回 `ok:false`，绝不假装成功。
 * @param {string} pattern
 * @param {string} text
 * @returns {Promise<{ ok: true, hits: string[] } | { ok: false, error: string }>}
 */
export function grepMatches(pattern: string, text: string): Promise<{ ok: boolean, hits?: string[], error?: string }> {
    return new Promise<{ ok: boolean, hits?: string[], error?: string }>((resolve) => {
        let worker;
        let settled = false;
        /** @type {NodeJS.Timeout | undefined} */
        let timer;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            if (timer !== undefined)
                clearTimeout(timer);
            resolve(value);
            try {
                worker?.terminate();
            }
            catch {
                // 线程已退出：忽略
            }
        };
        timer = setTimeout(() => finish({ ok: false, error: `正则匹配超时（>${GREP_TIMEOUT_MS}ms），已终止` }), GREP_TIMEOUT_MS);
        try {
            worker = new Worker(GREP_WORKER_SOURCE, { eval: true, workerData: { pattern, text } });
        }
        catch (error) {
            finish({ ok: false, error: `正则引擎不可用：${error instanceof Error ? error.message : String(error)}` });
            return;
        }
        worker.once('message', (message) => finish(message));
        worker.once('error', (error) => finish({ ok: false, error: `正则执行失败：${error instanceof Error ? error.message : String(error)}` }));
        worker.once('exit', () => finish({ ok: false, error: '正则执行异常退出（未返回结果）' }));
    });
}
/**
 * 解码文本：BOM → UTF-8 → GBK 兜底。
 *
 * 这是实测踩到的真实问题：`_pyc2src.py` 是 GBK 编码，按 UTF-8 读成了乱码，
 * 审查员看到一堆问号只能拒。宁可多试一种编码，也不要给模型看垃圾。
 *
 * @param {Buffer} buffer
 * @returns {{ text: string, encoding: string }}
 */
export function decodeText(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
    if (buf.length === 0)
        return { text: '', encoding: 'empty' };
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
        return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8-bom' };
    }
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
        return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf-16le' };
    }
    if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
        try {
            return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be' };
        }
        catch {
            // 落在下面按 utf-8 处理
        }
    }
    const utf8 = buf.toString('utf8');
    // U+FFFD 出现说明按 UTF-8 解不通：退回 GBK（本机中文脚本大概率是它）。
    if (!utf8.includes('\uFFFD'))
        return { text: utf8, encoding: 'utf-8' };
    try {
        const gbk = new TextDecoder('gbk', { fatal: false }).decode(buf);
        if (!gbk.includes('\uFFFD'))
            return { text: gbk, encoding: 'gbk' };
        return { text: gbk, encoding: 'gbk-lossy' };
    }
    catch {
        return { text: utf8, encoding: 'utf-8-lossy' };
    }
}
/**
 * 读取文件头部（有界）。
 * @param {string} absolute
 * @param {number} maxBytes
 * @returns {Promise<{ buffer?: Buffer, size?: number, error?: string }>}
 */
export async function readHead(absolute, maxBytes) {
    let handle;
    try {
        handle = await fsp.open(absolute, 'r');
        const stat = await handle.stat();
        if (!stat.isFile())
            return { error: 'not-a-file', size: stat.size };
        const length = Math.max(0, Math.min(maxBytes, stat.size));
        const buffer = Buffer.alloc(length);
        if (length > 0)
            await handle.read(buffer, 0, length, 0);
        return { buffer, size: stat.size };
    }
    catch (error) {
        const code = /** @type {any} */ (error)?.code;
        if (code === 'ENOENT')
            return { error: 'not-found' };
        if (code === 'EACCES' || code === 'EPERM')
            return { error: 'permission-denied' };
        if (code === 'EISDIR')
            return { error: 'is-directory' };
        return { error: `read-failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    finally {
        if (handle !== undefined)
            await handle.close().catch(() => { });
    }
}
/**
 * 执行单个探测。
 * @param {{op: string, path?: string, pattern?: string, command?: string, depth?: number}} probe
 * @param {{ cwd: string, maxBytes: number, roots?: string[], timeoutMs?: number, deadline?: number }} context
 * @returns {Promise<{ ok: boolean, output?: string, error?: string, blocked?: string, meta?: Record<string, unknown> }>}
 */
export async function runOne(probe, context) {
    const rawOp = typeof probe?.op === 'string' ? probe.op : '';
    const op = normalizeProbeOp(rawOp);
    if (op === '') {
        return { ok: false, error: `不支持的探测动作 ${rawOp || '(空)'}；允许：${[...PROBE_OPS].join('/')}（别名 read/list/ls/cat 亦可）` };
    }
    const maxBytes = context.maxBytes;
    const roots = rootsOf(context);
    const target = absoluteOf(probe?.path, context.cwd);
    if (target === '')
        return { ok: false, error: `${op} 缺少 path` };
    const sensitive = sensitiveReasonOf(target);
    if (sensitive !== undefined) {
        return { ok: false, error: `拒绝探测凭据类路径（命中「${sensitive}」）：审查不需要读取密钥/凭据` };
    }
    const outside = outsideReason(target, roots);
    if (outside !== undefined) {
        return { ok: false, blocked: 'outside-root', error: `拒绝探测工作区外的路径：${target} —— ${outside}` };
    }
    if (op === 'stat') {
        try {
            const stat = await fsp.stat(target);
            return {
                ok: true,
                output: JSON.stringify({
                    path: target,
                    kind: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other',
                    size: stat.size,
                    mtime: stat.mtime.toISOString(),
                }),
            };
        }
        catch (error) {
            const code = /** @type {any} */ (error)?.code ?? 'unknown';
            return { ok: true, output: JSON.stringify({ path: target, exists: false, code }) };
        }
    }
    if (op === 'list_dir') {
        const depth = Number.isFinite(probe?.depth) ? Math.min(Math.max(1, Math.floor(probe.depth)), 2) : 1;
        /** @type {string[]} */
        const lines = [];
        const walk = async (dir, prefix, level) => {
            if (lines.length >= 200)
                return;
            let entries;
            try {
                entries = await fsp.readdir(dir, { withFileTypes: true });
            }
            catch (error) {
                lines.push(`${prefix}(读取失败：${ /** @type {any} */(error)?.code ?? 'unknown'})`);
                return;
            }
            entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (lines.length >= 200)
                    return;
                lines.push(`${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`);
                if (level < depth && entry.isDirectory() && !entry.name.startsWith('.')) {
                    await walk(path.join(dir, entry.name), `${prefix}  `, level + 1);
                }
            }
        };
        await walk(target, '', 1);
        return { ok: true, output: lines.join('\n').slice(0, maxBytes) };
    }
    // read_file / grep 都需要读文件头
    const head = await readHead(target, Math.max(maxBytes, 4096));
    if (head.error !== undefined)
        return { ok: false, error: `${op} 失败：${head.error}` };
    const decoded = decodeText(head.buffer ?? Buffer.alloc(0));
    const text = decoded.text;
    const truncated = (head.size ?? 0) > (head.buffer?.length ?? 0);
    if (op === 'grep') {
        const pattern = typeof probe?.pattern === 'string' ? probe.pattern : '';
        if (pattern === '')
            return { ok: false, error: 'grep 缺少 pattern' };
        if (pattern.length > PATTERN_MAX_CHARS) {
            return { ok: false, error: `grep pattern 过长（>${PATTERN_MAX_CHARS} 字符）` };
        }
        const matched = await grepMatches(pattern, text);
        if (matched.ok !== true)
            return { ok: false, error: `grep 失败：${matched.error}` };
        return {
            ok: true,
            output: matched.hits.length === 0 ? '(无匹配)' : matched.hits.join('\n').slice(0, maxBytes),
            meta: { encoding: decoded.encoding, size: head.size, truncated, matches: matched.hits.length },
        };
    }
    return {
        ok: true,
        output: text.slice(0, maxBytes),
        meta: { encoding: decoded.encoding, size: head.size, truncated, bytes: head.buffer?.length ?? 0 },
    };
}
/**
 * 执行一轮探测。
 *
 * @param {unknown} probes 模型给出的探测列表（会做类型收敛与条数截断）
 * @param {{
 *   cwd?: string,
 *   roots?: string[],
 *   maxPerRound?: number,
 *   maxBytes?: number,
 *   roundBytes?: number,
 *   timeoutMs?: number,
 *   deadline?: number,
 * }} [options]
 * @returns {Promise<{ results: Array<{ probe: any, ok: boolean, output?: string, error?: string, blocked?: string, meta?: any }>, signals: any[], bytes: number }>}
 */
export async function runProbes(probes: any, options: any = {}) {
    const list = Array.isArray(probes) ? probes.slice(0, 32) : [];
    const maxPerRound = Number.isFinite(options.maxPerRound) && options.maxPerRound > 0
        ? Math.floor(options.maxPerRound)
        : DEFAULT_MAX_PER_ROUND;
    const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : DEFAULT_MAX_BYTES;
    const roundBytes = Number.isFinite(options.roundBytes) && options.roundBytes > 0
        ? Math.floor(options.roundBytes)
        : DEFAULT_ROUND_BYTES;
    const cwd = typeof options.cwd === 'string' ? options.cwd : '';
    const deadline = Number.isFinite(options.deadline) ? Number(options.deadline) : undefined;
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_TIMEOUT_MS;
    /** @type {Array<{ probe: any, ok: boolean, output?: string, error?: string, blocked?: string, meta?: any }>} */
    const results = [];
    /** @type {any[]} */
    const signals = [];
    let bytes = 0;
    if (list.length > maxPerRound) {
        signals.push(createSignal('probe', 'probe.truncated', 'info', `一次提出 ${list.length} 条探测，只执行前 ${maxPerRound} 条`, { requested: list.length, executed: maxPerRound }));
    }
    for (const probe of list.slice(0, maxPerRound)) {
        if (deadline !== undefined && Date.now() >= deadline) {
            signals.push(createSignal('probe', 'probe.out-of-time', 'info', '审查总耗时预算已用尽，剩余探测未执行'));
            break;
        }
        if (bytes >= roundBytes) {
            signals.push(createSignal('probe', 'probe.budget-exhausted', 'info', '本轮探测输出预算已用尽，剩余探测未执行'));
            break;
        }
        // eslint-disable-next-line no-await-in-loop -- 探测是串行的有界操作，并发会放大 IO
        const result = await runOne(probe, { cwd, roots: options.roots, maxBytes, timeoutMs, deadline });
        const size = Buffer.byteLength(result.output ?? result.error ?? '', 'utf8');
        bytes += size;
        results.push({ probe, ...result });
        if (result.ok !== true) {
            signals.push(createSignal('probe', 'probe.failed', 'info', `探测 ${String(probe?.op ?? '?')} 失败：${result.error ?? '未知原因'}`, { probe }));
        }
        if (result.blocked === 'outside-root') {
            signals.push(createSignal('probe', 'probe.path-outside', 'warn', `探测越界被拒：${result.error ?? ''}`, { probe, blocked: result.blocked }));
        }
    }
    return { results, signals, bytes };
}
// ———————————————— 审查员只读工具（v0.9.0，t4） ————————————————
/** 供 doctor/命令展示的能力说明。 */
export function probeCapabilities() {
    return {
        ops: [...PROBE_OPS],
        note: '只读；探测范围限 workspaceRoot + reviewer.probe.allowedProbeRoots；凭据类路径一律拒；v0.7.1 起不提供命令级探测（无子进程执行路径）',
    };
}
