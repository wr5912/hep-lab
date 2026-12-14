# BF05 引用保护与运行审计

第 21 章已关联 DB14、DB15、IN09。本项目补充关联 EN32。插件目录节点为 H07、H14。

## 从哪里进入

准备测试对象及两份权限不同的正常账户，使用不含凭据的审计回执样例。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test store --report .hep/evidence/bf05.json
```

## 验证步骤

通过产品入口变更一个测试对象，分别从获准和未获准账户检查关联记录和审计回执。再重读已有引用。从清理预览核对活跃实例、镜像和 Run 的保护理由。对尚需补齐的审计通过产品入口核对状态。

## 通过判据

实际对象版本、事件和允许的引用可相互追溯。跨范围访问返回预期拒绝，输出只含可公开值。

## 对应旅程检查点

- **01** `database-recovery`。
- **05** `evidence-and-review`。
- **10** `rollback-and-handoff`。
- **11** `lifecycle-and-sessions`、`recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

只保存标识和脱敏审计。移除本次测试对象。
