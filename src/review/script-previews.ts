/**
 * src/review/script-previews.ts —— 迁移自旧 lib/review.js（1260-1403）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';

import { fileSha256 } from '../ledger/ledger.js';
import { createSignal } from '../shared/signals.js';
import { DEFAULT_SCRIPT_PREVIEW_BYTES } from './limits.js';
import { decodeText } from './probe.js';
import { findScriptRefs } from './script-refs.js';
import { WSL_SCRIPT_MAX_BYTES, defaultWslCat, defaultWslExists, parseWslUncPath, wslUncCandidatesOf } from './wsl.js';

/**
 * 解析工作目录：优先 `ctx.workingDirectory.ensure(agent, signal)`，失败退回会话 header.cwd。
 * @param {any} exec
 * @param {any} ctx
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<string>}
 */
export async function resolveCwd(exec, ctx, signal) {
    const agent = exec?.agent ?? (exec?.session === undefined ? undefined : { session: exec.session });
    if (agent !== undefined && typeof ctx?.workingDirectory?.ensure === 'function') {
        try {
            const cwd = await ctx.workingDirectory.ensure(agent, signal);
            if (typeof cwd === 'string' && cwd !== '')
                return cwd;
        }
        catch {
            // 静默回退到 header.cwd
        }
    }
    const headerCwd = exec?.agent?.session?.header?.cwd ?? exec?.session?.header?.cwd;
    return typeof headerCwd === 'string' ? headerCwd : '';
}
/**
 * 读取脚本文件前 N 字节（只读前缀，不整文件读入）。失败返回 undefined（静默跳过）。
 * @param {string} filePath 绝对路径
 * @param {number} bytes
 * @returns {Promise<string | undefined>}
 */
export async function readPreviewHead(filePath, bytes) {
    const limit = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : DEFAULT_SCRIPT_PREVIEW_BYTES;
    /** @type {import('node:fs/promises').FileHandle | undefined} */
    let handle;
    try {
        handle = await fsp.open(filePath, 'r');
        const buffer = Buffer.alloc(limit);
        const { bytesRead } = await handle.read(buffer, 0, limit, 0);
        // 0.6.0：不再无脑按 UTF-8 解。实测 `_pyc2src.py` 是 GBK，按 UTF-8 读成乱码，
        // 审查员只能看到一片 ，等于没有正文。这里走 BOM → UTF-8 → GBK 兜底。
        return decodeText(buffer.subarray(0, bytesRead)).text;
    }
    catch {
        return undefined;
    }
    finally {
        if (handle !== undefined) {
            try {
                await handle.close();
            }
            catch {
                // 关闭失败不影响审查
            }
        }
    }
}
/**
 * 读取脚本文件头部，作为 `referencedScripts` 交给审查模型。
 * @param {any} exec
 * @param {string} cwd
 * @param {any} config
 * @returns {Promise<Array<{path: string, preview: string}>>}
 */
export async function collectScriptPreviews(exec: any, cwd: string, config: any, io: any = {}, hints: any = {}) {
    const limit = Number(config?.scriptPreviewBytes) > 0
        ? Math.floor(Number(config.scriptPreviewBytes))
        : DEFAULT_SCRIPT_PREVIEW_BYTES;
    if (hints.readonlyShell === true && typeof hints.readonlyRuleId === 'string' && hints.readonlyRuleId !== '') {
        // v0.7.2（A-e5）：规则层已用**带 ruleId 的只读结论**放行时，脚本正文不再是判定依据；
        // 这时连读都不读（省一次 I/O，也避免「读不到 → unresolved → 转人工」的假阳性）。
        return { previews: [], unresolved: [], refs: [], signals: [], skipped: { reason: 'readonly-command' } };
    }
    const wantCount = Number(config?.scriptPreviewCount) > 0 ? Math.floor(Number(config.scriptPreviewCount)) : 5;
    const wslCat = io.wslCat ?? defaultWslCat;
    const wslExists = io.wslExists ?? defaultWslExists;
    const wslFallback = config?.scriptRefs?.wslFallback !== 'off';
    /** @type {Array<{path: string, preview: string}>} */
    const previews = [];
    /** @type {Array<{path: string, reason: string}>} */
    const unresolved = [];
    /**
     * 全部引用（含解析不出来的）：这是「不删原始信息」的落点。
     * @type {Array<{path: string, kind: string, note?: string, reason?: string}>}
     */
    const refs = [];
    /** @type {Array<any>} */
    const signals = [];
    for (const ref of findScriptRefs(exec?.arguments, cwd, Math.max(wantCount, 5), config)) {
        if (ref.kind === 'dynamic') {
            refs.push({ path: ref.raw, kind: 'dynamic', note: ref.note });
            signals.push(createSignal('scripts', 'scripts.dynamic-reference', 'warn', `脚本来源是变量/运行期求值（${ref.raw}），静态分析拿不到正文`, { raw: ref.raw }));
            continue;
        }
        const file = ref.absolute ?? ref.raw;
        if (ref.kind === 'missing') {
            refs.push({ path: file, kind: 'missing', note: '文件不存在' });
            signals.push(createSignal('scripts', 'scripts.missing', 'info', `命令引用的脚本不存在：${file}（命令大概率会失败）`, { path: file }));
            continue;
        }
        if (ref.kind === 'not-a-file') {
            refs.push({ path: file, kind: 'not-a-file' });
            signals.push(createSignal('scripts', 'scripts.not-a-file', 'info', `命令引用的路径不是普通文件：${file}`, { path: file }));
            continue;
        }
        // 正文配额（scriptPreviewCount）：超出的引用仍记入 scriptRefs，只是不再读正文。
        if (previews.length >= wantCount) {
            refs.push({ path: file, kind: 'file', note: '超出正文配额，未附正文' });
            signals.push(createSignal('scripts', 'scripts.over-quota', 'info', `脚本数量超过 scriptPreviewCount=${wantCount}，未附正文：${file}`, { path: file }));
            continue;
        }
        const unc = parseWslUncPath(file);
        let preview = await readPreviewHead(file, limit);
        /** @type {string | undefined} */
        let sha256;
        /** @type {number | undefined} */
        let size;
        // UNC 9P 读取失败时，用发行版自身的 cat 兜底（工作区在 WSL 里的会话常见）。
        // v0.7.2（A2）：`\\wsl.localhost\` 与 `\\wsl$\` 两种前缀都试，任一成功即用。
        if (preview === undefined && unc !== undefined && wslFallback) {
            for (const candidate of wslUncCandidatesOf(unc)) {
                const full = await wslCat(candidate, WSL_SCRIPT_MAX_BYTES);
                if (full === undefined)
                    continue;
                preview = decodeText(full.subarray(0, limit)).text;
                sha256 = createHash('sha256').update(full).digest('hex');
                size = full.length;
                break;
            }
        }
        if (preview === undefined) {
            let stat;
            try {
                stat = await fsp.stat(file);
            }
            catch {
                stat = undefined;
            }
            let exists = stat === undefined ? undefined : stat.isFile();
            if (exists === undefined && unc !== undefined && wslFallback) {
                for (const candidate of wslUncCandidatesOf(unc)) {
                    const found = await wslExists(candidate);
                    if (found !== undefined) {
                        exists = found;
                        break;
                    }
                }
            }
            if (stat !== undefined && !stat.isFile()) {
                unresolved.push({ path: file, reason: 'not-a-file' });
                refs.push({ path: file, kind: 'not-a-file', reason: 'not-a-file' });
                continue;
            }
            // 文件不存在不是安全信号：命令会因找不到脚本而失败；只有「存在但读不到」才是真正的盲审风险。
            if (exists !== true) {
                refs.push({ path: file, kind: 'missing' });
                continue;
            }
            unresolved.push({ path: file, reason: 'unreadable' });
            refs.push({ path: file, kind: 'unreadable', reason: 'unreadable' });
            signals.push(createSignal('scripts', 'scripts.unreadable', 'high', `脚本存在但读不到正文：${file}（权限/独占/非常规文件）`, { path: file }));
            continue;
        }
        // 空脚本执行不了任何东西，不构成盲审——但仍如实记录引用存在。
        if (preview.trim() === '') {
            refs.push({ path: file, kind: 'empty' });
            signals.push(createSignal('scripts', 'scripts.empty', 'info', `脚本为空：${file}`, { path: file }));
            continue;
        }
        if (sha256 === undefined)
            sha256 = await fileSha256(file);
        if (sha256 === undefined) {
            unresolved.push({ path: file, reason: 'hash-failed' });
            refs.push({ path: file, kind: 'hash-failed', reason: 'hash-failed' });
            continue;
        }
        if (size === undefined) {
            try {
                size = (await fsp.stat(file)).size;
            }
            catch {
                size = 0;
            }
        }
        previews.push({ path: file, preview, sha256, size });
        refs.push({ path: file, kind: 'file' });
    }
    return { previews, unresolved, refs, signals };
}
