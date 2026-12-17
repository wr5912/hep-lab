# BF20 离线冻结 LFX 产物

第 21 章已关联 MC08、TS06、DL01、DL02。插件目录节点为 H03、H08。

## 从哪里进入

准备来源可核查的 LFX 离线包、依赖清单和与包一致的隔离 AMD64 或 ARM64 目标。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test deploy --report .hep/evidence/bf20.json
```

## 验证步骤

执行包检查，按项目离线入口在目标安装并验证运行。记录联网禁用状态、清单和实际加载物。从已发布组合的冻结源构建本次包，在测试副本移除可编辑草稿后离线恢复，回读组合及工具合同。

## 通过判据

将安装回执、包与依赖摘要、运行身份和目标架构对应。记录页面、模型和 MCP 中本次实际运行的项目。

## 对应旅程检查点

- **09** `budget-and-freeze`。
- **10** `hosted-delivery`、`release-identity`、`rollback-and-handoff`、`standalone-offline`。
- **11** `recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

只清理本次安装用的临时目录与容器。没有对应架构环境时记为未执行。
