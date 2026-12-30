/**
 * src/webpanel/page/model/constants.ts —— 面板常量与标签表
 *
 * 自旧 lib/webpanel/page.js 机械拆分（t8）；函数体逐字保留，
 * 仅把原模块级共享绑定改为显式 import/export。
 */
/** 列表行高（与 page.css 的 .row 高度一致，虚拟滚动据此计算窗口）。 */
export const ROW_HEIGHT = 44

/** 视口上下额外渲染的行数（overscan）。 */
export const OVERSCAN_ROWS = 10

/** 单页条数（服务端 maxLimit 默认 200，这里用 50）。 */
export const PAGE_SIZE = 30

/** 前端一次会话最多持有的行数（§6.3：最多 20 页 = 1000 行）。 */
export const MAX_ROWS = 1000

/** 一次会话最多的页数。 */
export const MAX_PAGES = Math.ceil(MAX_ROWS / PAGE_SIZE)

/** 列表端点 limit 上限（§5.3.2）。 */
export const MAX_PAGE_LIMIT = 200

/** 面板账本端点 limit 上限（§5.3.4）。 */
export const MAX_LEDGER_LIMIT = 500

/** 5s 轮询（ADR-WP-06）。 */
export const POLL_INTERVAL_MS = 5000

/** 筛选输入去抖（§6.3）。 */
export const FILTER_DEBOUNCE_MS = 300

/** 距列表顶小于该像素才认为「在顶部」，可跟随最新（§6.3）。 */
export const FOLLOW_DISTANCE_PX = 8

/** context 预览字符数上限（§5.4 contextPreviewChars 默认值）。 */
export const CONTEXT_PREVIEW_LIMIT = 4096

/** 403 时的整页提示（v0.8.2 起面板不再走 token 鉴权，403 只可能是宿主/路由拒绝）。 */
export const FORBIDDEN_TEXT = '请求被拒绝，请刷新后重试'

/** 列表空态（§6.2）。 */
export const EMPTY_LIST_TEXT = '无匹配记录，试试清空筛选'

/** 行摘要缺失时的占位文本（与 shortSummary 的单测共用，避免两处字面量漂移）。 */
export const EMPTY_SUMMARY_TEXT = '（无摘要）'

/** 统计卡空态（§6.2）。 */
export const EMPTY_STATS_TEXT = '当日无记录'

/** 达到 1000 行上限（§6.2）。 */
export const MAX_ROWS_TEXT = '已到上限，请用筛选或导出'

/** 详情抽屉空态（§6.2）。 */
export const EMPTY_DETAIL_TEXT = '选择左侧一条记录'

/** 决策徽标文案（§6.4 冻结）。 */
export const DECISION_LABELS: any = { allow: '放行', deny: '拒绝', ask: '询问' }

/** 插件模式文案（与徽标三态一致）。 */
export const MODE_LABELS: any = { off: '关闭', default: '默认', unsupervised: '无人值守' }

/** 来源文案（§6.4 冻结）。 */
export const SOURCE_LABELS: any = {
  rules: '规则',
  ast: 'AST',
  ai: 'AI',
  cache: '缓存',
  trust: '信任规则',
  exhausted: '配额耗尽',
  abort: '中止',
  autonomy: '自主档',
  'review-failure': '审查失败',
  sandbox: '沙箱对齐',
  'tool-call': '工具调用',
}

/** 允许的决策值（§5.3.2）。 */
export const DECISION_VALUES: any = ['allow', 'deny', 'ask']

/** 允许的来源值（§5.3.2）。 */
export const SOURCE_VALUES: any = ['rules', 'ast', 'ai', 'cache', 'trust', 'exhausted', 'abort', 'autonomy', 'review-failure', 'sandbox']

/** 置顶判定：这些决策进置顶组（§5.5）。 */
export const PINNED_DECISIONS: any = ['deny', 'ask']

/** 置顶判定：这些来源进置顶组（§5.5）。 */
export const PINNED_SOURCES: any = ['abort', 'exhausted', 'review-failure']

/** 导出 CSV 的固定列顺序（§5.3.5，冻结）。 */
export const CSV_COLUMNS: any = ['date', 'sid', 'i', 'ts', 'tool', 'scope', 'decision', 'source', 'ms', 'argsSha', 'rule', 'reason', 'args']

export const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/

export const SESSION_RE = /^(?:[A-Za-z0-9._-]{1,80}|_h[0-9a-f]{16})$/

export const TOOL_RE = /^[A-Za-z0-9_.:-]{1,64}$/

// ------------------------------------------------------------ 2) 纯函数层
