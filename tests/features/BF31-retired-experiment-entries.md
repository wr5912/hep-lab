# BF31 退役旧 Experiment/Candidate 可写体系

第 21 章已关联 TS08、CT09、CV03、CV04。本项目补充关联 EN36。插件目录节点为 H02、H05、H06、H16。

## 从哪里进入

使用隔离 UI、现行工作树和可单独读取的历史夹具。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test browser --report .hep/evidence/bf31.json
```

## 验证步骤

从页面导航和现行 API 查询工作流入口，并核对旧 Experiment、Candidate 对象是否被误作为当前输入。按固定 Git 来源与原 Run 核对已有历史回执可读。记录现有入口没有退役的创建、迁入、融合或旧算力写入路径。

## 通过判据

现行版本和评测入口可用。退役入口或历史输入路径遵循明确政策。历史留存无法进入新的评测和交付输入。

## 对应旅程检查点

- **08** `final-version`、`full-paired-regression`、`key-scenario-repeat`。
- **09** `budget-and-freeze`、`variant-generation`。
- **11** `offline-component-updates`。
- **12** `controlled-switch-and-rollback`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

保留相关请求及响应，清理测试历史夹具。
