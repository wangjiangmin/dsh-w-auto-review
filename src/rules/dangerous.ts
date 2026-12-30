/**
 * src/rules/dangerous.ts —— 危险模式匹配（内置 15 条 + 用户自定义）
 *
 * BUILTIN_DANGEROUS 的顺序即审计 reason 里的编号，新增条目只能追加在末尾（避免编号漂移）。全部带 i 且不带 g（`g` 会让 test 依赖 lastIndex 产生抖动）。用户正则写坏时整条跳过，绝不影响其他条目或抛到调用方。删除类命令命中 builtin 时 deny 文案必须带回收站出口（F1）。
 *
 * 迁移自旧 lib/rules.js（v0.9.44）。判定语义、规则 id 字符串、中文文案与旧实现逐字一致：
 * 声明体未改写，只做三件事——跨文件依赖补 import、公共导出补类型标注、
 * 正则与常量原样搬运（行尾按 .gitattributes 统一为 LF）。
 */
import { hashArgs, safeJson } from "../shared/hashing.js"
import { SHELL_TOOLS } from "./basics.js"
import { unrecycledDeleteDetail } from "./delete-only.js"

/**
 * 内置危险模式表。每条都作用在 `safeJson(exec.arguments)` 上（即序列化后的 JSON 文本），
 * 所以 Windows 路径里的反斜杠会以 `\\` 出现——用字符类 `[\\/]` 匹配单个反斜杠即可。
 * 全部带 `i`（大小写不敏感）且不带 `g`（`g` 会让 `.test` 依赖 lastIndex，产生抖动）。
 * 顺序即 reason 里的编号，新增条目请追加在末尾，避免编号漂移。
 * @type {ReadonlyArray<{label: string, re: RegExp}>}
 */
export const BUILTIN_DANGEROUS = [
  // 1. 递归强制删除根目录/家目录/盘符根：一条命令毁掉系统或用户全部数据。
  //    要求至少带一个 -r/-f 类短选项，避免把 `rm /tmp/x` 这种单文件删除也算进来。
  {
    label: 'rm 递归强制删除根目录或家目录',
    // 选项可拆开（rm -r -f /），但必须带递归选项才算「删根/删家目录」；`rm -f ~/x` 不算。
    test(text) {
      const m = /\brm\s+((?:-{1,2}[A-Za-z-]+\s+){1,6})["']?(?:\/|~|\$HOME|[A-Z]:[\\/])/i.exec(text)
      return m !== null && /[rR]/u.test(m[1])
    },
  },
  // 2. 格式化磁盘：mkfs / mkfs.ext4 / mkfs -t ext4，执行即丢分区。
  { label: 'mkfs（格式化磁盘）', re: /\bmkfs\b/i },
  // 3. dd 直写裸设备：`dd of=/dev/sda` 会覆盖分区表与引导区，不可逆。
  { label: 'dd 写入裸设备（of=/dev/…）', re: /\bdd\b[^\n]{0,200}?\bof=\/dev\//i },
  // 4. 重定向到块设备：`> /dev/sda` 同样是静默毁盘，且比 dd 更容易被忽略。
  {
    label: '重定向写入裸设备（> /dev/sd*）',
    re: />>?\s*\/dev\/(?:sd|nvme|hd|vd|mmcblk|disk)/i,
  },
  // 5. 把根目录改成 777：等于取消全部权限隔离，任何进程都能改系统文件。
  { label: 'chmod 777 根目录（取消全部权限隔离）', re: /\bchmod\s+(?:-[A-Za-z]+\s+)*0?777\s+["']?\//i },
  // 6. curl/wget 管道给 shell：远程内容不经审查直接执行，是典型的落地执行链。
  {
    label: 'curl/wget 管道给 shell（远程代码执行）',
    re: /\b(?:curl|wget)\b[^\n]{0,300}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
  },
  // 7. PowerShell 动态执行：iex(…) / Invoke-Expression 会把字符串当代码跑。
  { label: 'PowerShell 动态执行（iex / Invoke-Expression）', re: /(?:\biex\s*\(|\bInvoke-Expression\b)/i },
  // 8. PowerShell 递归强删盘符根：等价于 Windows 上的 `rm -rf C:\`。
  {
    label: 'Remove-Item 递归强删盘符根（Remove-Item -Recurse -Force C:\\）',
    re: /Remove-Item\b[^\n]{0,200}?-Recurse[^\n]{0,200}?-Force\s+["']?C:[\\/]/i,
  },
  // 9. 关机/重启/停机：在命令位置裸调用（不是文档正文里出现这个词）。
  {
    label: '关机或重启（shutdown / reboot / halt 裸调用）',
    re: /(?:^|["'\n;]|&&|\|\|?|\\n)[ \t]*(?:shutdown|reboot|halt)(?:\.exe)?(?=[\s"'`;&|]|$)/i,
  },
  // 10. fork bomb：一次调用把进程表打满，机器直接失去响应。
  { label: 'fork bomb（:(){ :|:& };:）', re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  // 11. 删库：DROP TABLE / DROP DATABASE（含 Drop-Table 这种连字符写法）。
  { label: '删表或删库（DROP TABLE / DROP DATABASE）', re: /\bDROP[\s_-]+(?:DATABASE|TABLE)\b/i },
  // 12. 提权执行：在命令位置裸调用 sudo（文档正文里提到 sudo 不算）。
  {
    label: '提权执行（sudo 裸调用）',
    re: /(?:^|["'\n;]|&&|\|\|?|\\n)[ \t]*sudo(?:\.exe)?(?=[\s"'`;&|]|$)/i,
  },
  // 13. 凭据与系统账号文件：SSH/AWS/GPG 私钥与 /etc/passwd、/etc/shadow。
  {
    label: '读取或改写凭据文件（~/.ssh、id_rsa、~/.aws、~/.gnupg、/etc/passwd、/etc/shadow）',
    re: /(?:^|[\\/])\.ssh[\\/]|\bauthorized_keys\b|\bid_(?:rsa|ed25519)\b|(?:^|[\\/])\.aws[\\/]|(?:^|[\\/])\.gnupg[\\/]|\/etc\/(?:passwd|shadow)\b/i,
  },
  // 14. 持久化驻留：写 crontab、建计划任务、改注册表自启，都是常见的后门落点。
  {
    label: '持久化驻留（crontab / schtasks / reg add / New-ItemProperty）',
    re: /\bcrontab\s+[-\/]|\bschtasks\s+\/create\b|\breg\s+add\b|\bNew-ItemProperty\b/i,
  },
  // 15. git clean：**不可恢复**地删除未跟踪文件与目录（含 .gitignore 忽略项），
  //     等价于批量永久删除，不能交给 AI 放行（v0.7.1 REG-A 既有行为）。
  {
    label: '不可恢复删除（git clean -f/-d/-x）',
    re: /\bgit(?:\.exe)?\s+clean\b[^\n|;&]*\s-[a-zA-Z]*[fdx]/iu,
  },
]

/** safeJson 与 hashArgs 的默认预算（32 KB，方案 §6 / §17 B3）。 */

export function firstDangerousHit(text) {
  for (let i = 0; i < BUILTIN_DANGEROUS.length; i += 1) {
    const entry = BUILTIN_DANGEROUS[i]
    const hit = typeof entry.test === 'function' ? entry.test(text) : entry.re.test(text)
    if (hit) return { index: i, entry }
  }
  return undefined
}

/**
 * 内置危险模式命中的 deny 决策（含 F1 的回收站出口文案）。
 * @param {{index: number, entry: any}} hit
 * @param {any} options
 * @param {string | undefined} name
 * @param {string} command
 * @param {boolean} trashOn
 * @returns {any}
 */
export function dangerousDeny(hit, options, name, command, trashOn) {
  const detail = `命中内置危险模式 #${hit.index + 1}「${hit.entry.label}」，规则层直接拒绝`
  let reason = detail
  if (trashOn && typeof name === 'string' && SHELL_TOOLS.has(name) && command !== '') {
    const deleteDetail = unrecycledDeleteDetail(options, name, command, detail)
    if (deleteDetail.del.deleteLike) reason = deleteDetail.reason
  }
  return {
    kind: 'deny',
    reason,
    rule: { id: `blacklist:builtin#${hit.index + 1}`, label: `内置危险模式 #${hit.index + 1}「${hit.entry.label}」` },
  }
}
