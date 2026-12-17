# BF10 反馈到验收用例的复核流程

第 21 章已关联 FB10、FB11、FB12、FB13、FB14、FB17、DB07。本项目补充关联 EN27。插件目录节点为 H02、H06、H15。

## 从哪里进入

隔离业务工作树、已存在的反馈和用例模板，准备按冻结的 Mock 判据执行确认的管理助手。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test evaluation-feedback --report .hep/evidence/bf10.json
```

## 验证步骤

经正式预览入口生成用例，逐项自动核实预览后按受控入口确认。回读同一版本的 `evaluation.md`，再重复同一请求。分别验证新增用例、补充既有用例和仅关联证据。用既有夹具验证摘要过期以及写入后回执中断的恢复。

## 通过判据

保存同批的反馈、预览、确认、写入和回读。用例归属正确，重复请求不生成第二条。用例质量由业务合同复核。三种操作到达相应结果，过期摘要不会覆盖并行修改。

## 对应旅程检查点

- **01** `database-recovery`。
- **06** `confirm-and-persist`、`coverage-and-split`、`feedback-handoff`。
- **07** `recover-and-freeze`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

清理测试分支的修改，保留差异与脱敏回执。
