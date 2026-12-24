# BF14 实例选择网关业务提供方

第 21 章已关联 BC01、BC02、BC03、BC04、BC05、BC06、BC07、BC08、BC09、BC10、BC11、BC12、BC13、BC14、BC15、BC16、BC17、BC18、BC19、BC20、BC21、BC22、BC23、BC24、BC25、IN01、AS08、MI05。本项目补充关联 MC01、MC02、EN10、EN12、EN14、EN31。现行节点为 H04、H07、H18、H19、H20、R02。历史 H21、H22、H23 的 HTTP 行为分别由 H18、H19、H20 承接。

## 从哪里进入

仅连接隔离 Mock 或本机测试网关。使用获准与受限身份、测试凭据和固定只读请求。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test mock --report .hep/evidence/bf14.json
```

## 验证步骤

从业务运行入口选择受控模型或 Provider，核对路由与实际回执。用受限身份提交产品支持的同类操作并查看拒绝。验证实例预览、配置下发、运行时装载和 ACK 的同一绑定摘要。对不兼容的匿名与认证配置验证拒绝，用本机 Mock 核对网关流式请求和文件入口。通过既有夹具分别验证本地风险、本地授权、HTTP 身份和 HTTP 风险提供方，在每种实现下核对生效配置和授权边界。

节点回归分别检查身份、风险评估、访问授权三个包的 `local` 与 `http` 注册、按配置选用和卸载释放。 [身份](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/packages/provider/hep-identity-provider/tests/plugin.test.mjs) · [风险评估](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/packages/provider/hep-assessment-provider/tests/plugin.test.mjs) · [访问授权](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/packages/provider/hep-policy-provider/tests/plugin.test.mjs)

## 通过判据

保存运行身份、Provider 选择、授权和上游回执。拒绝请求未触发上游动作。回执不显示内部凭据。

## 对应旅程检查点

- **02** `access-and-runtime`。
- **03** `instance-handoff`、`instance-lifecycle`、`native-business-session`、`selection-and-preview`。
- **09** `budget-and-freeze`。
- **10** `hosted-delivery`、`model-and-mcp`、`standalone-offline`。
- **11** `business-and-observation`、`configuration-isolation`、`recover-and-offline-image`。
- **12** `controlled-switch-and-rollback`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

恢复测试 Provider 与授权，只保留脱敏日志。
