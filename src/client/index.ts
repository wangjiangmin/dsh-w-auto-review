/**
 * index.ts — 客户端半的公共出口（任务口径里的「浏览器模块注册入口」）。
 *
 * 真正的注册入口是 `loader.ts`：`export default` 指向它，保证
 * `import './index.js'` 的副作用就是「require('react') + 装配 UI」，
 * 与 esbuild 打包 loader.ts 的结果一致。宿主/测试请从具体模块
 * （host-api.js / global-config.js / session-settings.js / panel-runtime.js）导入，
 * 不要在 Node 里 import 本文件——它的 `require('react')` 只在浏览器 factory 里成立。
 */

export { clientPlugin, default as app } from './app.js'
export type { ClientContext } from './app.js'
export { default } from './loader.js'
