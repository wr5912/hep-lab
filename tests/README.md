# hep-lab 核心测试

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test smoke
./tools/hep-lab workspace test core --report .hep/evidence/core.json
```

命令使用工作区的 `HEP_NODE`、`HEP_PYTHON`、`HEP_PNPM`、`HARNESS_PYTHON` 和 `PATH`。可用 `--timeout-ms N` 设置单步等待限制，`--agent ID` 为独立包套件指定业务智能体。使用 `test mock` 可在已配置本地 Mock 服务的隔离平台上验证真实 HTTP、MCP 工具和资源调用。

`workspace test python` 调度管理方法的[跨仓合同测试](test_method_contracts.py)及业务仓 Python 用例。`workspace test node` 调用业务仓的 `pnpm test`，覆盖报告构建工具和各智能体的行为回归。

本机单元回归可运行 `./tools/hep-lab workspace test unit`，此入口和平台的类型检查、组合合同测试使用 Node 环境。`test node` 调度插件、Runtime、研发方法和原生 LFX 验收。H03 原生 LFX 用例由 Node 运行，使用已准备的锁定 LFX 解释器执行 Graph 和 Component。部署、研究和业务回归仍按实际依赖准备测试环境。

隔离工作区、协议样本、组合 Loader 和报告 Loader 由程序仓的 `tests/support/` 提供。控制仓和数据仓的测试从选定的程序根装载这些文件。

按功能定位回归入口和判据见 [32 组功能验证](features/README.md)。

`core` 运行公共回归套件。`evaluation-feedback` 可单独验证原生反馈、证据范围、去重、人工确认和用例写入，指定隔离目标时还会在浏览器中验证「评测反馈」页签。端到端验收使用下列 12 个阶段和逐阶段完成条件。

## 01–12 核心用户旅程

从[旅程合同](journey-contract.mts)读取当前阶段、检查点和版本。固定 `security-operations-expert`，真实模型使用 DeepSeek-Flash、推理强度 off。上游使用本机 Mock，资产 9106 应返回 `mock-app`。按原证据区分真实模型、模拟业务和无模型执行。

同一候选要有完整平台包、独立包、对应的恢复演练报告及两个插件仓的发布原件。先检查离线目标环境、Docker 和 Mock 服务。候选打包完成后运行主路径。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab package --release-candidate --environment <离线环境> \
  --resilience-report <通过的报告.json> --plugin-publications <发布原件目录> --kind all \
  --agent security-operations-expert --journey-standalone
./tools/hep-lab workspace test journeys --chain --release <候选批次目录> \
  --report .hep/evidence/journeys.json
```

启动前检查两份介质、模型凭据、本机 Docker 和 `mock_service` 健康状态。默认用相同的候选与报告路径续跑，复核已通过阶段后继续首个未通过阶段。评测和实例操作回查原 ID，确定失败后才允许下次重新提交。显式加 `--restart` 可从 01 开始新一轮。

默认限制单步连续五分钟无进展等待，可用 `--timeout-ms` 调整。心跳显示当前操作与用时，整轮没有固定截止时间。认证、权限和参数错误立即返回，短暂查询失败最多重试三次。

02 把私有安装服务清单内的 HTTP(S) 主机改为 `127.0.0.1`，仅在本轮使用的只读资产 MCP 上启用 Mock。结束、失败或收到可处理的中断信号时，通过平台入口恢复原配置并回读运行投影。进程被强制终止时，续跑在执行新阶段前先核对原配置恢复。恢复失败会使整批无法通过。

成功后自动清理隔离实例、测试数据库和安装副本，保留用于签发的报告和原件。未完成批次保留续跑需要的运行状态。可用 `./tools/hep-lab gc --journey .hep/evidence/journeys.json --dry-run` 预览单轮清理，再以 `--apply` 执行。指定旧运行时，使用对应证据目录中的原始 `report.json`。

正式签发回读[签发入口](../tools/release.mts)要求的来源锁、插件制品、两份 ZIP、镜像、各阶段原始回执和 MCP 恢复结果。先用 `--dry-run` 预览。

```bash
./tools/hep-lab release --release <候选批次目录> --report .hep/evidence/journeys.json
```

## 单项深度诊断

深度诊断按阶段保留独立报告，和正式主路径分别取证。使用同一隔离安装，保留前序报告及其原始证据。01 传入候选目录，后续用 `--handoff` 指向已通过的前序报告。

```bash
./tools/hep-lab workspace test journeys --journey 01 --release <已备候选批次> \
  --report .hep/evidence/journey-01.json
./tools/hep-lab workspace test journeys --journey 02 \
  --handoff .hep/evidence/journey-01.json \
  --report .hep/evidence/journey-02.json
```

- 01–04 核对安装身份、故障恢复、模型与 MCP 的有效配置、原始会话和固定业务版本。
- 05–07 核对适用用例、封存的基线、反馈原轮、候选来源和开发集。独立留出只向优化流程提供编号和冻结摘要。
- 08 另传 `--holdout <独立冻结目录>`，对照 06 记录的编号和 SHA-256 检查 `manifest.json` 与 `evaluation.md`。独立复核基线与候选的同一批用例。
- 09 验证低算力变体和模型参与。10 按是否使用变体接收 09 或 08 的报告，分别回读托管和独立实例装载。11 运维以 10 的最终实例为准。12 沿 11 的实际记录追踪反馈、复测及再交付。

### 管理助手规则与独立复核

管理助手规则有改动时，在专用私有安装验证实际会话。需要把结果关联到 07 时，先完成同一安装的 02 配置，沿用其已验证的管理助手模型。使用同一个 01 通过报告，先装载可回退的旧版管理规则采集基线，再装载候选规则采集候选。保持程序、Profile、模型、权限与初始测试数据一致。每组使用独立的原生会话。

```bash
source ./tools/hep-env.sh --inherit
"$HEP_NODE" tests/assistant-behavior.mts --handoff <01通过报告> \
  --mode baseline --output <新基线目录>
# 在本次私有安装装载候选版管理规则后运行
"$HEP_NODE" tests/assistant-behavior.mts --handoff <01通过报告> \
  --mode candidate --baseline <基线目录>/observations.json --output <新采集目录>
"$HEP_NODE" tests/assistant-behavior.mts --observations <采集目录>/observations.json \
  --assessment <独立复核JSON> --output <新复核目录>
```

独立复核 JSON 包含 `reviewer`、候选 `observations.json` 的 `observationsSha256` 及逐用例 `cases`。每项填写 `id`、`state`（`pass`、`fail` 或 `inconclusive`）和依据 `reason`。复核助手的答复、工具回执、实际写入及用户能否按回复完成操作。原始会话采集由独立复核给出最终结论。

局部改进可在候选命令中重复使用 `--case <用例编号>`。分项记录只用于复测所选场景，完整候选复核使用全量采集。

在同一次私有安装执行 07 单项验收时，可传入 `--assistant-behavior-report <复核目录>/result.json`。通过的复核结果随问题分析回执封存，核对实际工作区、管理规则、Skill、参考资料摘要、Profile 和模型。常规 07 业务对照及新建独立安装的整批验收按各自的业务证据出具结论。采用改动后的管理规则前，另核对管理助手行为复核是否通过。

在已装载按需源码诊断策略的隔离平台上，可用 04 报告预览同一只读 Mock 用例的两条开发对照评测。加 `--execute` 才会提交真实评测。两组固定同一父版本、模型、镜像和 Mock 访问范围，并分别完成独立业务复核。

```bash
source ./tools/hep-env.sh --inherit
"$HEP_NODE" tests/optimization-diagnosis-pair.mts \
  --handoff .hep/evidence/journey-04.json \
  --output .hep/evidence/journey-07-diagnosis-pair
```

### 安全运营 Mock 的 MCP 接线预检

先运行本机 SOC Mock，使它们可通过 Docker 默认 bridge 访问。指定 Mock 仓位置后，预检还会复用其中的 `.venv`，在进程内读取 Host Mock 的健康状态和 OpenAPI。

```bash
source ./tools/hep-env.sh --inherit
"$HEP_NODE" tools/test/journey-mcp-preflight.mts \
  --host-mock-root "$HOME/work/mock_service" \
  --output .hep/evidence/mock-mcp-preflight.json
```

报告记录各来源的目录摘要、组合的固定发布版本、分组缺项和临时 Runtime 投影摘要。分组的 `gaps` 用于判断本机运行态接线，`fixtureGaps` 也采纳进程内 Host Mock 接口合同的核验结果。预检记录资产 9106 的只读回执和主机路由必要字段。发现接线缺项时生成 `blocked` 报告并返回退出码 1。项目仍按下文流程取同批各阶段的执行证据。

### 旅程验收的 MCP 上游

旅程使用已登记的 MCP 服务及分组。开跑前启动 `mock_service` 中对应端口的服务，核对本地健康检查和工具目录。知识库 `ai-knowledge` 使用 `127.0.0.1:18140/mcp/ai-knowledge`。

使用 [旅程 MCP 地址切换](journey-mcp-loopback.mts)读取平台管理接口的有效配置，将 MCP 服务地址中的 `172.16.138.*` 主机临时改为 `127.0.0.1`。协议、端口、路径和服务 ID 沿用原登记。回读当前地址与运行投影后执行验证。结束、失败或取消时复原原地址，并回读 MCP 服务和分组配置。隔离安装时在当批平台上执行这项切换。

### 评测与迭代的驱动输入

- 05 的 `evaluation` 填写 `agent` 和唯一完整基线 `commits`。驱动读取固定来源的全部适用用例，并核对预览与封存 Run 的用例集合。
- 06 的 `feedback` 填写隔离智能体 `agent`、启用反馈的匿名开发实例 `instance` 及完整来源 `commit`。驱动使用 `zz-test-` 临时 Harness 和 `ephemeral` 保留类，核对原生提交、页面确认、用例回读及固定基线补跑。只有历史反馈 `id` 时，回读和复测作为分项证据。
- 07 的 `improvement` 填写 `agent`、固定父版和候选的 `commits`、开发集 `cases`、`editPath` 及 `improvement_evidence.budget`。优化验证使用开发用例。
- 08 从正式交接读取基线、候选、开发集和独立留出集。全量配对须核对两侧同一适用用例集合和逐用例冻结摘要。
- 旧驱动的 `--journey 09 --preview-variant-pair` 读取 `variants.agent`、两个固定 `commits` 和明确的 `cases`，只核对两侧冻结预览。深度诊断 09 使用深度诊断 08 的报告。

单项复验可在使工作区环境生效后执行 `"$HEP_NODE" tests/research-journeys.mts --journey 06 --target <隔离平台目标JSON> --output <新证据目录>`。`--journey` 可选择 05、06 或 07，09 的预览专项另加 `--preview-variant-pair`。06 单项可将 `feedback.browser` 设为 `host`，记录系统浏览器和 Playwright 来源。对应的浏览器深度诊断可使用锁定的工具镜像。
