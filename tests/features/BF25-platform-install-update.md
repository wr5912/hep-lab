# BF25 安装、覆盖、增量升级和恢复

第 21 章已关联 DL04、DL05、DL06、DL07、DL08、TS05。本项目补充关联 EN35。插件目录节点为 H01、H14。

## 从哪里进入

准备同批平台候选包、已知目标架构和只能操作专用路径的测试账号。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test deploy --report .hep/evidence/bf25.json
```

## 验证步骤

从旅程 01 验证离线安装、启动和恢复。需要升级时在同一隔离目标验证版本切换、进程、现有数据回读及回退。使用既有夹具核查端口、空间预检和安装锁。分别核对程序、数据、组件更新后的版本归属与回退记录。

## 通过判据

保留包摘要、实际安装版本、启动入口、健康信息、登录及数据库恢复回执。升级前后版本和配置对应。

## 对应旅程检查点

- **01** `artifact-install`、`installation-handoff`、`process-recovery`、`startup-and-access`。
- **10** `release-identity`、`rollback-and-handoff`。
- **11** `offline-component-updates`、`recover-and-offline-image`。
- **12** `controlled-switch-and-rollback`、`full-regression-and-redelivery`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

清理仅本批专用安装和进程，保留证据及需要继续的安装登记。
