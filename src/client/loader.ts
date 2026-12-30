/**
 * loader.ts — DSH 浏览器模块注册入口（自 `lib/client/client.js` 的外层包装迁移）。
 *
 * 实际外壳由 scripts/build.mjs 的 esbuild banner/footer 生成：
 *
 *   window.__ModuleLoader__.load({
 *     id: 'dsh-w-auto-review',          // loader id：必须等于 package.json name
 *     factory: (require) => { …本 bundle 体…; return module.exports.default ?? module.exports },
 *   })
 *
 * 因此 React 只能在这里 `require('react')` 拿宿主注入的那一份（两份 React 会让
 * hooks dispatcher 为 null），再经 `initReact` 交给 ui/react.ts；react 在构建期是
 * esbuild external，绝不静态打包进浏览器包（test/client-bundle.test.mjs 按
 * 「bundle 内只 require react」断言）。
 */

import { initReact, type ReactLike } from './ui/react.js'
import { clientPlugin } from './app.js'

// factory 形参遮蔽全局：bundle 体内这里的 `require` 就是注册器注入的宿主 require。
declare const require: (name: string) => unknown

initReact(require('react') as ReactLike)

export default clientPlugin
