# BF21 版本化业务资产约定与扩展装配

第 21 章已关联 CT02、CT06、AS06、TS01、TS08、DL01。本项目补充关联 EN33、DE01、DE02、DE03、DE04、DE05。插件目录节点为 H02、H05、H12。

## 从哪里进入

准备受 Git 跟踪的测试业务资产、合同版本、评测目录，以及缺少必需资产的正式夹具。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test agents --report .hep/evidence/bf21.json
```

## 验证步骤

检查业务仓资产合同，通过真实装载入口预览并加载合法版本，核查无效版本由同一入口拒绝。分别验证平台缺少业务资产时的通用启动、业务资产仅依赖公开构建产物、兼容发布，以及两种业务 Provider 的装载隔离。必要时使用中立业务夹具。

## 通过判据

业务标识、来源、Harness 资产和评测版本一致。无效资产给出具体校验结果。包内资产可对应来源。

## 对应旅程检查点

- **01** `artifact-install`、`process-recovery`、`startup-and-access`。
- **02** `models-and-mcp`。
- **03** `selection-and-preview`。
- **04** `author-and-readback`、`build-and-reload`、`candidate-and-evaluation`。
- **09** `budget-and-freeze`。
- **10** `hosted-delivery`、`model-and-mcp`、`release-identity`、`standalone-offline`。
- **11** `configuration-isolation`、`offline-component-updates`、`recover-and-offline-image`。
- **12** `controlled-switch-and-rollback`、`full-regression-and-redelivery`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

移除测试资产，保留版本和回读。业务用例判定在所属业务仓执行。
