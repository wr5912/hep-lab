# BF18 MCP 上游约定、目录快照与漂移处理

第 21 章已关联 MC04、MC05、MC06、DB09。插件目录节点为 C01、H03、H14。

## 从哪里进入

准备隔离的 MCP 登记、已冻结目录和 Mock 上游变体。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test compositions --report .hep/evidence/bf18.json
```

## 验证步骤

由平台读取并确认原目录，发布针对固定版本的组合。由既有 Mock 夹具改变工具合同，再回读目录和尝试继续受控使用。用既有夹具验证晚到观察、目录不存在和冷启动前的最后可用快照。

## 通过判据

快照版本、摘要、变更、受影响组合和提示均可回查。兼容变化与禁止继续使用的状态按产品合同区别处理。

## 对应旅程检查点

- **01** `database-recovery`。
- **02** `live-probes`、`models-and-mcp`。
- **11** `configuration-isolation`、`recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

恢复 Mock 测试定义，清理专用发布和来源登记。
