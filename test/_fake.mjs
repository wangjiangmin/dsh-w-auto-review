import fs from 'node:fs'
import path from 'node:path'

// test/_fake.mjs —— 测试共享桩（仅供 node --test；运行期不会加载）
// 契约见 ../CONTRACT.md §10。本文件由 lead 维护，开发 agent 不要修改。

/** 构造一个最小 Session 形状（只含被测代码实际读取的字段）。 */
export function makeSession({ id = 'sess-1', origin, parentSession, config, messages = [], cwd = 'C:\\work' } = {}) {
  return {
    id,
    header: { id, cwd, origin, parentSession },
    /** 未传 config 时返回 undefined，模拟「首请求前」或「无路由」的会话。 */
    requestHeader: () => (config === undefined ? undefined : { config }),
    deriveMessages: () => messages,
  }
}

/** Agent 只是 Session 的壳，被测代码只读 session。 */
export function makeAgent(session) {
  return { session }
}

/** 构造一次工具调用（ToolExecution 的最小子集）。 */
export function makeExec(overrides = {}) {
  return {
    token: 'tok-1',
    callId: 'call-1',
    rootCallId: 'root-1',
    name: 'ops_write_file',
    signal: new AbortController().signal,
    arguments: { path: 'a.txt', content: 'hi' },
    ...overrides,
  }
}

/** 审批服务桩：默认 policy=ask；per-session 覆盖用 overrides。 */
export function makeApproval({ policy = 'ask', overrides = {} } = {}) {
  const asked = []
  return {
    asked,
    config: { policy },
    overrideOf: (session) => overrides[session.id],
    request: async (req) => {
      asked.push(req)
      return { decision: 'allowed-once' }
    },
  }
}

/**
 * 造一段符合宿主 BlockAssembler 协议的回放块序列。
 * @param {string} text 最终的 text block 内容
 * @param {{reasoning?: string, finishKind?: string, noFinish?: boolean, finishFailure?: {code?: string, message?: string}}} [options]
 */
export function streamChunks(text, { reasoning, finishKind = 'stop', noFinish = false, finishFailure } = {}) {
  const chunks = []
  let index = 0
  if (reasoning !== undefined) {
    chunks.push({ type: 'block-start', index, blockType: 'reasoning' })
    chunks.push({ type: 'text-delta', index, text: reasoning })
    chunks.push({ type: 'block-end', index, block: { type: 'reasoning', text: reasoning } })
    index += 1
  }
  chunks.push({ type: 'block-start', index, blockType: 'text' })
  chunks.push({ type: 'text-delta', index, text })
  chunks.push({ type: 'block-end', index, block: { type: 'text', text } })
  if (!noFinish) {
    const reason = finishFailure === undefined ? { kind: finishKind } : { kind: finishKind, failure: finishFailure }
    chunks.push({ type: 'finish', reason })
  }
  return chunks
}

/**
 * llm 服务桩。
 * @param {any[] | ((options: any) => any[])} chunksOrFactory 每次 stream 调用产出的块
 */
export function makeLlm(chunksOrFactory = []) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const chunks = typeof chunksOrFactory === 'function' ? chunksOrFactory(options) : chunksOrFactory
      return (async function* () {
        if (chunks instanceof Error) throw chunks
        for (const chunk of chunks) yield chunk
      })()
    },
    async *streamRaw(options) {
      yield* this.stream(options)
    },
  }
}

/** 命令注册表桩：重名登记会抛错，与宿主行为一致到「够用」的程度。 */
export function makeCommands() {
  const list = []
  return {
    list,
    register(definition) {
      if (list.some((d) => d.name === definition.name)) {
        throw new Error(`command "${definition.name}" already registered`)
      }
      list.push(definition)
      return () => {
        const i = list.indexOf(definition)
        if (i >= 0) list.splice(i, 1)
      }
    },
    find(name) {
      return list.find((d) => d.name === name)
    },
    list() {
      return [...list]
    },
    async execute(agent, line, attachments = [], signal = new AbortController().signal) {
      const name = line.trim().split(/\s+/)[0]
      const def = list.find((d) => d.name === name)
      if (def === undefined) return undefined
      return def.handler({ commandId: 'cmd-1', agent, rawInput: line, attachments, signal })
    },
  }
}

/**
 * 最小 ctx 桩。`ctx.emitPreExecute(exec, terminal)` 按 prepend 顺序跑 waterfall。
 */
export function makeCtx({ session, sessions, approval, llm, commands, workingDirectory, services } = {}) {
  const listeners = []
  const logs = []
  const list = sessions ?? (session === undefined ? [] : [session])

  const ctx = {
    logger: (name) => ({
      debug: (...a) => logs.push(['debug', name, ...a]),
      info: (...a) => logs.push(['info', name, ...a]),
      warn: (...a) => logs.push(['warn', name, ...a]),
      error: (...a) => logs.push(['error', name, ...a]),
    }),
    on(name, listener, options) {
      const entry = { name, listener, options }
      if (options === true || options?.prepend === true) listeners.unshift(entry)
      else listeners.push(entry)
      return () => {
        const i = listeners.indexOf(entry)
        if (i >= 0) listeners.splice(i, 1)
      }
    },
    effect(fn) {
      const result = fn()
      if (typeof result === 'function') return result
    },
    commands: commands ?? makeCommands(),
    approval: approval ?? makeApproval(),
    llm: llm ?? makeLlm([]),
    sessions: { get: (id) => list.find((s) => s.id === id), list: () => list },
    workingDirectory: workingDirectory ?? {
      defaultDirectory: 'C:\\work',
      get: () => 'C:\\work',
      ensure: async () => 'C:\\work',
      set: async (_agent, path) => path,
    },
    tools: { register: () => () => {} },
    /** 宿主服务查询桩（自主模式用 ctx.get('goals') 拿可选服务） */
    get: (name) => services?.[name],
  }

  ctx.__listeners = listeners
  ctx.__logs = logs

  /** 按 tools/pre-execute 的 waterfall 语义执行（prepend 的在最前）。 */
  ctx.emitPreExecute = async (exec, terminal = { kind: 'allow' }) => {
    const chain = listeners.filter((l) => l.name === 'tools/pre-execute').map((l) => l.listener)
    const run = async (i) => (i >= chain.length ? terminal : chain[i](exec, () => run(i + 1)))
    return run(0)
  }

  /** 依次触发某个普通事件的所有监听器。 */
  ctx.emit = async (name, ...args) => {
    for (const l of listeners.filter((x) => x.name === name)) await l.listener(...args)
  }

  return ctx
}
// ---------------------------------------------------------------------------
// t6：审计落盘等待（轮询）
//
// 审计是异步单写队列（lib/log.js 的写入队列 + 延迟 flush），固定 `setTimeout(20)` 在全量并发负载下
// 会偶发不够——断言会拿到 undefined 并报「Cannot read properties of undefined」。这里改成轮询：
// 命中即返回，超时才失败，并把「等的是谁、看到几行」写进错误信息。
// ---------------------------------------------------------------------------

/** 读取 setup() 的 data dir 下全部审计行（`<dir>/logs` 下所有 jsonl，跨日期、跨会话合并）。 */
export function readAuditRows(dir) {
  const logs = path.join(dir, 'logs')
  if (!fs.existsSync(logs)) return []
  const files = fs.readdirSync(logs, { recursive: true }).map(String).filter((name) => name.endsWith('.jsonl'))
  const rows = []
  for (const file of files) {
    const text = fs.readFileSync(path.join(logs, file), 'utf8')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        rows.push(JSON.parse(line))
      } catch {
        // 半行写入（并发追加）：下一轮再读
      }
    }
  }
  return rows
}

/**
 * 轮询等待一条审计行（工具名可选，谓词可进一步收窄）。
 *
 * @param {string} dir setup() 返回的 data dir（审计在 `<dir>/logs`）
 * @param {string | null | ((row: any) => boolean)} tool 工具名；传 null/函数表示不过滤
 * @param {(row: any) => boolean} [predicate] 额外谓词
 * @param {{timeoutMs?: number, intervalMs?: number}} [options]
 * @returns {Promise<any>} 命中的第一行（按落盘顺序；需要「最近一行」就用 `rows.filter(pred).at(-1)` 语义，见下）
 */
export async function waitForAuditRow(dir, tool = null, predicate = () => true, options = {}) {
  if (typeof tool === 'function') {
    options = predicate ?? {}
    predicate = tool
    tool = null
  }
  const timeoutMs = options.timeoutMs ?? 2000
  const intervalMs = options.intervalMs ?? 10
  const label = tool === null || tool === undefined ? '任意工具' : `tool=${tool}`
  const deadline = Date.now() + timeoutMs
  let rows = []
  for (;;) {
    rows = readAuditRows(dir)
    const hits = rows.filter((row) => (tool === null || tool === undefined || row.tool === tool) && predicate(row))
    if (hits.length > 0) return hits[hits.length - 1]
    if (Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(
    `超时未等到 ${label} 的审计行（${timeoutMs}ms，已看到 ${rows.length} 行：${rows.map((row) => String(row.tool)).join(',') || '无'}）`,
  )
}

/**
 * 负断言用：等到审计队列安静（连续 quietMs 没有新行）或 timeoutMs 到，再返回当前全部行。
 * 用于「不该落审计」这类断言——不能靠固定 sleep，也不能无限等。
 */
export async function settleAudit(dir, options = {}) {
  const quietMs = options.quietMs ?? 100
  const timeoutMs = options.timeoutMs ?? 2000
  const intervalMs = options.intervalMs ?? 10
  const deadline = Date.now() + timeoutMs
  let lastCount = readAuditRows(dir).length
  let quietSince = Date.now()
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
    const count = readAuditRows(dir).length
    if (count !== lastCount) {
      lastCount = count
      quietSince = Date.now()
    } else if (Date.now() - quietSince >= quietMs) {
      break
    }
  }
  return readAuditRows(dir)
}

// ---------------------------------------------------------------------------
// v0.2 上下文窗口真实消息形状夹具（DSH 0.3.x：source/tool-call/role:'tool'）
// ---------------------------------------------------------------------------

/** 人类用户消息（source.kind 默认 'user'）。 */
export function userMsg(text, opts = {}) {
  const source = opts.source ?? { kind: opts.sourceKind ?? 'user' }
  return { role: 'user', source, content: [{ type: 'text', text }] }
}

/** 宿主注入的 user 消息（source.kind 非 user/schedule）。 */
export function injectedUserMsg(text, kind = 'runtime-context') {
  return { role: 'user', source: { kind }, content: [{ type: 'text', text }] }
}

/** assistant 可见文本消息（可同时带 tool-call 块）。 */
export function assistantTextMsg(text, calls = []) {
  const content = []
  if (text !== undefined && text !== '') content.push({ type: 'text', text })
  for (const call of calls) {
    content.push({
      type: 'tool-call',
      id: call.id ?? `call-${calls.indexOf(call)}`,
      name: call.name ?? 'ops_bash',
      arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
    })
  }
  return { role: 'assistant', content }
}

/** assistant 工具调用消息（arguments 为原始 JSON 字符串）。 */
export function assistantToolCallMsg(calls) {
  return assistantTextMsg(undefined, calls)
}

/** 工具结果消息（role:'tool'，只用于 failed 标记与正文排除验证）。 */
export function toolResultMsg(toolCallId, opts = {}) {
  return {
    role: 'tool',
    toolCallId,
    isError: opts.isError === true,
    source: { kind: 'tool', callId: toolCallId },
    content: [{ type: 'text', text: opts.text ?? '' }],
  }
}

/** 旧布局（角色混杂、tool-result 当 user、tool-call 无 arguments）——兼容性测试用。 */
export function legacyDialogMessages() {
  return [
    { role: 'user', content: [{ type: 'text', text: '第一轮问题' }] },
    { role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }, { type: 'tool-call', name: 'ops_bash', input: {} }] },
    { role: 'user', content: [{ type: 'tool-result', result: `旧工具输出${'x'.repeat(100)}` }] },
    { role: 'user', content: [{ type: 'text', text: '第二轮问题' }] },
    { role: 'assistant', content: [{ type: 'text', text: '第二轮回答' }, { type: 'tool-call', name: 'write' }] },
  ]
}
