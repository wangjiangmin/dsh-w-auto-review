/**
 * src/webpanel/api/context.ts —— createApi 各分组共享的运行上下文类型。
 *
 * 旧 api.js 用闭包共享配置取值、缓存与端点互访；拆文件后仍保持
 * 「一次 createApi = 一份上下文」，只是显式建模（index.ts 按依赖顺序装配）。
 * strict:false 下取 any；字段清单见 index.ts 装配处。
 */
export interface ApiContext {
  [key: string]: any
}

/** 新建一份空上下文（createApi 每次调用一份）。 */
export function createApiContext(): ApiContext {
  return {}
}
