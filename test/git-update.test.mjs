/**
 * test/git-update.test.mjs —— GitHub 固定 commit 的 git 安装更新查询（v0.9.21）
 *
 * 覆盖：source 解析（简写 / URL / scp / path 子目录 / 非法形式）、固定 commit 的新 spec
 * 生成、semver 比较、远端 tag 与 HEAD package.json 的版本选择，以及仓库地址回退与失败
 * 归一。全部通过注入的假 git 执行器完成，不触网、不依赖真实仓库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  GitUpdateError,
  checkGitUpdate,
  compareVersions,
  parsePinnedGitSource,
  parseVersion,
  withPinnedCommit,
} from '../dist/integrations/git-update.js'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)
const SHA_D = 'd'.repeat(40)

test('parsePinnedGitSource：github 简写、URL、scp 与 path 子目录', () => {
  const shorthand = parsePinnedGitSource(`github:acme/wjm#${SHA_A}`)
  assert.equal(shorthand.commit, SHA_A)
  assert.equal(shorthand.base, 'github:acme/wjm')
  assert.equal(shorthand.dir, '')
  assert.equal(shorthand.repo, 'github.com/acme/wjm')
  assert.equal(shorthand.urls[0], 'https://github.com/acme/wjm.git')
  assert.equal(shorthand.urls[1], 'git@github.com:acme/wjm.git')
  assert.equal(withPinnedCommit(shorthand, SHA_B), `github:acme/wjm#${SHA_B}`)

  const withPath = parsePinnedGitSource(`github:acme/mono#${SHA_A}&path:packages/wjm/`)
  assert.equal(withPath.dir, 'packages/wjm')
  assert.equal(withPath.pathSuffix, '&path:packages/wjm')
  assert.equal(withPinnedCommit(withPath, SHA_B), `github:acme/mono#${SHA_B}&path:packages/wjm`)

  const https = parsePinnedGitSource(`git+https://github.com/acme/wjm.git#${SHA_B}`)
  assert.equal(https.base, 'git+https://github.com/acme/wjm.git')
  assert.equal(https.commit, SHA_B)
  assert.equal(https.urls[0], 'https://github.com/acme/wjm.git')
  assert.equal(https.urls[1], 'git+ssh://git@github.com/acme/wjm.git')

  const scp = parsePinnedGitSource(`git@github.com:acme/wjm.git#${SHA_C}`)
  assert.equal(scp.base, 'git@github.com:acme/wjm.git')
  assert.equal(scp.urls[0], 'git@github.com:acme/wjm.git')
  assert.equal(scp.urls[1], 'https://github.com/acme/wjm.git')
})

test('parsePinnedGitSource：只接受固定到完整 commit 的 git source', () => {
  assert.equal(parsePinnedGitSource('github:acme/wjm'), null)
  assert.equal(parsePinnedGitSource('github:acme/wjm#main'), null)
  assert.equal(parsePinnedGitSource('github:acme/wjm#abcdef0'), null)
  assert.equal(parsePinnedGitSource(`github:acme/wjm#${SHA_A}&${SHA_B}`), null)
  assert.equal(parsePinnedGitSource(`github:acme/wjm#${SHA_A}&path:a&path:b`), null)
  assert.equal(parsePinnedGitSource(`npm:acme/wjm#${SHA_A}`), null)
  assert.equal(parsePinnedGitSource('link:/tmp/wjm'), null)
  assert.equal(parsePinnedGitSource(123), null)
})

test('semver：版本解析与比较', () => {
  assert.equal(parseVersion('v0.9.21')?.patch, 21)
  assert.equal(parseVersion('latest'), null)
  assert.equal(compareVersions('0.9.9', '0.9.10'), -1)
  assert.equal(compareVersions('0.9.10', '0.9.10'), 0)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
  assert.equal(compareVersions('0.9.21-rc.2', '0.9.21-rc.10'), -1)
  assert.equal(compareVersions('0.9.21-rc.1', '0.9.21'), -1)
  assert.equal(compareVersions('0.9.21', '0.9.21-rc.1'), 1)
})

test('checkGitUpdate：取最高的 vX.Y.Z tag，标注 tag 用 peeled commit，不需要浅取', async () => {
  const calls = []
  const run = async (args) => {
    calls.push(args)
    if (args.includes('ls-remote')) {
      return {
        stdout: [
          `${SHA_A}\tHEAD`,
          `1111111111111111111111111111111111111111\trefs/tags/v0.9.13`,
          `${SHA_B}\trefs/tags/v0.9.14`,
          `${SHA_B}\trefs/tags/v0.9.14^{}`,
          `${SHA_C}\trefs/tags/v0.9.15`,
          `2222222222222222222222222222222222222222\trefs/tags/v0.9.15^{}`,
          `${SHA_D}\trefs/tags/nightly`,
          `${SHA_D}\trefs/tags/v0.8.0`,
        ].join('\n'),
      }
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  }
  const result = await checkGitUpdate({ source: `github:acme/wjm#${SHA_A}`, installedVersion: '0.9.13', run })
  assert.equal(result.available, true)
  assert.equal(result.latest, '0.9.15')
  assert.equal(result.latestCommit, '2222222222222222222222222222222222222222')
  assert.equal(result.spec, `github:acme/wjm#2222222222222222222222222222222222222222`)
  assert.equal(calls.some((args) => args[0] === 'fetch'), false)
})

test('checkGitUpdate：没有更高 tag 时浅取 HEAD 的 package.json 版本', async () => {
  const calls = []
  const run = async (args) => {
    calls.push(args)
    if (args.includes('ls-remote')) return { stdout: `${SHA_C}\tHEAD\n` }
    if (args[0] === 'init' || args[0] === 'remote' || args[0] === 'fetch') return { stdout: '' }
    if (args[0] === 'rev-parse') return { stdout: `${SHA_C}\n` }
    if (args[0] === 'show') return { stdout: JSON.stringify({ version: '0.9.16' }) }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  }
  const result = await checkGitUpdate({ source: `github:acme/wjm#${SHA_A}`, installedVersion: '0.9.13', run })
  assert.equal(result.available, true)
  assert.equal(result.latest, '0.9.16')
  assert.equal(result.latestCommit, SHA_C)
  assert.equal(result.spec, `github:acme/wjm#${SHA_C}`)
  assert.equal(calls.some((args) => args[0] === 'fetch'), true)
  assert.equal(calls.some((args) => args.includes('core.askPass=')), true)
})

test('checkGitUpdate：HEAD 就是已安装 commit 时不浅取，返回已是最新', async () => {
  const calls = []
  const run = async (args) => {
    calls.push(args)
    if (args.includes('ls-remote')) return { stdout: `${SHA_A}\tHEAD\n` }
    throw new Error('should not fetch')
  }
  const result = await checkGitUpdate({ source: `github:acme/wjm#${SHA_A}`, installedVersion: '0.9.13', run })
  assert.equal(result.available, false)
  assert.equal(result.latest, '0.9.13')
  assert.equal(result.latestCommit, SHA_A)
  assert.equal(result.spec, null)
  assert.equal(calls.length, 1)
})

test('checkGitUpdate：首个仓库地址失败时回退下一个；全部失败抛出 repo-unreachable', async () => {
  const attempted = []
  const run = async (args) => {
    attempted.push(args)
    if (args.some((part) => String(part).includes('https://github.com/acme/wjm.git'))) {
      throw new GitUpdateError('repo-unreachable', 'https 认证失败')
    }
    return { stdout: `${SHA_A}\tHEAD\n` }
  }
  const result = await checkGitUpdate({ source: `github:acme/wjm#${SHA_A}`, installedVersion: '0.9.13', run })
  assert.equal(result.latestCommit, SHA_A)
  assert.equal(attempted.filter((args) => args.includes('ls-remote')).length, 2)

  const broken = async () => {
    throw new GitUpdateError('repo-unreachable', '网络不可达')
  }
  await assert.rejects(
    () => checkGitUpdate({ source: `github:acme/wjm#${SHA_A}`, installedVersion: '0.9.13', run: broken }),
    (error) => error instanceof GitUpdateError && error.code === 'repo-unreachable' && /网络不可达/u.test(error.message),
  )
})

test('checkGitUpdate：更高 tag 存在时 HEAD 浅取失败不影响结果；无 tag 时明确报错', async () => {
  const run = async (args) => {
    if (args.includes('ls-remote')) {
      return { stdout: `${SHA_C}\tHEAD\n${SHA_B}\trefs/tags/v0.9.14\n` }
    }
    if (args[0] === 'init' || args[0] === 'remote') return { stdout: '' }
    if (args[0] === 'fetch') throw new GitUpdateError('fetch-failed', '浅取失败')
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  }
  const withTag = await checkGitUpdate({ source: `github:acme/wjm#${SHA_A}`, installedVersion: '0.9.13', run })
  assert.equal(withTag.latest, '0.9.14')
  assert.equal(withTag.latestCommit, SHA_B)

  const noTag = async (args) => {
    if (args.includes('ls-remote')) return { stdout: `${SHA_C}\tHEAD\n` }
    if (args[0] === 'init' || args[0] === 'remote') return { stdout: '' }
    if (args[0] === 'fetch') throw new GitUpdateError('fetch-failed', '浅取失败')
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  }
  await assert.rejects(
    () => checkGitUpdate({ source: `github:acme/wjm#${SHA_A}`, installedVersion: '0.9.13', run: noTag }),
    (error) => error instanceof GitUpdateError && error.code === 'fetch-failed',
  )
})

test('checkGitUpdate：非法 source 与非法已安装版本给出结构化错误', async () => {
  await assert.rejects(
    () => checkGitUpdate({ source: 'github:acme/wjm', installedVersion: '0.9.13', run: async () => ({ stdout: '' }) }),
    (error) => error instanceof GitUpdateError && error.code === 'unsupported-source',
  )
  await assert.rejects(
    () => checkGitUpdate({ source: `github:acme/wjm#${SHA_A}`, installedVersion: 'latest', run: async () => ({ stdout: '' }) }),
    (error) => error instanceof GitUpdateError && error.code === 'unsupported-version',
  )
})
