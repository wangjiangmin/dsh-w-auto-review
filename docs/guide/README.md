# 使用指南（guide/）

> 面向使用者与日常维护者：从这里学「怎么用」。实现原理与契约见 [../reference/README.md](../reference/README.md)。
> 页面按「先跑起来 → 再调参 → 再排查」的顺序排列；每页只讲一件事，交叉处用链接而不是复述。

## 页面清单

| 页面 | 内容 |
|---|---|
| [quickstart.md](quickstart.md) | 三分钟跑起来：装好插件后要看的第一屏、`/auto-review status`、面板入口、第一次被拦下来时怎么办 |
| [install.md](install.md) | 安装（install.mjs dry-run/--apply、pnpm link 流程、nodeLinker 说明）、**装新卸旧**步骤与回滚 |
| [configuration.md](configuration.md) | 全部配置字段：作用、默认值、取值建议；与 `src/config` 默认值逐字段一致 |
| [policies.md](policies.md) | 三态模式（default / unsupervised / 关闭）、自治 autonomy、审批策略联动（`never` 时 ask→deny）、逐段判定与「解析不确定」分流 |
| [commands.md](commands.md) | `/auto-review` 子命令：status / auto / doctor / model / approve / ledger / revoke / panel / ast / aststat / log / help（`on`/`off` 已废弃，只答去向） |
| [client.md](client.md) | 会话头部徽标三态 + 会话级设置面板：热键、沙箱档位跟随、目录/服务白名单、只读项标注 |
| [panel.md](panel.md) | 人工审查面板：路由 `/wjm-review`、定位符 `<日期>/<会话>#<序号>` 工作流、M1–M7 / D1–D8 / C1–C6 模块用法、工具调用展示、只读边界 |
| [delete-and-recycle.md](delete-and-recycle.md) | `wjm_delete` 与回收站：为什么删除要走工具、七类处置、`/auto-review revoke` 撤销、体积与条目上限 |
| [service-management.md](service-management.md) | `wjm_service`：服务定义文件、四个动作、会话白名单、与 `wjm_request_dir` 的分工 |
| [script-ledger.md](script-ledger.md) | 脚本记录表：内容哈希→结论复用、长脚本只读分析报告、`/auto-review ledger` |
| [troubleshooting.md](troubleshooting.md) | doctor 九项检查、常见故障（WSL2 脚本不可读、回收站失败、配额等待、面板 503）、日志位置 |
| [dev-hot-reload.md](dev-hot-reload.md) | 开发流程：改 `src` → `pnpm build` → DSH HMR 热换 `dist/**`；`pnpm dev` watch 与热重载的四个实测坑 |

> `wjm` 前缀说明：`wjm_*` 工具名、`/wjm-review` 路由、`~/.dsh/auto-review-wjm*.json` 等数据文件是旧项目名 `dsh-wjm-auto-review` 的**历史兼容标识**，v1.0.0 有意保留，不改名。理由见 [../reference/migration-v1.md](../reference/migration-v1.md) §2。
