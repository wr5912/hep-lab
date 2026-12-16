# BF09 反馈历史、筛选、分析与删除

第 21 章已关联 FB07、FB08、FB09、FB15、FB16、FB17。插件目录节点为 C01、H11、H15。

## 从哪里进入

准备含不同时间、对象和来源范围的测试反馈，配备两个不同范围的账户。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test evaluation-feedback --report .hep/evidence/bf09.json
```

## 验证步骤

通过评测中心的评测反馈入口核对翻页、范围和详情，重复读取同一反馈，并核对不可读引用给出的状态。核对筛选、只读分析和删除权限。使用夹具分别验证未关联、已关联和原实例已经删除的记录。

## 通过判据

记录页序、总数或分页标识，以及选中反馈对应的会话和对象。列表无重复，权限限制不因历史记录改变。按产品合同删除未关联反馈，已关联反馈禁止删除，实例删除后的封存证据仍可读。

## 对应旅程检查点

- **06** `baseline-replay`、`confirm-and-persist`、`feedback-handoff`。
- **07** `reproduction-and-scope`。
- **11** `operations-feedback`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

只保留脱敏列表与详情，删除本批测试记录。
