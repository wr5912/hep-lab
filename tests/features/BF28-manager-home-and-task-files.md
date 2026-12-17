# BF28 管理 HOME 与任务文件边界

第 21 章已关联 NA01、NA02、NA03、NA04、NA05、NA06、NA07、NA08、DL09、AU01。插件目录节点为 H02、H11、H12。

## 从哪里进入

隔离管理助手 HOME、原生项目根和当前任务文件目录。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test assistant --report .hep/evidence/bf28.json
```

## 验证步骤

新建管理会话并验证实际 cwd。通过 `packages/tooling/hep-deploy/platform-support/hep data task-files` 读写本批测试任务附件，再比较已授权目录的读回。检查仅激活管理 HOME 原生发现范围，业务资产仍从配置工作区读取。核对当前会话中实际发现的 Skill 来源。

## 通过判据

原生 HOME 与任务目录的用途及文件权限符合配置。任务附件可回读，跨范围请求被拒绝。

## 对应旅程检查点

- **02** `image-and-assistant`。
- **03** `native-business-session`。
- **04** `author-and-readback`、`build-and-reload`、`debug-and-recover`。
- **07** `reproduction-and-scope`。
- **10** `rollback-and-handoff`。
- **11** `business-and-observation`。
- **12** `iterate-assets-and-evals`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

移除本批任务文件与测试会话，保留脱敏目录映射和身份。
