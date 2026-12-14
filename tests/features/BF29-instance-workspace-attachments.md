# BF29 实例持久任务工作区与附件访问

第 21 章已关联 IN04、IN09、DB17。本项目补充关联 EN11。插件目录节点为 H07、R01、R02。

## 从哪里进入

准备隔离实例、可挂接的测试工作区和任务附件。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test instance --report .hep/evidence/bf29.json
```

## 验证步骤

经实例设置添加测试工作区或附件，核对新旧会话的实际读取范围，重载后回查配置与实例。重启后对照同一实例的物理工作区和历史附件。通过授权产品入口检查文件、工具及附件均限制在对应工作区。

## 通过判据

保存预览、版本、实际挂接的可读证据及取消绑定结果。跨实例文件按合同不可读。

## 对应旅程检查点

- **01** `database-recovery`。
- **03** `native-business-session`。
- **04** `author-and-readback`、`debug-and-recover`。
- **10** `rollback-and-handoff`。
- **11** `business-and-observation`、`lifecycle-and-sessions`、`recover-and-offline-image`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

取消本批挂接，移除测试附件和实例。
