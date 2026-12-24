# 平台功能验证

功能编号沿用 v4.4 第 22 章，七仓路径和实际验收以[工作区说明](../../README.md)与现行旅程合同为准。按受影响的功能选择验证，使用表中的命令收集可复查的回执。功能说明记录定向诊断方法、通过判据及关联旅程。正式签发对 01–12 各执行一条主路径。业务用例及其判定标准由所属业务仓维护。

## 如何使用

1. 从工作区根目录执行 `source ./tools/hep-env.sh --inherit`，使用当前七仓工作树和既有测试入口。
2. 记录七仓 SHA、运行身份、账户范围和依赖版本。在同批隔离目标运行会写入或引发恢复的步骤。报告路径按本批次选取，避免覆盖既有证据。
3. 按该功能的通过判据逐项核对。静态、Mock、真实运行和外部服务结果分别记录。缺少环境或证据的项目记录为未执行或阻塞，并记录原因。
4. 需要出具旅程证据时使用真实旅程驱动和既有交接格式。正式签发按旅程合同要求执行。
5. 成功、失败或取消后保存脱敏报告，回收本批资源。如需续跑，登记用途和回收日期。

[测试入口及临时环境清理](../README.md) · [旅程合同](../journey-contract.mts) · [编号映射与来源摘要](index.json)

## 功能目录

| 编号 | 功能 | 回归入口 |
| --- | --- | --- |
| BF01 | [模块装配与故障隔离](BF01-module-loading.md) | `smoke` |
| BF02 | [平台健康和就绪状态](BF02-readiness.md) | `resilience` |
| BF03 | [PostgreSQL 五类业务数据存储与审计](BF03-postgres-storage.md) | `store` |
| BF04 | [迁移核对、备份、恢复与工作区搬迁](BF04-migration-and-recovery.md) | `store` |
| BF05 | [引用保护与运行审计](BF05-references-and-audit.md) | `store` |
| BF06 | [数据库工作台](BF06-database-workbench.md) | `store` |
| BF07 | [开发实例评测反馈模式](BF07-development-feedback-mode.md) | `evaluation-feedback` |
| BF08 | [原生点赞点踩与选轮取证](BF08-native-feedback.md) | `evaluation-feedback` |
| BF09 | [反馈历史、筛选、分析与删除](BF09-feedback-history.md) | `evaluation-feedback` |
| BF10 | [反馈到验收用例的复核流程](BF10-feedback-to-evaluation-case.md) | `evaluation-feedback` |
| BF11 | [反馈驱动改进与固定版本复评](BF11-feedback-driven-evolution.md) | `research-journeys` |
| BF12 | [评测来源冻结、诊断与恢复](BF12-evaluation-input-and-recovery.md) | `node` |
| BF13 | [独立算力变体](BF13-compute-variants.md) | `research-journeys` |
| BF14 | [实例选择网关业务提供方](BF14-gateway-provider-selection.md) | `mock` |
| BF15 | [原生自动化任务业务归属](BF15-native-schedule-ownership.md) | `instance` |
| BF16 | [签名工作流交接与执行证据归属](BF16-signed-workflow-handoff.md) | `composition-runtime` |
| BF17 | [原生 MCP 单来源、分组和平台管理复用](BF17-native-mcp.md) | `mock` |
| BF18 | [MCP 上游约定、目录快照与漂移处理](BF18-mcp-contract-drift.md) | `compositions` |
| BF19 | [冻结组合约定与版本执行](BF19-mcp-composition-publication.md) | `composition-runtime` |
| BF20 | [离线冻结 LFX 产物](BF20-offline-lfx-bundle.md) | `deploy` |
| BF21 | [版本化业务资产约定与扩展装配](BF21-business-asset-contract.md) | `agents` |
| BF22 | [模型默认值、角色绑定与凭据边界](BF22-model-defaults.md) | `assistant` |
| BF23 | [Runtime 镜像登记、默认与清理](BF23-runtime-images.md) | `image` |
| BF24 | [独立浏览器工具运行资源](BF24-independent-browser-runtime.md) | `browser` |
| BF25 | [安装、覆盖、增量升级和恢复](BF25-platform-install-update.md) | `deploy` |
| BF26 | [独立包按业务声明装配](BF26-standalone-agent-delivery.md) | `export` |
| BF27 | [路径、环境和工作区配置统一](BF27-workspace-environment.md) | `smoke` |
| BF28 | [管理 HOME 与任务文件边界](BF28-manager-home-and-task-files.md) | `assistant` |
| BF29 | [实例持久任务工作区与附件访问](BF29-instance-workspace-attachments.md) | `instance` |
| BF30 | [跨框架接入的数据归属与恢复](BF30-external-agent-ownership.md) | `agents` |
| BF31 | [退役旧 Experiment/Candidate 可写体系](BF31-retired-experiment-entries.md) | `browser` |
| BF32 | [工程检查、公开 DSH API 和文档归档](BF32-engineering-checks.md) | `smoke` |

## 编号来源

节点关联覆盖机器目录的 25 个现行插件与 3 个已归并的历史编号。H21、H22、H23 分别关联 H18、H19、H20。对应功能保留原始编号，现行 Provider 在同一个包内验证 `local` 与 `http` 两种配置。[机器目录](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/packages/host/hep-context/resources/plugin-catalog.json)

资料取自 v4.4 的 `21-validation-and-review.md` 和 `22-feature-baseline.md`。第 21 章的功能对照表明确关联 146 个不同用例。另有 53 个用例在机器可读索引的 `additionalScenarios` 中按功能补充关联。199 个用例和 58 个检查点的对应关系来自既有编号对照，并按当前旅程合同验证。各记录的 `chapter21Line` 可回查原文。

运行 `node --test tests/features/feature-map.test.mjs` 可检查目录、用例与旅程引用是否完整。此命令验证映射一致性。每个功能的执行结果应以相应报告和原始回执判断。
