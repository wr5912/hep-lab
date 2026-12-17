# BF26 独立包按业务声明装配

第 21 章已关联 DL01、DL02、DL03、CV16、BC20、MI01、MI03、MI07。本项目补充关联 IN07、EN16。插件目录节点为 H08、H09、H16。

## 从哪里进入

准备已核对的交付版本、专用 Agent、测试离线安装路径和已有平台托管实例。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test export --report .hep/evidence/bf26.json
```

## 验证步骤

用正式导出入口生成独立包。从统一启动管理入口核查托管与独立安装各自版本回读及业务结果，按旅程 10 验证。核对包内角色、业务产物清单及依赖摘要。捕获导出阶段执行记录，核查构建是否只使用已准备的 Runtime 及声明产物。

## 通过判据

导出物与评测版本一致，统一启动入口可查询两种交付路径，模型、MCP 只读任务和回退可分别回读。

## 对应旅程检查点

- **03** `native-business-session`。
- **05** `evidence-and-review`。
- **06** `native-feedback`。
- **09** `budget-and-freeze`。
- **10** `hosted-delivery`、`model-and-mcp`、`release-identity`、`standalone-offline`。
- **11** `offline-component-updates`、`recover-and-offline-image`。
- **12** `full-regression-and-redelivery`、`iterate-assets-and-evals`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

仅清理本批独立安装和测试实例，保留包摘要。
