/**
 * src/shared/hashing.ts —— 参数指纹与序列化（迁移自旧 lib/rules.js:208-310 / 1812-1814）。
 *
 * 为什么在 shared 而不是 rules：旧布局里 `state.js` 从 `rules.js` 反向 import `hashArgs`，
 * 与基线的依赖方向（`shared ← config ← state/audit/ledger ← rules/ast ← review ← host`）冲突。
 * 因此把这几个**纯函数**上移到 shared，`rules/basics.ts` 从这里 re-export 保持旧导出名，
 * 全插件只有一份实现——审计里的 `argsSha` 与缓存键必须逐字节相同，不能有两套口径。
 *
 * 兼容要点（改动会让审计行与判定缓存全部失效，禁止顺手优化）：
 * - `hashArgs` 超预算时喂给哈希的字节序列是「前 8192 字节 + \0keys\0 + 排序顶层键 + \0length\0 + 字节数」；
 * - `hashArgs` 输出取 sha256 前 16 位十六进制；`hashArgsFull` 是全量 64 位；
 * - 序列化一律 `JSON.stringify` 语义，不可序列化时 `'[unserializable]'`。
 */

import { createHash } from 'node:crypto'

/** 参数字节预算兜底值（与配置默认值 hashBudgetBytes=32768 一致）。 */
export const DEFAULT_BUDGET_BYTES = 32768

/** `hashArgs` 超预算时参与哈希的头部字节数（方案 §17 B3 固定 8 KB）。 */
export const HASH_HEAD_BYTES = 8192

/** `hashArgs` 输出的十六进制长度（取 sha256 前 16 位）。 */
export const HASH_HEX_LEN = 16

/**
 * 把任意值与 `JSON.stringify` 兼容地转成文本：不可序列化（循环引用、BigInt）时返回占位串，
 * 且**不抛错**。内部工具，调用方拿到的一定是 string。
 */
export function toJsonText(value: unknown): string {
  try {
    const json = JSON.stringify(value)
    // undefined / function / symbol 会让 JSON.stringify 返回 undefined 本身。
    return typeof json === 'string' ? json : 'undefined'
  } catch {
    return '[unserializable]'
  }
}

/**
 * 把预算参数规整成非负整数；非法值回落默认预算（不做隐式抛错）。
 *
 * 与旧实现一致：只有 `number` 类型参与判定，字符串数字（如 '32768'）按非法处理，
 * 因为配置层已负责类型校验，这里再宽容一次会掩盖配置错误。
 */
export function normalizeBudget(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

/**
 * 取顶层键名并按字典序排序；只对普通对象有意义（数组返回空，避免为百万元素数组建键表）。
 */
export function sortedTopLevelKeys(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return []
  try {
    return Object.keys(value).sort()
  } catch {
    return []
  }
}

/**
 * 参数指纹：`sha256(JSON.stringify(args))` 的前 16 位十六进制。
 *
 * 超过预算（默认 32 KB）时不再把全文喂给哈希，改为
 * 「前 8192 字节 + 排序后的顶层键名 + 原始总字节数」——同参不同实例稳定、
 * 不同参数（或不同长度/键集）可区分，同时避免每次调用都对 MB 级参数做一次完整哈希。
 * 代价：只在 8 KB 之后不同、且键集与总长完全相同的两个参数会得到同值（方案 §17 B3 接受的去重语义）。
 *
 * @param args 工具调用参数
 * @param budgetBytes 超出该字节数即走截断哈希；非法值回落 32768
 * @returns 16 位小写十六进制
 */
export function hashArgs(args: unknown, budgetBytes?: number): string {
  const text = toJsonText(args)
  const buffer = Buffer.from(text, 'utf8')
  const budget = normalizeBudget(budgetBytes, DEFAULT_BUDGET_BYTES)

  const hash = createHash('sha256')
  if (buffer.length > budget) {
    // 只喂原始字节，不做 UTF-8 解码，避免在字符中间切断产生替换符。
    hash.update(buffer.subarray(0, HASH_HEAD_BYTES))
    hash.update('\u0000keys\u0000')
    hash.update(sortedTopLevelKeys(args).join('\u0000'))
    hash.update('\u0000length\u0000')
    hash.update(String(buffer.length))
  } else {
    hash.update(buffer)
  }
  return hash.digest('hex').slice(0, HASH_HEX_LEN)
}

/** 完整参数哈希（D7 缓存键）：sha256(JSON.stringify(args)) 全量，不受 hashBudgetBytes 截断。 */
export function hashArgsFull(args: unknown): string {
  return createHash('sha256').update(toJsonText(args)).digest('hex')
}

/**
 * 序列化并限长：超预算时截断为前 budgetBytes 个 UTF-8 字节，再追加
 * `\n[truncated N bytes]`（N = 被丢弃的字节数）。循环引用 / BigInt 等
 * 不可序列化值返回 `'[unserializable]'`。永不抛错。
 *
 * @param value 任何 JSON.stringify 兼容值
 * @param budgetBytes 预算字节数，默认 32768
 */
export function safeJson(value: unknown, budgetBytes: number = DEFAULT_BUDGET_BYTES): string {
  const budget = normalizeBudget(budgetBytes, DEFAULT_BUDGET_BYTES)
  let json: unknown
  try {
    json = JSON.stringify(value)
  } catch {
    return '[unserializable]'
  }
  if (typeof json !== 'string') return 'undefined'
  const buffer = Buffer.from(json, 'utf8')
  if (buffer.length <= budget) return json
  // 按字节切，末尾可能切断多字节字符——用 subarray 保留原始字节再解码，
  // Node 会把不完整的尾序列替换成 U+FFFD；这与旧实现一致（审计可读性优先于字节级精确）。
  const head = buffer.subarray(0, budget).toString('utf8')
  return `${head}\n[truncated ${buffer.length - budget} bytes]`
}

/**
 * 短摘要哈希（缓存键、路由指纹用）：sha256 hex 前 16 位。
 *
 * 与 `hashArgs` 的区别：入参已是字符串，不做 JSON 序列化，也不做预算截断。
 */
export function digestOf(value: unknown): string {
  const text = typeof value === 'string' ? value : toJsonText(value)
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}
