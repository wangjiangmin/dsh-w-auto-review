import assert from 'node:assert/strict'
import test from 'node:test'

import { classify, isReadOnlyShell } from '../dist/rules/index.js'

const options = { workspaceRoot: 'C:/work' }

function exec(name, args) {
  return { name, arguments: args }
}

test('逐段判定：全部通过时整体放行并标记 whitelist:segmented-shell', () => {
  const result = classify(exec('ops_bash', { command: 'echo a && echo b' }), undefined, options)
  assert.equal(result.kind, 'allow')
  assert.equal(result.rule.id, 'whitelist:segmented-shell')
})

test('逐段判定：任一段拒绝时整条拒绝并指出段号与原因', () => {
  const result = classify(exec('ops_bash', { command: 'cat ~/.ssh/config && cat ~/.ssh/id_rsa' }), undefined, options)
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /第 2 段/)
  assert.match(result.reason, /敏感路径/)
  assert.match(result.reason, /建议/)
})

test('逐段判定：任一段需授权时整条 ask 并指出段号', () => {
  const result = classify(exec('ops_bash', { command: "ssh prod 'rm -rf /' && echo ok" }), undefined, options)
  assert.equal(result.kind, 'ask')
  assert.match(result.reason, /第 1 段/)
})

test('逐段判定：任一段需 AI 审查时整条 review 并保留段信息', () => {
  const result = classify(exec('ops_bash', { command: 'npm install && echo ok' }), undefined, options)
  assert.equal(result.kind, 'review')
  assert.match(result.reason, /第 1 段/)
})

test('逐段判定：管道/重定向/控制结构/变量赋值不拆段', () => {
  for (const command of [
    'ls -la | grep x && cat y',
    'echo a > file && echo b',
    'cd /tmp && ls',
    'VAR=1 ls && echo ok',
    'echo $(date) && echo ok',
  ]) {
    const result = classify(exec('ops_bash', { command }), undefined, options)
    assert.notEqual(result.rule?.id, 'whitelist:segmented-shell', command)
  }
})

test('逐段判定：用户自定义危险模式对整条命令生效', () => {
  const result = classify(
    exec('ops_bash', { command: 'echo a && echo b' }),
    { dangerousPatterns: ['echo a.*echo b'] },
    options,
  )
  assert.equal(result.kind, 'deny')
  assert.equal(result.rule.id, 'blacklist:user')
})

test('只读 sed -n 范围查看放行；写/脚本选项不直通', () => {
  assert.equal(isReadOnlyShell("sed -n '388,432p' ~/.ssh/config"), true)
  assert.equal(classify(exec('ops_bash', { command: "sed -n '1,2p' ~/.ssh/config" }), undefined, options).kind, 'allow')
  for (const command of [
    "sed -i 's/a/b/' file.txt",
    "sed -n '1p' file.txt > out.txt",
    "sed -n 'w out.txt' file.txt",
    "sed -n '1p' -f script.sed file.txt",
    "sed -n '1p'",
  ]) {
    assert.equal(isReadOnlyShell(command), false, command)
    assert.notEqual(classify(exec('ops_bash', { command }), undefined, options).kind, 'allow', command)
  }
})

test('ssh -G 只读查询放行；非查询选项/远端载荷不直通', () => {
  for (const command of [
    'ssh -G zhly-rs',
    'ssh -G -p 22 -l root zhly-rs',
    'ssh -G zhly-rs | grep -E "Host |HostName" | head -n 40',
  ]) {
    assert.equal(isReadOnlyShell(command), true, command)
    assert.equal(classify(exec('ops_bash', { command }), undefined, options).kind, 'allow', command)
  }
  for (const command of [
    'ssh -G -F ~/.ssh/config host',
    'ssh -G -oProxyCommand=x host',
    'ssh -G host extra',
    'ssh host -G',
    'ssh host',
  ]) {
    assert.equal(isReadOnlyShell(command), false, command)
    assert.notEqual(classify(exec('ops_bash', { command }), undefined, options).kind, 'allow', command)
  }
})

test('用户样本：sed 看配置 + ssh -G + 管道过滤整体放行', () => {
  const command = "sed -n '388,432p' ~/.ssh/config; ssh -G zhly-rs 2>/dev/null | grep -E '^Host|HostName' | head -n 40"
  assert.equal(isReadOnlyShell(command), true)
  const result = classify(exec('ops_bash', { command }), undefined, options)
  assert.equal(result.kind, 'allow')
})
