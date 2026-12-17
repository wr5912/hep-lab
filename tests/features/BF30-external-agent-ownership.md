# BF30 跨框架接入的数据归属与恢复

第 21 章已关联 BC18、IN08、DB07、DB08。插件目录节点为 H04、H07、H10。

## 从哪里进入

准备已登记的外部 Agent 和只代理正常只读请求的 Mock 适配器，记录外部所有者。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test agents --report .hep/evidence/bf30.json
```

## 验证步骤

按产品登记入口回读能力和版本，发起只读业务请求。检查本平台可执行动作与外部所有者实际回执。使用既有连接异常夹具留下未结算请求，再恢复外部连接并核对同一正式记录。记录远端保存冲突和恢复结果，区分接入状态与外部进程管理。

## 通过判据

代理身份、外部执行标识与业务回执一致，平台使用已授权的接入类型和操作。

## 对应旅程检查点

- **01** `database-recovery`。
- **03** `instance-handoff`。
- **07** `recover-and-freeze`。
- **10** `rollback-and-handoff`。
- **11** `business-and-observation`、`recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

取消本批接入，外部 Mock 的数据由测试夹具清理。
