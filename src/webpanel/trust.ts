/**
 * lib/webpanel/trust.js —— 面板信任规则的内存视图与匹配（M2）。
 *
 * 设计依据：docs/design/webpanel-plan.md §9.2 + CHG-WP-001（队长冻结裁定）：
 * - 匹配键 = 工具名严格相等 + **64 位完整参数哈希**（`argsShaFull`，来自 `hashArgsFull`）；
 *   16 位 `argsSha` 只用于人读摘要，**禁止**用于白名单匹配。
 * - `webpanel.trust.enabled=false` → 不加载、不匹配（默认关闭）。
 * - 规则层 deny 永不覆盖：本模块只被 `lib/index.js` 在规则层/AST 层放行之后调用。
 * - 命中由调用方写审计 `decision:'allow', source:'trust', ruleId:'panel-trust'`。
 *
 * 本模块不读写文件：规则来自 `store.snapshot()`（注入的 readSnapshot 回调），
 * 用账本指纹缓存，账本一变下次匹配自动重建。
 */

/** 64 位小写 hex（`hashArgsFull` 的输出形态）。 */
const FULL_SHA_RE = /^[0-9a-f]{64}$/u

/**
 * 判断一个值能否用于信任匹配（旧审计行没有 `argsShaFull`，不允许加入信任）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isFullArgsSha(value?: any) {
  return typeof value === 'string' && FULL_SHA_RE.test(value)
}

/**
 * 创建信任规则匹配器。
 *
 * @param {object} options
 * @param {boolean} options.enabled `webpanel.trust.enabled`
 * @param {() => Promise<{trust: Map<string, {tool: string, argsShaFull: string, note?: string, ts?: string}>, fingerprint: string}>} options.readSnapshot
 * @param {any} [options.logger]
 */
export function createTrustRules({ enabled, readSnapshot, logger }: any) {
  let cached: any
  /** @type {string | undefined} */
  let cachedFingerprint: any
  let lastErrorAt = 0

  async function rules() {
    if (enabled !== true) return { trust: new Map(), fingerprint: 'off' }
    let snapshot: any
    try {
      snapshot = await readSnapshot()
    } catch (error) {
      // 账本读失败：按「无规则」处理（fail-closed，不会误放行），限频 warn。
      const stamp = Date.now()
      if (stamp - lastErrorAt > 60000) {
        lastErrorAt = stamp
        logger?.warn?.(`[wjm-review] 读取信任规则失败（按无规则处理）：${error?.message ?? error}`)
      }
      return { trust: new Map(), fingerprint: 'error' }
    }
    if (cached === undefined || cachedFingerprint !== snapshot.fingerprint) {
      cached = snapshot.trust instanceof Map ? snapshot.trust : new Map()
      cachedFingerprint = snapshot.fingerprint
    }
    return { trust: cached, fingerprint: cachedFingerprint }
  }

  /**
   * 精确匹配：tool 相同 + 64 位完整参数哈希相同。
   * @param {string | undefined} tool
   * @param {string | undefined} argsShaFull
   * @returns {Promise<{tool: string, argsShaFull: string, note?: string, ts?: string} | undefined>}
   */
  async function match(tool?: any, argsShaFull?: any) {
    if (enabled !== true) return undefined
    if (typeof tool !== 'string' || tool === '') return undefined
    if (!isFullArgsSha(argsShaFull)) return undefined
    const { trust } = await rules()
    return trust.get(`${tool}\u0000${argsShaFull}`)
  }

  /** 生效规则条数（summary / A6 断言用）。 */
  async function count() {
    if (enabled !== true) return 0
    const { trust } = await rules()
    return trust.size
  }

  /** 丢弃缓存（测试/动作后强制刷新）。 */
  function invalidate() {
    cached = undefined
    cachedFingerprint = undefined
  }

  return { match, count, invalidate, enabled: enabled === true }
}
