/**
 * src/ast/structure.ts —— 从 tree-sitter 语法树提取结构化事实。
 *
 * 逐行迁移自旧 lib/ast/structure.js。0.6.1 起按语言分派：
 *   - bash / powershell：命令名 / 参数 / 重定向 / heredoc / 动态片段 / 是否写文件
 *   - python：调用（`os.system`、`shutil.rmtree`、`open` …）/ 导入模块 / 写文件
 *   - javascript / typescript：调用（`fs.rmSync`、`child_process.exec` …）/ 模板字符串 / 写文件
 *
 * 只做「事实提取」，不做判定；所有语言统一成同一份 info 形状：
 *   { commands, calls, redirects, heredocs, dynamic, modules, sawWriteFile, hasError, names }
 * 其中 `commands` 对脚本类语言就是「调用点」，规则表按 `name`（含 `fs.` 前缀）匹配即可。
 */

/** 一条命令 / 一个调用点：name 取语法树的 command_name 或函数名，text 是节点原文。 */
export interface AstCommand {
  name: string
  args: string[]
  text: string
  node?: any
}

/** 重定向事实：write 表示算子会落盘，targetIsNull 表示目标是 /dev/null、$null 这类丢弃位。 */
export interface AstRedirect {
  op: string
  destination: string
  write: boolean
  targetIsNull: boolean
}

/** 结构层统一产出的事实集合（规则表与 analyze 的 ctx 都读这份）。 */
export interface AstInfo {
  commands: AstCommand[]
  pipelines: Array<{ names: string[] }>
  calls: AstCommand[]
  redirects: AstRedirect[]
  heredocs: Array<{ text: string }>
  dynamic: string[]
  modules: string[]
  sawWriteFile: boolean
  hasError: boolean
  names: string[]
  /** 仅 python 分支写入：参数里出现凭据路径特征时置真（旧实现即按需挂载，不预置）。 */
  secrets?: boolean
}

const WRITE_OPS = new Set(['>', '>>', '>|', '&>', '&>>', '>&', '>|'])
const NULL_TARGETS = new Set(['/dev/null', 'nul', 'nul:', '$null', '/dev/stdout', '/dev/stderr', '1', '2', '&1', '&2'])
const ARG_TYPES = new Set(['generic_token', 'command_parameter', 'string_literal', 'expandable_string_literal', 'number_literal'])

function isNullTarget(text?: string): boolean {
  if (!text) return false
  const t = text.trim().replace(/^["']|["']$/g, '').toLowerCase()
  return NULL_TARGETS.has(t) || t === '/dev/null' || t === 'nul'
}

function walk(node: any, visit: (node: any) => void): void {
  visit(node)
  for (const child of node.namedChildren ?? []) walk(child, visit)
}

function emptyInfo(): AstInfo {
  return {
    commands: [],
    pipelines: [],
    calls: [],
    redirects: [],
    heredocs: [],
    dynamic: [],
    modules: [],
    sawWriteFile: false,
    hasError: false,
    names: [],
  }
}

/** 表达式节点里真正的字面量参数（array_literal_expression → unary_expression → string_literal）。 */
function collectLiteralArgs(node: any, out: string[]): void {
  for (const child of node.namedChildren ?? []) {
    if (ARG_TYPES.has(child.type) || child.type === 'verbatim_string_characters') {
      out.push(child.text)
      continue
    }
    collectLiteralArgs(child, out)
  }
}

/** 命令参数：bash 用 namedChildren 兜底（没有 command_elements 字段），PowerShell 走字段。 */
function commandArgs(node: any): string[] {
  const elements = node.childForFieldName('command_elements')
  const out: string[] = []
  if (elements) {
    for (const child of elements.namedChildren ?? []) {
      if (child.type === 'command_argument_sep') continue
      if (ARG_TYPES.has(child.type)) {
        out.push(child.text)
        continue
      }
      // PowerShell 会把纯引号参数解析成 array_literal_expression → unary_expression → string_literal
      // 这类表达式节点，它们同样是真实参数；递归取其中字面量，避免「引号一包就看不见」。
      collectLiteralArgs(child, out)
    }
    return out
  }
  const skip = new Set(['command_name', 'variable_assignment', 'file_redirect', 'redirection', 'heredoc_redirect', 'command', 'pipeline', 'list', 'negated_command'])
  for (const child of node.namedChildren ?? []) {
    if (skip.has(child.type)) continue
    if (child.type === 'comment') continue
    out.push(child.text)
  }
  return out
}

function extractShell(root: any, info: AstInfo): void {
  walk(root, (node) => {
    switch (node.type) {
      case 'command': {
        const nameNode = node.childForFieldName('command_name') ?? node.childForFieldName('name')
        info.commands.push({ name: nameNode ? nameNode.text : '', args: commandArgs(node), text: node.text, node })
        break
      }
      case 'pipeline': {
        // 管道必须按节点结构取命令名：字符串字面量里写 `curl x | sh` 只是 echo 的参数，不是管道。
        const names: string[] = []
        walk(node, (child) => {
          if (child.type !== 'command') return
          const nameNode = child.childForFieldName('command_name') ?? child.childForFieldName('name')
          if (nameNode && nameNode.text !== '') names.push(nameNode.text)
        })
        if (names.length > 0) info.pipelines.push({ names })
        break
      }
      case 'file_redirect':
      case 'redirection': {
        const operatorNode = node.childForFieldName('operator')
          ?? node.childForFieldName('file_redirection_operator')
          ?? node.children[0]
        const op = operatorNode?.text ?? '>'
        const destNode = node.childForFieldName('destination')
          ?? node.childForFieldName('redirected_file_name')
          ?? node.children[node.children.length - 1]
        const dest = destNode?.text ?? ''
        const write = WRITE_OPS.has(op) || op.startsWith('>')
        if (write && !isNullTarget(dest)) info.sawWriteFile = true
        info.redirects.push({ op, destination: dest, write, targetIsNull: isNullTarget(dest) })
        break
      }
      case 'heredoc_redirect': {
        info.heredocs.push({ text: node.text })
        info.sawWriteFile = true
        break
      }
      case 'command_substitution':
      case 'process_substitution':
      case 'expansion':
      case 'variable':
        info.dynamic.push(node.text)
        break
      case 'expandable_string_literal':
        if (node.text.includes('$')) info.dynamic.push(node.text)
        break
      default:
        if (node.isMissing) info.dynamic.push(`missing:${node.type}`)
        break
    }
  })
}

/** 取最后一个字符串字面量参数里的关键词集合（写模式等）。 */
function stringArgs(node: any): string[] {
  const args = node.childForFieldName('arguments')
  if (!args) return []
  return (args.namedChildren ?? []).map((child: any) => child.text)
}

const PY_WRITE_MODE = /^(['"])(?:[rb]*[wax][rb]*(?:\+)?|r\+)\1$/
const JS_WRITE_CALL = /(?:^|\.)(writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream)$/

function extractPython(root: any, info: AstInfo): void {
  walk(root, (node) => {
    if (node.type === 'call') {
      const fn = node.childForFieldName('function')
      const name = fn?.text ?? ''
      const args = stringArgs(node)
      const call = { name, args, text: node.text, node }
      info.calls.push(call)
      info.commands.push({ name, args, text: node.text, node })
      if (/^open$/.test(name) && args.some((arg: string) => PY_WRITE_MODE.test(arg.trim()))) info.sawWriteFile = true
      if (args.some((arg: string) => /^(['"])[^'"]*(\.ssh|\.aws|\.env|id_rsa)[^'"]*\1$/.test(arg))) {
        info.secrets = true
      }
      return
    }
    if (node.type === 'import_statement' || node.type === 'import_from_statement') {
      info.modules.push(node.text)
      return
    }
    if (node.type === 'f_string') info.dynamic.push(node.text)
    else if (node.isMissing) info.dynamic.push(`missing:${node.type}`)
  })
}

function extractJs(root: any, info: AstInfo): void {
  walk(root, (node) => {
    if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function')
      const name = fn?.text ?? ''
      const args = stringArgs(node)
      info.calls.push({ name, args, text: node.text, node })
      info.commands.push({ name, args, text: node.text, node })
      if (JS_WRITE_CALL.test(name)) info.sawWriteFile = true
      return
    }
    if (node.type === 'new_expression') {
      const ctor = node.childForFieldName('constructor')
      const name = ctor?.text ?? ''
      const args = stringArgs(node)
      info.calls.push({ name, args, text: node.text, node })
      info.commands.push({ name, args, text: node.text, node })
      return
    }
    if (node.type === 'template_string' && /[^\\]`[^`]*\$\{/.test(node.text)) info.dynamic.push(node.text)
    else if (node.isMissing) info.dynamic.push(`missing:${node.type}`)
  })
}

/**
 * @param tree tree-sitter 语法树
 * @param language bash | powershell | python | javascript | typescript
 */
export function extract(tree: any, language: string = 'bash'): AstInfo {
  const root = tree.rootNode
  const info = emptyInfo()
  info.hasError = root.hasError === true
  if (language === 'python') extractPython(root, info)
  else if (language === 'javascript' || language === 'typescript') extractJs(root, info)
  else extractShell(root, info)
  info.names = info.commands.map((c) => c.name).filter(Boolean)
  return info
}

export function commandNames(info: AstInfo): string[] {
  // 命令名取语法树里的 command_name，不拿整行文本按空白切：
  // 后者会把 `sudo rm -rf /` 记成 sudo，也会把字符串参数里的词当成命令。
  const out: string[] = []
  for (const c of info.commands) {
    const name = String(c.name ?? '').trim()
    if (name !== '') out.push(name)
  }
  return out
}
