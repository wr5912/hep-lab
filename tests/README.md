# hep-lab 核心测试

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test smoke
./tools/hep-lab workspace test core --report .hep/evidence/core.json
```

## 按功能选测

在[功能索引](features/index.json)按 BF 编号查 `suite`，执行 `./tools/hep-lab workspace test <suite> --report .hep/evidence/<批次>.json`。环境、依赖和测试文件由[测试驱动](runner.mts)解析。按用例编号定位第 21 章同名标题，如 `#AS01`。原文关联与项目补充关联分列。`checkpointLinks` 指向[深度诊断](journey-deep.mts)，签发使用[主路径](journey-contract.mts)。

`smoke` 离线核对已冻结的来源、套件、插件和检查点。来源变更时执行 `node tests/features/baseline.mts <v4.4资料目录>`，按清单重读两章，核对标题、用例和原始关联后再更新来源摘要。运行映射检查无法代替实际功能验证。

手工复核时保存同批源码、配置、运行身份与回执，分别标注静态、Mock、真实模型和外部业务结果。

| 验证点 | 执行入口 |
| --- | --- |
| Cordis 插件和业务合同 | `./tools/hep-lab check --changed --strict`，结合下方功能索引执行受影响的 Node 测试 |
| 原生 DSH 集成 | 程序仓的 `packages/tooling/hep-deploy/test/profile/prepare.test.mts` 核对原生合成。用 `./tools/hep-lab platform test resilience --scenario model-429` 执行真实 DSH 会话、模拟上游和原生审批 |
| 系统故障 | `./tools/hep-lab platform test resilience --scenario <场景>` 定向回归。正式候选统一执行下面的完整八项 |
| 正式介质与站点恢复 | 从同批正式 ZIP 安装，记录实际进程、HTTP、systemd、Git 与数据库。在同一 DSH Session 核对历史、继续推理和工具副作用 |

- 写入、升级、恢复只用隔离目标。先确认备份可恢复，记录切换前的对象、引用、配置与新增数据处理方式。重跑不能重复写入，拒绝后无部分写入。回退后验证原数据与关联仍可读。
- 关联会话、工具调用、原 Run 与业务回读。验证跨账号、跨实例和过期授权被拒绝，丢失回执时先核对原操作。模型参与查实际请求，标明无模型执行。
- 对照制品、实际镜像和加载版本，分别核验托管、独立、离线及重启后状态。恢复测试授权、地址和绑定，只清理本批资源。续跑材料标明用途与回收日期。

## 01–12 核心用户旅程

从[旅程合同](journey-contract.mts)读取当前阶段、检查点和版本。固定 `security-operations-expert`，真实模型使用本地 Qwen3.8-27B（http://172.16.138.233:8000/v1，推理强度 off）。上游使用本机 Mock，资产 9106 应返回 `mock-app`。按原证据区分真实模型、模拟业务和无模型执行。

同一候选要有完整平台包、独立包、对应的恢复演练报告及两个插件仓签名标签对应的冻结原件。先检查离线目标环境、Docker 和 Mock 服务。候选打包后可先用 `release --release <候选批次目录> --preflight` 校验七仓来源和实际介质，再运行主路径。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab platform test resilience --release-evidence --report <通过的报告.json>
./tools/hep-lab package --release-candidate --environment <离线环境> \
  --resilience-report <通过的报告.json> --kind all \
  --agent security-operations-expert --journey-standalone
./tools/hep-lab workspace test journeys --chain --release <候选批次目录> \
  --report .hep/evidence/journeys.json
```

启动前检查两份介质、模型凭据、本机 Docker 和 `mock_service` 健康状态。默认用相同的候选与报告路径续跑，复核已通过阶段后继续首个未通过阶段。评测和实例操作回查原 ID，确定失败后才允许下次重新提交。显式加 `--restart` 可从 01 开始新一轮。

默认限制单步连续五分钟无进展等待，可用 `--timeout-ms` 调整。心跳显示当前操作与用时，整轮没有固定截止时间。认证、权限和参数错误立即返回，短暂查询失败最多重试三次。

02 把私有安装服务清单内的 HTTP(S) 主机改为 `127.0.0.1`，仅在本轮使用的只读资产 MCP 上启用 Mock。结束、失败或收到可处理的中断信号时，通过平台入口恢复原配置并回读运行投影。进程被强制终止时，续跑在执行新阶段前先核对原配置恢复。恢复失败会使整批无法通过。

成功后自动清理隔离实例、测试数据库和安装副本，并解除该安装的 Runtime 镜像引用。共享镜像交由 Runtime 回收命令复核，签发报告和原件继续留存。未完成批次保留续跑需要的运行状态。可用 `./tools/hep-lab gc --journey .hep/evidence/journeys.json --dry-run` 预览单轮清理，再以 `--apply` 执行。指定旧运行时，使用对应证据目录中的原始 `report.json`。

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

### 旅程验收的 MCP 上游

旅程使用已登记的 MCP 服务及分组。整批入口先核对 `mock_service` 的 `ai-soc-master` 在 `127.0.0.1:18087` 和 Docker 网桥上的健康状态，再核对本地模型目录。业务阶段通过实际 MCP 调用采集工具回执。知识库 `ai-knowledge` 使用 `127.0.0.1:18140/mcp/ai-knowledge`。

使用 [旅程 MCP 地址切换](journey-mcp-loopback.mts)读取平台管理接口的有效配置，将 MCP 服务地址中的 `172.16.138.*` 主机临时改为 `127.0.0.1`。协议、端口、路径和服务 ID 沿用原登记。回读当前地址与运行投影后执行验证。结束、失败或取消时复原原地址，并回读 MCP 服务和分组配置。隔离安装时在当批平台上执行这项切换。

### 评测与迭代的驱动输入

- 05 的 `evaluation` 填写 `agent` 和唯一完整基线 `commits`。驱动读取固定来源的全部适用用例，并核对预览与封存 Run 的用例集合。
- 06 的 `feedback` 填写隔离智能体 `agent`、启用反馈的匿名开发实例 `instance` 及完整来源 `commit`。驱动使用 `zz-test-` 临时 Harness 和 `ephemeral` 保留类，核对原生提交、页面确认、用例回读及固定基线补跑。只有历史反馈 `id` 时，回读和复测作为分项证据。
- 07 的 `improvement` 填写 `agent`、固定父版和候选的 `commits`、开发集 `cases`、`editPath` 及 `improvement_evidence.budget`。优化验证使用开发用例。
- 08 从正式交接读取基线、候选、开发集和独立留出集。全量配对须核对两侧同一适用用例集合和逐用例冻结摘要。
- 旧驱动的 `--journey 09 --preview-variant-pair` 读取 `variants.agent`、两个固定 `commits` 和明确的 `cases`，只核对两侧冻结预览。深度诊断 09 使用深度诊断 08 的报告。

单项复验可在使工作区环境生效后执行 `"$HEP_NODE" tests/research-journeys.mts --journey 06 --target <隔离平台目标JSON> --output <新证据目录>`。`--journey` 可选择 05、06 或 07，09 的预览专项另加 `--preview-variant-pair`。06 单项可将 `feedback.browser` 设为 `host`，记录系统浏览器和 Playwright 来源。对应的浏览器深度诊断可使用锁定的工具镜像。
