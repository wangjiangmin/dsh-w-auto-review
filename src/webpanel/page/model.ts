/**
 * src/webpanel/page/model.ts —— 旧 page.js 的「常量 + 全部纯函数」汇总出口。
 *
 * 行量太大，按主题拆进 model/ 子目录后在此统一再导出；导出名与旧 page.js 一致。
 * node 侧可直接 import 编译产物 dist/webpanel/page/model.js，本层不触碰 DOM。
 */
export * from './model/constants.js'
export * from './model/util.js'
export * from './model/filters.js'
export * from './model/format.js'
export * from './model/table.js'
export * from './model/stats.js'
export * from './model/detail.js'
export * from './model/csv.js'

// renderContextText 在旧 page.js 里就与本层其它函数同模块导出（test/context-webpanel.test.mjs、
// test/webpanel-page.test.mjs 均从该模块名导入），故保持可见；它只在被调用时创建元素，
// 模块顶层无 DOM 访问，node 侧 import 安全。
export { renderContextText } from './render-context.js'
