/**
 * src/review/route.ts —— 迁移自旧 lib/review.js（488-568）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import { ReviewError } from './errors.js';

/**
 * 路由解析（六档回退，含子代理）。顺序严格按方案 §7.2 / §15.2：
 * ① `state.routeOverride(session)`（/auto-review model）
 * ② `config.reviewer.{provider,model}`（profile 固定）
 * ③ 本会话 `session.requestHeader()?.config`
 * ④ 父会话 `ctx.sessions.get(session.header.parentSession)` 的 requestHeader（子代理首次请求前）
 * ⑤ 都没有 → 抛 ReviewError('no-route')
 * @param {any} ctx 宿主插件上下文（用到 sessions）
 * @param {any} exec ToolExecution
 * @param {any} config 插件配置
 * @param {any} [state] state 服务（用到 routeOverride）
 * @returns {{provider: string, model: string, source: 'command'|'config'|'session'|'parent-session'}}
 * @throws {ReviewError} code = 'no-route'
 */
export function resolveRoute(ctx, exec, config, state) {
    const session = exec?.agent?.session;
    if (session === undefined || session === null) {
        throw new ReviewError('没有可用的 reviewer 路由：工具调用没有归属会话', 'no-route');
    }
    /** @param {any} route @returns {boolean} */
    const usable = (route) => route !== null && typeof route === 'object'
        && typeof route.provider === 'string' && route.provider !== ''
        && typeof route.model === 'string' && route.model !== '';
    // ① 会话运行期覆盖（命令设置）
    const override = typeof state?.routeOverride === 'function' ? state.routeOverride(session) : undefined;
    if (usable(override)) {
        return {
            provider: override.provider,
            model: override.model,
            source: override.source ?? 'command',
        };
    }
    // ② profile 级固定路由
    const reviewer = config?.reviewer;
    if (usable(reviewer)) {
        return { provider: reviewer.provider, model: reviewer.model, source: 'config' };
    }
    // ③ 本会话当前路由
    const own = readHeaderConfig(session);
    if (usable(own))
        return { provider: own.provider, model: own.model, source: 'session' };
    // ④ 父会话路由（子代理在第一次模型请求前没有 requestHeader）
    const parentId = session?.header?.parentSession;
    const parent = typeof parentId === 'string' && parentId !== ''
        ? ctx?.sessions?.get?.(parentId)
        : undefined;
    const inherited = parent === undefined || parent === null ? undefined : readHeaderConfig(parent);
    if (usable(inherited)) {
        return { provider: inherited.provider, model: inherited.model, source: 'parent-session' };
    }
    // ⑤ 无路由：按 reviewFailure 处理（默认 deny），绝不放行
    throw new ReviewError('没有可用的 reviewer 路由（state 覆盖、config.reviewer、本会话与父会话的 provider/model 均缺失）', 'no-route');
}
/**
 * 安全读取 `session.requestHeader()?.config`（宿主实现可能抛错）。
 * @param {any} session
 * @returns {any}
 */
export function readHeaderConfig(session) {
    try {
        const header = session?.requestHeader?.();
        return header?.config;
    }
    catch {
        return undefined;
    }
}
// ---------------------------------------------------------------------------
// rules.js 依赖（并行开发；缺失时用本地最小实现兜底，行为与契约 §4 一致）
// ---------------------------------------------------------------------------
