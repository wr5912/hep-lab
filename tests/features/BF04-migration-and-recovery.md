# BF04 迁移核对、备份、恢复与工作区搬迁

第 21 章已关联 DB12、DB13、DB17、DL07、DL08、DL09。本项目补充关联 EN38。插件目录节点为 H01、H14。

## 从哪里进入

使用私有数据库、非生产来源材料及可恢复备份，记录迁移范围。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test store --report .hep/evidence/bf04.json
```

## 验证步骤

检查迁移预览与必要条件，在测试库执行切换与重跑，核对对象计数及关键关联。负向用例从独立空库开始。需要恢复证据时走旅程 01。在隔离环境将工作区迁到新目录并回读 PostgreSQL 登记，确认恢复的备份身份和新增对象处理符合切换合同。

## 通过判据

保留预览、应用、重复执行和恢复的回执。拒绝状态无部分写入，已确认的对象及引用在恢复后可读。

## 对应旅程检查点

- **01** `database-recovery`、`installation-handoff`。
- **02** `image-and-assistant`。
- **10** `rollback-and-handoff`。
- **11** `offline-component-updates`、`recover-and-offline-image`。
- **12** `controlled-switch-and-rollback`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

清理本次实例与私有数据库，保留经核对的备份摘要。
