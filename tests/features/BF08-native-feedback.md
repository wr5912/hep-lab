# BF08 原生点赞点踩与选轮取证

第 21 章已关联 FB02、FB03、FB04、FB05、FB06、NA09。插件目录节点为 C02、H10、H15、R01、R02、R03。

## 从哪里进入

专用 Mock 开发实例启用反馈模式，已有可核对的原生任务和对话轮次。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test evaluation-feedback --report .hep/evidence/bf08.json
```

## 验证步骤

在产品入口提交点赞、点踩和选轮反馈，随记录回查其原生会话、回复和获准 Trace。按旅程 06 核查范围及独立留出条件。对相同版本重试原有反馈，并核对选轮范围和轨迹大小边界。

## 通过判据

会话、回复、运行版本、反馈类型与授权 Trace 一致，未获授权的 Trace 返回拒绝。仅以产品回执和回读证明原生动作。原生提交一次。重复上报可区分。不一致的选轮摘要被拒。选轮轨迹经过脱敏并符合大小上限。

## 对应旅程检查点

- **06** `confirm-and-persist`、`native-feedback`。
- **08** `quality-and-attribution`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

保留脱敏回执，回收试用数据。
