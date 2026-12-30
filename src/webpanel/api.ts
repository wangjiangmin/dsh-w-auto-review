/**
 * src/webpanel/api.ts —— 旧 `lib/webpanel/api.js` 的产物路径兼容层。
 *
 * 旧版是单文件 api.js；新版按端点拆进 `api/` 目录（入口 api/index.ts）。
 * 本层让编译产物保留 `dist/webpanel/api.js` 这一旧导入面（test/webpanel-api.test.mjs
 * 直接 import '../dist/webpanel/api.js'），运行时只有一个 createApi 实现。
 */
export { createApi } from './api/index.js'
