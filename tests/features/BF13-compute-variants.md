# BF13 独立算力变体

第 21 章已关联 CV01、CV02、CV03、CV04、CV05、CV06、CV07、CV08、CV09、CV10、CV11、CV12、CV13、CV14、CV15、CV16、TS07。本项目补充关联 EN25、EN29、EN30。插件目录节点为 H05、H06、H07、H08、H09、H16。

## 从哪里进入

准备旅程 08 复核通过的父版本、适用用例、独立留出和资源预算。无 GPU 时用纯代码低算力路线。将隔离目标配置存为示例路径，固定研究输入与同批交接。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test research-journeys --journey-target .hep/evidence/research-target.json --report .hep/evidence/bf13.json
```

## 验证步骤

选择带来源记录的变体，执行父版本和变体配对检测，补充执行路径变化触及的场景，再执行独立留出与资源采样。具备条件时沿可交付变体走阶段 10，核对交付身份与两侧评测身份。

## 通过判据

记录能核对的父版本、变体、同条件 Runs、核心能力判定以及实际资源对照。记录预算与等效性判据对应的结果。

## 对应旅程检查点

- **02** `models-and-mcp`。
- **07** `development-regression`。
- **08** `independent-holdout`。
- **09** `budget-and-freeze`、`confirmed-parent-and-budget`、`full-paired-equivalence`、`independent-robustness`、`variant-generation`。
- **10** `release-identity`、`standalone-offline`。
- **11** `recover-and-offline-image`。
- **12** `iterate-assets-and-evals`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

回收变体测试实例。纯代码结果只用于此次实际验证的变体。
