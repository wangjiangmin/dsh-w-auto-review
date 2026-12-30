# 平台兼容矩阵（Windows / Linux / WSL2）

> 每条都是**已实测**的行为或明确的处理函数；新增平台相关代码时必须落到这张表的某一行。相关代码：`src/shared/paths.ts`、`src/trash/index.ts`、`src/recycle/*.ts`、`src/review/wsl.ts`、`src/review/script-analysis.ts`、`src/commands/index.ts`（MSYS/UNC 脚本路径解析）。

## 1. 支持矩阵

| 场景 | 支持 | 说明 |
|---|---|---|
| DSH 跑在 **Windows 原生**，工作区在本地盘 | ✅ 主用例 | 删除走 Shell API `SHFileOperationW` + `FOF_ALLOWUNDO` |
| DSH 跑在 **Linux**，工作区在本地盘 | ✅ | 删除走 `trash-put` 或 FreeDesktop 规范实现 |
| DSH 跑在 **Windows**，工作区在 **WSL2 内的目录**（会话 cwd 是 UNC） | ✅ | 命令里写 POSIX 路径、工作区根是 UNC，两者互转后比较 |
| DSH 跑在 **WSL2 内的 Linux**，工作区在 Linux 盘 | ✅ | 与原生 Linux 同一口径；测试需带 `--experimental-test-isolation=none` |
| macOS | 部分 | 回收站移入 `~/.Trash`；未做完整验证，不作为交付目标平台 |
| 网络盘 / SMB 共享上的工作区 | ⚠️ | 回收站语义不可靠，删除一律拒绝；只读与写按普通路径判定 |

## 2. 逐条兼容点与验证方式

| # | 兼容点 | 处理 | 验证点 |
|---|---|---|---|
| C1 | **路径分隔符与解析口径** | 一律用 `path.win32` / `path.posix` 按 `process.platform` 选择，**不做字符串前缀比较**；`trustedPaths`/`allowedOutsideReadPaths` 里 POSIX 与 Windows 两种口径都试 | `path-inside` 相关用例（POSIX 与 win32 两套入参） |
| C2 | **WSL UNC：`\\wsl.localhost\<发行版>\...` 与旧的 `\\wsl$\<发行版>\...`** | `wslUncPathOf()` / `parseWslUncPath()` 双向转换；比较前把 UNC 根映射回 POSIX 根 | `wsl-unc` 用例覆盖两种前缀与「相对路径 + `cd` + 分号伴随动作」 |
| C3 | **MSYS / Git Bash 风格路径**（`cd /c/foo`、`/d/repo`） | 盘符形式在判定前转成 `C:\foo`；仅对看起来像盘符的单字母前缀生效，避免误伤 `/tmp` | `msys-path` 用例 |
| C4 | **回收站三平台** | Windows 内联 PowerShell 调 Shell API（**不落盘 `.ps1`**）；Linux `trash-put` 优先、否则 FreeDesktop 规范；`doctor` 的 `trash` 项检查本机至少一条通道可用 | `/auto-review doctor` 的 `trash` 项；回收站用例断言「失败不回退永久删除」 |
| C5 | **shell 方言**（bash / PowerShell 为主的多种） | 逐段判定按方言分别拆段与识别；PowerShell 的 `Remove-Item`、`del` 别名与 bash 的 `rm` 同口径识别为删除；**不做跨方言的语义等价推断** | 规则用例分别给 bash 与 PowerShell 入参 |
| C6 | **CRLF / LF** | 仓库 `.gitattributes` 强制 `* text=auto eol=lf`（`*.png`/`*.wasm` binary）；`write` 工具在 Windows 落盘可能是 CRLF，脚本与测试断言不依赖换行符；审计与账本一律 `\n` | 文档与源码校验脚本（无 BOM、无 CRLF） |
| C7 | **大小写敏感性** | `pathInside()` 按平台决定比较口径（Windows 不敏感 → 归一化转小写；POSIX 敏感）；「是不是工作区根」用词法归一后比较（去尾分隔符、Windows 小写） | `delete-tool` 的根目录拒绝用例 |
| C8 | **依赖安装（Windows 无符号链接权限）** | `pnpm-workspace.yaml` 固定 `nodeLinker: hoisted`，规避 `ERR_PNPM_EPERM`；**不要**改回 isolated 布局 | 全新 checkout 在 Windows 上 `pnpm install` 成功 |
| C9 | **测试在 DSH 沙箱内** | 唯一入口 `pnpm test` → `node scripts/run-tests.mjs`：它硬编码 `--experimental-test-isolation=none`（默认 isolated 模式要 spawn 子进程，Windows 沙箱禁止命名管道会 EPERM），并用 `readdirSync` 枚举测试文件而非 shell glob（Node 24 下带引号的 glob 不展开 → 0 用例仍 exit 0 的假绿），枚举为空即失败 | CI 与本地同口径（见 [testing.md](testing.md) §2） |
| C10 | **会话日志读取（面板「显示工具调用」）** | 读 `session.v4.jsonl`，`.zstd` 压缩时走宿主解压路径；读不到就只展示审计记录，不报错 | 面板用例对缺日志时的降级断言 |
| C11 | **家目录与环境变量展开** | 统一 `os.homedir()` + `expandHome()`，不读 `$HOME`（Windows 下是 `USERPROFILE`）；`%TEMP%`/`%LOCALAPPDATA%\Temp`/`/tmp`/`/var/tmp`/`/dev/null` 都在默认 `trustedPaths` | `expandHome` 用例 |
| C12 | **WSL 脚本正文读取** | 工作区在 WSL（UNC）而宿主是 Windows 时，`fs` 直读可能因 9P 失败 → `wsl.exe -d <发行版> -- cat <Linux 路径>` 兜底；两种读法都失败用 `wsl.exe … test -f` 判存在性，存在则记 `unresolvedScripts`（`unreadable`）按失败策略兜底，**不静默当空脚本** | `scriptRefs.wslFallback: auto` 相关用例 |
| C13 | **进程与信号** | 停止服务按 `uid` 记录的 pid 关闭，不 `taskkill /T` 乱杀；插件重启后按 pid 存活刷新状态；POSIX 下不等价假设 `SIGTERM` 一定生效（有 `stopCommand` 优先用它） | 服务用例只断言状态机，不依赖真实进程 |
| C14 | **面板地址** | `url` 由宿主从请求 `Host` 头派生（含端口与前缀），不是浏览器 `location` → 反向代理/端口转发下也是用户实际地址 | `host-api` 的 origin 派生用例 |

## 3. Windows 侧的三个已知安装/运维坑

1. **`ERR_PNPM_EPERM`（symlink）**：见 C8。旧 checkout 里若还留着 `@deepseek-ai/dsh-*` 的 peer 依赖，先删 `node_modules` 再装。
2. **Junction 挡住原子替换**：`~/.dsh/local-plugins/<包名>` 若是指向源码目录的 junction/符号链接，安装脚本的「临时文件 + `rename`」会失败 → 先 `Move-Item` 挪走那个链接。
3. **控制台是 GBK**：任何诊断脚本的输出标签一律用 ASCII；写 JSON/文本一律走工具或 Node（`Set-Content -Encoding UTF8` 会写 BOM）。这是**开发机**的坑，不影响插件运行时。

## 4. 不做的事

- 不做 Windows 服务/计划任务、不做开机自启。
- 不假设 `/bin/sh` 存在（Windows 上 shell 类命令由宿主交给具体 shell，插件只解析文本）。
- 不在回收站失败时猜一个「近似安全」的替代动作——直接拒绝并给替代写法。
