---
name: hep-lab-space
description: 初始化或诊断 hep-lab 五仓工作区，核对来源版本、工作区入口和研发 Skill 归属。
---

在工作区根目录使用 `tools/hep-lab workspace`；若从子仓开始，先定位包含该工具与 `.hep/sources.json` 的父工作区。工具源码及配置是操作合同，不依赖当前 cwd。

- 首次准备运行 `init`；已有四仓不会被切换、清理或覆盖。来源版本差异先看回执，需要更新时单独操作对应 Git 仓库。
- 日常先 `diff`，再用 `sync` 更新来源记录。研发 Skill 在控制仓和程序仓各自的 `.agents/skills/` 维护。
- 从旧版升级先预演 `workspace migrate-layout --dry-run`，核对挂载和工作树。保留 `.hep/` 的状态、工具链、运维资料、交付物及证据。可重建工作文件放 `.tmp/`，用 `gc --tmp --dry-run` 预览回收。
- `status` 聚合控制仓与四个子仓的分支、提交和 dirty 状态。`verify --fast` 与 `doctor` 检查上下文和根仓索引边界。处理历史 Skill 副本时，核对登记路径和内容摘要。
- 核对 `.hep/state/manifest.json` 的实际提交、dirty 状态、来源和摘要；重复同步应无变化。该清单及 `.hep/state/hep-lab.yaml` 是本地生成结果。

平台运行检查使用程序仓 `platform/hep platform status` 与 `platform/hep test ...`。工作区同步不执行构建、业务调用、提交推送或全仓安全扫描。只报告实际执行的层次。
