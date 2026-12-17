# BF27 路径、环境和工作区配置统一

第 21 章已关联 CT06、TS04、TS05、IN04、DL08。插件目录节点为 H01。

## 从哪里进入

准备当前五仓及 `tools/hep-env.sh` 管理的本机工具链。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test smoke --report .hep/evidence/bf27.json
```

## 验证步骤

按工作区入口加载环境，运行 `./tools/hep-lab workspace verify --fast`，复核常用启动命令使用同一工作区身份。核对用于不同工作区的工具输出、入口回读和配置层次，验证工作区之间端口和实例配置不会交叉。

## 通过判据

项目根、五仓版本、工具链和实际命令可关联。缺少子仓或身份不一致的夹具返回可定位的结果。

## 对应旅程检查点

- **01** `installation-handoff`、`process-recovery`。
- **03** `native-business-session`、`selection-and-preview`。
- **04** `candidate-and-evaluation`、`debug-and-recover`。
- **10** `rollback-and-handoff`。
- **11** `recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

保留版本和检查结果。通用环境检查无需启动业务实例。
