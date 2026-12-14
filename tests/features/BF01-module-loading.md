# BF01 模块装配与故障隔离

第 21 章已关联 AS01、AS02、AS03、AS04、AS05、AS06、AS07、AS08、TS01、TS02。本项目补充关联 EN02、EN05、EN15、EN19、DE07。插件目录节点为 H03、H04、H06、H10、H11、H12。本项目补充关联节点 H13。

## 从哪里进入

准备同版本的管理端配置和已有的模块测试夹具，保留初次装配结果。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test smoke --report .hep/evidence/bf01.json
```

## 验证步骤

运行回归，再在隔离目标装载平台 Profile。通过可选模块失败夹具触发一次降级，恢复配置后重载同一平台。再验证一个业务模块更新时，其他业务与原生功能仍可调用。

## 通过判据

保存加载前后模块状态、注册键和后台任务记录。必需功能可达，失败归属可定位，恢复后每个服务仅注册一次。记录 `hepModules` 的实际回读、失败模块和恢复时刻。平台页面使用已配置的产品名称和图标。

## 对应旅程检查点

- **01** `artifact-install`、`process-recovery`、`startup-and-access`。
- **02** `configuration-handoff`、`live-probes`、`models-and-mcp`。
- **03** `instance-handoff`、`instance-lifecycle`、`native-business-session`。
- **04** `author-and-readback`、`build-and-reload`。
- **07** `recover-and-freeze`。
- **10** `hosted-delivery`、`model-and-mcp`、`standalone-offline`。
- **11** `business-and-observation`、`lifecycle-and-sessions`、`recover-and-offline-image`。
- **12** `controlled-switch-and-rollback`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

仅对隔离平台注入失败，恢复配置并停止测试实例。
