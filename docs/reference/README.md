# 开发参考（reference/）

> 面向开发者与排查者：契约、结构、格式的权威出处。操作教程去 [../guide/README.md](../guide/README.md)。

## 页面清单

| 页面 | 内容 | 状态 |
|---|---|---|
| [module-map.md](module-map.md) | 领域分层、旧→新逐文件映射、rules/review/webpanel/client 拆分方案、判定顺序、文档/测试映射 | 已按最终 `src/` 回填行数与落点 |
| [architecture.md](architecture.md) | 两个半插件的构成、分层依赖图、判定顺序全链、沙箱对齐、生命周期、数据文件表 | 已对 `src/` 复核 |
| [config-contract.md](config-contract.md) | 配置字段全契约：字段/类型/默认值/消费模块/联动项、会话级覆盖差异、废弃键 | 已对 `src/config/defaults.ts` 逐字段复核 |
| [contract.md](contract.md) | 对外接口契约：Web API 端点与错误码、`/api/plugin/*`、审计行 JSON 字段、三个模型工具的 schema | 已按最终实现复核 |
| [audit-log.md](audit-log.md) | 审计日志格式、定位符规则、滚动与保留 | 旧文迁移（去归档行） |
| [threat-model.md](threat-model.md) | 威胁模型：策略级审查的十条固有局限（非 OS 沙箱）、攻击面表、面板只读边界、明确不做 | 重写 |
| [platform-compatibility.md](platform-compatibility.md) | Windows/Linux/WSL2 兼容矩阵 C1–C14 展开与验证点 | 已回填本机验证记录 |
| [testing.md](testing.md) | 测试约定：import dist、`--experimental-test-isolation=none`、结构测试口径、62 个测试文件分组 | 已回填实测规模数字 |
| [migration-v1.md](migration-v1.md) | 0.9.x→1.0.0 迁移手册与回滚（RB-001） | 已就位 |
| [review-flow.md](review-flow.md) | 审查流程图（旧 `审查流程图-v2.md` 更名迁移） | 已就位 |
| [diagrams/permission-architecture.drawio.svg](diagrams/permission-architecture.drawio.svg) | 权限架构图（旧中文名文件更名迁移） | 已就位 |

## 基线文档（design/，同批冻结）

- [../design/architecture-baseline.md](../design/architecture-baseline.md)：目录规范、构建链路、代码规范、兼容决策、兼容矩阵、风险清单、ADR、下游任务硬约束。
