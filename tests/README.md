# hep-lab 核心测试

根仓统一入口为：

```bash
./tools/hep-lab-space test smoke
./tools/hep-lab-space test core --report .hep-lab/evidence/core.json
```

所有根仓命令先通过 `tools/hep-env.sh` 生效运行环境，统一导出并校验
`HEP_NODE`、`HEP_PYTHON`、`HEP_PNPM`、`HARNESS_PYTHON` 和 `PATH`。需要直接运行
Node/Python 命令时使用 `tools/with-env.sh <命令> ...`，不要依赖当前 Shell 的裸
`node` 或 `python3`。

测试结果使用 `pass`、`fail`、`blocked` 和 `inconclusive`。报告会写入 JSON、HTML 及逐步骤日志；`.hep-lab/evidence/` 用于保存本地运行证据。报告和日志应避免记录凭据原值。

可用参数：

- `--offline`：在镜像套件中检查离线运行前置条件。
- `HEP_MOCK_SERVICE_TEST_CMD='...' ./tools/hep-lab-space test mock`：执行 mock_service 驱动的真实 HTTP/MCP/业务回执 E2E；未配置命令时保持 `blocked`。
- `--keep-env`：失败时保留测试环境标记，便于排查。
- `--timeout-ms N`：限制单个步骤的最长运行时间。
- `--agent ID`：为独立包套件指定业务智能体。

核心测试复用五仓真实工具和已有测试，不通过 Mock LLM 聊天推断平台或业务结果。`blocked` 只表示前置依赖或真实外部环境不可用，不能当作通过。

## 七条用户旅程

在本次验收专用的工作区和平台上运行。

```bash
./tools/hep-lab workspace test journeys --environment acceptance-amd64 \
  --release <已完成发布目录> --journey-target <隔离平台目标JSON> \
  --report .hep-lab/evidence/journeys.json
```

| 旅程 | 验收入口与证据 |
| --- | --- |
| A 五仓装配、安装与恢复 | `smoke`、同批 ZIP 离线安装、`store`、实际故障矩阵。目标主机与架构分别保留证据 |
| B 实例生命周期与业务会话 | GUI 创建/启停/删除、持久回执、跨工作区端口和镜像、active Agent 原生会话 |
| C Harness 编辑与生效 | 管理助手受控修改、资产摘要、真实容器的 V1→V2 及重启和故障恢复 |
| D 模型与 MCP 配置 | 管理助手模型、托管和独立 MCP、同发布 ZIP、组合合同与真实编排 |
| E 评测与复核 | 认证 RPC 预览/启动/重复提交、冻结 Case、实际 Run、原始回答、原生轨迹和独立复核 |
| F 受控优化 | 固定父版、公开编辑和回读、固定 Case 配对 Run、按摘要恢复原文件 |
| G 变体对照与交付 | 纯代码/混合的实际路由、被测模型请求计量、同口径比较与独立导出 |

目标 JSON 包含 `base`、`data`、`workspace`、`program`。其中 `base` 为本机隔离平台的 HTTP 地址，托管评测使用容器可达的本机 Docker bridge 地址。`data`、`program` 对应本次数据和程序绝对路径，`workspace` 为平台返回的工作区 ID。在线步骤核对独立工作区、监听进程和程序、业务仓基线后使用该目标。默认 E 运行日常巡检固定提交的 `U-SUMMARY-001`，可通过 `evaluation` 指定 `agent`、`cases`、`commits`。F 的 `improvement` 提供相同字段及 `editPath`，仅在临时 `zz-test-` Harness 上验证编辑与恢复。G 的 `variants.commits` 按纯代码、混合顺序提供两个固定来源。评测使用实际模型和公开 Run 证据入口，缺隔离目标或固定来源时报告受阻，结果或计量不完整时报告证据不足。

F 的完全通过需要 I0/I1 改进器配对效果。G 的完全通过需要请求级选路的反事实对照、目标硬件资源和选定来源的独立包实测。其他架构的发布验收使用对应目标，保留安装包摘要与原生运行回执。
