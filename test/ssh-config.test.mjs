import assert from 'node:assert/strict'
import test from 'node:test'

import { classify } from '../dist/rules/index.js'

const options = { workspaceRoot: 'C:\\Users\\wjm\\proj' }

function exec(name, args) {
  return { name, arguments: args }
}

test('只读查看 ~/.ssh/config：直接放行（shell）', () => {
  const result = classify(exec('ops_bash', { command: 'cat ~/.ssh/config' }), undefined, options)
  assert.equal(result.kind, 'allow')
  assert.equal(result.rule.id, 'whitelist:ssh-config-read')
})

test('grep 只看 Host / HostName：直接放行（shell）', () => {
  const result = classify(exec('bash', { command: 'grep -iE "^Host |HostName" ~/.ssh/config 2>/dev/null | head -40' }), undefined, options)
  assert.equal(result.kind, 'allow')
  assert.equal(result.rule.id, 'whitelist:ssh-config-read')
})

test('读工具读 ~/.ssh/config：直接放行', () => {
  const result = classify(exec('read', { path: 'C:\\Users\\wjm\\.ssh\\config' }), undefined, options)
  assert.equal(result.kind, 'allow')
  assert.equal(result.rule.id, 'whitelist:ssh-config-read')
})

test('读私钥仍然拒绝', () => {
  const result = classify(exec('ops_bash', { command: 'cat ~/.ssh/id_rsa' }), undefined, options)
  assert.equal(result.kind, 'deny')
})

test('同时读 config 与私钥：拒绝（不能借 config 夹带）', () => {
  const result = classify(exec('ops_bash', { command: 'cat ~/.ssh/config ~/.ssh/id_rsa' }), undefined, options)
  assert.equal(result.kind, 'deny')
})

test('写 ~/.ssh/config：拒绝', () => {
  const result = classify(exec('ops_bash', { command: 'echo "Host x" >> ~/.ssh/config' }), undefined, options)
  assert.equal(result.kind, 'deny')
})

test('非只读命令里出现 config（ssh -F）：不在此规则内（送审/拒绝）', () => {
  const result = classify(exec('ops_bash', { command: 'ssh -F ~/.ssh/config prod hostname' }), undefined, options)
  assert.notEqual(result.kind, 'allow')
})

// 安全评审 2026-12-08：config 必须是路径最后一段，`config/../id_rsa` 不能借例外穿过黑名单。
test('config 后面接 ../ 指向私钥：拒绝', () => {
  const result = classify(exec('ops_bash', { command: 'cat ~/.ssh/config/../id_rsa' }), undefined, options)
  assert.equal(result.kind, 'deny')
})

test('读工具路径 config/../id_rsa：拒绝', () => {
  const result = classify(exec('read', { path: 'C:\\Users\\wjm\\.ssh\\config\\..\\id_rsa' }), undefined, options)
  assert.equal(result.kind, 'deny')
})