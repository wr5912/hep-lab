# hep-lab 核心测试

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test smoke
./tools/hep-lab workspace test core --report .hep/evidence/core.json
```

命令使用工作区的 `HEP_NODE`、`HEP_PYTHON`、`HEP_PNPM`、`HARNESS_PYTHON` 和 `PATH`。可用 `--timeout-ms N` 设置单步等待限制，`--agent ID` 为独立包套件指定业务智能体。使用 `test mock` 可在已配置本地 Mock 服务的隔离平台上验证真实 HTTP、MCP 工具和资源调用。

`workspace test python` 调度管理方法的[跨仓合同测试](test_method_contracts.py)及 HOME 各 Skill 自有测试。`workspace test node` 调用业务仓的 `pnpm test`，覆盖报告构建工具和各智能体的行为回归。

本机单元回归可运行 `./tools/hep-lab workspace test unit`，此入口和平台的类型检查、组合合同测试使用 Node 环境。`test node` 调度插件、Runtime 和原生 LFX 验收。H03 原生 LFX 用例由 Node 运行，使用已准备的锁定 LFX 解释器执行 Graph 和 Component。部署、研究和业务回归仍按实际依赖准备测试环境。

隔离工作区、协议样本、组合 Loader 和报告 Loader 由程序仓的 `tests/support/` 提供。控制仓和数据仓的测试从选定的程序根装载这些文件。

按功能定位回归入口和判据见 [32 组功能验证](features/README.md)。

`core` 运行公共回归套件。`evaluation-feedback` 可单独验证原生反馈、证据范围、去重、人工确认和用例写入，指定隔离目标时还会在浏览器中验证「评测反馈」页签。端到端验收使用下列 12 个阶段和逐阶段完成条件。

## 01–12 核心用户旅程

第 3 版合同使用 `security-operations-expert`。每阶段实际操作一次代表性样例，固定查询本机模拟资产 9106，期望回读主机名 `mock-app`。

| 阶段 | 实际操作 | 通过条件 |
| --- | --- | --- |
| 01 隔离安装与登录 | 离线安装平台，在私有部署中初始化 `admin` 和 `superadmin` 并分别登录 | 读回两位管理员的角色、同批私有工作区、标准镜像和数据库身份 |
| 02 模型与服务配置 | 配置标准镜像与 DeepSeek Flash，暂存原 MCP 配置并切换至回环地址 | 读回有效模型与 MCP 运行配置，只开放样例所需的本机 Mock 查询 |
| 03 业务实例与会话 | 创建固定原版的托管实例，运行一次原生会话 | 真实模型完成查询，Mock 回执与最终答复一致 |
| 04 编写与重载 | 在私有安装内更新指令、重载 Harness、写入一个用例 | 读回更新后的 Harness 摘要和用例原文 |
| 05 基线评测 | 在原版运行刚写入的用例 | Run 封存并通过，只读 Mock 轨迹可回查 |
| 06 业务反馈 | 对阶段 03 的回复提交一次原生反馈 | 读回评分、反馈登记和候选用例预览 |
| 07 生成受控候选 | 基于固定模板明确模拟来源并固定候选 | 候选可回读，父提交与原版一致 |
| 08 样例回归 | 候选执行同一个用例 | 同一用例、独立 Run。05 和 08 均通过完整复核并核实目标模型调用。08 和 12 的最终答复须明确声明数据来自模拟服务，05 已声明时记为保持，否则记为改善 |
| 09 低算力变体 | 登记并运行预置的低算力只读变体 | 实际取得 Mock 数据，原生记录显示零模型调用 |
| 10 托管与离线交付 | 核对原版托管实例，使用同一原版的独立包实际安装与查询 | 读回版本、标准镜像 ID、架构、指纹与同一原始归档 SHA-256 |
| 11 实例运维 | 重启原版托管实例 | 实际容器代次更新，原会话及请求可读 |
| 12 隔离版本切换 | 在同一托管实例切到候选并运行查询 | 实际加载候选版本，业务查询成功 |

先准备同一批次的平台包与独立离线包。候选打包在旅程外执行，离线目标环境由数据仓部署配置指定。已有同批介质时直接指定发布目录，也可加 `--standalone-archive` 提供经核对的配套 ZIP。独立包需要本机回环 Mock 的验收配置，真实模型凭据在隔离安装内配置。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab package --release-candidate --environment <离线环境> \
  --resilience-report <通过的报告.json> --kind all \
  --agent security-operations-expert --journey-standalone
./tools/hep-lab workspace test journeys --chain --release <候选批次目录> \
  --report .hep/evidence/journeys.json
```

启动前检查两份介质、模型凭据、本机 Docker 和 `mock_service` 健康状态。默认用相同的候选与报告路径续跑，复核已通过阶段后继续首个未通过阶段。评测和实例操作回查原 ID，确定失败后才允许下次重新提交。显式加 `--restart` 可从 01 开始新一轮。

默认限制单步连续五分钟无进展等待，可用 `--timeout-ms` 调整。心跳显示当前操作与用时，整轮没有固定截止时间。认证、权限和参数错误立即返回，短暂查询失败最多重试三次。

02 把私有安装服务清单内的 HTTP(S) 主机改为 `127.0.0.1`，仅在本轮使用的只读资产 MCP 上启用 Mock。结束、失败或收到可处理的中断信号时，通过平台入口恢复原配置并回读运行投影。进程被强制终止时，续跑在执行新阶段前先核对原配置恢复。恢复失败会使整批无法通过。

成功后自动清理隔离实例、测试数据库和安装副本，保留用于签发的报告和原件。未完成批次保留续跑需要的运行状态。可用 `./tools/hep-lab gc --journey .hep/evidence/journeys.json --dry-run` 预览单轮清理，再以 `--apply` 执行。指定旧运行时，使用对应证据目录中的原始 `report.json`。

签发使用同一套主路径。报告使用 `schemaVersion: 3` 和 `journeyContractVersion: 2`。签发复核两份 ZIP、五仓提交、离线 Runtime 原件、每阶段原始回执以及 MCP 恢复。预览加 `--dry-run`。

```bash
./tools/hep-lab release --release <候选批次目录> --report .hep/evidence/journeys.json
```

## 单项深度诊断

需要故障演练、浏览器复核、全量评测、独立留出、组合运维或回退时按需选择。下列入口使用单项深度检查合同。

### 01 离线安装与故障恢复

```bash
./tools/hep-lab workspace test journeys --journey 01 --release <已备候选批次> \
  --report .hep/evidence/journey-01.json
```

验证私有平台与 PostgreSQL 的故障恢复。阶段 01 使用显式候选包，在控制仓 `.tmp/work/` 下登记本次解包暂存。显式传入 `--scratch-root` 时，须指向同一个登记根。

### 02 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 02 \
  --handoff .hep/evidence/journey-01.json \
  --report .hep/evidence/journey-02.json
```

02 接续通过验收的 01 私有安装。保持 01 原报告、同次证据目录和安装目录可读。配置驱动通过产品入口保存并回读标准镜像、管理助手模型、MCP 分组、权限和运行参数，并在本次私有平台执行真实模型与本机 Mock 只读工具请求。交接回执记录实际工作区、已验证的配置和依赖身份，供 03 使用。

### 03 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 03 \
  --handoff .hep/evidence/journey-02.json \
  --report .hep/evidence/journey-03.json
```

03 承接同批私有安装与 02 的配置回执。驱动固定使用 `security-operations-expert`，记录创建预览、启停重启、实际装载的 Harness 和原生会话。`mock_service` 的资产查询通过私有平台网关供业务容器使用。通过后将运行中的专用实例交给 04。

### 04 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 04 \
  --handoff .hep/evidence/journey-03.json \
  --report .hep/evidence/journey-04.json
```

驱动沿 03 回执接续私有 Mock 开发实例，通过平台预览、保存、回读及构建 Harness，发起重载、重启并核对原生会话和实际装载，验证拒绝过期修改后的恢复。通过后向 05 交接固定候选、业务能力范围和原生评测目录，包含当前 `fast` 用例集合、评测文件摘要及参考用例回读。

### 05 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 05 \
  --handoff .hep/evidence/journey-04.json \
  --report .hep/evidence/journey-05.json
```

驱动核对 04 固定候选的完整用例目录，逐项确认当前 Mock `fast` 用例的适用条件。隔离接线缺少适用用例时，驱动保存 `baseline-coverage.json` 并阻塞提交。浏览器启动使用同一份已冻结的适用用例与输入。服务端受理后驱动丢弃浏览器回执，核对刷新后只查询原 Run、切换版本不丢焦点，以及原记录链接可达。之后单独验证接口重复提交返回同一 Run，并核对封存输入、逐例轨迹、资源统计和独立业务复核。交接回执保留环境范围和逐能力缺口。

### 06 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 06 \
  --handoff .hep/evidence/journey-05.json \
  --report .hep/evidence/journey-06.json
```

06 核对 05 的同批候选、封存基线、独立复核和完整资源计量。试用回执关联原生评分、所选轮次和授权 Trace。当前 Mock 快评可按已封存用例和原生反馈实际输入核对证据关联。正式快评试用仍缺原生试用和复核接线，驱动会在启动旧试用前报告阻塞。验收前由独立验收上下文冻结留出目录。正式交接核对开发与留出的分集和原版本的补充基线。历史人工复核可用 `--feedback-review <复核JSON>` 继续原试用。

### 07 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 07 \
  --handoff .hep/evidence/journey-06.json \
  --report .hep/evidence/journey-07.json
```

07 使用 06 的同批正式报告，核对业务确认、已冻结的开发集以及原版本的补充基线。独立留出在优化流程仅提供编号和冻结摘要。受控优化须绑定可复现的问题与本轮授权范围。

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

### 08 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 08 \
  --handoff .hep/evidence/journey-07.json \
  --holdout <独立冻结目录> \
  --report .hep/evidence/journey-08.json
```

08 核对同批交接、两侧固定版本和用例分集。留出目录内的 `manifest.json` 和 `evaluation.md` 与 06 记录的编号和 SHA-256 对应。06 已正式通过且确认无需优化时，可直接传入 06 报告，两侧使用同一固定 Harness 分别执行。关键场景以独立 Run 重复验证。

本批两条隔离 Mock 留出的局部复核可用 `tests/regression-holdout-probe.mts --handoff <04报告> --holdout <留出目录> --output <新证据目录>`。加 `--execute` 才运行模型。

### 09 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 09 \
  --handoff .hep/evidence/journey-08.json \
  --report .hep/evidence/journey-09.json
```

09 从同批通过的 08 报告核对冻结父版、用例、真实轨迹和资源基线。本地正式验收走纯代码低算力变体，业务执行的模型调用和 Token 预算均为零，无需 GPU 或训练服务器。未指定 `--variant-evidence` 时，驱动在同批私有平台生成或恢复原变体，核对固定登记和实际装载，执行一个固定本地 Mock 资产查询，再按该实例 ID 清理。登记、原生调用与计量、清理分别留存回执。接续完整验收时由 `--variant-evidence` 提供全量配对、独立留出、异常和稳定性证据。没有算力优化需求时，08 可直接交接给 10。

### 10 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 10 \
  --handoff .hep/evidence/journey-09.json \
  --report .hep/evidence/journey-10.json
```

未选算力变体时使用同批通过的 08 报告。托管与独立交付使用同一评测版本，分别回查对应镜像、实际装载资产及业务、模型、MCP 和回退回执。已有同版本离线包可用 `--standalone-archive` 复用。离线资源就绪时，默认在本次证据目录生成固定候选的独立介质，校验随包摘要和同批安装器后再运行。

传入低算力变体的 09 报告时，旅程会在同一托管地址和同一独立地址依次运行变体、08 固定父版及重新部署的变体。父版须通过真实模型与固定只读 Mock 验证，变体须验证零模型调用并返回相同业务结果。可用 `--rollback-archive` 复用 08 固定父版的离线包，否则从该固定来源生成。已有回退原件可用 `--delivery-recovery-evidence` 复核。

### 11 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 11 \
  --handoff .hep/evidence/journey-10.json \
  --report .hep/evidence/journey-11.json
```

11 以同批 10 交接中最终装载的托管、独立实例为运维对象。组件更新的回执按阶段回读原生会话文件，核对起始基线，并封存这些文件的摘要。

### 12 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 12 \
  --handoff .hep/evidence/journey-11.json \
  --report .hep/evidence/journey-12.json
```

12 从 11 的正式运行记录读取可回查输入，按需求类型回到 04、06、07 或 09。验收还需执行相应开发、全量回归、再交付、受控切换与回退。再交付驱动的 `--adoption` 接收本批正式采纳目录，在切换后自动生成供 `--iteration-evidence` 读取的 `continuation-input.json`。同一命令在上次切换已经完成时可复用原输出目录，核对三段回执后补封存索引。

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
