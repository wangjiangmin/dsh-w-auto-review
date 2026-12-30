/**
 * ui/styles.ts — 客户端注入样式（自 `lib/client/client.js` 原样迁移）。
 *
 * 一次性注入 `document.head`（id 固定），由 app.ts 的 `ctx.effect` 负责清理。
 * 全部颜色/圆角/字号取 dsh 主题变量（`--dsw-*`）并带回退值：
 * 不依赖任何其它插件的内部 DOM 或样式。
 */

/** 样式节点 id（与旧实现一致，测试按它断言只挂一次）。 */
export const STYLE_ID = 'wjm-review-badge-style'

/** 完整样式表。 */
export const CSS = `
.wjm-review-badge-wrap { position: relative; display: inline-flex; align-items: center; }
.wjm-review-badge {
  display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 6px); cursor: pointer; font-size: var(--dsw-font-xs-13, 12px);
  border: 1px solid var(--dsw-alias-border-l2, #d8d8d8);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-secondary, #5f5f5f);
  line-height: 1; white-space: nowrap;
}
.wjm-review-badge:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); color: var(--dsw-alias-label-primary, #1a1a1a); }
.wjm-review-badge:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #247bbf); outline-offset: 1px; }
.wjm-review-badge-off { color: var(--dsw-alias-label-tertiary, #8a8a8a); }
/* 图标是原色 PNG：只按状态调不透明度，不再用 color 着色（img 不吃 currentColor）。 */
.wjm-review-badge-icon { border-radius: 2px; }
.wjm-review-badge-off .wjm-review-badge-icon { opacity: .6; }
.wjm-review-badge-unknown { color: var(--dsw-alias-state-warn-label, #a26a00); }
/* —— 会话级设置模态（shell.overlay 席位）——
 * overlay 层本身是 click-through，所以遮罩必须自己 opt-in 指针事件。 */
.wjm-review-scrim {
  position: fixed; inset: 0; z-index: 2147483000;
  display: flex; align-items: center; justify-content: center;
  padding: 16px; background: rgba(0, 0, 0, .32); pointer-events: auto;
}
.wjm-review-popover {
  position: relative; box-sizing: border-box; width: 100%; max-width: 570px;
  max-height: 80vh; overflow: auto; padding: 16px 18px 14px; text-align: left;
  border-radius: var(--dsw-radius-lg, 10px);
  border: 1px solid var(--dsw-alias-border-l1, #e2e2e2);
  background: var(--dsw-alias-bg-layer-2, #fff);
  box-shadow: var(--dsw-elevation-panel, 0 8px 24px rgba(0,0,0,.16));
  color: var(--dsw-alias-label-primary, #1a1a1a);
  font-size: var(--dsw-font-xs-13, 12px);
}
.wjm-review-popover-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.wjm-review-popover-close {
  border: 0; background: transparent; color: inherit; cursor: pointer;
  font-size: 16px; line-height: 1; padding: 2px 6px;
  border-radius: var(--dsw-radius-xs, 4px);
}
.wjm-review-popover-close:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06)); }
.wjm-review-group { padding: 6px 0; border-top: 1px solid var(--dsw-alias-border-l3, #ededed); }
.wjm-review-group-title { color: var(--dsw-alias-label-tertiary, #8a8a8a); margin-bottom: 6px; }
.wjm-review-segmented { display: flex; gap: 4px; }
.wjm-review-segment {
  display: inline-flex; align-items: center; gap: 4px; flex: 1 1 0; justify-content: center;
  padding: 4px 6px; cursor: pointer; font-size: inherit;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid var(--dsw-alias-border-l2, #d8d8d8);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-secondary, #5f5f5f);
}
.wjm-review-segment.is-active { border-color: var(--dsw-alias-state-business-primary, #247bbf); color: var(--dsw-alias-state-business-primary, #247bbf); }
.wjm-review-segment:disabled { opacity: .55; cursor: default; }
.wjm-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 0; }
.wjm-row-label { color: var(--dsw-alias-label-secondary, #5f5f5f); }
.wjm-row select {
  max-width: 132px; padding: 2px 4px; font-size: inherit;
  border-radius: var(--dsw-radius-xs, 4px);
  border: 1px solid var(--dsw-alias-border-l2, #d8d8d8);
  background: var(--dsw-alias-bg-layer-1, #fff); color: inherit;
}
.wjm-review-link { text-decoration: underline; text-underline-offset: 2px; }
.wjm-review-link:hover { color: var(--dsw-alias-label-primary, #e6e6e6); }
.wjm-review-value { color: var(--dsw-alias-label-tertiary, #8a8a8a); font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 11px; overflow-wrap: anywhere; word-break: break-all; user-select: text; }
.wjm-row-block { flex-direction: column; align-items: flex-start; gap: 2px; }
/* 全局设置模态比会话弹层宽：配置项多，窄列会把「默认模式 / 无人值守模式」两张卡挤成一行。 */
.wjm-review-popover-wide { max-width: 760px; max-height: 86vh; }
/* 左侧栏底部入口（sidebar.footer.action）：跟随侧栏的行高与 hover 底色。 */
.wjm-sidebar-action { display: inline-flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-secondary, #5f5f5f); cursor: pointer; font: inherit; text-align: left; }
.wjm-sidebar-action:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); color: var(--dsw-alias-label-primary, #1a1a1a); }
.wjm-sidebar-action:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #247bbf); outline-offset: 1px; }
.wjm-review-actions { display: flex; gap: 8px; margin-top: 8px; }
.wjm-review-primary, .wjm-review-secondary {
  display: inline-flex; align-items: center; justify-content: center; white-space: nowrap;
  height: 30px; padding: 0 12px; font-size: inherit; cursor: pointer; border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid var(--dsw-alias-border-l2, #d8d8d8); background: transparent; color: inherit;
  transition: background .12s ease, border-color .12s ease, color .12s ease;
}
.wjm-review-secondary:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.wjm-review-primary { background: var(--dsw-alias-state-business-primary, #247bbf); border-color: transparent; color: #fff; }
.wjm-review-primary:disabled, .wjm-review-secondary:disabled { opacity: .5; cursor: default; }
.wjm-review-ok { margin-top: 6px; color: var(--dsw-alias-state-success-primary, #2f9e5f); }
.wjm-review-error { margin-top: 6px; color: var(--dsw-alias-state-error-primary, #d33); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.wjm-review-muted { color: var(--dsw-alias-label-tertiary, #8a8a8a); }
.wjm-dir-toggle { display: inline-flex; align-items: center; gap: 6px; margin: 6px 0 2px; cursor: pointer; color: var(--dsw-alias-label-secondary, #5f5f5f); }
.wjm-dir-list { list-style: none; margin: 4px 0 0; padding: 0; display: flex; flex-direction: column; gap: 3px; max-height: 140px; overflow: auto; }
.wjm-dir-item { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; padding: 4px 6px; border-radius: var(--dsw-radius-xs, 4px); background: var(--dsw-alias-bg-layer-1, rgba(0,0,0,.03)); }
.wjm-dir-item .wjm-review-value { flex: 1 1 auto; }
.wjm-dir-remove { flex: 0 0 auto; border: 0; background: transparent; color: var(--dsw-alias-label-tertiary, #8a8a8a); cursor: pointer; font-size: 14px; line-height: 1; padding: 0 4px; border-radius: var(--dsw-radius-xs, 4px); }
.wjm-dir-remove:hover { color: var(--dsw-alias-state-error-primary, #d33); background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06)); }
.wjm-dir-add { display: flex; gap: 6px; margin-top: 6px; }
.wjm-dir-input { flex: 1 1 auto; min-width: 0; height: 30px; padding: 0 8px; font-size: inherit; font-family: inherit; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-border-l2, #d8d8d8); background: var(--dsw-alias-bg-layer-1, #fff); color: inherit; }
.wjm-dir-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary, #247bbf); }
.wjm-review-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--dsw-alias-border-l3, #ededed); }
.wjm-review-foot .wjm-review-secondary { flex: 0 0 auto; }
.wjm-review-foot .wjm-review-muted { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; word-break: break-all; }
/* —— 全局设置面板（插件自己的模态里；v0.9.19 美化）——
 * 两列栅格：左列标签与说明（220px，长说明换行），右列控件右对齐、统一 30px 高度。
 * 每组是独立卡片，标题/组说明单独成块，不再与字段挤在一起。 */
.wjm-panel { display: flex; flex-direction: column; gap: 14px; height: 100%; min-height: 0; padding: 18px 20px 14px; overflow: auto; color: var(--dsw-alias-label-primary, #1a1a1a); font-size: var(--dsw-font-xs-13, 13px); }
.wjm-panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding-bottom: 14px; }
.wjm-panel-title { font-size: var(--dsw-font-md-14, 15px); font-weight: 600; letter-spacing: .01em; }
.wjm-panel-sub { margin-top: 5px; max-width: 64ch; color: var(--dsw-alias-label-tertiary, #8a8a8a); line-height: 1.65; }
.wjm-panel-group { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px 16px; border: 1px solid var(--dsw-alias-border-l2, #e0e0e0); border-radius: var(--dsw-radius-lg, 10px); background: var(--dsw-alias-bg-layer-1, rgba(0, 0, 0, .012)); }
.wjm-panel-group-head { display: flex; flex-direction: column; gap: 6px; }
.wjm-review-group-title { display: flex; align-items: center; gap: 8px; font-size: var(--dsw-font-xs-13, 13px); font-weight: 600; color: var(--dsw-alias-label-primary, #1a1a1a); }
.wjm-review-group-title::before { content: ''; flex: 0 0 auto; width: 3px; height: 13px; border-radius: 2px; background: var(--dsw-alias-state-business-primary, #247bbf); }
.wjm-group-intro { margin: 0; max-width: 70ch; padding-left: 11px; color: var(--dsw-alias-label-tertiary, #8a8a8a); font-size: 11.5px; line-height: 1.7; }
/* 按模式分开配置的策略卡（默认 / 无人值守各一张） */
.wjm-profile-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 10px; margin-top: 2px; }
.wjm-profile-card { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: var(--dsw-radius-lg, 10px); border: 1px solid var(--dsw-alias-border-l2, #d8d8d8); background: var(--dsw-alias-bg-layer-2, #fff); }
.wjm-profile-head { display: flex; flex-direction: column; gap: 3px; padding-bottom: 8px; border-bottom: 1px solid var(--dsw-alias-border-l3, #ededed); }
.wjm-profile-title { font-weight: 600; }
.wjm-profile-head small { color: var(--dsw-alias-label-tertiary, #8a8a8a); font-size: 11px; line-height: 1.55; }
.wjm-panel-row { display: grid; grid-template-columns: minmax(0, 220px) minmax(0, 1fr); align-items: start; column-gap: 18px; padding: 3px 0; }
.wjm-panel-label { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding-top: 6px; }
.wjm-panel-label > span:first-child { font-weight: 500; line-height: 1.45; }
.wjm-panel-label small { color: var(--dsw-alias-label-tertiary, #8a8a8a); font-size: 11px; line-height: 1.65; overflow-wrap: anywhere; }
.wjm-panel-value { display: flex; align-items: center; justify-content: flex-end; min-width: 0; }
.wjm-panel-control { box-sizing: border-box; width: 100%; max-width: 320px; height: 30px; padding: 0 9px; font-size: inherit; font-family: inherit; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-border-l2, #d8d8d8); background: var(--dsw-alias-bg-layer-2, #fff); color: inherit; transition: border-color .12s ease, box-shadow .12s ease; }
.wjm-panel-control:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary, #247bbf); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #247bbf) 18%, transparent); }
.wjm-panel-number { max-width: 140px; }
.wjm-panel-url { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; }
.wjm-panel-url a { color: var(--dsw-alias-state-business-primary, #247bbf); overflow-wrap: anywhere; word-break: break-all; }
.wjm-panel-actions { display: flex; align-items: center; gap: 8px; padding: 14px 0 2px; border-top: 1px solid var(--dsw-alias-border-l3, #ededed); }
.wjm-panel-actions-group { margin-top: 6px; padding: 8px 0 2px; border-top: 1px dashed var(--dsw-alias-border-l3, #ededed); }
.wjm-panel-actions-hint { flex: 1 1 auto; color: var(--dsw-alias-state-warn-label, #a26a00); font-size: 11.5px; }
.wjm-panel-foot { color: var(--dsw-alias-label-tertiary, #8a8a8a); font-size: 11px; overflow-wrap: anywhere; word-break: break-all; }
/* 卡片内行更紧凑：标签自适应、控件贴右 */
.wjm-profile-card .wjm-panel-row { grid-template-columns: minmax(0, 1fr) auto; column-gap: 12px; align-items: center; }
.wjm-profile-card .wjm-panel-label { padding-top: 0; gap: 2px; }
.wjm-profile-card .wjm-panel-control { max-width: 170px; }
/* 只读项：标签在上、值在下，长路径整段换行 */
.wjm-panel-row.wjm-row-block { grid-template-columns: minmax(0, 1fr); }
.wjm-panel-row.wjm-row-block .wjm-panel-value { justify-content: flex-start; margin-top: 2px; }
/* 主面板（main 席位）：占满中栏，内容限宽居中，长清单可滚动。 */
.wjm-main-page { height: 100%; min-height: 0; overflow: auto; }
.wjm-main-page-inner { width: 100%; max-width: 940px; margin: 0 auto; min-height: 100%; }
.wjm-panel-textarea { width: 100%; max-width: none; min-height: 92px; height: auto; padding: 8px 10px; line-height: 1.6; resize: vertical; font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 11.5px; }
/* —— 工具规则区（v0.9.20）—— */
.wjm-tools { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.wjm-tools-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.wjm-tools-search { max-width: 260px; }
.wjm-tools-list { display: flex; flex-direction: column; gap: 2px; max-height: 320px; overflow: auto; border: 1px solid var(--dsw-alias-border-l2, #e3e3e3); border-radius: var(--dsw-radius-sm, 6px); }
.wjm-tools-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 5px 10px; }
.wjm-tools-row:nth-child(odd) { background: var(--dsw-alias-bg-layer-1, #fafafa); }
.wjm-tools-name { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.wjm-tools-name code { font-size: 12px; }
.wjm-tools-name small { color: var(--dsw-alias-text-t3, #8a8a8a); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 520px; }
.wjm-tools-rule { max-width: 130px; }
/* —— 后台服务区（v0.9.28）—— */
.wjm-services { display: flex; flex-direction: column; gap: 10px; margin-top: 8px; }
.wjm-service-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wjm-service-list { display: flex; flex-direction: column; gap: 8px; }
.wjm-service-card { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l2, #e0e0e0); border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-bg-layer-2, #fff); }
.wjm-service-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.wjm-service-input { max-width: none; }
.wjm-service-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.wjm-service-records { display: flex; flex-direction: column; gap: 6px; }
.wjm-service-records .wjm-dir-item { align-items: center; }
@media (max-width: 640px) {
  .wjm-panel-row { grid-template-columns: minmax(0, 1fr); row-gap: 6px; }
  .wjm-panel-label { padding-top: 0; }
  .wjm-panel-value { justify-content: flex-start; }
  .wjm-panel-control { max-width: none; }
  .wjm-service-fields { grid-template-columns: minmax(0, 1fr); }
}
/* —— 插件详情页更新入口（v0.9.14，plugins.detail.*）—— */
.wjm-update-badge { display: inline-flex; align-items: center; gap: 4px; padding: 1px 6px; border-radius: 999px; font-size: 11px; background: var(--dsw-alias-state-business-primary, #247bbf); color: #fff; }
.wjm-update-actions { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wjm-update-section { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-border-l2, #d8d8d8); }
.wjm-update-title { font-weight: 600; }
.wjm-update-rows { display: grid; gap: 4px; margin: 0; }
.wjm-update-row { display: flex; gap: 10px; }
.wjm-update-row dt { min-width: 64px; margin: 0; color: var(--dsw-alias-label-tertiary, #8a8a8a); }
.wjm-update-row dd { margin: 0; font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Consolas, monospace); }
.wjm-update-hint { margin: 0; color: var(--dsw-alias-label-tertiary, #8a8a8a); line-height: 1.5; }
.wjm-update-error { color: var(--dsw-alias-state-error-primary, #d33); }
.wjm-update-note { color: var(--dsw-alias-state-success-primary, #2f9e5f); }
`
