# BF02 平台健康和就绪状态

第 21 章已关联 AS06、AU05、IN01。本项目补充关联 EN37。插件目录节点为 H12。

## 从哪里进入

准备可重启的隔离安装和同批正常状态响应。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test resilience --report .hep/evidence/bf02.json
```

## 验证步骤

采集隔离平台的 `/healthz`、`/readyz` 和受影响业务操作的结果。在受控降级与恢复前后各采集一次。

## 通过判据

保留响应状态、模块失败或降级原因、恢复后的状态及实际业务结果。就绪状态反映当前装载实例的故障，恢复后陈旧后台状态消失。

## 对应旅程检查点

- **01** `installation-handoff`、`process-recovery`。
- **03** `instance-lifecycle`、`selection-and-preview`。
- **05** `baseline-handoff`。
- **07** `recover-and-freeze`。
- **08** `quality-and-attribution`。
- **11** `recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

故障和恢复只在私有实例进行，保留完整时间线。
