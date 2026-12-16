# BF07 开发实例评测反馈模式

第 21 章已关联 FB01、AS08。本项目补充关联 EN34。插件目录节点为 C02、H07、R01、R02、R03。

## 从哪里进入

准备一个原生业务会话和可启停反馈的专用开发实例。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test evaluation-feedback --report .hep/evidence/bf07.json
```

## 验证步骤

在反馈关闭、开启、重启后的实例各检查一轮实际会话并回读设置。业务试用证据使用旅程 06。从创建入口对照 development 与 published 阶段的预览及实际结果。

## 通过判据

记录模式版本、会话身份、反馈入口可见性及提交后的回执。开启范围与当前运行身份一致。只有开发阶段允许启用评测反馈，发布阶段的启用请求明确拒绝。

## 对应旅程检查点

- **03** `instance-lifecycle`、`native-business-session`。
- **06** `native-feedback`。
- **10** `hosted-delivery`、`standalone-offline`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

恢复测试实例的反馈设置并回收专用会话。
