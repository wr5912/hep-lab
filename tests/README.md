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
