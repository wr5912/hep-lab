# BF15 原生自动化任务业务归属

第 21 章已关联 AU01、AU02、AU03、NA07。本项目补充关联 EN24。插件目录节点为 R01、R02。

## 从哪里进入

准备 DSH 原生会话、隔离时钟或短时测试任务及专用实例。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test instance --report .hep/evidence/bf15.json
```

## 验证步骤

通过原生入口创建测试任务，保存会话、任务版本和计划时刻。等待一个实际发生项，再通过已有测试夹具重放同一合法回执。

## 通过判据

任务版本、原生消息和实际时刻与登记吻合。同一发生项只产生一条有效业务结果。对应计划的提示摘要和 revision，以及发生项的 `lastDelivery`、`messageId` 和时间均可回查。

## 对应旅程检查点

- **03** `native-business-session`。
- **04** `debug-and-recover`。
- **11** `business-and-observation`、`configuration-isolation`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

取消测试计划并检查无待运行项。
