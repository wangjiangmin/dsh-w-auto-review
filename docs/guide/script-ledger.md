# 脚本档案

> 按内容哈希复用脚本的审阅结论；长脚本的执行前只读分析。字段全表见 [../reference/audit-log.md](../reference/audit-log.md)。

## 脚本档案（v0.3.0）

同一个脚本反复执行时，没有必要每次都把全文重新送审。插件为每个**审过的**脚本建一条档案，键是 `sha256(文件全文)`：

- 首次执行 `bash deploy.sh`：正常送审脚本全文，审过且放行 → 入档；
- 再次执行：哈希命中 → 只把「已审阅且未变更」的结论交给审查（不再附 16KB 正文）；若命令只是执行该脚本（`bash x.sh`、`node x.mjs`、`sh x.sh`，无管道/串联/命令替换），**直接放行，不再调用模型**（`scriptLedger.bypassReview`）；
- 脚本被改动：哈希变化 → 档案自然失效 → 重新送审全文；
- 你也可以人工签发：`/auto-review approve deploy/ydy/deploy.sh`（来源记为「用户签发」，AI 记录不会覆盖它）。

相关命令：`/auto-review approve <path> [--note "用途说明"]`、`/auto-review ledger [n]`、`/auto-review revoke <path|sha256>`。

**档案记录什么**：脚本路径、全文哈希、AI 判定、说明（reason 首段概要）、命中次数与时间。档案命中只校验哈希一致（脚本内容没变）即复用结论；**不再记录/比对「当时会话目标」**——历史上这条比对造成了「overlap=0 就转人工」的误报（例如只读的 asar_dump.py 每次都被挡），已按用户要求移除。

安全边界：档案文件本身可被同权限攻击者篡改；档案只在 `decision=allow` 时生成；审查到执行之间存在极短的空窗（脚本在哈希后被替换），与所有「先审后执行」方案同一限制。

## 审计行里的脚本字段（v0.9.8）

审计行区分两个列表，别把它们当成同一件事：

- `scripts`：审查模型**实际读过**的脚本（带内容、参与了判定）——用于解释「为什么这么判」。
- `scriptRefs`：模型**识别到**的脚本/路径候选，元素 `{ raw, absolute, kind }`，`kind` 为 `file`/`missing`/`glob`/`dir`/`inline`，去重后最多 20 条——用于回答「它到底盯的是哪个文件，路径是否读对了」。

规则层直通的调用（没调模型）不会伪造 `scriptRefs`。面板详情把这些路径列在「脚本核验」分区（无核验记录时回退「识别到的脚本/路径」）；复制 `<date>/<sid>#<i>` 定位符可回到审计行核对。

## 脚本核验结论（v0.9.43）

除 `scriptRefs` 外，审计行还记录审查对脚本的核验结论，面板详情 D3「脚本核验」逐条展示：

- `scripts`：正文随送审的脚本，元素 `{ path, sha256, size, hasReasonTag }`——审查模型实际读到过正文（自动附送，无需审查员调用工具），`hasReasonTag` 表示正文是否含原因标记。
- `trustedScripts`：内容哈希未变、直接复用脚本档案结论的脚本；`unresolvedScripts`：识别到但正文读不到（附原因）的脚本。
- `reviewerReads` / `reviewerToolRounds` / `reviewerToolLimitHit`：审查员通过只读工具读了哪些文件、用了几轮、是否触顶；`probe`：只读探测轮次与信号。
- 沙箱把放行降级为拒绝时，`sandbox.original` 记录 `{ decision, source, reason }`（原判定与理由，含规则层预判放行）；面板显示「原结论（来源） → 沙箱拒绝」。旧日志缺该字段时按覆写规则推断并标注。
- 规则层直判（未调模型）或审查失败的调用没有脚本核验结论，面板明确写「未经过 AI 审查（规则层直判），无脚本核验结论」或「审查失败，未产生脚本核验结论」。

## 长脚本只读分析（v0.9.44）

执行脚本审查前，`src/review/script-analysis.ts` 对 `referencedScripts` 中大小达到 `scriptAnalysis.minBytes`
（默认 10240 字节）且带 `sha256` 的脚本（单次最多 `maxScripts` 个）先做一次只读分析：

- **命中分析档案**：同一内容哈希已有未过期报告时直接复用（`reused: true`），不重复启动子会话，并刷新过期时间；
- **未命中/已过期**：用 `ctx.get('subagents').startActivation` 启动只读子会话（默认 `provider: 'spawn'`、
  `agentPreset: 'reviewer-readonly'`），把脚本正文（最多 `maxBytes`）放进 `<script-data>` 边界，
  只分析用途/机制/摘要/风险，不执行不改写；回包写入脚本记录表的 `analysis` 字段（`decision: 'analysis'`，
  不参与 `lookup()` 的信任放行），TTL 由 `scriptAnalysis.ttlHours` 控制（默认 720 小时 = 30 天 / 1 个月）；
- **作为审查前置条件**：报告、失败项与超时放宽预算（`baseMs + ceil(KB)×perKbMs`，封顶 `maxMs`）进入送审上下文
  与判定结果，触发分析时审查超时相应放宽；分析失败不阻断审查，记入 `scriptAnalysisFailures`（提示词要求不得当作已核验）；
- **审计与面板**：`scriptAnalysis*` 字段写入审计行，详情抽屉 D3「脚本核验」增加「长脚本只读分析」区块，
  旧日志从送审上下文兜底。
