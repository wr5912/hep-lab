# BF24 独立浏览器工具运行资源

第 21 章已关联 DL02、IN04。插件目录节点为 H07、H08、H11。

## 从哪里进入

准备隔离目标、浏览器账号和一份可运行的专用启动配置。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test browser --report .hep/evidence/bf24.json
```

## 验证步骤

从浏览器打开产品、登录并发起同一目标的实际会话。在受控重启前后查询会话、浏览器与运行实例信息。优先核对锁定的浏览器工具镜像在离线目标真实执行，以及日常托管 Runtime 的浏览器工具依赖界限。

## 通过判据

页面、接口和实际运行身份一致。重启后按合同恢复页面和已有会话。记录浏览器收到的错误或恢复响应。

## 对应旅程检查点

- **03** `native-business-session`。
- **04** `debug-and-recover`。
- **10** `hosted-delivery`、`standalone-offline`。
- **11** `recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

关闭专用浏览器和会话，回收临时浏览器配置。
