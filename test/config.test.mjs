/**
 * test/config.test.mjs —— 配置 schema 与默认值（v0.7.2 新增键的防回归）。
 *
 * 只验证 schema 形状与默认值：这里不启动插件、不读磁盘。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Config,
  DEFAULTS,
  DEFAULT_ALLOWED_OUTSIDE_READ_PATHS,
  DEFAULT_SENSITIVE_READ_PATTERNS,
  DEFAULT_MNEMON_READ_TOOLS,
} from '../dist/config/index.js'

test('DEFAULTS 与 Config({}) 完全一致（新增键必须两边同时落）', () => {
  assert.deepEqual(DEFAULTS, Config({}))
})

test('v0.7.2 门禁裁定的默认值', () => {
  const config = Config({})
  // D3：审查失败默认交人工（先重试 1 次），不再静默 deny
  assert.equal(config.reviewFailure, 'ask')
  assert.equal(config.reviewRetries, 1)
  // D3：超时默认 30s（≥30s 是验收线）
  assert.equal(config.reviewer.maxLatencyMs, 30000)
  assert.ok(config.reviewer.maxLatencyMs >= 30000)
  // D4：信任主机只读严格模式默认开
  assert.equal(config.trustedHostReadStrict, true)
  // D2/D5：越界只读自动放行默认开，且默认路径是只读目录
  assert.equal(config.outsideReadAutoAllow, true)
  assert.deepEqual(config.allowedOutsideReadPaths, [...DEFAULT_ALLOWED_OUTSIDE_READ_PATHS])
  assert.ok(config.allowedOutsideReadPaths.length >= 4)
  // 敏感读模式默认 12 项且非空
  assert.equal(config.sensitiveReadPatterns.length, 12)
  assert.deepEqual(config.sensitiveReadPatterns, [...DEFAULT_SENSITIVE_READ_PATTERNS])
  // D7：缓存键默认不含 session，TTL 默认 10 分钟
  assert.equal(config.cacheKeyMode, 'tool-args-ast')
  assert.equal(config.cacheTtlMs, 600000)
  assert.equal(config.cacheLimit, 1024)
  // D6：审计默认记录 usage/bounce
  assert.equal(config.auditUsage, true)
  assert.equal(config.auditBounce, true)
  // D5：AST 只读直通默认开
  assert.equal(config.ast.readonlyAutoAllow, true)
  // E：mnemon 只读白名单 5 项，写入类不在其中
  assert.deepEqual(config.mnemonReadTools, [...DEFAULT_MNEMON_READ_TOOLS])
  assert.equal(config.mnemonReadTools.length, 5)
  for (const writeTool of ['mnemon_document_create', 'mnemon_document_manage', 'mnemon_remember', 'mnemon_forget', 'mnemon_link']) {
    assert.ok(!config.mnemonReadTools.includes(writeTool), `${writeTool} 不得放进只读白名单`)
  }
  assert.equal(config.mnemonResultAutoAllow, false)
  // A/B/C 侧新键（ext 使用）
  assert.equal(config.scriptRefs.executeOnly, true)
  assert.equal(config.scriptRefs.wslFallback, 'auto')
  assert.equal(config.contextIntent, true)
  assert.equal(config.contextIntentMaxChars, 600)
  assert.equal(config.trash.enabled, true)
  assert.equal('scriptPath' in config.trash, false)
  assert.equal('rewrite' in config.trash, false)
  // D1：危险模式默认只扫结构化面
  assert.equal(config.scanMode, 'structured')
  assert.deepEqual(config.scanExtraTextTools, [])
})

test('旧配置显式写 reviewFailure=deny 仍被尊重（不强制改默认）', () => {
  assert.equal(Config({ reviewFailure: 'deny' }).reviewFailure, 'deny')
})

test('sensitiveReadPatterns 置空不被静默接受：schema 允许但由规则层回退默认并 warn', async () => {
  const { effectiveSensitiveReadPatterns } = await import('../dist/rules/index.js')
  const config = Config({ sensitiveReadPatterns: [] })
  assert.deepEqual(config.sensitiveReadPatterns, [])
  const effective = effectiveSensitiveReadPatterns(config)
  assert.deepEqual(effective.patterns, [...DEFAULT_SENSITIVE_READ_PATTERNS])
  assert.equal(effective.fellBack, true)
})

test('allowedOutsideReadPaths / mnemonReadTools 允许用户追加，不覆盖默认', () => {
  const config = Config({
    allowedOutsideReadPaths: ['/data/readonly'],
    mnemonReadTools: ['mnemon_document_search', 'custom_read_tool'],
  })
  assert.deepEqual(config.allowedOutsideReadPaths, ['/data/readonly'])
  assert.deepEqual(config.mnemonReadTools, ['mnemon_document_search', 'custom_read_tool'])
})

test('非法 cacheKeyMode / scanMode 被 schema 拒绝', () => {
  assert.throws(() => Config({ cacheKeyMode: 'whatever' }))
  assert.throws(() => Config({ scanMode: 'partial' }))
})
test('webpanel 默认值：enabled=true / routePrefix=/wjm-review / trust.enabled=false（默认关闭）/ 限额', () => {
  const config = Config({})
  assert.equal(config.webpanel.enabled, true)
  assert.equal(config.webpanel.routePrefix, '/wjm-review')
  assert.equal(config.webpanel.trust.enabled, false)
  assert.equal(config.webpanel.maxLimit, 200)
  assert.equal(config.webpanel.pageSize, 30)
  assert.equal(config.webpanel.exportMaxRows, 5000)
  assert.equal(config.webpanel.summaryDays, 30)
  assert.equal(config.webpanel.contextPreviewChars, 4096)
  assert.equal(config.webpanel.followPollMs, 5000)
  assert.deepEqual(config.webpanel, DEFAULTS.webpanel)
})

test('webpanel 非法配置被 schema 拒绝（不看值就当启用）', () => {
  assert.throws(() => Config({ webpanel: { enabled: 'yes' } }))
  assert.throws(() => Config({ webpanel: { maxLimit: -1 } }))
  assert.throws(() => Config({ webpanel: { maxLimit: 1.5 } }))
  assert.throws(() => Config({ webpanel: { exportMaxRows: 'many' } }))
  assert.throws(() => Config({ webpanel: { summaryDays: 0.5 } }))
  assert.throws(() => Config({ webpanel: { followPollMs: 0 } }))
  assert.throws(() => Config({ webpanel: { trust: { enabled: 1 } } }))
  // 显式开启 trust 允许（但默认必须仍是关闭）
  assert.equal(Config({ webpanel: { trust: { enabled: true } } }).webpanel.trust.enabled, true)
})

test('webpanel 旧配置（含 tokenFile、无 enabled）可解析：不读不写 token 文件、默认键回退', () => {
  const config = Config({ webpanel: { tokenFile: '~/.dsh/wjm-review-panel.token', routePrefix: '/panel' } })
  assert.equal(config.webpanel.enabled, DEFAULTS.webpanel.enabled)
  assert.equal(config.webpanel.enabled, true)
  assert.equal(config.webpanel.routePrefix, '/panel')
  // 兼容键原样保留但不再有语义；默认配置里不再产出 tokenFile
  assert.equal(Object.prototype.hasOwnProperty.call(DEFAULTS.webpanel, 'tokenFile'), false)
  assert.equal(Config({}).webpanel.tokenFile, undefined)
})

test('webpanel.enabled=false 被接受，且不允许非布尔值', () => {
  assert.equal(Config({ webpanel: { enabled: false } }).webpanel.enabled, false)
  assert.equal(Config({ webpanel: { enabled: true } }).webpanel.enabled, true)
  assert.throws(() => Config({ webpanel: { enabled: 'off' } }))
})

test('legacy-config-parses：旧配置（没有 v0.7.2 新键）仍可解析，新键回退默认', () => {
  const config = Config({ reviewer: { model: 'legacy-model' } })
  assert.equal(config.reviewFailure, DEFAULTS.reviewFailure)
  assert.equal(config.reviewRetries, DEFAULTS.reviewRetries)
  assert.equal(config.trustedHostReadStrict, DEFAULTS.trustedHostReadStrict)
  assert.equal(config.scanMode, DEFAULTS.scanMode)
  assert.deepEqual(config.sensitiveReadPatterns, DEFAULTS.sensitiveReadPatterns)
  assert.equal(config.reviewer.model, 'legacy-model')
})

test('sandboxAlignment：默认开启、允许显式关闭、非法值被拒、旧配置回退默认', () => {
  // 2026-12-16 权限对齐：默认把 DSH sandboxMode 纳入判定与审计
  assert.equal(DEFAULTS.sandboxAlignment, true)
  assert.equal(Config({}).sandboxAlignment, true)
  assert.equal(Config({ sandboxAlignment: false }).sandboxAlignment, false, '关闭后行为与引入前一致')
  assert.equal(Config({ sandboxAlignment: true }).sandboxAlignment, true)
  assert.throws(() => Config({ sandboxAlignment: 'off' }), '不允许把字符串当开关')
  // 旧配置（没有该键）必须仍能解析，并回退默认
  assert.equal(Config({ reviewer: { model: 'legacy-model' } }).sandboxAlignment, true)
})

test('reviewerTools / reviewerToolRounds / reviewerReadAllowPaths：默认保守、可显式开启、旧配置可解析', () => {
  // v0.9.0（t4）：审查员只读工具默认关闭，开启后仍受轮次/路径白名单约束
  assert.equal(DEFAULTS.reviewerTools, false)
  assert.equal(DEFAULTS.reviewerToolRounds, 3)
  assert.deepEqual(DEFAULTS.reviewerReadAllowPaths, [])
  assert.equal(Config({}).reviewerTools, false)
  assert.equal(Config({}).reviewerToolRounds, 3)
  assert.deepEqual(Config({}).reviewerReadAllowPaths, [])
  assert.equal(Config({ reviewerTools: true }).reviewerTools, true)
  assert.equal(Config({ reviewerToolRounds: 5 }).reviewerToolRounds, 5)
  assert.deepEqual(Config({ reviewerReadAllowPaths: ['/srv/app'] }).reviewerReadAllowPaths, ['/srv/app'])
  assert.throws(() => Config({ reviewerTools: 'yes' }), '不允许把字符串当开关')
  assert.throws(() => Config({ reviewerToolRounds: 0 }), '轮次至少 1')
  assert.throws(() => Config({ reviewerToolRounds: 11 }), '轮次上限 10')
  // 旧配置（没有这三个键）必须仍能解析，并回退默认（不得因新增键破坏兼容）
  const legacy = Config({ reviewer: { model: 'legacy-model', maxLatencyMs: 20000 }, sandboxAlignment: false })
  assert.equal(legacy.reviewerTools, false)
  assert.equal(legacy.reviewerToolRounds, 3)
  assert.deepEqual(legacy.reviewerReadAllowPaths, [])
})

test('v0.9.2 模式跟随沙箱：默认开，旧配置缺该键仍可解析', () => {
  // 旧配置（v0.9.1 的补丁里没有这个键）也必须能校验通过，并默认开启。
  const legacy = Config({ enabled: true, mode: 'default' })
  assert.equal(legacy.modeFollowsSandbox, true)
  assert.equal(DEFAULTS.modeFollowsSandbox, true)
  assert.equal(Config({ modeFollowsSandbox: false }).modeFollowsSandbox, false)
  assert.throws(() => Config({ modeFollowsSandbox: 'yes' }), undefined, '类型必须仍是 boolean')
})
