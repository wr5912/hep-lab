# BF32 工程检查、公开 DSH API 和文档归档

第 21 章已关联 AS01、AS02、AS03、AS04、TS03、TS04、NA07、NA09、DL10。本项目补充关联 EN01、EN03、EN04、EN39、EN40。验证涉及工作区和产品入口。

## 从哪里进入

已有完整七仓工作树和环境合同。准备仓库已登记的门禁测试样例。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test smoke --report .hep/evidence/bf32.json
```

## 验证步骤

从工作区执行 `./tools/hep-lab check`，结合门禁样例验证违反约束时出现具体规则和位置。检查规则追踪公开 DSH API、依赖身份与升级预演，已知历史豁免按其理由和期限回查。对验收结论附相应证据层级。

使用 `./tools/hep-lab check --id C-TS-01` 按适用仓核对语言约束。验证新增 Python、无后缀 Python 入口和已退役路径能触发规则。业务暂存校验使用当前 Node，在独立候选索引复验 `C-CON-05` 并核对实际索引的字节。[语言门禁用例](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/scripts/check/language-boundary.test.mts)

## 通过判据

报告有真实的规则 ID、执行阶段和结果。豁免若存在，附对象、理由、期限。格式、目录或单层通过分别只证明检查的覆盖范围。

## 对应旅程检查点

- **01** `artifact-install`、`startup-and-access`。
- **02** `configuration-handoff`、`live-probes`。
- **03** `native-business-session`。
- **04** `candidate-and-evaluation`、`debug-and-recover`。
- **06** `native-feedback`。
- **08** `final-version`。
- **10** `release-identity`、`standalone-offline`。
- **11** `business-and-observation`、`lifecycle-and-sessions`、`offline-component-updates`。
- **12** `full-regression-and-redelivery`、`operations-handoff`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

保留检查报告，清除故意失败的隔离文件和临时变更。
