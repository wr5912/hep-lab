# BF06 数据库工作台

第 21 章已关联 DB16、AS03。本项目补充关联 EN21。插件目录节点为 C01、H12、H17。

## 从哪里进入

准备隔离数据域以及读写权限不同的测试主体。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test store --report .hep/evidence/bf06.json
```

## 验证步骤

打开数据库工作台，分别验证连接状态、可读对象和操作预览。用受支持的受控入口执行一次测试变更，再查看执行回执。在测试配置里关闭 `platformDatabaseBrowserEnabled`，用已登录账户重试工作台入口。开启后使用具备维护权限的账户复查。

## 通过判据

记录界面或 API 给出的实际来源与状态。预览、确认、执行结果和对象回读对应同一变更，读者只能看到授权范围。关闭时访问被拒绝，业务记录仍由其所属领域入口负责写入。

## 对应旅程检查点

- **01** `startup-and-access`。
- **02** `access-and-runtime`。
- **06** `feedback-handoff`。
- **11** `business-and-observation`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

回退测试记录。具有清除和迁移效果的操作仅针对隔离库。
