/**
 * src/webpanel/page/index.ts —— 面板页公开面（无副作用）。
 *
 * 与旧 lib/webpanel/page.js 的导出面一致：常量与全部纯函数经 model.ts 再导出，
 * renderContextText / mount 来自 DOM 子模块（函数体内才访问 DOM，node 侧 import 安全）。
 */
export * from './model.js'
export { mount } from './mount.js'
