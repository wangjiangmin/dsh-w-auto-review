# 放行策略与审查模式

> 什么直接放行、什么送 AI、什么拒绝；两种审查模式与无人监管处置。字段含义见 [configuration.md](configuration.md)，判定流水线见 [../reference/architecture.md](../reference/architecture.md)。

## 1. 放行策略总览

| 场景 | 行为 |
|---|---|
| 只读工具（`read`/`grep`/`glob`/`ops_read_*`/`list`/5 个只读 mnemon 工具等） | **直接放行**，无论工作区内外（敏感路径除外） |
| 只读 shell 命令（`cat`/`ls`/`grep`/`rg`/`find`/`head`/`wc`/`ps`/`pgrep`/`uptime`/`Get-Content`；带 `--version` 的 `node`/`python`/`git`；只读 `docker ps`/`docker compose ps`；`sed -n '<范围>p' <文件>`；仅查询选项的 `ssh -G`） | **直接放行**，无论内外。带 `>` 重定向、`$(…)`、反引号、`find -delete/-exec` 的不算只读。解释器内联代码（`-c`/`-e`/`-Command`）与 executable heredoc 按**代码本身**是否含写特征判定；`bash -c`/`pwsh -Command` 与输入型进程替换 `<(…)` 递归按只读判定；`2>/dev/null;`、`&&`、`\|` 视为无害重定向 |
| 工作区内写入 / 编辑 / 移动 | 默认直接放行（`reviewWorkspaceWrites: true` 改回送审）；删除与执行始终另判 |
| 工作区内的删除命令（`rm`/`del`/`Remove-Item`/`rmdir`…）与永久删除工具（`ops_remove`/`remove`/`ops_move`） | **一律拒绝**（`trash:require-recycle`），提示改用 `wjm_delete`；目标在工作区外改为送 AI 审查；`trash.enabled: false` 恢复旧的直通行为。见 [delete-and-recycle.md](delete-and-recycle.md) |
| 可信解释器跑 `trustedScripts` 里的脚本（无内联代码） | 直接放行（`whitelist:trusted-script`）；路径先归一化，`..` 不能跳出声明路径；命令含 `;`/`\|`/`&&` 拼接时整条不放行 |
| 信任主机（`trustedHosts`）的只读 HTTP 探测 | 直接放行（`whitelist:trusted-host-read`）；`-o`/`-F`/`--upload-file` 等写文件/上传形态仍送审；`trustedHostReadStrict` 默认拒绝带请求体 |
| 对外连通性探测（`ping`/`dig`/`nslookup`/`nc -z`/`curl` 只读 GET/`wget --spider`/`</dev/tcp/h/p`，含 for 循环多端口） | 直接放行（`whitelist:net-probe`），任何主机；写文件、上传、POST、反向 shell、管道到解释器仍送审 |
| 工作区外写入 / 删除 / 改动 | 送 AI 审查；`trustedPaths` 命中的临时目录/回收站/缓存/审计备份目录直接放行；删除越界返回 `review` 交 AI，根目录与家目录本身仍禁止 |
| 越界**只读**（`outsideReadAutoAllow` 默认开） | 命中 `allowedOutsideReadPaths`（默认 `~/.dsh/logs`、`~/.dsh/profiles`、`~/.dsh/storages`、`~/AppData/Local/Temp`）且不含敏感模式 → 放行；否则送审 |
| 常规文件操作（`mkdir`/`cp`/`mv`/`touch`）且路径都在工作区或信任路径内 | 直接放行（`whitelist:scoped-fileop`）；`mv` 覆盖已存在目标送审 |
| 包管理器/系统查询（`pacman -Ss`、`dpkg -l`、`systemctl status`、`journalctl`、`command -v`） | 查询形态放行；`install`/`remove`/`restart` 送审 |
| 工作区内项目依赖安装（仓库内 `npm i`/`pnpm add`、`pip install --target <工作区内>`、`.venv` 内 `pip install -r`、`cargo fetch`；无 sudo、无 `curl\|sh`） | 送 AI 按**位置与提权**判定：装进工作区内放行；全局/系统级/需管理员/装到工作区外拒绝 |
| 个人敏感目录（`sensitiveReadPatterns`：`.ssh` `.aws` `.gnupg` `id_rsa` `id_ed25519` `*.pem` `*.key` `.env` `.dsh/secrets` `credentials` `.npmrc` `.netrc`） | **一律拒绝**（规则层，AI 不可推翻） |
| `~/.ssh/config`、`~/.ssh/known_hosts` 的只读查看 | 直接放行（`whitelist:ssh-config-read`）；**目标必须是路径最后一段**（`config/../id_rsa` 不放行）；私钥、`authorized_keys`、写这两个文件（含 `ssh-keygen -R`）仍拒绝 |
| 用户工具白名单 `trustedTools` | 命中即放行、不送 AI、不耗配额（`whitelist:trusted-tool`）；`*` 结尾前缀匹配；**排在敏感路径之后** |
| 插件自己的三个工具 | `wjm_delete` / `wjm_service` / `wjm_request_dir` 规则层直通（`whitelist:delete-tool`、`dirs:request-tool`），实际权限由工具本身与会话白名单执行 |
| 未知工具 | 送 AI 审查（默认拒绝） |

> **无法静态解析**的 shell 写法（分组、`if`/`for` 控制流、未闭合引号、命令替换等）既不按只读放行也不直接拒绝：统一交 AI 审查（默认模式与无人值守一致，规则层仅以 `ask:parse-uncertain` 标记触发）。AI 输出 `allow`/`deny`/`ask`：明确拒绝按 `aiDenyAction` 落地（默认 `deny` 直接打回），AI 自己拿不准时输出 `ask` 交用户确认；审查失败按 `reviewFailure` 交用户确认。
>
> **分层 unknown 约定（2026-12-29）**：每一层都遵循「判不了就标注未知 + 透传已知信息，交上一层」，不得无据硬选 allow/deny。规则层判不了（`review`/`ask:parse-uncertain` 送审）补 `rules.undetermined` 信号；AST 层不可用或超长补 `ast.unavailable`、语言不支持记 `ast.skipped`；沙箱层只对**确定**的写/删除做拦截，无法静态确认效果的 shell（未知命令头、`eval`/控制流/未解析语法）或远端搬运（`scp`/`sftp`/`rsync`）不猜成写、不拒绝，而是以 `sandbox.effect:'unknown'` + 候选越界路径随 payload 交 AI 继续判断，审计留同形观察记录（无 `wouldReject`）。
>
> **WSL 的两个特例**：WSL 会话工作区根是 UNC（`\\wsl.localhost\<发行版>\home\…`）而命令写 POSIX 路径（`/home/…`），规则层会把 UNC 根映射回 POSIX 根再比较；脚本正文经 UNC 读不到时用 `wsl.exe -d <发行版> -- cat <Linux 路径>` 兜底，两种读法都失败则 `test -f` 判存在性并记入 `unresolvedScripts`。见 [../reference/platform-compatibility.md](../reference/platform-compatibility.md)。

## 2. 工作区边界

- **只读不看边界**（敏感路径除外）；**写/删/移动/执行按边界判定**。
- 非规则命中时 allow 与 deny 都必须写理由；规则命中时审计要能看出命中哪一条。
- **会话级目录白名单**：会话弹层录入的绝对路径目录（`allowedDirsEnabled` 开启，≤32 条）在本会话内视为工作区根，写/删与 `wjm_delete` 按工作区内判定，并由宿主 `sandboxPolicy.registerWritableRoot` 登记为 DSH 沙箱可写根；非法路径 400 拒绝。模型可用 `wjm_request_dir` 申请加入目录——**必须用户在问答卡片明确允许**才写入并启用，拒绝/取消不写入。
- **项目背景** `projectContext` 原样追加进审查系统提示词，用来告诉模型「这个会话在干什么」，减少因缺背景而过度拦截。

## 3. 逐段判定

`;`、换行、`&&`、`||` 拼接的顶层 shell 命令拆成简单段，逐段走同一套规则（用户危险模式仍先按整条匹配）：

| 场景 | 行为 |
|---|---|
| 各段都放行 | 整条放行（`whitelist:segmented-shell`） |
| 任一段被规则拒绝（如 `cat a && cat ~/.ssh/id_rsa`、`echo ok && rm -rf dist`） | 整条拒绝，指出第 N 段、原因与替代写法 |
| 任一段需授权/审查（如 `ssh prod 'rm -rf /x' && echo ok`） | 整条走 `ask`/`review`，理由列出段号 |
| 管道 `\|`、后台 `&`、重定向、`$()`/反引号、heredoc、赋值、控制流、`cd`/环境设置 | 不拆分，整条按原逻辑 |

`toolRules=ai`、命中 `trustedTools` 的工具、`scanMode: 'all-text'` 不参与逐段短路；逐段内部不递归再拆。

## 4. 远端命令感知（`remoteShellAware` 默认开）

`ssh`/`plink`/`mosh`/`scp`/`rsync` 主机名之后是**在远端执行**的内容，本机不读那里的文件、也不受本机回收站约束。规则层按段拆成本地部分 + 远端载荷分别判定：

| 场景 | 行为 |
|---|---|
| `ssh -p 32222 root@10.0.0.5 "ls -la /etc/nginx; systemctl status nginx; docker ps"` | 远端只读诊断 → 放行（`whitelist:ssh-remote-readonly`，支持递归识别远端 `bash -c` 与 `<(…)`） |
| `ssh prod 'rm -rf /home/app/build'` | 远端可恢复动作 → 交 AI 审查（不要求改成本机回收站命令） |
| `ssh prod 'rm -rf /'`、`mkfs.ext4 /dev/sdb`、`reboot`、`DROP DATABASE` | 远端不可恢复 → 默认模式弹授权（`ask:remote-destructive`），无人值守搁置 |
| `ssh prod 'cat ~/.ssh/id_rsa'`、`curl … \| sh`、`crontab`/`schtasks`/`reg add` | 远端读凭据/高风险 → 交 AI 审查（不硬拒） |
| `ssh -i ~/.ssh/id_rsa prod hostname` | 私钥是**本地**参数 → 仍按本机敏感路径拒绝 |
| `ssh -G zhly-rs \| …` | 只查本机配置，主机名之后不当远端载荷 |
| `ssh host "$(…)"`、`eval`、`xargs` | 无法静态确认结构 → 整条按本地判定（保守） |

关闭 `remoteShellAware` 回退「整条命令按本地判定」。

## 5. 审查额度治理

每会话 AI 审查由令牌桶限流（`maxReviewsPerMinute`，默认 10/分钟）；规则层直通的调用不计额度。

| 场景 | 行为 |
|---|---|
| 工具在 `trustedTools` 里 | 直接放行、不送审、不耗额度；敏感路径仍拒绝 |
| 逐工具指定处置（`toolRules`） | `allow`=只跑硬拒绝与授权后放行、`rules`=只走规则层、`ai`=强制送审 |
| 默认模式额度耗尽 | 弹人工确认（`source: exhausted`） |
| 无人值守额度耗尽 | 先最多等 `quotaWaitMs`（默认 65 秒）让令牌回填，等到即继续；等不到打回并说明「已等待 N 秒，约 1 分钟后重试」 |

v0.9.20 起不再有「同一工具累计送审达阈值就提示加入白名单」的弹框（旧键 `whitelistHintAfter` 已从配置移除），也没有对应的自动提示逻辑；要把某个常用工具免审，请在设置面板「工具规则」分组逐项配置 `toolRules`，或把它写进 `trustedTools`。

## 6. 两种审查模式

| 模式 | 触发 | 行为 |
|---|---|---|
| **默认模式** | `mode: default`（默认） | 规则层 + AI 尽量直接放行以**减少人工审核量**；只有 AI 也拿不准的才弹审批，**人仍可审** |
| **无人监管模式** | `mode: unsupervised`，或该会话 `auto on`，或 `modeFollowsSandbox` 由 `danger-full-access` 推导 | 全程不弹审批：`ask` 转成打回/脚本化/搁置，会话自主继续 |

模式优先级：**会话显式覆盖 > 沙箱档位推导（`read-only→off`、`workspace-write→default`、`danger-full-access→unsupervised`）> 全局 `mode`**；审计的 `modeSource` 记录来源（`session`/`sandbox`/`global`）。

### 无人监管的三种处置

| 处置 | 触发 | 提示 |
|---|---|---|
| 打回（optimize） | 工作区内可优化问题 | 改用工作区内路径 / 只读查询 / 白名单工具 |
| 脚本化（scriptify） | 有越界路径，或脚本缺原因标记 | 写 `scripts/` 脚本并在首部注明 `AUTO-REVIEW-REASON: <必要原因>` |
| 搁置（shelve） | 审查失败 / 配额耗尽 / 脚本读不到 / 带原因仍不通过 | 跳过并继续其他工作；审计 `marker` 写 `SHELVED-<日期>-<时刻>-<随机>` 供面板检索 |

`ask:parse-uncertain` 是例外：不再弹人工确认，默认模式与无人值守都强制转 AI 审查（由 AI 判 `allow`/`deny`/`ask`，拿不准时由 AI 输出 `ask` 交人工），不按普通 `ask` 打回或搁置；AI 判 deny 时默认直接打回（`aiDenyAction=ask` 时交用户确认）。自主模式与 goal 续跑的护栏见本页 §6 与 [../reference/config-contract.md](../reference/config-contract.md) §10。

## 7. AST 结构判定（L1）

`shell` 类命令先用 tree-sitter（wasm）做结构化解析，结论以**信号**（`signals[]`：`ast.heredoc`、`ast.write-file`、`ast.rule.*`、`ast.parse-error`、`ast.dynamic`、`ast.skipped`、`ast.unavailable`）连同 `level` 与证据交给审查模型；`ast.unavailable` 表示 AST 层未给出结论（异常/超长等），不据此判断、原文继续交 AI。

| `ast.mode` | 行为 |
|---|---|
| `signal`（默认） | 命中 **deny 级**（`ast.denyOn: 'deny'` 默认）直接打回并给出规则解释 + 命令原文 + 结构事实；未命中则把原文与 `astFacts` 原样交 AI。`denyOn: 'warning'` 会让 review/warn 级也打回 |
| `shadow` | 只写审计与 `astShadow` 反事实，不改判定（排查规则用） |
| `gate` | 在 `signal` 之上再加：只读命令直接放行、跳过模型调用（省 token，等于让规则替 AI 决定只读） |

bash / PowerShell / Python / JS / TS 共 60 条基于语法树结构的规则；cmd/batch、fish、nushell、json、yaml 无 grammar，明确跳过（`ast.skipped`）。AST 任何失败都降级为原判定，不影响审查。`/auto-review ast` 打印语言能力表，`/auto-review aststat [days]` 统计「AST 想放行/想拒绝/灰区」与实际判定的一致性，用来决定该收紧还是放宽 `denyOn`、能否开 `gate`。

## 8. 修改信任面等于修改审查强度

`dangerousPatterns` 是**降噪启发式，不是安全边界**（易被变体、编码、字符串拼接绕过）。真正收口的是：敏感路径黑名单、删除只走回收站、自保护（插件自己的目录）、以及「默认失败即拒/交人」。整体威胁模型与其固有局限见 [../reference/threat-model.md](../reference/threat-model.md)。
