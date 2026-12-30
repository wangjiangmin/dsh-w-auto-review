# dsh-w-auto-review 文档索引

> 本目录按读者意图分五类。写/改文档前先读本规范；文档只描述**当前版本行为**，不写过程叙事。

## 分类规范

| 目录 | 面向 | 收什么 | 不收什么 |
|---|---|---|---|
| [guide/](guide/README.md) | 使用者/维护者日常操作 | 安装、配置、命令、策略、面板、诊断、开发流程 | 内部实现细节、历史方案 |
| [reference/](reference/README.md) | 开发者/排查者 | 架构与判定顺序、模块地图、配置/接口契约、审计格式、威胁模型、平台兼容、测试、迁移 | 教程性内容（去 guide） |
| [design/](design/architecture-baseline.md) | 评审与实施者 | 重构设计基线（ADR/风险/决策）与仍然有效的活设计 | 已完成的验收过程、一次性计划 |
| [changelog/](changelog/README.md) | 所有读者 | 新版说明（v1.0.0）与归档指路 | v0.x 正文（留在旧仓库 git 历史） |
| [verification/](verification/README.md) | 验收方 | 本次重构的独立验收报告与迁移期实测数字 | 中间探针脚本与日志 |

## 硬性规则

1. 文档一律中文、UTF-8 无 BOM、ASCII 小写连字符文件名；相对链接必须可解析。
2. **文档与代码冲突时，先修文档使其与代码一致**；若代码行为本身错了，提 CHG 给队长，不在文档里写「应该」。
3. 过程产物不进本目录：审查报告、评审记录、探针脚本、临时验证输出一律不迁移、不新建（历史在旧仓库 `dsh-wjm-auto-review` 的 git 里）。
4. `wjm` 前缀是旧项目名 `dsh-wjm-auto-review` 的缩写，作为**历史兼容标识**永久保留（工具名 `wjm_*`、路由 `/wjm-review`、`~/.dsh` 数据文件名等）；新文档首次出现处保留此说明。

## 快速入口

- 重构设计基线（目录规范/兼容决策/风险/ADR）：[design/architecture-baseline.md](design/architecture-baseline.md)
- 旧→新文件映射与拆分方案：[reference/module-map.md](reference/module-map.md)
- 使用指南入口：[guide/README.md](guide/README.md)
- 开发/排查参考入口：[reference/README.md](reference/README.md)
