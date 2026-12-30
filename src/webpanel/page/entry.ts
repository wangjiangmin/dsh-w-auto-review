/**
 * src/webpanel/page/entry.ts —— esbuild 浏览器入口，打包为 dist/webpanel/page.js。
 *
 * 守卫与旧 page.js 模块尾一致：仅浏览器环境自举；初始化失败写整页横幅，不白屏；
 * pagehide 清掉轮询定时器。打包为单文件，不引用 bundle 外的模块。
 *
 * 同源取数契约：每个请求都是 GET + credentials omit + cache no-store，不带任何令牌头
 * （实现见 page/net.ts）；初始化失败写入 page-banner 后停止接线，页面其余部分仍可静态查看。
 */
import { text } from './model/util.js'
import { app } from './app-state.js'
import { mount } from './mount.js'

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  try {
    mount()
  } catch (error: any) {
    try {
      const banner = document.getElementById('page-banner')
      if (banner !== null) {
        banner.textContent = `页面初始化失败：${text(error?.message) || '未知错误'}`
        banner.hidden = false
      }
    } catch {
      // 兜底失败就只剩控制台，但至少不抛到全局
    }
  }
  window.addEventListener('pagehide', () => {
    if (app.pollTimer !== null) {
      clearInterval(app.pollTimer)
      app.pollTimer = null
    }
  })
}
