# BF17 原生 MCP 单来源、分组和平台管理复用

第 21 章已关联 MC03、AS05、AS07、MI01、MI02、MI03、MI04、MI05、MI06、MI07、MI08、MI09。本项目补充关联 EN06、EN26。插件目录节点为 H03。

## 从哪里进入

将专用 Agent 接到本机 Mock 的 DSH 原生 MCP 配置，核对已发布组合和来源归属。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test mock --report .hep/evidence/bf17.json
```

## 验证步骤

从专用原生会话实际确认工具可见并调用一个只读工具。更换专用配置后重载，回读工具目录和实际来源。前后核对一份由 DSH 管理的原生连接配置。需要认证时使用 Mock 的公开认证方式，核对一次合法重连。

## 通过判据

客户端记录、调用来源和 Mock 回执可对应。原生连接按当前配置生效，发布端只列举组合选择的工具。

## 对应旅程检查点

- **02** `configuration-handoff`、`image-and-assistant`、`live-probes`、`models-and-mcp`。
- **03** `instance-handoff`、`native-business-session`。
- **04** `build-and-reload`。
- **10** `hosted-delivery`、`model-and-mcp`、`rollback-and-handoff`、`standalone-offline`。
- **11** `configuration-isolation`、`offline-component-updates`、`recover-and-offline-image`。
- **12** `full-regression-and-redelivery`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

移除测试登记和连接，保留脱敏工具名和上游回执。
