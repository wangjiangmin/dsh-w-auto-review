/**
 * src/webpanel/page/app-state.ts —— DOM 层共享可变状态（原 page.js 模块级 state 与 let 变量）。
 *
 * 原 page.js 里 dom / debounceTimer / pollTimer 是模块级 let，跨函数改写；
 * 拆成多文件后统一挂到 app 上，保持「整体可替换 + 单页面生命周期」的语义。
 */
import { createListState } from './model/table.js'

export const state: any = {
  base: '',
  summary: null,
  summaryAll: null,
  list: createListState(),
  rows: [] as any[],
  loading: false,
  followLatest: true,
  lastPollAt: 0,
  drawer: { open: false, index: -1, entry: null, extras: null, full: null, loading: false, error: '' },
}

export const app: {
  dom: any
  debounceTimer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setInterval> | null
} = { dom: null, debounceTimer: null, pollTimer: null }

export let dom: any = null

/** 由 mount() 写入（等价于旧的 `dom = collectDom()`）。 */
export function setDom(value: any): void {
  dom = value
}

/** 读取 DOM 引用集合；未挂载时为 null（等价旧的 ui()）。 */
export function ui(): any {
  return dom
}
