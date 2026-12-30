// 结构门禁（t10）：目录规范 / 包清单与 cordis 清单 / 资源与 bundle / 文档链接。
// 全部是机械可判定断言，不依赖被重构的业务行为；dist 相关检查在未构建时按 t.skip 降级
// （`pnpm verify` = build + typecheck + test 时才会全量执行）。
// 沙箱运行：node --test --experimental-test-isolation=none test/structure.test.mjs
// （DSH workspace-write 沙箱禁止 node 派生测试子进程，必须 isolation=none）。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const distExists = existsSync(join(root, 'dist'))

/** 递归列出目录下全部文件（相对 root 的 posix 风格路径）。 */
function walk(absDir, relDir) {
  const out = []
  for (const name of readdirSync(absDir)) {
    const abs = join(absDir, name)
    const rel = `${relDir}/${name}`
    if (statSync(abs).isDirectory()) out.push(...walk(abs, rel))
    else out.push(rel)
  }
  return out
}

test('src 目录规范：全部为 .ts（webpanel 静态资源白名单除外），无残留 .js，无旧 lib/ 目录', () => {
  const files = walk(join(root, 'src'), 'src')
  assert.ok(files.length > 0, 'src 下应有源文件（实现迁移进行中，空目录说明迁移未开始）')
  // t16 白名单：src/webpanel/static/** 的 .html/.css 是构建原样复制的静态资源，不是模块；
  // 手写 .js/.mjs/.cjs 仍然一律禁止（宿主半一律由 tsc 发射到 dist）。
  const allowedStatic = /^src\/webpanel\/static\/.+\.(?:html|css)$/
  const bad = files.filter((f) => !f.endsWith('.ts') && !allowedStatic.test(f))
  assert.deepEqual(bad, [], 'src 下只允许 .ts 与 src/webpanel/static/**.{html,css}（NodeNext + tsc 发射 .js，不允许手写 js/mjs/cjs）')
  assert.ok(!existsSync(join(root, 'lib')), '旧 lib/ 目录不得进入新项目')
})

test('src 单文件行数门禁：每文件 ≤ 800 行（t1 基线，硬上限 900）', () => {
  const violations = []
  for (const rel of walk(join(root, 'src'), 'src')) {
    const lines = readFileSync(join(root, rel), 'utf8').split('\n').length
    if (lines > 800) violations.push(`${rel}: ${lines} 行`)
  }
  assert.deepEqual(violations, [], '超大文件必须按 module-map 拆分')
})

test('包清单：名称、版本、入口与发布文件', () => {
  assert.equal(pkg.name, 'dsh-w-auto-review')
  assert.equal(pkg.version, '1.0.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './dist/index.js')
  // t2 权威形态：发布面 = dist + assets + docs（排除过程产物 docs/**/tmp）+ locale 白名单 + 清单/图标/说明
  // t17：install.mjs 是文档宣传的安装方式（node install.mjs --apply），必须随包发布
  assert.deepEqual(pkg.files, ['dist', 'assets', 'docs', '!docs/**/tmp', 'locale/*.json', 'cordis.patch.yml', 'icon.svg', 'install.mjs', 'README.md'])
  assert.deepEqual(pkg.engines, { node: '>=22' })
  assert.deepEqual(pkg.dsh, {
    bundle: { patch: './cordis.patch.yml' },
    // inject 沿用旧两项（客户端 UI 注入点，宿主资源名，非本包标识）
    client: {
      platform: 'web',
      immediately: true,
      inject: ['@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-sidebar'],
    },
    compatibility: { dshReleases: { '0.2.2-rc.5': 'compatible' } },
  })
  // 发布面里不得残留旧包名
  const raw = readFileSync(join(root, 'package.json'), 'utf8')
  assert.ok(!raw.includes('dsh-wjm-auto-review'), 'package.json 不得再引用旧包名')
  assert.ok(!raw.includes('"wjm-auto-review"'), 'package.json 不得再引用旧插件 id')
})

test('exports 键集合与目标路径规范', () => {
  const expected = {
    '.': './dist/index.js',
    './client': './dist/client/client.js',
    './locale/*.json': './locale/*.json',
    './icon': './assets/icons/wjm-default.png',
  }
  assert.deepEqual(pkg.exports, expected)
  for (const [key, target] of Object.entries(expected)) {
    if (key === './locale/*.json') {
      assert.ok(existsSync(join(root, 'locale/zh.json')) && existsSync(join(root, 'locale/en.json')))
      continue
    }
    if (target.startsWith('./dist/')) continue // 产物存在性在构建后检查（下方 dist 用例）
    assert.ok(existsSync(join(root, target.replace(/^\.\//, ''))), `exports ${key} 目标缺失：${target}`)
  }
})

test('cordis.patch.yml：w-auto-review 行与配置契约', () => {
  const text = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(text, /^- insert:$/m, 'bundle 通过 - insert: 供行')
  assert.match(text, /^ {4}- id: w-auto-review$/m)
  assert.match(text, /^ {6}name: dsh-w-auto-review$/m)
  assert.match(text, /^ {8}enabled: true$/m)
  assert.match(text, /^ {8}language: (zh|en|auto)$/m)
  assert.match(text, /^ {8}ast:$/m)
  assert.match(text, /^ {10}mode: gate$/m)
  assert.match(text, /^ {10}shadow: false$/m)
  assert.ok(!/- id: wjm-auto-review\b/.test(text), '不得残留旧插件 id 行')
})

test('资源：locale 可解析、icon 与客户端图标为真实 PNG、webpanel 静态入口在位', (t) => {
  for (const name of ['zh', 'en']) {
    const data = JSON.parse(readFileSync(join(root, `locale/${name}.json`), 'utf8'))
    assert.ok(data.meta?.title, `locale/${name}.json 应含 meta.title`)
    const meta = JSON.stringify(data.meta)
    assert.ok(!meta.includes('wjm-auto-review'), `locale/${name}.json 文案不得残留旧标识`)
  }
  const icon = readFileSync(join(root, 'icon.svg'), 'utf8')
  assert.match(icon, /^<svg\b/)
  assert.ok(!icon.includes('dsh-wjm-auto-review'), 'icon.svg 元数据不得残留旧包名')
  // 审查状态图标名 wjm-* 为 t1 保留的历史标识（BRAND.icon），内容应与旧包逐字节一致
  for (const png of ['wjm-default.png', 'wjm-off.png', 'wjm-unsupervised.png']) {
    const buf = readFileSync(join(root, 'assets/icons', png))
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${png} 应为 PNG`)
    const old = readFileSync(join(root, '..', 'dsh-wjm-auto-review', 'assets/icons', png))
    assert.deepEqual(buf, old, `${png} 应与旧包内容一致（仅复制，未重绘）`)
  }
  for (const f of ['page.html', 'page.css']) {
    const abs = join(root, 'src/webpanel/static', f)
    if (!existsSync(join(root, 'src/webpanel/static'))) {
      t.skip(`src/webpanel/static/ 尚未落盘（webpanel 迁移进行中，落盘后本检查生效）`)
      break
    }
    assert.ok(existsSync(abs), `src/webpanel/static/${f} 缺失（构建复制源）`)
  }
})

test('顶层文本资源无 BOM（UTF-8 无签名）', () => {
  const targets = ['package.json', 'tsconfig.json', 'cordis.patch.yml', 'scripts/build.mjs', 'locale/zh.json', 'locale/en.json']
  for (const rel of targets) {
    const buf = readFileSync(join(root, rel))
    assert.ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `${rel} 不得带 UTF-8 BOM`)
  }
})

test('docs 相对链接与本地图片引用全部可解析', () => {
  const broken = []
  for (const rel of walk(join(root, 'docs'), 'docs')) {
    if (!rel.endsWith('.md')) continue
    const text = readFileSync(join(root, rel), 'utf8')
    for (const m of text.matchAll(/\]\((?!https?:|mailto:|#)([^)\s#]+)(?:#[^)]*)?\)/g)) {
      const target = decodeURIComponent(m[1])
      if (target.includes('*') || target.startsWith('«') || target.endsWith('»')) continue // 通配/占位示例
      const abs = resolve(dirname(join(root, rel)), target)
      if (!existsSync(abs)) broken.push(`${rel} -> ${m[1]}`)
    }
  }
  assert.deepEqual(broken, [])
})

test('构建产物：exports 声明的 dist 文件全部存在', async (t) => {
  if (!distExists) return t.skip('未构建（pnpm build 后生效；pnpm verify 会全量执行）')
  // t16：dist 可能只是半程产物（--host-only / 直接 tsc / 实现入口未落地），
  // 按「对应来源已落地」才核对，否则 skip——真实 pnpm build 全量后仍是全量断言。
  // 宿主半入口：src/index.ts 落地（tsc 有输入）才要求 dist/index.js。
  if (existsSync(join(root, 'src/index.ts'))) {
    assert.ok(existsSync(join(root, 'dist/index.js')), '缺失产物：./dist/index.js（src/index.ts 已落地但未编译出产物）')
  } else {
    t.skip('src/index.ts 未落地（宿主装配入口由 host 完成后本检查生效）')
  }
  // 浏览器半产物：以 page.js 为「浏览器半已构建」信号（client.js 与它同一轮 esbuild 产出）。
  const browserBuilt = existsSync(join(root, 'dist/webpanel/page.js'))
  if (!browserBuilt) {
    t.skip('浏览器半未构建（dist/webpanel/page.js 不存在；pnpm build 后生效）')
  } else {
    assert.ok(existsSync(join(root, 'dist/client/client.js')), '缺失产物：./dist/client/client.js')
  }
})

// t22：page.css 因 800 行门禁拆为 page.css(base) + page-advanced.css，但 page.html 只引用
// ./page.css（WP-B7 禁止第二个 link/@import）。所以构建的职责是：把附加样式**逐字节顺序
// 拼接**进 dist/webpanel/page.css，且不单独复制 page-advanced.css（它不对外服务）。
// 这里核对拼接结果，而不是「src 有几个 css、dist 就该有几个 css」。
test('构建产物：webpanel 静态资源随构建复制（page.html + page.css 拼接完整）', async (t) => {
  // 「未 build 时 skip」的精确信号是浏览器半产物：宿主半 tsc 的半程产物（--host-only /
  // 直接 tsc）不产生静态复制，此时不应误报。
  if (!existsSync(join(root, 'dist/webpanel/page.js'))) {
    t.skip('浏览器半未构建（dist/webpanel/page.js 不存在；pnpm build 后生效）')
    return
  }
  const srcStatic = join(root, 'src/webpanel/static')
  assert.ok(existsSync(srcStatic), '浏览器半已产出但 src/webpanel/static 缺失')
  assert.ok(existsSync(join(root, 'dist/webpanel/page.html')), 'webpanel 页面壳应由构建复制')
  const cssFiles = readdirSync(srcStatic).filter((f) => f.endsWith('.css')).sort()
  assert.ok(cssFiles.includes('page.css'), 'src 侧应保留 page.css 作为基础样式（与 webpanel 的命名契约）')
  // page.html 只引用 ./page.css，所以 dist 只需要这一份 css；它必须等于源侧拼接。
  const distCss = join(root, 'dist/webpanel/page.css')
  assert.ok(existsSync(distCss), 'dist/webpanel/page.css 缺失（面板唯一样式产物）')
  const expected = cssFiles.filter((f) => f !== 'page.css' && f.startsWith('page-')).sort()
  const base = readFileSync(join(srcStatic, 'page.css'))
  const parts = [base]
  for (const f of expected) parts.push(readFileSync(join(srcStatic, f)))
  assert.deepEqual(readFileSync(distCss), Buffer.concat(parts),
    `dist/webpanel/page.css 应等于 ${['page.css', ...expected].join(' + ')} 的逐字节顺序拼接`)
  // page.html 的样式引用只能是 ./page.css：出现第二个 link 说明拆分方式改了但构建没跟上。
  const html = readFileSync(join(root, 'dist/webpanel/page.html'), 'utf8')
  const links = [...html.matchAll(/<link[^>]+href=["']([^"']+)["']/g)].map((m) => m[1])
  assert.deepEqual(links.filter((h) => h.endsWith('.css')), ['./page.css'],
    'page.html 只应引用 ./page.css（WP-B7）；多余样式引用不会被构建加载')
})

test('构建产物：客户端 bundle 使用新 loader id 且 react 保持 external', async (t) => {
  // t16：浏览器半未构建时 skip（同上一条的信号），构建后全量断言。
  if (!existsSync(join(root, 'dist/webpanel/page.js'))) {
    t.skip('浏览器半未构建（dist/webpanel/page.js 不存在；pnpm build 后生效）')
    return
  }
  // t22 修正：两个产物的加载形态不同，断言不能共用一套——
  //   client.js 走 DSH ClientModuleRegistry（__ModuleLoader__.load + loader require 垫片，react external）；
  //   page.js 由 page.html 以 <script type="module"> 直接加载，旧项目即纯 ESM 零依赖
  //   （旧 lib/webpanel/page.js 无 __ModuleLoader__、无 react；src/webpanel 亦无 react import），
  //   给它加 loader/react 断言会把正确的构建判成错误。
  for (const rel of ['dist/client/client.js']) {
    const text = readFileSync(join(root, rel), 'utf8')
    assert.match(text, /load\(\{\s*id:\s*['"]dsh-w-auto-review['"]/, `${rel} 应以 dsh-w-auto-review 注册 loader 模块`)
    assert.ok(!text.includes('wjm-auto-review'), `${rel} 不得残留旧标识`)
    // react external：以运行时 require('react') 形式引用，而非把实现打进产物
    assert.match(text, /require\("react"\)/, `${rel} 应通过 loader require 垫片引用 react（external）`)
    assert.ok(text.length < 400_000, `${rel} 体积 ${text.length} 字节——react/react-dom 实现若被打包会远超此量级`)
  }
  const pageText = readFileSync(join(root, 'dist/webpanel/page.js'), 'utf8')
  assert.ok(!pageText.includes('wjm-auto-review'), 'dist/webpanel/page.js 不得残留旧标识')
  assert.ok(!pageText.includes('__ModuleLoader__'), 'page.js 是 <script type="module"> 直接加载的 ESM 页面，不应被包进 loader 工厂')
  assert.ok(pageText.length < 400_000, `dist/webpanel/page.js 体积 ${pageText.length} 字节——依赖实现若被打包会远超此量级`)
})
