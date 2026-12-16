# BF16 签名工作流交接与执行证据归属

第 21 章已关联 MC09、CT04、CT05、AU04、AU05。本项目补充关联 EN09、EN13。插件目录节点为 H03、H04、R01、R02。

## 从哪里进入

准备私有发布组合、专用运行批次、签名验证夹具和两份隔离会话。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test composition-runtime --report .hep/evidence/bf16.json
```

## 验证步骤

用同一会话执行正常交接并保存回执。用项目已有失败夹具核对错误会话、旧批次和重复回执的受控拒绝。同时记录当前私有工作流扩展的已知消费者及适用运行对象。签名证据记录交接身份，业务结果独立复核。

## 通过判据

签名、Session、`tool_call_id`、绑定版本和摘要可关联。拒绝项不进入实际业务动作，业务效果由 Mock 回读。

## 对应旅程检查点

- **01** `process-recovery`。
- **03** `native-business-session`。
- **04** `debug-and-recover`。
- **05** `coverage-and-freeze`、`repeated-submit`。
- **06** `native-feedback`。
- **07** `candidate-generation`、`recover-and-freeze`。
- **10** `release-identity`、`rollback-and-handoff`。
- **11** `lifecycle-and-sessions`、`recover-and-offline-image`。
- **12** `controlled-switch-and-rollback`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

回收测试发布、会话和组合；证据仅保留掩码标识和摘要。
