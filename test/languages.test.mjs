/**
 * test/languages.test.mjs —— 「当前到底兼容几种语言」（0.6.0 如实口径）
 *
 * 事实基础：@vscode/tree-sitter-wasm 只带 bash/powershell/python/javascript/typescript(+tsx 等)，
 * **没有 json/yaml**，tree-sitter 生态**没有 cmd/batch** 语法。
 * 0.5.x 把 cmd 当 bash 解析、把 json/yaml 写进 LANG_FILES，属于「声明了但没兑现」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

import {
  TOOL_LANGUAGE,
  SHELL_TOOLS,
  RULE_LANGUAGES,
  resolveLanguage,
  nestedInterpreterOf,
  languageTable,
} from '../dist/shared/languages.js'
import { languageReport } from '../dist/ast/engine.js'

const require = createRequire(import.meta.url)

test('resolveLanguage：auto 模式下按工具名映射语法', () => {
  assert.equal(resolveLanguage('pwsh').language, 'powershell')
  assert.equal(resolveLanguage('powershell').language, 'powershell')
  assert.equal(resolveLanguage('bash').language, 'bash')
  assert.equal(resolveLanguage('ops_bash').language, 'bash')
  assert.equal(resolveLanguage('wsl_terminal').source, 'tool')
})

test('resolveLanguage：cmd 无可用语法，如实报不支持（不再被当 bash 解析）', () => {
  const resolved = resolveLanguage('cmd')
  assert.equal(resolved.language, undefined)
  assert.match(resolved.unsupported, /cmd\/batch/)
  assert.equal(resolveLanguage('cmd.exe').unsupported !== undefined, true)
})

test('resolveLanguage：非 shell 工具返回 none（带一条说明，不产生 AST 告警）', () => {
  const resolved = resolveLanguage('ops_read_file')
  assert.equal(resolved.language, undefined)
  assert.equal(resolved.source, 'none')
  assert.match(resolved.unsupported, /不属于 shell 类/)
})

test('resolveLanguage：显式配置强制覆盖 auto', () => {
  assert.equal(resolveLanguage('bash', 'powershell').language, 'powershell')
  assert.equal(resolveLanguage('pwsh', 'bash').language, 'bash')
  assert.equal(resolveLanguage('bash', 'auto').source, 'tool')
})

test('nestedInterpreterOf：识别内层语法切换（只上报，不改判定）', () => {
  assert.equal(nestedInterpreterOf('cmd /c dir', 'powershell')?.language, 'cmd')
  assert.equal(nestedInterpreterOf('pwsh -Command "Get-ChildItem"', 'bash')?.language, 'powershell')
  assert.equal(nestedInterpreterOf('bash -c "ls"', 'powershell')?.language, 'bash')
  assert.equal(nestedInterpreterOf('ls -la', 'bash'), undefined)
  // 同一个解释器嵌套不算切换
  assert.equal(nestedInterpreterOf('bash -c "ls"', 'bash'), undefined)
})

test('TOOL_LANGUAGE 与 SHELL_TOOLS 口径一致', () => {
  for (const tool of SHELL_TOOLS) assert.ok(TOOL_LANGUAGE.has(tool), `${tool} 应在映射表里`)
  assert.deepEqual(RULE_LANGUAGES.slice().sort(), ['bash', 'javascript', 'powershell', 'python', 'typescript'])
})

test('languageTable：cmd 行标记为不支持，pwsh 行标记为支持', () => {
  const rows = languageTable()
  const cmd = rows.find((row) => row.tool === 'cmd')
  assert.equal(cmd.language, 'cmd/batch')
  assert.match(cmd.supported, /^否/)
  assert.match(rows.find((row) => row.tool === 'pwsh').supported, /^是/)
})

test('languageReport：声明集合必须与实际 wasm 文件一致（json/yaml 已移除）', () => {
  const report = languageReport()
  assert.deepEqual(report.declared.slice().sort(), ['bash', 'javascript', 'powershell', 'python', 'typescript'])
  assert.deepEqual(report.missing, [], '声明的每种语法都必须真有 wasm 文件')
  assert.ok(report.unsupported.cmd !== undefined)
})

test('languageReport：declared 里的每个语言都能在 @vscode/tree-sitter-wasm 找到文件', () => {
  const report = languageReport()
  const wasmDir = path.dirname(require.resolve('@vscode/tree-sitter-wasm/package.json'))
  for (const language of report.declared) {
    const candidates = [`tree-sitter-${language}.wasm`, `tree-sitter-${language}.wasm`]
    const found = candidates.some((name) => fs.existsSync(path.join(wasmDir, 'wasm', name)))
    assert.ok(found, `${language} 声称可用但找不到 wasm：${path.join(wasmDir, 'wasm')}`)
  }
})