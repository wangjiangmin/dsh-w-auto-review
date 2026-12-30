/**
 * src/review/runner.ts —— 迁移自旧 lib/review.js（2054-2589）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import { orderSignals } from '../shared/signals.js';
import { createAssembler } from './assembler.js';
import { PROBE_EMPTY_HINT, clipText, parseDecisionOrProbe } from './decision.js';
import {
    EMPTY_USAGE,
    clampInt,
    decisionFromBlocks,
    normalizeUsage,
    renderProbeRound,
    renderToolRound,
    toRequestFailed,
    usageOfAttempts,
} from './evidence.js';
import { ReviewError } from './errors.js';
import {
    DEFAULT_MAX_LATENCY_MS,
    DEFAULT_REVIEW_RETRIES,
    EMPTY_RESPONSE_CODE,
    REVIEW_PURPOSE,
    RETRY_TEMPERATURES,
    isTransientProviderFailure,
} from './limits.js';
import { resolveRoute } from './route.js';
import { analyzeLongScripts, scriptAnalysesForReport } from './script-analysis.js';
import { injectionFlags, renderPayload, resolveSystemPrompt } from './prompt.js';
import { buildPayload, ledgerBypassOf } from './payload.js';
import { runProbes } from './probe.js';
import { TOOL_MAX_BYTES, runToolCalls } from './tool-calls.js';

export async function review(ctx, exec, config, state, signal, hints) {
    const route = resolveRoute(ctx, exec, config, state);
    if (signal?.aborted)
        throw new ReviewError('审查已被取消', 'request-failed');
    /** @type {Array<any>} v0.7.2（D6）：每次 reviewer 请求的 usage，首次成功即用于决策对象。 */
    const usageAttempts = [];
    const payload = await buildPayload(exec, ctx, config, signal, hints);
    // 脚本档案快速通道：已审阅且内容未变的脚本，纯执行场景不再付一次模型调用。
    const bypass = ledgerBypassOf(exec, payload, config);
    if (bypass !== undefined) {
        if (Array.isArray(payload.scriptsReviewed) && payload.scriptsReviewed.length > 0)
            bypass.scriptsReviewed = payload.scriptsReviewed;
        // 没有模型调用就没有 usage：显式标 null，让审计能区分「没花 token」与「没拿到 usage」。
        bypass.usage = EMPTY_USAGE;
        if (typeof hints?.onContext === 'function') {
            try {
                hints.onContext(renderPayload(payload, { tools: config?.reviewerTools === true }), payload);
            }
            catch {
                // 上下文回传失败不能影响判定
            }
        }
        return bypass;
    }
    // v0.9.44：长脚本先由只读子会话做快速分析，报告写入脚本档案并作为审查前置条件。
    // 命中档案（哈希未变、未过期）时只复用报告并续期，不重复起子会话。
    const scriptAnalysis = await analyzeLongScripts({
        ctx,
        exec,
        config,
        payload,
        ledger: hints?.ledger,
        signal,
    });
    const analysisReport = scriptAnalysesForReport(scriptAnalysis);
    if (analysisReport.length > 0)
        payload.scriptAnalyses = analysisReport;
    if (scriptAnalysis.failures.length > 0)
        payload.scriptAnalysisFailures = scriptAnalysis.failures;
    if (scriptAnalysis.budgetMs > 0)
        payload.scriptAnalysisBudgetMs = scriptAnalysis.budgetMs;
    if (signal?.aborted)
        throw new ReviewError('审查已被取消', 'request-failed');
    // 契约 §5：payload 构造前后各跑一次 injectionFlags，命中写进 suspicious。
    const rendered = renderPayload(payload, { tools: config?.reviewerTools === true });
    const extraFlags = injectionFlags(rendered);
    if (extraFlags.length > 0) {
        const merged = new Set([...payload.suspicious, ...extraFlags]);
        payload.suspicious = [...merged];
    }
    const payloadText = payload.suspicious.length === 0 ? rendered : renderPayload(payload, { tools: config?.reviewerTools === true });
    // v0.8.5：上下文在「首次请求之前」就回传。原先只在成功收尾时回传，导致失败审计行没有 context，
    // 2026-12-17 那批「以 error 结束」的失败完全看不出送审内容（无法复现、无法归因）。
    if (typeof hints?.onContext === 'function') {
        try {
            hints.onContext(payloadText, payload);
        }
        catch {
            // 上下文回传失败不能影响判定
        }
    }
    const llm = ctx?.llm;
    if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
        throw new ReviewError('reviewer 请求失败：ctx.llm.stream 不可用', 'request-failed');
    }
    const system = await resolveSystemPrompt(config);
    /** @type {Set<AbortController>} */
    const live = new Set<AbortController>();
    /** @type {(() => void) | undefined} */
    let relay;
    if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function') {
        relay = () => {
            for (const controller of live) {
                try {
                    controller.abort(signal.reason);
                }
                catch {
                    controller.abort();
                }
            }
        };
        if (signal.aborted)
            relay();
        else
            signal.addEventListener('abort', relay, { once: true });
    }
    const maxLatencyRaw = config?.reviewer?.maxLatencyMs;
    const maxLatencyMs = Number.isFinite(maxLatencyRaw) && maxLatencyRaw > 0
        ? maxLatencyRaw
        : DEFAULT_MAX_LATENCY_MS;
    // v0.9.44：长脚本触发分析时，按脚本大小算出的预算同时放宽审查超时（单次与总预算各加一次，封顶 maxMs）。
    const analysisRelaxMs = scriptAnalysis.budgetMs > 0 ? scriptAnalysis.budgetMs : 0;
    const effectiveMaxLatencyMs = maxLatencyMs + analysisRelaxMs;
    const retryLimit = clampInt(config?.reviewRetries, 0, 2, DEFAULT_REVIEW_RETRIES);
    // 0.6.0：探测轮次与多轮请求共享同一个总预算，避免「每轮各给 20s」导致总耗时翻倍。
    // v0.7.2（D3.2）：总上限 = 单次预算 × (1+重试次数)，超时也能真正重试 1 次；单次守卫仍是 maxLatencyMs。
    const deadline = Date.now() + maxLatencyMs * (1 + retryLimit) + analysisRelaxMs;
    const sessionId = exec?.agent?.session?.id;
    /**
     * 发一次 reviewer 请求，返回组装好的内容块。
     * @param {Array<{role: string, content: Array<{type: string, text: string}>}>} messages
     * @param {number} [attempt] 第几次尝试（1 起）；重试时抬高温度以打破确定性空响应。
     * @returns {Promise<Array<{type: string, text: string}>>}
     */
    const callReviewer = async (messages, attempt = 1) => {
        // 单次守卫：不超过单次预算，也不超过剩余总预算。
        const remaining = Math.min(effectiveMaxLatencyMs, deadline - Date.now());
        if (remaining <= 0)
            throw new ReviewError(`审查超时（> ${effectiveMaxLatencyMs}ms）`, 'timeout');
        // 仅作用于本次审查调用的取消控制器；外部信号只做转发。
        const controller = new AbortController();
        live.add(controller);
        /** @type {any} */
        const options: Record<string, any> = {
            provider: route.provider,
            model: route.model,
            system,
            messages,
            temperature: RETRY_TEMPERATURES[Math.min(Math.max(attempt, 1), RETRY_TEMPERATURES.length) - 1],
            purpose: REVIEW_PURPOSE,
            signal: controller.signal,
        };
        if (typeof sessionId === 'string' && sessionId !== '')
            options.sessionId = sessionId;
        const assembler = await createAssembler();
        let finished = false;
        /** 消费流直到 finish；任何非 ReviewError 异常统一转 request-failed。 */
        const consume = async () => {
            /** @type {AsyncIterable<any>} */
            let stream;
            try {
                stream = llm.stream(options);
            }
            catch (error) {
                throw toRequestFailed(error);
            }
            if (stream === undefined || stream === null || typeof stream[Symbol.asyncIterator] !== 'function') {
                throw new ReviewError('reviewer 请求失败：llm.stream 没有返回 AsyncIterable', 'request-failed');
            }
            try {
                for await (const chunk of stream) {
                    if (finished)
                        throw new ReviewError('reviewer 在终止 finish 之后仍继续输出', 'bad-output');
                    if (chunk !== null && typeof chunk === 'object' && chunk.type === 'finish') {
                        finished = true;
                        // D6：provider 在 finish 上回 usage 时记录下来；缺失即记 null 标记。
                        usageAttempts.push({ usage: normalizeUsage(chunk.usage ?? chunk.metadata?.usage) });
                        const kind = chunk.reason?.kind;
                        if (kind !== 'stop') {
                            // v0.8.5：把 provider 给的 failure.code/message 一起带出来。原先只写「以 error 结束」，
                            // 事后完全无法区分「空响应」「限流」「上游 5xx」——2026-12-17 那次 13 条失败就是这么丢的。
                            const failure = chunk.reason?.failure;
                            const failureCode = typeof failure?.code === 'string' ? failure.code : '';
                            const failureMessage = typeof failure?.message === 'string' ? failure.message.trim() : '';
                            const label = [failureCode, failureMessage].filter((part) => part !== '').join(': ');
                            const empty = failureCode === EMPTY_RESPONSE_CODE || /no content/i.test(failureMessage);
                            throw new ReviewError(`reviewer 以 ${String(kind ?? 'unknown')} 结束，不是正常 stop${label === '' ? '' : `（${clipText(label, 200)}）`}`, 
                            // 空响应是可重复的退化补全（DSH EMPTY_RESPONSE 契约）；上游 5xx/限流/网络中断是瞬时故障，
                            // 都按可重试处理。鉴权、参数、内容过滤等确定性错误仍是坏输出，重试只会同样失败。
                            empty ? 'empty-response' : (isTransientProviderFailure(failureCode, failureMessage) ? 'request-failed' : 'bad-output'));
                        }
                        continue;
                    }
                    assembler.push(chunk);
                }
            }
            catch (error) {
                throw toRequestFailed(error);
            }
            if (!finished)
                throw new ReviewError('reviewer 没有发出终止 finish', 'bad-output');
        };
        /** @type {NodeJS.Timeout | undefined} */
        let timer;
        let timedOut = false;
        try {
            const guard = new Promise((_resolve, reject) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    try {
                        controller.abort(new Error('review-timeout'));
                    }
                    catch {
                        controller.abort();
                    }
                    reject(new ReviewError(`审查超时（> ${effectiveMaxLatencyMs}ms）`, 'timeout'));
                }, Math.max(1000, remaining));
                if (typeof timer?.unref === 'function')
                    timer.unref();
            });
            try {
                await Promise.race([consume(), guard]);
            }
            catch (error) {
                if (timedOut)
                    throw new ReviewError(`审查超时（> ${effectiveMaxLatencyMs}ms）`, 'timeout');
                throw toRequestFailed(error);
            }
            finally {
                if (timer !== undefined)
                    clearTimeout(timer);
            }
        }
        finally {
            live.delete(controller);
        }
        return assembler.blocks();
    };
    /**
     * v0.7.2（D3）：超时/请求失败自动重试 1 次（config.reviewRetries，默认 1，上限 2）。
     * 总预算 deadline 不变——重试只会更早撞上 deadline，不会把总耗时翻倍；
     * 最终仍失败时把错误原样抛给 index，由 reviewFailure 策略决定 deny/ask。
     * @param {Array<{role: string, content: Array<{type: string, text: string}>}>} messages
     */
    const callWithRetry = async (messages) => {
        let attempt = 0;
        /** v0.8.5：历次尝试的错误摘要（成功时丢弃，失败时随错误上抛，供审计与提示词定位）。 */
        const attemptErrors = [];
        for (;;) {
            attempt += 1;
            totalAttempts += 1;
            try {
                return await callReviewer(messages, attempt);
            }
            catch (error) {
                const code = error instanceof ReviewError ? error.code : 'request-failed';
                const detail = error instanceof Error ? error.message : String(error);
                attemptErrors.push({ attempt, code, detail: clipText(detail, 300) });
                // 总预算已耗尽时不发起「注定立刻失败」的重试：审计里 attempts 只计真实发生的请求。
                const exhausted = typeof deadline === 'number' && Date.now() >= deadline;
                // v0.8.5：空响应（EMPTY_RESPONSE）是可重复的退化补全，和其它可重试错误一起重试；
                // 重试时会抬高 temperature（首轮 0 → 0.3 → 0.6），否则 temperature=0 会复现同一份空输出。
                const retryable = code === 'timeout' || code === 'request-failed' || code === 'empty-response';
                if (attempt > retryLimit || exhausted || !retryable) {
                    // v0.7.2（D3）：把「总共打了几次 reviewer」带在错误上，index 用它写审计 retried。
                    if (error !== null && typeof error === 'object') {
                        try {
                            error.attempts = totalAttempts;
                            error.attemptErrors = attemptErrors;
                        }
                        catch {
                            // 冻结对象等极端情况：审计退化为「未知次数」，不影响失败语义
                        }
                    }
                    throw error;
                }
                usageAttempts.push({ usage: EMPTY_USAGE, error: code, detail: clipText(detail, 300), attempt });
            }
        }
    };
    // t8 F3b-3：DSH 的 adapter 会读 assistant 消息的 `source.replayState`，合成消息缺 source 时
    // 下一轮 ctx.llm.stream() 直接抛 UNKNOWN: Cannot read properties of undefined (reading 'replayState')。
    // 统一走 synthMessage：assistant 带 id + source(kind:'model', provider, model)，user 只带 id。
    let synthSeq = 0;
    /**
     * @param {'user'|'assistant'} role
     * @param {string} text
     */
    const synthMessage = (role, text) => {
        synthSeq += 1;
        /** @type {Record<string, any>} */
        const message: Record<string, any> = { id: `auto-review-${synthSeq}`, role, content: [{ type: 'text', text }] };
        if (role === 'assistant')
            message.source = { kind: 'model', provider: route.provider, model: route.model };
        return message;
    };
    /** @type {Array<Record<string, any>>} */
    let messages = [synthMessage('user', payloadText)];
    /** 坏输出后是否已用过「强制重问」（F3b-2：只允许一次）。 */
    let badRecoveryUsed = false;
    /** t10：probe 无可用探测项的纠正重问是否已用过（只允许一次）。 */
    let probeEmptyUsed = false;
    /**
     * 请求一次判定；坏输出时区分「模型乱写」与「协议可纠正」：
     * - 已做过证据轮（probe/tool）说明协议本身能走通，允许一次「只返回 JSON」的强制重问；
     * - 否则/仍失败就抛出，reason 里带上它实际输出的片段（截 200 字），交上层 fail-closed。
     * @param {Array<Record<string, any>>} msgs
     */
    const ask = async (msgs) => {
        /**
         * 把「它实际输出了什么」补进错误消息（就地改，保住 code/attempts/attemptErrors 等元数据）。
         * @param {any} error
         */
        const withSnippet = (error) => {
            const snippet = typeof error?.outputSnippet === 'string' ? error.outputSnippet : '';
            if (snippet !== '' && error instanceof Error && !error.message.includes('实际输出')) {
                error.message = `${error.message}（实际输出：${snippet}）`;
            }
            return error;
        };
        try {
            return decisionFromBlocks(await callWithRetry(msgs), config);
        }
        catch (error) {
            if (!(error instanceof ReviewError))
                throw error;
            // t10：decision="probe" 但归一后 probes/calls 都为空——模型常漏写 probes（例如只是想看
            // 工作区里某个文件正文）。先补一条纠正消息再问一次，不立刻整轮 fail-closed。
            if ((error.code as string) === 'probe-empty' || (error.code === 'bad-output' && error.probeEmpty === true)) {
                const first = typeof error.outputSnippet === 'string' ? error.outputSnippet : '';
                if (probeEmptyUsed)
                    throw withSnippet(error);
                probeEmptyUsed = true;
                const corrected = [...msgs, synthMessage('user', PROBE_EMPTY_HINT)];
                try {
                    const next = decisionFromBlocks(await callWithRetry(corrected), config);
                    messages = corrected;
                    return next;
                }
                catch (again) {
                    if (again instanceof ReviewError && ((again.code as string) === 'probe-empty' || again.probeEmpty === true)) {
                        const second = typeof again.outputSnippet === 'string' ? again.outputSnippet : '';
                        const both = new ReviewError(`reviewer 两轮都要求探测但没有给出可用探测项（第1次实际输出：${first}；第2次实际输出：${second}）`, 'bad-output');
                        both.probeEmpty = true;
                        throw both;
                    }
                    throw withSnippet(again);
                }
            }
            if (error.code !== 'bad-output')
                throw error;
            withSnippet(error);
            if (badRecoveryUsed || probeRounds + toolRounds === 0)
                throw error;
            badRecoveryUsed = true;
            const corrected = [
                ...msgs,
                synthMessage('user', '上一轮输出不是合法的审查决策。只输出一个 JSON 对象：{"decision":"allow"|"deny"|"ask","reason":"..."}，或 {"decision":"probe","probes":[...]} / {"decision":"tool","calls":[...]}；不要输出任何其它文字或代码块。'),
            ];
            try {
                const next = decisionFromBlocks(await callWithRetry(corrected), config);
                messages = corrected;
                return next;
            }
            catch (again) {
                throw withSnippet(again);
            }
        }
    };
    /** @type {any} */
    let decision;
    /** @type {Array<any>} */
    const probeSignals = [];
    let probeRounds = 0;
    // 跨 probe 轮次累计的实际请求次数（D3：审计里证明「重试发生过」，成功路径也要给）。
    let totalAttempts = 0;
    // v0.9.0（t4）：审查员只读工具（read/grep/glob）。开关关闭时不建任何状态，行为与旧版一致。
    const toolsEnabled = config?.reviewerTools === true;
    const maxToolRounds = toolsEnabled ? clampInt(config?.reviewerToolRounds, 1, 10, 3) : 0;
    const toolDeadline = Date.now() + effectiveMaxLatencyMs;
    /** 工具调用总量上限（用户要求 ≤ 20 次）。 */
    const MAX_TOOL_CALLS = 20;
    /** 单次工具调用输出上限（用户要求单文件读取 ≤ 64 KB）。 */
    const TOOL_MAX_BYTES = 65536;
    const toolRoots = [
        typeof hints?.workspaceRoot === 'string' ? hints.workspaceRoot : undefined,
        ...(Array.isArray(config?.reviewerReadAllowPaths) ? config.reviewerReadAllowPaths : []),
    ].filter((root) => typeof root === 'string' && root.trim() !== '');
    let toolRounds = 0;
    let toolCalls = 0;
    let toolLimitHit = false;
    /** @type {Array<{path: string, bytes: number}>} */
    const reviewerReads = [];
    /** 只有在真正发生过工具轮次/触顶时才回传证据，保持旧审计形态。 */
    const toolEvidence = () => (toolRounds > 0 || toolLimitHit
        ? { reviewerReads: reviewerReads.slice(), reviewerToolRounds: toolRounds, reviewerToolLimitHit: toolLimitHit }
        : undefined);
    try {
        decision = await ask(messages);
        // 0.6.0：审查模型可以要求先看证据（只读探测），最多 probe.maxRounds 轮。
        const probeEnabled = config?.reviewer?.probe?.enabled !== false;
        const maxRounds = probeEnabled ? clampInt(config?.reviewer?.probe?.maxRounds, 0, 3, 2) : 0;
        // F2（t11）：探测根在调用点显式传入，并发会话互不污染；setProbeRoots 仅作旧入口兜底。
        const probeRoots = [
            typeof hints?.workspaceRoot === 'string' ? hints.workspaceRoot : undefined,
            ...(Array.isArray(config?.reviewer?.probe?.allowedProbeRoots) ? config.reviewer.probe.allowedProbeRoots : []),
        ].filter((root) => typeof root === 'string' && root.trim() !== '');
        // 统一证据循环：probe（既有）与 tool（t4）共用同一份 messages、重试与总预算。
        for (;;) {
            if (decision.decision === 'probe') {
                if (probeRounds >= maxRounds)
                    break;
                probeRounds += 1;
                /** @type {any} */
                let outcome;
                try {
                    outcome = await runProbes(decision.probes, {
                        cwd: typeof payload.cwd === 'string' ? payload.cwd : process.cwd(),
                        roots: probeRoots.length > 0 ? probeRoots : undefined,
                        maxPerRound: clampInt(config?.reviewer?.probe?.maxPerRound, 1, 8, 4),
                        maxBytes: clampInt(config?.reviewer?.probe?.maxBytes, 256, 65536, 8192),
                        roundBytes: clampInt(config?.reviewer?.probe?.roundBytes, 1024, 262144, 24576),
                        timeoutMs: clampInt(config?.reviewer?.probe?.timeoutMs, 100, 60000, 4000),
                        deadline,
                    });
                }
                catch (error) {
                    // t8 F3b-3：探测执行异常不再让整轮 review 失败，转成可重试的证据错误回灌给模型。
                    outcome = {
                        results: (decision.probes ?? []).map((probe) => ({ probe, ok: false, error: `探测执行失败：${error instanceof Error ? error.message : String(error)}` })),
                        signals: [],
                        bytes: 0,
                    };
                }
                for (const item of outcome?.signals ?? [])
                    probeSignals.push(item);
                const rendered = renderProbeRound(probeRounds, decision.probes, outcome);
                // 审计：探测请求与结果也进上下文记录，事后能复盘「它当时看到了什么」。
                if (typeof hints?.onContext === 'function') {
                    try {
                        hints.onContext(rendered);
                    }
                    catch {
                        // 上下文回传失败不能影响判定
                    }
                }
                messages = [
                    ...messages,
                    synthMessage('assistant', JSON.stringify({ decision: 'probe', reason: decision.reason ?? '', probes: decision.probes })),
                    synthMessage('user', rendered),
                ];
                decision = await ask(messages);
                continue;
            }
            if (decision.decision === 'tool') {
                if (!toolsEnabled) {
                    // 开关关闭时不允许读文件：fail-closed，绝不因为「它想读」就放行。
                    decision = { decision: 'deny', reason: '审查模型请求读取文件，但 reviewerTools 未开启（按 fail-closed 处理）' };
                    break;
                }
                if (toolRounds >= maxToolRounds || toolCalls >= MAX_TOOL_CALLS || Date.now() >= toolDeadline) {
                    toolLimitHit = true;
                    break;
                }
                toolRounds += 1;
                /** @type {any} */
                let outcome;
                try {
                    outcome = await runToolCalls(decision.calls, {
                        cwd: typeof payload.cwd === 'string' ? payload.cwd : process.cwd(),
                        roots: toolRoots.length > 0 ? toolRoots : undefined,
                        maxBytes: TOOL_MAX_BYTES,
                        maxCalls: Math.max(1, MAX_TOOL_CALLS - toolCalls),
                        deadline: toolDeadline,
                    });
                }
                catch (error) {
                    // t8 F3b-3：工具执行异常（含宿主 adapter 抛错）转成可重试的证据错误，整轮 review 不因此失败。
                    outcome = {
                        results: (decision.calls ?? []).map((call) => ({ call, ok: false, error: `工具执行失败：${error instanceof Error ? error.message : String(error)}` })),
                        reads: [],
                        signals: [],
                        limitHit: false,
                    };
                }
                toolCalls += Array.isArray(outcome?.results) ? outcome.results.length : 0;
                if (outcome?.limitHit === true)
                    toolLimitHit = true;
                for (const read of outcome?.reads ?? [])
                    reviewerReads.push(read);
                const rendered = renderToolRound(toolRounds, decision.calls, outcome);
                // 读了什么也要进上下文记录：这是「判定基于哪些证据」的唯一凭据。
                if (typeof hints?.onContext === 'function') {
                    try {
                        hints.onContext(rendered);
                    }
                    catch {
                        // 上下文回传失败不能影响判定
                    }
                }
                messages = [
                    ...messages,
                    synthMessage('assistant', JSON.stringify({ decision: 'tool', reason: decision.reason ?? '', calls: decision.calls })),
                    synthMessage('user', rendered),
                ];
                decision = await ask(messages);
                continue;
            }
            break;
        }
        if (decision.decision === 'probe') {
            // 轮次用尽仍不肯下结论：fail-closed，绝不因为「它在犹豫」就放行。
            decision = {
                decision: 'deny',
                reason: `审查模型 ${probeRounds} 轮探测后仍未给出结论（最后一次请求：${decision.reason ?? '无'}）`,
            };
        }
        if (decision.decision === 'tool') {
            // 工具轮次/次数/耗时用尽仍要读：fail-closed，理由写明用掉了多少额度。
            toolLimitHit = true;
            decision = {
                decision: 'deny',
                reason: `审查模型 ${toolRounds} 轮只读工具调用后仍未给出结论（上限 ${maxToolRounds} 轮 / ${MAX_TOOL_CALLS} 次调用）`,
            };
        }
    }
    catch (error) {
        // 失败路径也把「读了哪些文件、用了几轮、是否触顶」带在错误上（审计要靠它复盘）。
        const evidence = toolEvidence();
        if (evidence !== undefined && error !== null && typeof error === 'object') {
            try {
                error.reviewerToolUse = evidence;
            }
            catch {
                // 冻结对象等极端情况：审计退化为缺省，不影响失败语义
            }
        }
        throw error;
    }
    finally {
        if (relay !== undefined && typeof signal?.removeEventListener === 'function') {
            signal.removeEventListener('abort', relay);
        }
    }
    // v0.9.0（t4）：工具证据只在真正用过/触顶时回传，保持旧审计形态（reviewerTools=false 时永不出现）。
    const toolUse = toolEvidence();
    if (toolUse !== undefined) {
        decision.reviewerReads = toolUse.reviewerReads;
        decision.reviewerToolRounds = toolUse.reviewerToolRounds;
        decision.reviewerToolLimitHit = toolUse.reviewerToolLimitHit;
    }
    if (probeRounds > 0) {
        decision.probeRounds = probeRounds;
        const orderedProbe = orderSignals(probeSignals);
        if (orderedProbe.length > 0)
            decision.probeSignals = orderedProbe;
    }
    if (Array.isArray(payload.scriptsReviewed) && payload.scriptsReviewed.length > 0) {
        decision.scriptsReviewed = payload.scriptsReviewed;
    }
    // v0.9.8（需求②）：本次调用引用到的脚本/路径（含 kind=missing/dynamic/not-a-file），交审计复查定位。
    if (Array.isArray(payload.scriptRefs) && payload.scriptRefs.length > 0) {
        decision.scriptRefs = payload.scriptRefs;
    }
    if (Array.isArray(payload.trustedScripts) && payload.trustedScripts.length > 0) {
        decision.trustedScripts = payload.trustedScripts;
    }
    if (Array.isArray(payload.unresolvedScripts) && payload.unresolvedScripts.length > 0) {
        decision.unresolvedScripts = payload.unresolvedScripts;
    }
    // v0.9.44：长脚本分析报告、失败与放宽预算进入决策对象，由审计统一落盘/展示。
    if (analysisReport.length > 0)
        decision.scriptAnalyses = analysisReport;
    if (scriptAnalysis.failures.length > 0)
        decision.scriptAnalysisFailures = scriptAnalysis.failures;
    if (scriptAnalysis.budgetMs > 0)
        decision.scriptAnalysisBudgetMs = scriptAnalysis.budgetMs;
    // v0.7.2（D3）：成功路径也把重试次数交给 index（>1 即发生过重试），否则审计无法证明重试。
    if (totalAttempts > 1)
        decision.attempts = totalAttempts;
    // v0.7.2（D6 / B6）：usage 归一后落到决策对象上；取不到时 null，且不回传（不制造空的 onUsage 事件）。
    decision.usage = usageOfAttempts(usageAttempts);
    if (decision.usage !== null && typeof hints?.onUsage === 'function') {
        try {
            hints.onUsage(decision.usage);
        }
        catch {
            // usage 回传失败不能影响判定
        }
    }
    // 审计用：把「实际送给 review 模型的上下文」交回调用方（落盘与否由 auditContext 决定）。
    if (typeof hints?.onContext === 'function') {
        try {
            hints.onContext(payloadText, payload);
        }
        catch {
            // 上下文回传失败不能影响判定
        }
    }
    return decision;
}
