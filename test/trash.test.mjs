/**
 * test/trash.test.mjs —— v0.9.35 内化回收站后的规则层测试。
 *
 * 覆盖：
 *  - resolveTrash 只给平台能力与上限（不再产出脚本路径/改写开关）
 *  - pathInside / splitTopLevel / analyzeDelete 基础行为
 *  - trash 开启时 shell 删除命令与永久删除工具被拒，理由引导改用 wjm_delete
 *  - trash 关闭时保留工作区内删除放行
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { analyzeDelete, pathInside, resolveTrash, splitTopLevel } from '../dist/trash/index.js'
import { classify } from '../dist/rules/index.js'

const OPTIONS = () => {
  const trash = resolveTrash({ config: {}, platform: 'win32' })
  return { workspaceRoot: 'C:\\work', cwd: 'C:\\work', trash }
}

test('resolveTrash: 返回平台能力与上限，不再有 scriptPath/rewrite', () => {
  const win = resolveTrash({ config: {}, platform: 'win32' })
  assert.equal(win.platform, 'win32')
  assert.equal(win.enabled, true)
  assert.equal(win.supported, true)
  assert.equal(win.maxBytes, 1073741824)
  assert.equal(win.maxEntries, 5000)
  assert.equal('scriptPath' in win, false)
  assert.equal('rewrite' in win, false)
  assert.match(win.hint, /wjm_delete/)
  const linux = resolveTrash({ config: {}, platform: 'linux' })
  assert.equal(linux.platform, 'posix')
  assert.equal(linux.supported, true)
  const custom = resolveTrash({ config: { trash: { enabled: false, maxBytes: 2048, maxEntries: 3 } }, platform: 'win32' })
  assert.equal(custom.enabled, false)
  assert.equal(custom.maxBytes, 2048)
  assert.equal(custom.maxEntries, 3)
})

test('pathInside: 路径段边界与 .. 穿越', () => {
  assert.equal(pathInside('C:\\work', 'C:\\work\\a.txt', 'win32'), true)
  assert.equal(pathInside('C:\\work', 'C:\\work2\\a.txt', 'win32'), false)
  assert.equal(pathInside('/work', '/work/a.txt', 'posix'), true)
  assert.equal(pathInside('/work', '/work2/a.txt', 'posix'), false)
  assert.equal(pathInside('C:\\work', 'relative.txt', 'win32'), true)
  assert.equal(pathInside('C:/work', 'C:/work/../Windows/a.txt', 'win32'), false)
  assert.equal(pathInside('/work', '/work/../etc/passwd', 'posix'), false)
  assert.equal(pathInside('C:\\work', 'C:\\work\\.\\a.txt', 'win32'), true)
})

test('analyzeDelete: 引号内转义不切段', () => {
  const exact = String.raw`cd dsh-wjm-auto-review && grep -n "class=\"\(layout\|list\|drawer\)" lib/webpanel/page.html | head -20`
  assert.equal(analyzeDelete(exact).deleteLike, false)
  assert.equal(analyzeDelete('echo "a\\|b" && ls').deleteLike, false)
  assert.equal(analyzeDelete('cat f | grep "x\\|y"').deleteLike, false)
  assert.equal(analyzeDelete(String.raw`echo 'a\|b' && rm -f x`).deleteLike, true)
})

test('splitTopLevel / analyzeDelete: t9 只读命令不误判删除，真实删除仍识别', () => {
  assert.deepEqual(splitTopLevel("Get-Content 'C:\\w\\it''s.txt'", 'ps'), ["Get-Content 'C:\\w\\it''s.txt'"])
  assert.deepEqual(splitTopLevel("join('''') | Select-Object", 'ps'), ["join('''') ", ' Select-Object'])
  assert.deepEqual(splitTopLevel("echo 'a|b;c' && echo d", 'ps'), ["echo 'a|b;c' ", ' echo d'])
  assert.deepEqual(splitTopLevel('echo "a""b"', 'ps'), ['echo "a""b"'])

  const readonly = [
    ["$p='C:\\w\\dsh-wjm-auto-review\\console.log(Object.keys(m).join(''' Get-ChildItem -LiteralPath $p -Force | Select-Object Name,Length", 'win32'],
    ["Get-Content 'C:\\w\\it''s.txt'", 'win32'],
    ['$s = "a""b"; Write-Output $s', 'win32'],
    ["Get-ChildItem -LiteralPath 'C:\\w\\a(b).txt' -Force", 'win32'],
    ["Get-ChildItem -LiteralPath 'C:\\w\\$a(m)' -Force", 'win32'],
    ["grep -n 'class=\"\\(layout\\|list\\)' lib/*.js", 'posix'],
  ]
  for (const [command, platform] of readonly) {
    const verdict = analyzeDelete(command, platform)
    assert.equal(verdict.deleteLike, false, command)
    assert.deepEqual(verdict.targets, [])
    assert.equal(verdict.explicit, false)
  }
  for (const command of [
    "Remove-Item -LiteralPath 'C:\\w\\x' -Force -Recurse",
    'Remove-Item $p',
    'del "C:\\w\\x(1).txt"',
    "rmdir /s /q 'C:\\w\\d'",
    'rm -rf /tmp/x',
    'sudo rm -rf /tmp/y',
    "cmd /c del 'C:\\w\\z.txt'",
    "powershell -NoProfile -Command \"Remove-Item 'C:\\w\\y'\"",
  ]) {
    assert.equal(analyzeDelete(command, command.includes(':\\') || /\b(?:Remove-Item|del|rmdir|rd)\b/iu.test(command) ? 'win32' : 'posix').deleteLike, true, command)
  }
})

test('rules：trash 开启时 shell 删除与 ops_remove 一律拒绝，并提示 wjm_delete', () => {
  const options = OPTIONS()
  for (const [name, args] of [
    ['ops_bash', { command: 'rm -rf dist' }],
    ['pwsh', { command: 'Remove-Item C:\\work\\a.txt -Force' }],
    ['ops_bash', { command: 'rm -rf build/*' }],
  ]) {
    const verdict = classify({ name, arguments: args }, {}, options)
    assert.equal(verdict.kind, 'deny', `${name} ${JSON.stringify(args)}`)
    assert.match(String(verdict.reason), /wjm_delete/)
    assert.doesNotMatch(String(verdict.reason), /trash\.(?:ps1|sh)|trash-put/)
  }
  const remove = classify({ name: 'ops_remove', arguments: { path: 'C:\\work\\a.txt' } }, {}, options)
  assert.equal(remove.kind, 'deny')
  assert.match(String(remove.reason), /wjm_delete/)
  assert.equal(remove.rule.id, 'trash:require-recycle')
})

test('rules：删除提示给 wjm_delete 调用与规范化路径；根目录/家目录不猜', () => {
  const options = OPTIONS()
  const cdResolved = classify({ name: 'ops_bash', arguments: { command: 'cd sub && rm -rf cache' } }, {}, options)
  assert.equal(cdResolved.kind, 'deny')
  assert.match(String(cdResolved.reason), /wjm_delete/)
  assert.match(String(cdResolved.reason), /C:\\\\work\\\\sub\\\\cache/)

  const root = classify({ name: 'pwsh', arguments: { command: 'Remove-Item C:\\' } }, {}, options)
  assert.equal(root.kind, 'deny')
  assert.doesNotMatch(String(root.reason), /wjm_delete\(\{/)

  const home = classify({ name: 'ops_bash', arguments: { command: 'rm -rf ~' } }, {}, options)
  assert.equal(home.kind, 'deny')
  assert.doesNotMatch(String(home.reason), /wjm_delete\(\{/)

  const homeChild = classify({ name: 'ops_bash', arguments: { command: 'rm -rf ~/data' } }, {}, options)
  assert.equal(homeChild.kind, 'deny')
  const expectedHome = `${homedir().replace(/\//gu, '\\')}\\data`.replace(/\\/gu, '\\\\')
  assert.ok(String(homeChild.reason).includes(expectedHome), String(homeChild.reason))
})

test('rules：trash 关闭时保留工作区内删除放行（旧行为）', () => {
  const trash = resolveTrash({ config: { trash: { enabled: false } }, platform: 'win32' })
  const options = { workspaceRoot: 'C:\\work', cwd: 'C:\\work', trash }
  const allowed = classify({ name: 'ops_bash', arguments: { command: 'rm -rf dist' } }, {}, options)
  assert.equal(allowed.kind, 'allow')
  assert.equal(allowed.rule.id, 'whitelist:workspace-delete')
  const remove = classify({ name: 'ops_remove', arguments: { path: 'C:\\work\\a.txt' } }, {}, options)
  assert.equal(remove.kind, 'allow')
})

test('rules：只读命令不被回收站规则误拒', () => {
  const options = OPTIONS()
  const command = "$p='C:\\work\\console.log(Object.keys(m).join(''' Get-ChildItem -LiteralPath $p -Force | Select-Object Name,Length"
  const verdict = classify({ name: 'pwsh', arguments: { command } }, {}, options)
  assert.notEqual(verdict.kind, 'deny')
  assert.notEqual(verdict.rule?.id, 'trash:require-recycle')
})
