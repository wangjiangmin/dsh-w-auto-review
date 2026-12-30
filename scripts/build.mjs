#!/usr/bin/env node
/**
 * scripts/build.mjs —— dsh-w-auto-review 构建脚本（基线 §3 / ADR-001、ADR-002）
 *
 * 三段产物：
 *   1) 宿主半：`tsc` **进程内**编译 src/**.ts → dist/**.js（逐文件，ADR-001：保持
 *      DSH HMR「改一个模块只重换该模块」的粒度，测试也按 1:1 路径深导入）。
 *      走 TypeScript 编译器 API 而不是 spawn `tsc`：DSH 的 workspace-write 沙箱
 *      禁止 node 派生子进程（兼容矩阵 C9——`node --test` 也因此必须
 *      `--experimental-test-isolation=none`），进程内编译让构建在沙箱里同样可跑。
 *   2) 客户端半：`esbuild` 把 src/client 入口打成**单文件 CJS 工厂**，外层套 DSH
 *      ClientModuleRegistry 约定的 `window.__ModuleLoader__.load({ id, factory })`
 *      （对齐宿主 packages/client/tsdown.client.ts 的 banner/intro/footer），
 *      `react` 走 external——运行时由宿主提供，绝不把依赖打进浏览器包。
 *   3) 面板页：`esbuild` 把 src/webpanel/page 的浏览器入口打成单文件 ESM
 *      （dist/webpanel/page.js），并把 page.html / page.css 拷到同目录：
 *      （src/webpanel/static 下的全部 .html/.css 整批复制——page.css 拆分出的
 *      page-*.css 一并带走，构建脚本不感知拆分文件名，t16 契约）
 *      webpanel/server 的 staticDir = 产物自身目录，静态文件按请求现读磁盘。
 *
 * tree-sitter 的原生/wasm 依赖（web-tree-sitter、@vscode/tree-sitter-wasm）不进
 * 任何浏览器包：它们是宿主半按 node_modules 相对路径加载的运行时资源。
 *
 * 沙箱注意：esbuild 的 JS API 要 spawn 它的原生可执行文件，在 workspace-write
 * 沙箱内会得到 `spawn EPERM`。此时脚本打印可直接执行的 esbuild 命令（与
 * `--print-browser-commands` 同一份参数），由**外壳 shell**执行即可；宿主半不受影响。
 *
 * 用法：
 *   node scripts/build.mjs                     # 全量：清理 dist → tsc → esbuild → 拷静态
 *   node scripts/build.mjs --host-only         # 只编译宿主半
 *   node scripts/build.mjs --browser-only      # 只打浏览器半（含静态拷贝，不清理 dist）
 *   node scripts/build.mjs --print-browser-commands   # 只打印 esbuild 命令，不执行
 *   node scripts/build.mjs --no-clean          # 保留 dist
 *   node scripts/build.mjs --watch             # 监听 src 重建（开发用，见 guide/dev-hot-reload）
 *   node scripts/build.mjs --root <dir>        # 指定项目根（自测用）
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)

const flag = (name) => argv.includes(`--${name}`)
const optionValue = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

const ROOT = resolve(optionValue('root') ?? resolve(SCRIPT_DIR, '..'))
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
/** 客户端 loader id：DSH registry 按包名找 client.js，必须与 package.json name 一致。 */
const CLIENT_ID = PKG.name
const SRC = join(ROOT, 'src')
const DIST = join(ROOT, 'dist')

const HOST_ONLY = flag('host-only')
const BROWSER_ONLY = flag('browser-only')
const PRINT_ONLY = flag('print-browser-commands')
const CLEAN = !flag('no-clean') && !PRINT_ONLY && !BROWSER_ONLY

const log = (msg) => console.log(msg)
class BuildError extends Error {}
/**
 * 一次性构建里 die 直接退出；watch 里改抛 BuildError 让回调捕获后继续监听
 * （一次保存触发的中间态报错——比如半行代码——不该杀死整个 dev 模式）。
 */
let watching = false
function die (msg) {
  if (watching) throw new BuildError(msg)
  console.error(`✗ ${msg}`)
  process.exit(1)
}

if (HOST_ONLY && BROWSER_ONLY) die('--host-only 与 --browser-only 不能同时使用')

/** 任何情况下都不打进浏览器包的模块（宿主提供的运行时 / 宿主半资源）。 */
const ALWAYS_EXTERNAL = ['react', 'react-dom', 'react/jsx-runtime', 'web-tree-sitter', '@vscode/tree-sitter-wasm']

/**
 * 浏览器半入口候选：任务契约给的首选名在前，module-map（t8/t9 的落地口径）在后；
 * 谁先存在用谁，避免脚手架与实现 owner 因一个文件名互相阻塞。
 */
const CLIENT_ENTRY_CANDIDATES = ['src/client/loader.ts', 'src/client/index.ts', 'src/client/client.ts']
const PAGE_ENTRY_CANDIDATES = ['src/webpanel/page/entry.ts', 'src/webpanel/page/main.ts', 'src/webpanel/page/index.ts']
/** 面板静态资源候选目录（module-map §2.5 用 page/，任务口径用 static/）。 */
const PAGE_STATIC_DIRS = ['src/webpanel/page', 'src/webpanel/static']
// t22：page.css 因 800 行门禁拆为 base + 附加样式，但 page.html 只引用 ./page.css
// （WP-B7：不允许第二个 link/@import），所以附加样式在构建时拼进 dist 的 page.css。
const PAGE_CSS_EXTRA = 'page-advanced.css'
/** 静态资源扩展名白名单：只复制这些类型，绝不让 .js 混进（浏览器半只认 esbuild 产物）。 */
const PAGE_STATIC_EXTS = ['.html', '.css']

// ── 1. 清理 ─────────────────────────────────────────────────────────────────
if (CLEAN) {
  if (existsSync(DIST)) {
    rmSync(DIST, { recursive: true, force: true })
    log(`- 已清理 ${rel(DIST)}`)
  }
  mkdirSync(DIST, { recursive: true })
}

// ── 2. 宿主半：进程内 tsc ───────────────────────────────────────────────────
const FORMAT_HOST = {
  getCanonicalFileName: (f) => f,
  getCurrentDirectory: () => ROOT,
  getNewLine: () => '\n',
}

function buildHost () {
  const configPath = join(ROOT, 'tsconfig.json')
  if (!existsSync(configPath)) die(`缺少 ${rel(configPath)}`)
  // 用 getParsedCommandLineOfConfigFile 而不是 readConfigFile + parseJsonConfigFileContent：
  // TypeScript 6 的 readConfigFile 返回形状已变（configFile 键位不再稳定），组合调用
  // 会静默拿到空配置——emit 因此落回源码目录，dist 却是空的。
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => {},
  })
  if (!parsed) die(`${rel(configPath)} 解析失败`)
  if (parsed.errors.length) {
    log(ts.formatDiagnosticsWithColorAndContext(parsed.errors.slice(0, 20), FORMAT_HOST))
    die(`tsconfig.json 有 ${parsed.errors.length} 处配置错误`)
  }
  if (!parsed.fileNames.length) {
    die(`${rel(SRC)} 下还没有 .ts 源码（src 由各领域 owner 落地）：宿主半无可编译文件`)
  }
  const options = { ...parsed.options, noEmit: false, outDir: parsed.options.outDir ?? DIST }
  const program = ts.createProgram({ rootNames: parsed.fileNames, options })
  const emitResult = program.emit()
  const diagnostics = ts.getPreEmitDiagnostics(program)
    .concat(emitResult.diagnostics)
    .filter((d) => d.category !== ts.DiagnosticCategory.Suggestion)
  if (diagnostics.length) {
    log(ts.formatDiagnosticsWithColorAndContext(diagnostics.slice(0, 60), FORMAT_HOST))
    die(`TypeScript 报错 ${diagnostics.length} 条（只展示前 60 条）`)
  }
  if (emitResult.emitSkipped) die('TypeScript 未产出任何文件')
  const outDir = String(options.outDir)
  // 后置校验：只报成功不够——配置解析出问题时 emit 会落回源码目录，dist 反而是空的。
  const emitted = countFiles(outDir, '.js')
  if (!emitted) die(`tsc 报成功但 ${rel(outDir)} 里没有 .js：检查 tsconfig 的 rootDir/outDir`)
  const leaked = countFiles(SRC, '.js')
  if (leaked) die(`${leaked} 个 .js 落进了 ${rel(SRC)}：outDir 未生效，dist 会是空包`)
  log(`✓ tsc：${rel(SRC)} → ${rel(outDir)}（${emitted} 个 .js）`)
}

// ── 3. 浏览器半：esbuild 单文件 ─────────────────────────────────────────────
function pickEntry (candidates) {
  for (const c of candidates) if (existsSync(join(ROOT, c))) return c
  return undefined
}

/** 与 `--print-browser-commands` 共用同一份定义，避免两条路径漂移。 */
function browserJobs () {
  return [
    {
      label: '客户端半（DSH ClientModuleRegistry）',
      what: '客户端浏览器入口',
      candidates: CLIENT_ENTRY_CANDIDATES,
      entry: pickEntry(CLIENT_ENTRY_CANDIDATES, '客户端浏览器入口'),
      outfile: join(DIST, 'client', 'client.js'),
      format: 'cjs',
      // DSH 官方 wrapper：banner 开工厂闭包，intro 造 CJS 的 module/exports，
      // footer 交回导出（default 优先，兼容 esModule 产物）。id 必须等于包名。
      banner: [
        `window.__ModuleLoader__.load({`,
        `  id: '${CLIENT_ID}',`,
        `  factory: (require) => {`,
        `    var module = { exports: {} }`,
        `    var exports = module.exports`,
      ].join('\n'),
      footer: [
        `    return module.exports.default ?? module.exports`,
        `  },`,
        `})`,
      ].join('\n'),
    },
    {
      label: '人工审查面板页（同源零依赖 ESM）',
      what: '面板页浏览器入口',
      candidates: PAGE_ENTRY_CANDIDATES,
      entry: pickEntry(PAGE_ENTRY_CANDIDATES, '面板页浏览器入口'),
      outfile: join(DIST, 'webpanel', 'page.js'),
      format: 'esm',
      // 面板页必须能在 Node 里直接 import（测试断言），所以不套 loader 外壳；
      // 入口自己负责「只有存在 document 时才引导 DOM」。
      banner: undefined,
      footer: undefined,
    },
  ]
}

function requireEntries (jobs) {
  for (const job of jobs) {
    if (!job.entry) {
      die(`${job.what}不存在：候选 ${job.candidates.join(', ')}（由实现 owner 落地后再跑本脚本）`)
    }
  }
  return jobs
}

function esbuildOptions (job) {
  return {
    absWorkingDir: ROOT,
    entryPoints: [job.entry],
    outfile: rel(job.outfile),
    bundle: true,
    format: job.format,
    platform: 'browser',
    target: ['es2022'],
    // 中文文案（徽标/设置面板）必须以 UTF-8 原样输出，不能转义成 \uXXXX——
    // 测试按字面断言中文文案，浏览器读到的也应是可读源码（t9 授权变更）。
    charset: 'utf8',
    // 不压缩、不带 map：测试按字面断言 slot 名与文案，源码可读性也是排障依据；
    // 面板页静态扫描（A8.3）禁止外链与 source map 引用。
    minify: false,
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
    external: ALWAYS_EXTERNAL,
    banner: job.banner ? { js: job.banner } : undefined,
    footer: job.footer ? { js: job.footer } : undefined,
  }
}

/** 命令行形态（沙箱内 esbuild 起不来时给外壳 shell 用，POSIX 单引号转义）。 */
function shellQuote (s) {
  return `'${String(s).replaceAll("'", `'\\''`)}'`
}

function toCommandLine (job) {
  const o = esbuildOptions(job)
  const parts = [esbuildCliEntry(), '--bundle', `--format=${o.format}`, '--platform=browser', `--target=${o.target.join(',')}`, '--charset=utf8', '--log-level=warning', '--legal-comments=none']
  for (const e of ALWAYS_EXTERNAL) parts.push(`--external:${e}`)
  if (job.banner) parts.push(`--banner:js=${job.banner}`)
  if (job.footer) parts.push(`--footer:js=${job.footer}`)
  parts.push(`--outfile=${o.outfile}`)
  parts.push(o.entryPoints[0])
  return parts.map(shellQuote).join(' ')
}

/**
 * esbuild 执行体：优先平台原生二进制（直接执行，不经过 node——DSH 沙箱里
 * node 派生子进程会 EPERM，外壳 shell 直接跑二进制不受影响），退回 CLI shim。
 */
function esbuildCliEntry () {
  // --root 可以指向别处（自测用），依赖则按「项目根 → 本脚本所在包」顺序找。
  const bases = [ROOT, resolve(SCRIPT_DIR, '..')]
  for (const base of bases) {
    const platformPkg = join(base, 'node_modules', '@esbuild', `${process.platform}-${process.arch}`)
    const native = process.platform === 'win32'
      ? join(platformPkg, 'esbuild.exe')
      : join(platformPkg, 'bin', 'esbuild')
    if (existsSync(native)) return displayPath(native)
    const js = join(base, 'node_modules', 'esbuild', 'bin', 'esbuild')
    if (existsSync(js)) return displayPath(js)
  }
  die('未找到 esbuild：先在项目根执行 pnpm install')
}

/** 打印给外壳 shell 的路径：项目根内用相对路径，跑到根外面（如自测目录）就用绝对路径。 */
function displayPath (p) {
  const r = relative(ROOT, p).split(sep).join('/')
  return r.startsWith('..') ? p.split(sep).join('/') : r
}

function buildBrowser (esbuild, jobs) {
  for (const job of requireEntries(jobs)) {
    try {
      esbuild.buildSync(esbuildOptions(job))
    } catch (e) {
      const msg = String(e && e.message ? e.message : e)
      if (/\bEPERM\b|spawn/i.test(msg)) {
        // DSH workspace-write 沙箱禁止 node 派生子进程：esbuild 的原生进程起不来。
        // 同一件事在**外壳 shell**里直接跑原生二进制即可（宿主半不受影响，已产出）。
        die(['esbuild 无法在当前沙箱内启动（spawn EPERM，见兼容矩阵 C9）。',
          '  在**外壳 shell**（非 DSH 沙箱内）于项目根执行下面两条命令即可完成同一件事：',
          ...jobs.map((j) => `  ${toCommandLine(j)}`)].join('\n'))
      }
      die(`${job.label} 打包失败：${msg}`)
    }
    log(`✓ esbuild：${rel(join(ROOT, job.entry))} → ${rel(job.outfile)}（${job.label}）`)
  }
}

function copyPageStatics () {
  const outDir = join(DIST, 'webpanel')
  mkdirSync(outDir, { recursive: true })
  // t16 契约：按目录整批复制，page.html 必须存在，css 至少含 page.css。
  // t22 修正：page.css 因 800 行门禁拆成了 page.css(base) + page-advanced.css，而
  // page.html 只引用 ./page.css（WP-B7 禁止第二个 link/@import）——若照旧逐个复制，
  // dist 的 page.css 只剩 base，抽屉/轻提示/响应式样式会静默丢失。所以这里把
  // 附加样式**逐字节顺序拼接**进 dist 的 page.css（结果与拆分前的旧 lib/webpanel/page.css
  // 完全相同，已实测），且不再单独复制 page-advanced.css：它不对外服务，唯一消费方
  // 是这份拼接产物。
  const dirs = PAGE_STATIC_DIRS.filter((dir) => {
    const abs = join(ROOT, dir)
    return existsSync(abs) && readdirSync(abs).some((f) => PAGE_STATIC_EXTS.some((ext) => f.endsWith(ext)))
  })
  if (dirs.length > 1) die(`面板静态资源在 ${dirs.join(' 与 ')} 下都存在，无法判断以哪份为准`)
  if (!dirs.length) die(`未找到面板静态资源（候选目录 ${PAGE_STATIC_DIRS.join(', ')}；至少需 page.html 与 page.css）`)
  const abs = join(ROOT, dirs[0])
  const found = readdirSync(abs).filter((f) => PAGE_STATIC_EXTS.some((ext) => f.endsWith(ext))).sort()
  for (const file of ['page.html', 'page.css']) {
    if (!found.includes(file)) die(`${dirs[0]} 缺少 ${file}（面板页静态入口，缺失则 dist/webpanel 打不开页面）`)
  }
  for (const file of found) {
    if (file === PAGE_CSS_EXTRA) continue // 已拼进 page.css，不单独落 dist（避免被当独立样式引用）
    if (file === 'page.css' && found.includes(PAGE_CSS_EXTRA)) {
      const base = readFileSync(join(abs, 'page.css'))
      const extra = readFileSync(join(abs, PAGE_CSS_EXTRA))
      writeFileSync(join(outDir, 'page.css'), Buffer.concat([base, extra]))
      log(`✓ 拼接 ${dirs[0]}/page.css + ${dirs[0]}/${PAGE_CSS_EXTRA}（${base.length}+${extra.length} 字节）→ ${rel(join(outDir, 'page.css'))}`)
      continue
    }
    cpSync(join(abs, file), join(outDir, file))
    log(`✓ 拷贝 ${rel(join(abs, file))} → ${rel(join(outDir, file))}`)
  }
}

// ── 工具 ────────────────────────────────────────────────────────────────────
function rel (p) { return relative(ROOT, p).split(sep).join('/') }
function countFiles (dir, ext) {
  if (!existsSync(dir)) return 0
  let n = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) n += countFiles(p, ext)
    else if (entry.name.endsWith(ext)) n += 1
  }
  return n
}

async function loadEsbuild () {
  try {
    const mod = await import('esbuild')
    return mod.default ?? mod
  } catch {
    return null
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
if (PRINT_ONLY) {
  for (const job of requireEntries(browserJobs())) console.log(toCommandLine(job))
  process.exit(0)
}

if (!BROWSER_ONLY) buildHost()

if (!HOST_ONLY) {
  const esbuild = await loadEsbuild()
  if (!esbuild) die('未安装 esbuild（devDependency）：先在项目根执行 pnpm install')
  // 先拷静态资源再打 bundle：沙箱里 esbuild 起不来时（文件头说明的 spawn EPERM），
  // page.html / page.css 也已经就位，外壳 shell 补跑两条命令即可补齐 page.js/client.js。
  copyPageStatics()
  buildBrowser(esbuild, browserJobs())
}

if (!BROWSER_ONLY && !existsSync(join(SRC, 'index.ts'))) {
  log('ℹ 提醒：src/index.ts 尚未落地，package.json 的 main（dist/index.js）暂时不存在。')
}

log(`✓ 构建完成${CLEAN ? '' : '（未清理 dist）'}`)

// ── 4. watch（开发用；浏览器半在沙箱内不可用，见文件头说明）─────────────────
if (flag('watch')) {
  watching = true
  const esbuild = HOST_ONLY ? null : await loadEsbuild()
  const timers = new Map()
  const rerun = (what) => {
    const prev = timers.get(what)
    if (prev) clearTimeout(prev)
    timers.set(what, setTimeout(() => {
      timers.delete(what)
      try {
        if (what === 'host') buildHost()
        else {
          copyPageStatics()
          if (esbuild) buildBrowser(esbuild, browserJobs())
        }
      } catch (e) {
        // watch 模式不因一次失败重建退出：半行代码保存也会触发重建，退出等于废掉 dev 模式。
        const msg = e instanceof BuildError ? e.message : String(e && e.message ? e.message : e)
        console.error(`✗ ${what} 重建失败：${msg}\n  （继续监听，修好后自动重建）`)
      }
    }, 120))
  }
  if (!BROWSER_ONLY) {
    watch(SRC, { recursive: true }, (_event, filename) => {
      if (filename && filename.endsWith('.ts')) rerun('host')
    })
    log('ℹ watch：宿主半按 src/**/*.ts 变更重建（进程内 tsc，增量走 whole-program）')
  }
  if (!HOST_ONLY) {
    for (const dir of [join(SRC, 'client'), join(SRC, 'webpanel')]) {
      if (existsSync(dir)) watch(dir, { recursive: true }, () => rerun('browser'))
    }
    log('ℹ watch：浏览器半按 src/client、src/webpanel 变更重建')
  }
  log('ℹ 开发模式已启动（Ctrl+C 退出）。dist/** 变更后由 DSH HMR 换盘上代码。')
}
