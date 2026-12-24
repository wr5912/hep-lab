# BF19 冻结组合约定与版本执行

第 21 章已关联 MC07、TS06。本项目补充关联 DE06。插件目录节点为 H02、H03、H08。

## 从哪里进入

准备包括一个选定 Mock 工具和一个未选工具的组合。使用只看发布端目录的专用业务 Agent。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test composition-runtime --report .hep/evidence/bf19.json
```

## 验证步骤

发布固定版本，经业务客户端执行工具列表和选定工具。核对发布目录、真实 Mock 回执，再跑当前合同的发布版本及授权检查。更新草稿并发布下一版本后，继续执行旧固定版本。若组合包含嵌套组合，保留固定子版本和摘要，核对版本冲突明确拒绝。

## 通过判据

业务客户端的工具清单与发布声明逐名相等。直接请求 `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource` 和管理编排接口时明确拒绝，拒绝路径无上游调用。合法选中工具可执行，回执可追溯到固定版本。源码回归见 [H03 发布边界测试](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/packages/host/hep-mcp/tests/group-boundary.test.mjs)。

## 对应旅程检查点

- **03** `native-business-session`。
- **10** `model-and-mcp`、`rollback-and-handoff`。
- **11** `offline-component-updates`、`recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

回收测试组合与发布绑定，保留脱敏的业务工具目录和回执。
