# BF03 PostgreSQL 五类业务数据存储与审计

第 21 章已关联 DB01、DB02、DB03、DB04、DB05、DB06、DB07、DB08、DB09、DB10、DB11、DB15。本项目补充关联 EN07、EN20、EN22。插件目录节点为 H14。

## 从哪里进入

使用测试 PostgreSQL，记录五个数据域实际采用的存储配置和测试数据标识。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test store --report .hep/evidence/bf03.json
```

## 验证步骤

分别通过产品入口验证实例、业务控制、评测、MCP 和审计的写入与回读，重启后复核每个启用域的结果。在同一隔离库停库、恢复，并复核每个启用域停库期间的行为。

## 通过判据

记录各域实际来源、写入的对象键及重读结果。启用的域在数据库找到同一业务对象，审计可关联实际动作。停库期间启用域按合同报告故障，恢复后数据一致，未产生旧文件存储的业务写入。

## 对应旅程检查点

- **01** `database-recovery`、`installation-handoff`、`process-recovery`。
- **02** `configuration-handoff`。
- **03** `instance-lifecycle`。
- **04** `author-and-readback`。
- **05** `evidence-and-review`、`repeated-submit`。
- **06** `confirm-and-persist`、`feedback-handoff`。
- **07** `recover-and-freeze`。
- **10** `rollback-and-handoff`。
- **11** `business-and-observation`、`configuration-isolation`、`lifecycle-and-sessions`、`recover-and-offline-image`。
- **12** `iterate-assets-and-evals`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

使用专属 schema 或测试库。逐域说明覆盖范围，处理测试数据和连接。
