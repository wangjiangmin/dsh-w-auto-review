/**
 * src/review/limits.ts —— 迁移自旧 lib/review.js（24-77）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */
/** 审查调用的 `purpose` 标记（审计/日志归属用）。 */
export const REVIEW_PURPOSE = 'wjm-auto-review';
/** 与 config.js 默认值保持一致；仅在缺少 config 字段时兜底。 */
export const DEFAULT_REASON_MAX_CHARS = 4000;
export const DEFAULT_SCRIPT_PREVIEW_BYTES = 16384;
export const DEFAULT_ARGS_BUDGET_BYTES = 32768;
export const DEFAULT_MAX_LATENCY_MS = 30000;
export const DEFAULT_REVIEW_RETRIES = 1;
/** 审查失败的错误码（契约 §5 固定五类）：no-route / timeout / bad-output / empty-response / request-failed。 */
/**
 * DSH 的「退化补全」错误码（v0.8.5）。
 *
 * 上游适配器把「finish=stop 但零内容块」改写为 `{kind:'error', failure:{code:'EMPTY_RESPONSE'}}`，
 * 并在 `dsh-llm` 的重试策略里把它列为可重复（`DEFAULT_RETRYABLE_CODES`）。
 * 这里用字面量而非导入：插件不依赖 `@deepseek-ai/dsh-llm` 的导出面，且该码是 DSH 公开契约的一部分。
 * 判据同时接受 failure.message 里的 `no content`，避免码值漂移时静默退化成不可重试。
 */
export const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE';
/** provider 在 finish.failure 里回报的瞬时错误码：HTTP 5xx / 429 / 网络中断，重试才有意义。 */
export const TRANSIENT_FAILURE_CODES = new Set([
    'SERVER',
    'RATE_LIMIT',
    'TIMEOUT',
    'NETWORK',
    'OVERLOADED',
    'UNAVAILABLE',
    'SERVICE_UNAVAILABLE',
]);
/** 上游网关常把 5xx 塞进 message（如 `500: upstream error: do request failed`），按字面兜底识别。 */
export const TRANSIENT_FAILURE_PATTERN = /\b(?:429|5\d\d)\b|do_request_failed|upstream error|ECONNRESET|ETIMEDOUT|socket hang up|timed? ?out/i;
/**
 * provider 以 error 结束时，判断这次失败是否值得重试：上游 5xx、限流、网络中断是瞬时故障，
 * 重试一次往往能过；鉴权、参数非法、内容过滤等确定性错误重试只会再失败一次。
 *
 * @param {string} code provider 回传的 failure.code
 * @param {string} message provider 回传的 failure.message
 * @returns {boolean}
 */
export function isTransientProviderFailure(code: unknown, message: unknown): boolean {
    if (TRANSIENT_FAILURE_CODES.has(String(code ?? '').toUpperCase()))
        return true;
    return TRANSIENT_FAILURE_PATTERN.test(String(message ?? ''));
}
/** 重试时的采样温度：首轮 0（判定稳定），重试递增以打破 temperature=0 的确定性退化输出。 */
export const RETRY_TEMPERATURES = [0, 0.3, 0.6];
