# BF11 反馈驱动改进与固定版本复评

第 21 章已关联 FB18、CT07、CT08、CT09、CV16。本项目补充关联 EN28。插件目录节点为 H05、H06、H11、H15。

## 从哪里进入

保存父版本、原生反馈、已批准用例和评测冻结输入。将独立留出集冻结在优化可见范围之外。将隔离目标配置存为示例路径，固定研究输入与同批交接。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test research-journeys --journey-target .hep/evidence/research-target.json --report .hep/evidence/bf11.json
```

## 验证步骤

从评测反馈进入问题分析，按旅程 06 至 08 的证据要求选择相关阶段，对新增或修改的用例运行父版本与候选。反馈已纳入时核对界面标明待复测，再用新 Run 核定是否修复。

## 通过判据

反馈、变更、两侧 Run 与独立复核可连成一条记录。开发迭代只消费开发集，冻结条件和结果都可回查。

## 对应旅程检查点

- **05** `baseline-handoff`、`coverage-and-freeze`、`evidence-and-review`、`full-baseline`。
- **06** `baseline-replay`、`coverage-and-split`。
- **07** `development-regression`、`reproduction-and-scope`。
- **08** `final-version`、`full-paired-regression`、`independent-holdout`、`key-scenario-repeat`、`quality-and-attribution`。
- **09** `budget-and-freeze`、`independent-robustness`。
- **10** `standalone-offline`。
- **12** `classify-and-return`、`iterate-assets-and-evals`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

保留测试候选与报告的引用，回收同批临时实例。
