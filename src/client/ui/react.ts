/**
 * react.ts — 浏览器侧 React 句柄与最小类型面（自 `lib/client/client.js` 的 `require('react')` 拆出）。
 *
 * 客户端半**不得把 React 静态打包进 bundle**：DSH 的模块装载器按 `factory(require)` 注入宿主
 * 同一份 React（两份 React 会导致 hooks dispatcher 为 null）。因此 React 只能在 loader 的
 * factory 里 `require('react')`，再经 `initReact` 交给这里；各 UI 模块一律通过本模块的
 * 转发符号取用，模块顶层不解引用（顶层副作用禁令，基线 §4.8）。
 *
 * 本包不引 `@types/react`：宿主注入的是运行时对象，装 `@types/react` 反而会让 tsc 以为
 * 存在静态依赖，且 JSX 类型会诱导引入 jsx 编译选项（客户端契约要求不用 JSX/JSX runtime）。
 * 这里只声明实际用到的那一小截 API。
 */

/** `createElement` 可接受的子节点（保守取 any：宿主组件返回值形态繁多）。 */
export type ReactChild = unknown

/** `createElement` 的 props（`null` 表示无 props）。 */
export type ReactProps = Record<string, unknown> | null

/** 元素：宿主类型体系里的 ReactNode，这里按不透明值处理。 */
export type ReactNode = unknown

/** `useState` 的返回对。 */
export type ReactState<T> = [T, (next: T | ((previous: T) => T)) => void]

/** loader factory 注入的 React 子集（只用这几个）。 */
export interface ReactLike {
  /** 元素构造。 */
  createElement: (type: unknown, props?: ReactProps, ...children: ReactChild[]) => ReactNode
  /** 本地状态。 */
  useState: <T>(initial: T | (() => T)) => ReactState<T>
  /** 副作用。 */
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => void
  /** 记忆回调。 */
  useCallback: <T extends (...args: any[]) => any>(fn: T, deps: unknown[]) => T
  /** 记忆值。 */
  useMemo?: <T>(fn: () => T, deps: unknown[]) => T
  /** 可变引用。 */
  useRef?: <T>(initial: T) => { current: T }
  [key: string]: unknown
}

/** 已注入的 React 实例（factory 调用 `initReact` 前为 null）。 */
let react: ReactLike | null = null

/**
 * 由 loader 的 factory 调用一次，注入宿主 React。
 * @param value `require('react')` 的结果
 */
export function initReact(value: ReactLike): void {
  react = value
}

/** React 是否已就绪（供入口做装载自检与单测）。 */
export function reactReady(): boolean {
  return react !== null && typeof react.createElement === 'function'
}

/** 取已注入的 React；未装载时给出可定位的错误而不是 `undefined is not a function`。 */
function need(): ReactLike {
  if (react === null || typeof react.createElement !== 'function') {
    throw new Error('[dsh-w-auto-review] React 未装载：loader factory 必须先调用 initReact(require(\'react\'))')
  }
  return react
}

/** 元素构造（旧代码里的 `h`）。 */
export function h(type: unknown, props?: ReactProps, ...children: ReactChild[]): ReactNode {
  return need().createElement(type, props ?? null, ...children)
}

/** `useState` 转发。 */
export function useState<T>(initial: T | (() => T)): ReactState<T> {
  return need().useState(initial)
}

/** `useEffect` 转发。 */
export function useEffect(effect: () => void | (() => void), deps?: unknown[]): void {
  need().useEffect(effect, deps)
}

/** `useCallback` 转发。 */
export function useCallback<T extends (...args: any[]) => any>(fn: T, deps: unknown[]): T {
  return need().useCallback(fn, deps)
}

/** `useMemo` 转发（宿主未提供时退化为直接调用，语义等价、只丢缓存）。 */
export function useMemo<T>(fn: () => T, deps: unknown[]): T {
  const instance = need()
  return typeof instance.useMemo === 'function' ? instance.useMemo(fn, deps) : fn()
}

/** `useRef` 转发（宿主未提供时给一个模块外的等价壳，语义等价）。 */
export function useRef<T>(initial: T): { current: T } {
  const instance = need()
  return typeof instance.useRef === 'function' ? instance.useRef(initial) : { current: initial }
}
