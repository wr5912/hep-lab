# BF22 模型默认值、角色绑定与凭据边界

第 21 章已关联 IN03、CT03、CV06、BC16。插件目录节点为 H02、H07、H09。

## 从哪里进入

准备平台管理助手与业务 Agent 的专用配置。模型凭据由环境自身管理。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test assistant --report .hep/evidence/bf22.json
```

## 验证步骤

分别建立新会话，回读默认模型和推理强度。用经过授权的只读请求检查实际调用所用配置。两个测试对象使用不同角色绑定，记录生效角色摘要及其继承层级，并只检查凭据标识是否隔离。

## 通过判据

管理助手与业务智能体默认推理强度均为 `off`。Profile、配置回读和实际请求可对应。覆盖配置仅作用于指定对象。

## 对应旅程检查点

- **02** `access-and-runtime`、`live-probes`、`models-and-mcp`。
- **03** `native-business-session`。
- **09** `confirmed-parent-and-budget`。
- **10** `standalone-offline`。
- **11** `recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

回收测试 Profile 与会话，记录脱敏模型身份及设置。
