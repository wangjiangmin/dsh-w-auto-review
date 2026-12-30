# 验收（verification/）

> 面向验收方与后续维护者：本次重构「怎么证明生效」的原始记录。操作教程去 [../guide/README.md](../guide/README.md)，契约去 [../reference/README.md](../reference/README.md)。

## 本目录放什么

| 文件 | 内容 | 作者 |
|---|---|---|
| `README.md` | 本索引与写入规范 | design |
| `acceptance-v1.0.0.md` | **独立验收报告**：按用户 6 条要求逐项给出「结论 + 证据（执行的命令与输出摘要）+ 未验证项」，并附迁移期实测对账数字（用例名集合、通过/失败/跳过计数、Node 版本、`dist` 构建方式） | design |

写满即成文，**不新增其它文件**：中间探针脚本、临时日志、一次性截图一律不进本目录（分类规范见 [../README.md](../README.md) 与 [../design/architecture-baseline.md](../design/architecture-baseline.md) §6）。旧仓库 `dsh-wjm-auto-review/docs/verification/` 下的 `tmp/`、`scripts/`、`m1/` 与各旧版本报告同样不迁移。测试口径与常态化数字（不属本次验收）在 [../reference/testing.md](../reference/testing.md)。

## 验收报告的硬性口径

1. **每条结论都附可复跑的证据**：命令原文 + 关键输出行；不能只写「已验证」。
2. **未验证项必须单列**：本团队无权安装插件到 profile（协作约束，RISK-004），因此真实安装后的 GUI/徽标/更新链属交付后用户动作，报告里如实标注为「未验证」并给出复现步骤，不写成通过。
3. **不修改被测代码**：验收阶段发现的问题写成 finding 交回对应 owner，不在本目录里顺手改。
4. 文档中文、UTF-8 无 BOM、LF、相对链接。

## 相关页面

- 测试口径与沙箱注意：[../reference/testing.md](../reference/testing.md)
- 风险清单与回滚预案（RISK-001…009 / RB-001）：[../design/architecture-baseline.md](../design/architecture-baseline.md) §8–§9
- 平台兼容矩阵与验证点：[../reference/platform-compatibility.md](../reference/platform-compatibility.md)
