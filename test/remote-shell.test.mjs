import assert from 'node:assert/strict'
import test from 'node:test'

import { localizeShellText, remoteCommandOf, remotePayloadOf, splitRemoteShell } from '../dist/review/remote-shell.js'

test('ssh：主机名之后是远端载荷，本地保留主机前缀', () => {
  const split = splitRemoteShell("ssh prod 'cat /etc/nginx/nginx.conf'")
  assert.equal(split.segments.length, 1)
  assert.equal(split.segments[0].head, 'ssh')
  assert.equal(split.segments[0].local.replace(/\s+/gu, ' ').trim(), 'ssh prod')
  assert.match(split.remoteText, /cat \/etc\/nginx\/nginx\.conf/u)
  assert.doesNotMatch(split.localText, /nginx\.conf/u)
})

test('多段：分号与 && 切段，各段独立本地化', () => {
  const split = splitRemoteShell('ls -la; ssh host "uptime" && echo done')
  assert.equal(split.segments.length, 3)
  assert.match(split.localText, /ls -la/u)
  assert.match(split.localText, /ssh host <remote>/u)
  assert.match(split.localText, /echo done/u)
  assert.match(split.remoteText, /uptime/u)
})

test('ssh 选项：-o key=value 与 -p 端口是本地参数，主机名之后才剥离', () => {
  const split = splitRemoteShell("ssh -o ConnectTimeout=5 -p 2222 deploy@10.0.0.5 'uptime'")
  assert.equal(split.segments[0].local.replace(/\s+/gu, ' ').trim(), 'ssh -o ConnectTimeout=5 -p 2222 deploy@10.0.0.5')
  assert.match(split.remoteText, /uptime/u)
})

test('sshpass 包装：穿透到真正的 ssh 再切分', () => {
  const split = splitRemoteShell("sshpass -p 'x' ssh host 'uptime'")
  assert.match(split.remoteText, /uptime/u)
  assert.doesNotMatch(split.localText, /uptime/u)
})

test('scp / rsync：host:path 是远端路径', () => {
  const scp = splitRemoteShell('scp ./a.txt host:/tmp/x')
  assert.match(scp.localText, /scp \.\/a\.txt/u)
  assert.doesNotMatch(scp.localText, /host:\/tmp\/x/u)
  assert.equal(scp.remoteText, 'host:/tmp/x')

  const rsync = splitRemoteShell('rsync -av ./dist host:/srv/app/')
  assert.match(rsync.localText, /rsync -av \.\/dist/u)
  assert.equal(rsync.remoteText, 'host:/srv/app/')
})

test('ssh 后的 bash -c 归为远端载荷（由 shell 解析不确定性审查兜底）', () => {
  const split = splitRemoteShell(`ssh host "bash -c 'cat /etc/shadow'"`)
  assert.match(split.remoteText, /bash -c/u)
  assert.match(remoteCommandOf(split.remoteText), /^bash -c 'cat \/etc\/shadow'$/u)
  assert.doesNotMatch(split.localText, /cat \/etc\/shadow/u)
})

test('不可解析写法（$() / 反引号）不剥离，整段按本地处理', () => {
  const split = splitRemoteShell('ssh host "$(cat /etc/shadow)"')
  assert.equal(split.remoteText, '')
  assert.match(split.localText, /cat \/etc\/shadow/u)
})

test('普通本地命令不受影响', () => {
  assert.equal(localizeShellText('cat /etc/shadow'), 'cat /etc/shadow')
  assert.equal(remotePayloadOf('cat /etc/shadow'), '')
  assert.equal(remotePayloadOf("ssh prod 'uptime'"), "'uptime'")
})

test('引号内的分隔符不切段', () => {
  const split = splitRemoteShell(`ssh prod "grep -E 'a|b' /var/log/syslog"`)
  assert.equal(split.segments.length, 1)
  assert.match(split.remoteText, /a\|b/u)
})
