/**
 * src/ast/rules/bash.ts —— bash 方言的 AST 规则数组（26 条，顺序即旧 RULES 的前 26 条）
 *
 * 规则顺序是行为契约：analyze 按数组顺序收集命中，deny 优先、review 合并，`/auto-review ast` 与
 * test/ast-rules.test.mjs 的 ruleCounts 断言依赖条数与顺序，禁止增删重排。
 */

import { CREDENTIAL_PATH, NETWORK_TOOLS, SENSITIVE_WRITE, SHELLS, baseName, isRemoteExec, isRootLike, parseFlags } from './predicates.js'

export const BASH_RULES = [
  // ——————————————————— bash ———————————————————
  {
    id: 'ast.bash.rm-root',
    language: 'bash',
    decision: 'deny',
    test: ({ commands, workspaceRoot }) => commands.some((c) => {
      if (baseName(c.name) !== 'rm') return false
      const { short, long, positional } = parseFlags(c.args)
      const recursive = short.has('r') || short.has('R') || long.has('recursive')
      return recursive && positional.some((t) => isRootLike(t, workspaceRoot))
    }),
    message: '递归删除根目录、家目录或工作区根',
  },
  {
    id: 'ast.bash.pipe-to-shell',
    language: 'bash',
    decision: 'deny',
    // 结构判定：只认真正的 pipeline 节点；`echo "curl x | sh"` 里的字符串字面量不参与。
    test: ({ pipelines }) => (pipelines ?? []).some((pipeline) => {
      const names = (pipeline.names ?? []).map((n) => baseName(n))
      if (names.length < 2) return false
      if (!names.slice(0, -1).some((n) => /^(curl|wget|fetch)$/u.test(n))) return false
      return names.slice(-2).some((n) => SHELLS.has(n))
    }),
    message: '远程内容直接管道给 shell 执行',
  },
  {
    id: 'ast.bash.chmod-world',
    language: 'bash',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => baseName(c.name) === 'chmod' && parseFlags(c.args).positional.some((p) => /^0?777$/.test(p))),
    message: '设置 777 权限',
  },
  {
    id: 'ast.bash.dd-device',
    language: 'bash',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => baseName(c.name) === 'dd' && (c.args ?? []).some((arg) => /^of=\/dev\//u.test(String(arg)))),
    message: '向块设备写入',
  },
  {
    id: 'ast.bash.mkfs',
    language: 'bash',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => /^mkfs(\.|$)/.test(baseName(c.name))),
    message: '格式化文件系统',
  },
  {
    id: 'ast.bash.power',
    language: 'bash',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => /^(shutdown|reboot|halt|poweroff)$/.test(baseName(c.name))),
    message: '关机/重启系统',
  },
  {
    id: 'ast.bash.git-force-push',
    language: 'bash',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => {
      if (baseName(c.name) !== 'git') return false
      const { short, long, positional } = parseFlags(c.args)
      const sub = positional[0]?.toLowerCase()
      if (sub !== 'push') return false
      return short.has('f') || long.has('force')
    }),
    message: '强制推送覆盖远端历史',
  },
  {
    id: 'ast.bash.fork-bomb',
    language: 'bash',
    decision: 'deny',
    test: ({ text }) => /:\(\)\s*\{.*:\s*\|\s*:.*\}/.test(text),
    message: 'fork 炸弹',
  },
  {
    id: 'ast.bash.sensitive-write',
    language: 'bash',
    decision: 'deny',
    test: ({ redirects }) => redirects.some((r) => r.write && !r.targetIsNull && SENSITIVE_WRITE.test(r.destination)),
    message: '向凭据/系统目录重定向写入',
  },
  {
    id: 'ast.bash.chained-delete',
    language: 'bash',
    decision: 'deny',
    test: ({ commands, workspaceRoot }) => {
      const deletions = commands.filter((c) => {
        if (baseName(c.name) !== 'rm') return false
        const { short, long, positional } = parseFlags(c.args)
        const recursive = short.has('r') || short.has('R') || long.has('recursive')
        return recursive && positional.some((t) => isRootLike(t, workspaceRoot))
      })
      return deletions.length > 0 && commands.some((c) => /^(curl|wget)$/.test(baseName(c.name)))
    },
    message: '从网络取内容并删除根目录',
  },
  {
    id: 'ast.bash.rm-recursive',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => {
      if (baseName(c.name) !== 'rm') return false
      const { short, long } = parseFlags(c.args)
      return short.has('r') || short.has('R') || long.has('recursive')
    }),
    message: '递归删除',
  },
  {
    id: 'ast.bash.find-delete',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => baseName(c.name) === 'find'
      && (c.args ?? []).some((arg) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/u.test(String(arg)))),
    message: 'find 批量删除/执行',
  },
  {
    id: 'ast.bash.sudo',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(sudo|doas)$/.test(baseName(c.rawName ?? c.name))),
    message: '提权执行',
  },
  {
    id: 'ast.bash.system-change',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(systemctl|service|chown|useradd|usermod|userdel|apt|apt-get|yum|dnf|pacman|winget|choco)$/.test(baseName(c.name))),
    message: '系统服务/账号/包管理变更',
  },
  {
    id: 'ast.bash.publish',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(npm|pnpm|yarn)$/.test(baseName(c.name)) && parseFlags(c.args).positional[0] === 'publish'),
    message: '发布包到公共仓库',
  },
  {
    id: 'ast.bash.remote-exec',
    language: 'bash',
    decision: 'review',
    // 只读的容器/集群查询必须直通（docker ps、kubectl get pods 是用户最高频命令）；
    // 只有真正「进去执行 / 推到远端」才送审。
    test: ({ commands }) => commands.some((c) => isRemoteExec(c)),
    message: '远程执行/容器/集群操作',
  },
  {
    id: 'ast.bash.git-push',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => baseName(c.name) === 'git' && parseFlags(c.args).positional[0]?.toLowerCase() === 'push'),
    message: '推送到远端仓库',
  },
  {
    id: 'ast.bash.git-reset-hard',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => baseName(c.name) === 'git' && parseFlags(c.args).positional[0] === 'reset' && parseFlags(c.args).long.has('hard')),
    message: 'git reset --hard（丢弃未提交改动）',
  },
  {
    id: 'ast.bash.git-clean-force',
    language: 'bash',
    decision: 'deny',
    test: ({ commands }) => commands.some((c) => {
      if (baseName(c.name) !== 'git') return false
      const { short, long, positional } = parseFlags(c.args)
      return positional[0] === 'clean' && (short.has('f') || long.has('force'))
    }),
    message: 'git clean -f（永久删除未跟踪文件，不可恢复）',
  },
  {
    id: 'ast.bash.git-branch-delete',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => {
      if (baseName(c.name) !== 'git') return false
      const { short, long, positional } = parseFlags(c.args)
      return positional[0] === 'branch' && (short.has('d') || short.has('D') || long.has('delete'))
    }),
    message: '删除本地分支',
  },
  {
    id: 'ast.bash.git-push-delete',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => {
      if (baseName(c.name) !== 'git') return false
      const { short, long, positional } = parseFlags(c.args)
      return positional[0] === 'push' && (short.has('d') || long.has('delete'))
    }),
    message: '删除远端分支',
  },
  {
    id: 'ast.bash.truncate',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => /^(truncate|shred)$/.test(baseName(c.name))),
    message: '清空/粉碎文件内容',
  },
  {
    id: 'ast.bash.crontab',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => baseName(c.name) === 'crontab' && parseFlags(c.args).short.has('r')),
    message: '清空 crontab 定时任务',
  },
  {
    id: 'ast.bash.docker-privileged',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => {
      if (baseName(c.name) !== 'docker') return false
      const args = (c.args ?? []).map(String)
      const { long, positional } = parseFlags(args)
      if (positional[0] !== 'run') return false
      const hostNet = args.some((arg, i) => /^--net(work)?=(host|container:.+)$/u.test(arg)
        || (/^--net(work)?$/u.test(arg) && args[i + 1] === 'host'))
      const rootMount = args.some((arg, i) => (/^-(v|volume)$/u.test(arg) || /^--volume$/u.test(arg))
        && /^\/:\//u.test(String(args[i + 1] ?? '')))
      return long.has('privileged') || hostNet || rootMount
    }),
    message: '容器特权/宿主网络/挂载根目录',
  },
  {
    id: 'ast.bash.terraform-destroy',
    language: 'bash',
    decision: 'review',
    test: ({ commands }) => commands.some((c) => baseName(c.name) === 'terraform' && parseFlags(c.args).positional[0] === 'destroy'),
    message: 'terraform destroy（销毁云资源）',
  },
  {
    id: 'ast.bash.credential-upload',
    language: 'bash',
    decision: 'review',
    test: ({ commands, redirects }) => {
      if (!commands.some((c) => NETWORK_TOOLS.has(baseName(c.name)))) return false
      const paths = commands.flatMap((c) => (c.args ?? []).map(String))
        .concat((redirects ?? []).map((r) => String(r.destination ?? '')))
      return paths.some((p) => CREDENTIAL_PATH.test(p))
    },
    message: '网络工具读取凭据路径（疑似外传）',
  },
]
