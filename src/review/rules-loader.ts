/**
 * src/review/rules-loader.ts —— 迁移自旧 lib/review.js（556-608）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import * as rules from '../rules/index.js';
import { DEFAULT_ARGS_BUDGET_BYTES } from './limits.js';

/** @type {{safeJson: Function, scriptPathOf: Function} | undefined} */
let rulesCache;
/**
 * 懒加载 `./rules.js`；模块尚不存在（并行开发期）时退回本地实现。
 * @returns {Promise<{safeJson: (value: unknown, budgetBytes?: number) => string, scriptPathOf: (exec: any) => string | undefined}>}
 */
export async function loadRules() {
    if (rulesCache !== undefined)
        return rulesCache;
    /** @type {any} */
    let mod: any = {};
    try {
        mod = await import('../rules/index.js');
    }
    catch {
        mod = {};
    }
    rulesCache = {
        safeJson: typeof mod.safeJson === 'function' ? mod.safeJson : fallbackSafeJson,
        scriptPathOf: typeof mod.scriptPathOf === 'function' ? mod.scriptPathOf : fallbackScriptPathOf,
    };
    return rulesCache;
}
/**
 * rules.js 缺失时的兜底：JSON 序列化 + 字节上限截断。
 * @param {unknown} value
 * @param {number} [budgetBytes]
 * @returns {string}
 */
function fallbackSafeJson(value, budgetBytes = DEFAULT_ARGS_BUDGET_BYTES) {
    /** @type {string} */
    let text;
    try {
        const json = JSON.stringify(value);
        text = json === undefined ? '' : json;
    }
    catch {
        text = String(value);
    }
    const budget = Number.isFinite(budgetBytes) && budgetBytes > 0 ? budgetBytes : DEFAULT_ARGS_BUDGET_BYTES;
    const buf = Buffer.from(text, 'utf8');
    if (buf.byteLength <= budget)
        return text;
    const head = buf.subarray(0, budget).toString('utf8').replace(/\uFFFD+$/, '');
    return `${head}[truncated]`;
}
/**
 * rules.js 缺失时的兜底：取 `arguments.script_path || arguments.scriptPath`。
 * @param {any} exec
 * @returns {string | undefined}
 */
function fallbackScriptPathOf(exec) {
    const args = exec?.arguments;
    const candidate = args?.script_path ?? args?.scriptPath;
    return typeof candidate === 'string' && candidate !== '' ? candidate : undefined;
}
// ---------------------------------------------------------------------------
// payload 构造（方案 §7.1）
// ---------------------------------------------------------------------------
