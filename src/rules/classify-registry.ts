/**
 * src/rules/classify-registry.ts —— classify 的运行时回注点（打破 index ↔ shell-segmented 的静态环）
 *
 * 旧 lib/rules.js 里逐段判定 `classifySegmentedShell` 直接调用同文件的 `classify` 复核每一段；
 * 拆成模块后这条边变成模块循环（ESM 下会拿到未初始化的绑定）。这里保留同步语义：
 * index.ts 在模块求值时把 `classify` 注册进来，shell-segmented 通过本模块回 CALL。
 * 未注册（例如单独 import shell-segmented 做单元测试）时返回 undefined，即「不拆分、交整条判定」，
 * 与旧代码里「不适合拆分」的分支同样安全，不会误放行。
 */

/** 与 classify 同签名：(exec, config, options) → 判定对象。 */
export type ClassifyFn = (exec: any, config: any, options?: any) => any

let classifyRef: ClassifyFn | undefined

/** 由 rules/index.ts 在模块加载时调用一次。 */
export function registerClassify(fn: ClassifyFn): void {
  classifyRef = fn
}

/** 逐段复核用的 classify；未注册时抛错，由调用方（classify 的 try/catch）降级为 review。 */
export function classifySegment(exec: any, config: any, options?: any): any {
  if (classifyRef === undefined) throw new Error('classify 未注册（rules/index.ts 未加载）')
  return classifyRef(exec, config, options)
}
