/**
 * src/review/errors.ts —— 迁移自旧 lib/review.js（80-91）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */
/**
 * 审查层统一异常。模块边界之外只应有这一种错误类型。
 * @param {string} message 中文可读信息
 * @param {'no-route'|'timeout'|'bad-output'|'request-failed'} [code='bad-output'] 错误码
 */
export type ReviewErrorCode = 'no-route' | 'timeout' | 'bad-output' | 'empty-response' | 'request-failed'

/** 探测项缺失标记：runner 用它区分「同一轮里第二次 probe-empty」，避免无限纠正。 */
export interface ReviewErrorProbeFlag {
    probeEmpty?: boolean
}

export class ReviewError extends Error {
    /** 错误码（契约 §5 固定五类） */
    code: ReviewErrorCode
    /** probe-empty 纠正机会已用尽的标记（runner 读写） */
    probeEmpty?: boolean
    /** 本轮 reviewer 的实际输出片段（bad-output 时挂上，便于纠正消息引用原文） */
    outputSnippet?: string
    /** 实际发生的 reviewer 请求次数（runner 在重试链上挂载，供审计写 retried） */
    attempts?: number
    /** 每次失败的 {attempt, code, detail} 明细（runner 挂载） */
    attemptErrors?: Array<Record<string, any>>
    /** reviewerTools 轮次证据（runner 在最终失败前挂载） */
    reviewerToolUse?: any
    /**
     * @param {string} message
     * @param {'no-route'|'timeout'|'bad-output'|'request-failed'} [code='bad-output']
     */
    constructor(message: string, code: ReviewErrorCode = 'bad-output') {
        super(message);
        this.name = 'ReviewError';
        this.code = code;
    }
}
