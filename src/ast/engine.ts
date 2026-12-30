/**
 * src/ast/engine.ts —— tree-sitter 解析引擎（wasm 加载、语言缓存、空闲回收）。
 *
 * 逐行迁移自旧 lib/ast/engine.js（v0.6.0 的「只登记真实存在的 wasm」决策原样保留）：
 * - 语言表只登记 `@vscode/tree-sitter-wasm` 实际提供的语法，缺文件就如实报「不支持」，
 *   不再出现「声明可用、永远加载失败」的假语言（0.6.0 修）；
 * - `cmd` / `batch` 在整个 tree-sitter 生态里都没有语法，必须如实上报而不是猜着解析；
 * - 语言实例带最后使用时间，超过 IDLE_MS 且缓存里不止一个时才卸载；加载失败有冷却期，
 *   避免每条命令都重试一遍注定失败的 wasm 加载。
 * 依赖（web-tree-sitter / @vscode/tree-sitter-wasm）在构建里是 external，运行时从 node_modules 解析。
 */

import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'

const req = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))

export const DEFAULT_LANGUAGE = 'bash'

/**
 * 语法表：**只登记 `@vscode/tree-sitter-wasm` 真实提供的 wasm**。
 *
 * 0.6.0 修正：旧实现登记了 json / yaml 两种语言，但该依赖包里根本没有
 * `tree-sitter-json.wasm` / `tree-sitter-yaml.wasm` —— 声明可用、实际永远加载失败，
 * 属于「声明与实际不符」。这里按事实收敛，未提供的语言由调用方如实报「不支持」。
 *
 * 未登记（依赖包确实没有）：json、yaml、cmd/powershell-batch。
 * 其中 **cmd/batch 在整个 tree-sitter 生态里都没有可用语法**，
 * 所以 `cmd` 工具不能按 bash 解析（0.5.x 的错误映射），只能如实标为不支持。
 */
const LANG_FILES: Record<string, string> = {
  bash: 'tree-sitter-bash.wasm',
  powershell: 'tree-sitter-powershell.wasm',
  python: 'tree-sitter-python.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-typescript.wasm',
}

/** 依赖包里存在但本插件暂未接规则的语法（留给后续扩展，避免再出现"声明了却用不了"）。 */
export const EXTRA_AVAILABLE = ['c-sharp', 'cpp', 'css', 'go', 'ini', 'java', 'php', 'regex', 'ruby', 'rust', 'tsx']

/** 本插件明确**不支持**的 shell 语法（没有可用 grammar），调用方必须如实上报而不是猜着解析。 */
export const UNSUPPORTED: Record<string, string> = {
  cmd: 'tree-sitter 生态没有 cmd/batch 语法',
  batch: 'tree-sitter 生态没有 cmd/batch 语法',
  fish: '本插件未接入 fish 语法',
  nushell: '本插件未接入 nushell 语法',
}

/**
 * 解析结果：失败时 reason 原样进 facts（skip 的 reason 会出现在审计与 `/auto-review ast`）。
 *
 * 写成单一形状而不是 `ok: true | ok: false` 判别联合，是因为 ADR-004 的 `strict:false`
 * 下按真假性判别的收窄不生效（`if (!parsed.ok)` 后仍取不到 `reason`），而判定体必须与旧
 * lib/ast/engine.js 逐字一致，不能改判据。成功态一定有 tree/language，失败态一定有 reason。
 */
export interface ParseOutcome {
  ok: boolean
  tree?: any
  language?: string
  reason?: 'empty' | 'language-unavailable' | 'parse-failed' | 'parse-error'
}

/** 语言可用性快照（`/auto-review ast` 与 doctor 消费）。 */
export interface LanguageReport {
  declared: string[]
  available: string[]
  missing: string[]
  unsupported: Record<string, string>
}

let initPromise: Promise<any> | null = null
let lib: any = null
let parser: any = null
const languages = new Map<string, any>()
const lastUsed = new Map<string, number>()
const loadFailedAt = new Map<string, number>()
const IDLE_MS = 120 * 60 * 1000
const FAIL_RETRY_MS = 60 * 60 * 1000

async function loadLib(): Promise<any> {
  if (!lib) lib = await import(pathToFileURL(req.resolve('web-tree-sitter')).href)
  return lib
}

export async function initParser(): Promise<any> {
  if (parser) return parser
  if (!initPromise) {
    initPromise = (async () => {
      const { Parser } = await loadLib()
      await Parser.init()
      parser = new Parser()
      return parser
    })().catch((err: unknown) => {
      initPromise = null
      throw err
    })
  }
  return initPromise
}

function wasmPath(language: string): string | null {
  const file = LANG_FILES[language]
  if (!file) return null
  const candidates: string[] = []
  try {
    candidates.push(req.resolve(`@vscode/tree-sitter-wasm/wasm/${file}`))
  } catch {}
  candidates.push(path.join(here, 'grammars', file))
  return candidates[0]
}

export async function loadLanguage(language: string = DEFAULT_LANGUAGE): Promise<any> {
  if (languages.has(language)) return languages.get(language)
  const failed = loadFailedAt.get(language)
  if (failed && Date.now() - failed < FAIL_RETRY_MS) return null
  const wasm = wasmPath(language)
  if (!wasm) return null
  try {
    await initParser()
    const { Language } = await loadLib()
    const languageInstance = await Language.load(wasm)
    languages.set(language, languageInstance)
    lastUsed.set(language, Date.now())
    return languageInstance
  } catch {
    loadFailedAt.set(language, Date.now())
    return null
  }
}

function sweepIdle(): void {
  const now = Date.now()
  if (languages.size <= 1) return
  for (const [name, value] of languages) {
    if (now - (lastUsed.get(name) ?? 0) > IDLE_MS) {
      languages.delete(name)
      lastUsed.delete(name)
      if (parser?.getLanguage?.() === value) parser.setLanguage(null)
    }
  }
}

export async function parse(source: unknown, language: string = DEFAULT_LANGUAGE): Promise<ParseOutcome> {
  if (typeof source !== 'string' || source.length === 0) return { ok: false, reason: 'empty' }
  const lang = await loadLanguage(language)
  if (!lang) return { ok: false, reason: 'language-unavailable' }
  const p = await initParser()
  try {
    p.setLanguage(lang)
    const tree = p.parse(source)
    lastUsed.set(language, Date.now())
    sweepIdle()
    if (!tree) return { ok: false, reason: 'parse-failed' }
    return { ok: true, tree, language }
  } catch {
    return { ok: false, reason: 'parse-error' }
  }
}

export function languageSupported(language: string = DEFAULT_LANGUAGE): boolean {
  return Boolean(LANG_FILES[language]) && Boolean(wasmPath(language))
}

/**
 * 如实汇报本机能用哪些语法（`/auto-review ast` 与 doctor 用）。
 * 不加载 wasm，只检查文件是否真的解析得到，因此可以在任何时机调用。
 */
export function languageReport(): LanguageReport {
  const declared = Object.keys(LANG_FILES)
  const available = declared.filter((name) => Boolean(wasmPath(name)))
  return {
    declared,
    available,
    missing: declared.filter((name) => !available.includes(name)),
    unsupported: { ...UNSUPPORTED },
  }
}
