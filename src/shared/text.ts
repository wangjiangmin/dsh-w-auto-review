/**
 * src/shared/text.ts —— 文本裁剪的单一口径（迁移自旧 lib/context-window.js:106-121）。
 *
 * `trimMiddle` 原本住在 review 层的 context-window.js，但审计层的结构化收缩
 * （audit/context.ts）也要用它——按基线的依赖方向（`shared ← … ← audit ← … ← review`），
 * audit 不能反向 import review，因此把这个纯函数上移到 shared，
 * review/context-window.ts 由 t5 从这里 re-export，保持旧导出名。
 */

/** 裁剪标记模板：与旧实现逐字符一致（审计面板与人工复盘都按这个文案识别截断）。 */
const MARKER = (omitted: number): string => `…[已省略 ${omitted} 字符]…`

/**
 * 中间裁剪：保留头尾、中间换成省略标记，总长度不超过 `maxChars`。
 *
 * 语义细节（改动会改变审计收缩结果的字节数，禁止顺手调整）：
 * - 非字符串按空串处理；`maxChars` 非法按 0；
 * - 预算够放「头 + 标记 + 尾」（avail ≥ 2）时，尾部分一半、头部分另一半（尾向下取整给头）；
 * - 预算放不下标记时退化成 `slice(0, cap)`；
 * - 返回的 `omitted` 是**原始长度减去结果长度**，即被省略标记本身也计入省略量。
 *
 * @param text 原文
 * @param maxChars 结果长度上限（字符）
 */
export function trimMiddle(text: unknown, maxChars: number): { text: string; omitted: number } {
  const source = typeof text === 'string' ? text : ''
  const cap = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0
  if (source.length <= cap) return { text: source, omitted: 0 }
  const omitted = source.length - cap
  const marker = MARKER(omitted)
  const avail = cap - marker.length
  if (avail >= 2) {
    const tail = Math.floor(avail / 2)
    const head = avail - tail
    const out = source.slice(0, head) + marker + (tail > 0 ? source.slice(source.length - tail) : '')
    return { text: out, omitted: source.length - out.length }
  }
  const out = source.slice(0, cap)
  return { text: out, omitted: source.length - out.length }
}

/**
 * 头部裁剪：超过上限时保留前 `maxChars` 个字符并追加单个省略标记。
 *
 * 供审计字段级摘要使用（旧代码里散落的 `slice(0, n) + '…'` 写法统一到这里，
 * 保证「截断」在审计行里始终是同一个标记）。
 */
export function truncateHead(text: unknown, maxChars: number): string {
  const source = typeof text === 'string' ? text : ''
  const cap = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0
  if (source.length <= cap) return source
  if (cap <= 1) return source.slice(0, cap)
  return `${source.slice(0, cap)}…`
}

/**
 * 把文本压成一行：连续空白折叠成单个空格并去首尾。
 *
 * `describeCall` 的摘要口径之一（命令行里的换行/缩进不该占审计行宽）。
 */
export function collapseWhitespace(text: string): string {
  return String(text ?? '').replace(/\s+/gu, ' ').trim()
}
