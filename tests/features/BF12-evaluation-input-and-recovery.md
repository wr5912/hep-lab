# BF12 评测来源冻结、诊断与恢复

第 21 章已关联 CT06、CT07、CT08、CT09、FB15、DB14。本项目补充关联 CT01、EN08、EN17、EN18。插件目录节点为 H02、H06、H07。

## 从哪里进入

准备可用于评测的专用版本和冻结用例。固定模型、配置、依赖和权限。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test node --report .hep/evidence/bf12.json
```

## 验证步骤

通过浏览器预览并提交，使用既有测试夹具模拟回执丢失和刷新。用同份提交重复发起并查询原 Run。按旅程 05 验证完整证据。对照页面、管理助手和仍受支持的 CLI 的对象身份。检查诊断配置及真实诊断的回执。用项目夹具核对封存输入缺失后的状态，检查数据库恢复后可读的 Run。

## 通过判据

预览与封存输入一致。回执丢失和重复提交后仍得到同一 Run。失败或取消可回读。逐例结果、轨迹及消耗可关联。

## 对应旅程检查点

- **02** `configuration-handoff`。
- **03** `instance-handoff`、`selection-and-preview`。
- **04** `candidate-and-evaluation`、`debug-and-recover`。
- **05** `baseline-handoff`、`coverage-and-freeze`、`evidence-and-review`、`full-baseline`、`repeated-submit`。
- **06** `baseline-replay`。
- **07** `recover-and-freeze`。
- **08** `final-version`、`full-paired-regression`、`key-scenario-repeat`、`quality-and-attribution`。
- **10** `rollback-and-handoff`。
- **11** `operations-feedback`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

仅在隔离评测环境进行。需清理运行实例时保留 Run 的证据引用。
