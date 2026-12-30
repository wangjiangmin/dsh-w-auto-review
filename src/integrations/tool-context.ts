/**
 * src/integrations/tool-context.ts —— 与具体判定无关的工具元信息与会话上下文读取（无状态、纯函数）。
 *
 * 迁移自旧 lib/tool-context.js（v0.9.10 从 index.js 抽出）：审计模块与编排层共用同一口径，
 * 避免两处各写一份「哪些工具是 shell」。
 */

/** AST 层与回收站改写都只处理 shell 类工具。 */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'pwsh',
  'powershell',
  'ops_bash',
  'shell',
  'exec',
  'command',
  'cmd',
  'cmd.exe',
])

/** 子代理会话的 origin 取值。 */
export const SUBAGENT_ORIGIN = 'subagent'

/**
 * 当前会话的工作区根（绝对路径，同步读取，不做文件 I/O）。
 * 规则层用它判断「这次调用有没有越出工作区」；取不到时返回 undefined（表示无法判断，不做越界降级）。
 */
export function workspaceRootOf(ctx: any, session: any): string | undefined {
  try {
    const directory = ctx?.workingDirectory?.get?.(session)
    return typeof directory === 'string' && directory !== '' ? directory : undefined
  } catch {
    return undefined
  }
}

/** 会话 cwd：优先工具参数里的 workdir/cwd，其次会话工作区根。 */
export function cwdOf(exec: any, workspaceRoot: string | undefined): string {
  const bag = exec?.arguments
  if (bag !== null && typeof bag === 'object') {
    for (const key of ['workdir', 'cwd']) {
      const value = bag[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
  }
  return typeof workspaceRoot === 'string' ? workspaceRoot : ''
}

/**
 * 会话是否来自子代理（方案 §5.1：`reviewSubagents:false` 时直通）。
 */
export function isSubagentSession(session: any): boolean {
  return session?.header?.origin === SUBAGENT_ORIGIN
}
