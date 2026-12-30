import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAutoReviewCommand } from '../dist/commands/index.js'

/**
 * 回归：命令描述符必须声明 input.hint。
 * 宿主 Composer 的 matchEnter 对「没有 input 的描述符」只认裸命令，
 * `/auto-review status` 这类带参调用会被降级成普通消息发给模型。
 */
function descriptor() {
  return createAutoReviewCommand({
    ctx: {},
    config: { enabled: true, language: 'zh' },
    state: {},
    log: {},
    doctor: {},
    persist: () => {},
    autonomy: {},
    ledger: {},
  })
}

test('命令描述符声明 name/description/input.hint', () => {
  const command = descriptor()
  assert.equal(command.name, 'auto-review')
  assert.equal(typeof command.description, 'string')
  assert.ok(command.description.length > 0)
  assert.equal(typeof command.input, 'object')
  assert.equal(typeof command.input.hint, 'string')
  assert.ok(command.input.hint.includes('status'))
})

test('help 文案包含 panel 子命令与 on|off 用法（与真实解析一致）', async () => {
  const command = descriptor()
  const result = await command.handler({ rawInput: ' help' })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /panel \[on\|off\]/u)
  assert.equal(/token/iu.test(result.text), false, 'help 不应再提示 token')
  assert.ok(command.input.hint.includes('panel [on|off]'), 'input.hint 也要列出 panel')
})

test('/auto-review panel 无参数：打印状态与不带 token 的地址；失败时给出原因', async () => {
  const base = {
    ctx: {},
    config: { enabled: true, language: 'zh' },
    state: {},
    log: {},
    doctor: {},
    persist: () => {},
    autonomy: {},
    ledger: {},
  }
  const withoutPanel = await createAutoReviewCommand(base).handler({ rawInput: ' panel' })
  assert.equal(withoutPanel.kind, 'error')
  assert.ok(withoutPanel.text.includes('不可用'))
  assert.ok(withoutPanel.text.includes('webServer'))

  const url = 'http://127.0.0.1:1772/wjm-review/'
  const withPanel = await createAutoReviewCommand({
    ...base,
    panel: () => ({ enabled: true, url }),
  }).handler({ rawInput: ' panel' })
  assert.equal(withPanel.kind, 'success')
  assert.ok(withPanel.text.includes(url))
  assert.equal(/token/iu.test(withPanel.text), false, '输出不应再出现 token')
  assert.ok(withPanel.text.includes('panel on|off'))

  const missingUrl = await createAutoReviewCommand({ ...base, panel: () => ({ enabled: false, reason: '面板未挂载。' }) })
    .handler({ rawInput: ' panel' })
  assert.equal(missingUrl.kind, 'error')
  assert.ok(missingUrl.text.includes('面板未挂载'))
})

test('/auto-review panel on|off：幂等切换、非法参数报用法、失败给原因', async () => {
  const url = 'http://127.0.0.1:1772/wjm-review/'
  const calls = []
  let mounted = false
  const command = createAutoReviewCommand({
    ctx: {},
    config: { enabled: true, language: 'zh' },
    state: {},
    log: {},
    doctor: {},
    persist: () => {},
    autonomy: {},
    ledger: {},
    panel: (mode) => {
      calls.push(mode ?? '<info>')
      if (mode === undefined) return mounted ? { enabled: true, url } : { enabled: false, reason: '未运行' }
      if (mode === 'on') {
        const changed = mounted !== true
        mounted = true
        return { ok: true, changed, url }
      }
      const changed = mounted === true
      mounted = false
      return { ok: true, changed, stopped: changed }
    },
  })

  const on1 = await command.handler({ rawInput: ' panel on' })
  assert.equal(on1.kind, 'success')
  assert.ok(on1.text.includes('开启'))
  assert.ok(on1.text.includes(url))
  assert.ok(on1.text.includes('webpanel.enabled'), '应提示持久化方式')

  const on2 = await command.handler({ rawInput: ' panel on' })
  assert.equal(on2.kind, 'success')
  assert.ok(on2.text.includes('本来就在运行'), '重复 on 必须幂等')

  const info = await command.handler({ rawInput: ' panel' })
  assert.equal(info.kind, 'success')
  assert.ok(info.text.includes(url))

  const off1 = await command.handler({ rawInput: ' panel off' })
  assert.equal(off1.kind, 'success')
  assert.ok(off1.text.includes('关闭'))

  const off2 = await command.handler({ rawInput: ' panel off' })
  assert.equal(off2.kind, 'success')
  assert.ok(off2.text.includes('本来就没运行'), '重复 off 必须幂等')

  const bad = await command.handler({ rawInput: ' panel whatever' })
  assert.equal(bad.kind, 'error')
  assert.ok(bad.text.includes('panel [on|off]'))

  const denied = await createAutoReviewCommand({
    ctx: {},
    config: { enabled: true, language: 'zh', webpanel: { enabled: false } },
    state: {},
    log: {},
    doctor: {},
    persist: () => {},
    autonomy: {},
    ledger: {},
    panel: (mode) => (mode === 'on' ? { ok: false, reason: '配置已关闭' } : { ok: true, changed: false }),
  }).handler({ rawInput: ' panel on' })
  assert.equal(denied.kind, 'error')
  assert.ok(denied.text.includes('配置已关闭'))

  assert.deepEqual(calls, ['on', 'on', '<info>', 'off', 'off'])
})
test('/auto-review status：使用调用方传入的会话合并配置，展示模式来源/沙箱档位/跟随开关', async () => {
  const merged = {
    enabled: true,
    mode: 'unsupervised',
    modeSource: 'sandbox',
    sandboxMode: 'danger-full-access',
    modeFollowsSandbox: false,
    language: 'zh',
  }
  const command = createAutoReviewCommand({
    ctx: {},
    config: { enabled: true, language: 'zh', mode: 'default', modeFollowsSandbox: true },
    state: {
      remaining: () => 9,
      stats: () => ({ reviews: 1, allows: 1, denies: 0, asks: 0, cacheHits: 0, avgMs: 5 }),
    },
    log: { countDate: async () => ({ total: 2, deny: 1, ask: 0 }) },
    doctor: {},
    persist: () => {},
    autonomy: {},
    ledger: {},
    effectiveConfigOf: async () => merged,
  })
  const res = await command.handler({ rawInput: ' status', agent: { session: { id: 'sess-status' } } })
  assert.equal(res.kind, 'success')
  assert.match(res.text, /- 模式：unsupervised（来源：sandbox）/)
  assert.match(res.text, /- 沙箱档位：danger-full-access/)
  assert.match(res.text, /- 跟随权限：关/)
  assert.match(res.text, /- 开关：已开启（由宿主插件管理控制；会话级可覆盖）/)
  assert.doesNotMatch(res.text, /不提供会话级开关/)
})

test('/auto-review status：没有 effectiveConfigOf（旧调用）时退回全局 config，不炸', async () => {
  const command = createAutoReviewCommand({
    ctx: {},
    config: { enabled: true, language: 'zh', mode: 'default' },
    state: {},
    log: {},
    doctor: {},
    persist: () => {},
    autonomy: {},
    ledger: {},
  })
  const res = await command.handler({ rawInput: ' status' })
  assert.equal(res.kind, 'success')
  assert.match(res.text, /- 模式：default（来源：global）/)
  assert.match(res.text, /- 沙箱档位：未知/)
  assert.match(res.text, /- 跟随权限：开/)
})
