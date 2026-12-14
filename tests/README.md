# hep-lab 核心测试

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test smoke
./tools/hep-lab workspace test core --report .hep/evidence/core.json
```

命令使用工作区的 `HEP_NODE`、`HEP_PYTHON`、`HEP_PNPM`、`HARNESS_PYTHON` 和 `PATH`。可用 `--timeout-ms N` 限制单步耗时，`--agent ID` 为独立包套件指定业务智能体。使用 `test mock` 可在已配置本地 Mock 服务的隔离平台上验证真实 HTTP、MCP 工具和资源调用。

本机单元回归可运行 `./tools/hep-lab workspace test unit`，此入口和平台的类型检查、组合合同测试使用 Node 环境。`test node` 调度插件、Runtime 和原生 LFX 验收。H03 原生 LFX 用例由 Node 运行，使用已准备的锁定 LFX 解释器执行 Graph 和 Component。部署、研究和业务回归仍按实际依赖准备测试环境。

隔离工作区、协议样本、组合 Loader 和报告 Loader 由程序仓的 `tests/support/` 提供。控制仓和数据仓的测试从选定的程序根装载这些文件。

`core` 运行公共回归套件。`evaluation-feedback` 可单独验证原生反馈、证据范围、去重、人工确认和用例写入，指定隔离目标时还会在浏览器中验证「评测反馈」页签。端到端验收使用下列 12 个阶段和逐阶段完成条件。

按用户可见功能选择验证时，查阅[平台功能验证目录](features/README.md)。

## 01～12 核心用户旅程

| 用户旅程 | 谁从哪里开始 | 主要活动 | 怎样才算走完，以及如何进入下一阶段 |
| --- | --- | --- | --- |
| **01 平台装配与安装** | 验收先从当前五仓工作树构建并冻结候选包。运维人员接手该批次的安装包和目标部署环境。 | 构建时复用校验通过的缓存。完成环境准备、离线安装、平台启动、登录、数据读取、关键功能访问，验证进程及数据库故障恢复。 | 获得能够稳定运行的平台环境，安装包、实际运行版本和恢复结果能够对应，交给平台管理员进行基础配置。 |
| **02 平台基础配置** | 平台管理员接手已安装的平台。 | 通过统一配置入口完成标准镜像、平台管理助手、模型、MCP 服务、分组、权限及运行参数配置，使用真实模型请求和工具调用验证配置效果。 | 形成配置正确、依赖完整、模型与工具能够正常调用的基础运行环境，为业务智能体接入、开发、评测及后续交付提供支撑。 |
| **03 业务智能体接入与实例创建** | 业务维护者接手已完成基础配置的平台，明确业务目标，选择已有智能体或创建新智能体。 | 确定业务能力范围、来源、版本、镜像、运行配置和接入方式，预览并创建开发实例，验证实例启停、重启及原生业务会话。 | 获得能够正常执行真实业务任务的开发实例，明确智能体业务能力、运行环境及实际装载的 Harness 资产版本，进入开发调试阶段。 |
| **04 Harness 开发与调试** | 业务维护者接手可运行的开发实例及明确的业务能力要求。 | 通过平台界面或管理助手开发、编辑提示词、Skill、工具、知识库、工作流程等 Harness 资产，开展预览、保存、回读、构建、重载和真实会话调试。同步梳理业务能力、典型场景及验收标准，编写或完善评测用例。 | Harness 修改能够稳定生效，实例实际装载版本可核查，失败能够恢复。形成经过初步业务验证的候选版本、业务能力清单、验收标准及初始评测用例集，进入全量基线评测。 |
| **05 全量基线评测与能力摸底** | 评测人员接手完成开发调试的候选版本、业务能力清单、验收标准及已有评测用例。 | 分析业务能力与评测用例的覆盖关系，固定智能体版本、用例版本、模型、配置及执行条件，确保预览与实际执行输入一致。**执行全部已有适用评测用例**，采集真实运行轨迹、决策过程、工具调用、业务结果及资源消耗数据，开展业务判定和独立复核。重复提交能够找回原 Run。 | 形成完整基线 Run、逐用例评测结果、真实运行轨迹、资源消耗基线、业务质量现状、已知问题及评测覆盖缺口。明确哪些能力已经得到验证、哪些能力仍需补充验证，为业务试用、评测体系完善和受控优化提供依据。 |
| **06 业务试用与评测体系完善** | 业务人员接手经过基线评测的智能体、已有评测用例及已识别的业务问题和覆盖缺口。 | 在启用反馈模式的开发实例中开展真实业务任务，通过原生点赞、点踩及所选轮次提交反馈，关联实际运行版本、业务会话、被评回复及授权 Trace。提炼可信业务预期，经业务人员核实确认后转化为正式用例。同时主动补充未覆盖的业务能力、复杂场景、长尾场景、决策分支、边界条件、异常恢复及安全权限场景。划分开发评测集和独立留出集。 | 正式用例写入 `evaluation.md` 并回读验证，对新增或修改的开发评测用例补充原版本基线评测。形成更加全面的评测用例集、业务验收标准、覆盖分析、真实运行轨迹及待解决问题清单，为受控优化提供依据。 |
| **07 问题分析与受控优化** | 业务维护者和平台管理助手接手固定父版本、基线 Run、真实运行轨迹、业务反馈、正式评测用例及待解决问题。 | 复现问题、分析原因、确定优化目标及授权范围，制定改进方案，修改 Harness 资产或相关执行机制，生成并冻结优化候选版本。在相同权限、反馈条件和资源预算下，开展相关用例验证、影响范围评测及增量回归，迭代调整优化方案。独立留出集不得参与优化。 | 形成来源明确、改动可追溯、效果有初步证据、失败可恢复的完整优化候选版本，进入全量回归评测。若当前版本不存在需要优化的问题，可直接进入阶段 08。 |
| **08 全量回归评测与版本复核** | 评测人员接手优化候选版本、原基线版本、持续完善的评测用例集及业务验收标准。 | 固定版本和可比的执行条件，**对全部适用评测用例开展全量回归及配对评测**，覆盖核心业务、历史问题、用户反馈、复杂场景、异常处理和安全权限。对关键场景进行重复验证，并使用独立留出集验证泛化能力。全面采集最终候选版本的真实运行轨迹、业务结果、模型调用及资源消耗数据，复核能力覆盖情况及优化效果归因。 | 确认业务质量达到验收要求，核心业务能力无实质性退化，关键安全要求得到满足，关键能力评测覆盖充分。形成与最终版本严格对应的完整评测结果、业务能力基线、真实运行轨迹、资源消耗基线及独立复核证据。质量不达标则返回阶段 07，覆盖不足则返回阶段 06；达标后冻结版本，进入算力变体生成或直接交付。 |
| **09 算力变体生成与等效性验证** | 业务维护者或研究人员接手阶段 08 形成的已通过充分质量验证的父版本、完整适用评测用例集、业务能力基线、真实运行轨迹、资源消耗基线及业务验收标准。 | 确定目标算力路线和资源预算，充分利用父版本的评测结果与真实运行轨迹，分析业务能力、执行路径、决策点及依赖关系，开展代码化、决策模型化、混合执行等能力转换，生成不同算力形态的候选版本。采用增量生成、局部验证、逐步集成的方法，对最终候选版本**执行全部适用评测用例的配对评测**，进一步补充执行机制变化所涉及的场景，并开展未参与变体生成和调优的独立留出集验证、异常验证、稳定性测试及实际资源消耗测试。 | 在充分的业务能力与场景覆盖基础上，证明算力变体与父版本的业务效果近似等效，核心业务能力和关键安全能力无实质性退化，并达到目标算力及资源预算要求。保留父版本、转换记录、候选版本、能力差异、完整评测证据及资源对照结果。未达标则继续调整、补充评测或保留原执行机制；达标后冻结选定版本，进入交付阶段。没有算力优化需求时，可跳过本阶段。 |
| **10 版本定型与交付** | 交付人员接手阶段 08 或阶段 09 形成的、已经通过充分评测和独立复核的目标版本。 | 固定 Harness 资产、运行程序、依赖、镜像、配置、评测用例版本及交付版本信息。根据实际需求选择平台托管运行或独立运行交付方式，完成独立运行包精简导出、统一配置、离线安装、启动及真实业务验证。核对实际装载版本与评测版本，验证模型、MCP 调用和版本回退能力。 | 形成能够重复部署、独立验证、稳定运行和可靠回退的正式交付版本。确保评测版本、交付版本和实际运行版本一致。平台核心验收须覆盖托管运行和独立运行两种交付方式，完成后交给业务用户和运维人员。 |
| **11 业务运行与运维保障** | 业务用户和运维人员接手已经完成交付验证的智能体及其运行环境。 | 开展日常业务使用、运行监测、任务轨迹查询、实例启停、重启、重载、删除及重新创建，验证已有会话保持与恢复。开展模型和 MCP 配置变更，核查配置作用域、变更前后会话及在途请求。处理运行故障、数据库故障、依赖异常及资源问题，支持离线环境下仅更新标准镜像并指定 Docker 镜像运行。持续收集业务效果、运行问题及用户反馈。 | 智能体能够持续稳定地完成实际业务任务，各类运维操作的真实结果能够回查，故障能够按约定恢复，配置及镜像更新实际生效。持续积累真实业务场景、运行轨迹、新需求、新问题及用户反馈，作为下一轮工程改进的输入。 |
| **12 持续演进与再次交付** | 业务维护者和平台管理助手接手实际运行中产生的新需求、新问题、新反馈、资源优化需求及当前正式运行版本。 | 根据问题性质返回相应阶段：新增业务能力返回阶段 04，评测覆盖不足或用户反馈返回阶段 06，质量问题返回阶段 07，算力优化需求在满足阶段 08 前置条件后进入阶段 09。同步完善 Harness 资产、业务验收标准、评测用例和运行轨迹，开展新一轮开发、评测、优化及交付。 | 新版本经过全量适用用例回归、独立复核及实际交付验证后，受控替换旧版本。保留版本演进关系、业务能力变化、质量与资源对照结果及回退能力，重新进入阶段 11，形成持续演进闭环。 |

## 调度与证据

### 01 单独验收

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --journey 01 \
  --report .hep/evidence/journey-01.json
```

终端通过标准错误实时显示构建和验收进度。标准输出保留最终 JSON，可重定向保存。

01 先为当前五仓工作树构建新的平台 ZIP。构建复用通过身份校验的 Runtime、镜像构建层和离线依赖。提供 `--release` 时可复验具有 01 来源回执、且五仓代码仍与回执一致的候选包。

当前 ZIP 的内嵌清单用 `package.deployLayout=tooling-deploy-v1` 声明部署工具归属。验收核对工具入口、安装脚本、包声明和公开启动器，拒绝混入旧工具目录。读取历史介质时按该介质的 schema v1 原清单选择旧布局，续跑时从原安装树执行同批工具。

驱动在报告目录下创建私有安装、HOME 和 PostgreSQL。管理端和业务网关分别监听本机 Docker bridge 的独立端口，以便后续托管实例访问平台的 MCP 出口。驱动用同一安装完成启动、登录、数据读取、平台进程和数据库恢复，再核对网关监听、原会话和工作区身份，保存交接回执并停止本次测试启动的服务。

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

03 承接同批私有安装与 02 的配置回执。先使本机 `mock_service` 的资产服务可从 Docker 私网访问，再通过平台入口隔离本次 Mock 测试的 MCP 来源。驱动使用 `security-operations-expert-mock`，记录创建预览、实例启停重启、实际装载的 Harness 和原生业务会话结果，通过后将运行中的专用实例交给 04。配置和实例都保留在本次私有安装中。

03 从交接的私有安装读取业务资产清单，要求其中登记 `security-operations-expert-mock`，并存在对应的 `harness.yaml`。缺少该资产的批次会在创建实例前报告 `blocked`。本阶段仅开放固定资产 ID 的本机只读 Mock 查询。其他业务能力由对应的旅程用例和经过核对的 Mock 绑定验收。正式签发要求同批全部旅程通过。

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
  --holdout <独立冻结目录> \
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
"$HEP_NODE" tools/test/assistant-behavior.mts --handoff <01通过报告> \
  --mode baseline --output <新基线目录>
# 在本次私有安装装载候选版管理规则后运行
"$HEP_NODE" tools/test/assistant-behavior.mts --handoff <01通过报告> \
  --mode candidate --baseline <基线目录>/observations.json --output <新采集目录>
"$HEP_NODE" tools/test/assistant-behavior.mts --observations <采集目录>/observations.json \
  --assessment <独立复核JSON> --output <新复核目录>
```

独立复核 JSON 包含 `reviewer`、候选 `observations.json` 的 `observationsSha256` 及逐用例 `cases`。每项填写 `id`、`state`（`pass`、`fail` 或 `inconclusive`）和依据 `reason`。复核助手的答复、工具回执、实际写入及用户能否按回复完成操作。原始会话采集由独立复核给出最终结论。

局部改进可在候选命令中重复使用 `--case <用例编号>`。分项记录只用于复测所选场景，完整候选复核使用全量采集。

在同一次私有安装执行 07 单项验收时，可传入 `--assistant-behavior-report <复核目录>/result.json`。通过的复核结果随问题分析回执封存，核对实际工作区、管理规则、Skill、参考资料摘要、Profile 和模型。常规 07 业务对照及新建独立安装的整批验收按各自的业务证据出具结论。采用改动后的管理规则前，另核对管理助手行为复核是否通过。

在已装载按需源码诊断策略的隔离平台上，可用 04 报告预览同一只读 Mock 用例的两条开发对照评测。加 `--execute` 才会提交真实评测。两组固定同一父版本、模型、镜像和 Mock 访问范围，并分别完成独立业务复核。

```bash
source ./tools/hep-env.sh --inherit
"$HEP_NODE" tools/test/optimization-diagnosis-pair.mts \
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

独立验收上下文使用同批私有协调器，执行原版、候选和留出三臂。已有运行目录只复用通过完整核验的臂。复核真实原件后，驱动从开发复验、三臂和独立判定生成正式 `--regression-proof` 索引。

```bash
"$HEP_NODE" tools/test/regression-independent-journey.mts run-all \
  --handoff <06或07通过报告> --setup <私有协调器目录> \
  --holdout <同批独立冻结目录> --output <三臂证据目录> --execute
"$HEP_NODE" tools/test/regression-independent-journey.mts seal-proof \
  --handoff <同一前序报告> --setup <同一协调器目录> --runs <三臂证据目录> \
  --development-report <08开发复验报告> --review <独立验收结论> --output <正式索引JSON>
```

本批两条隔离 Mock 留出的局部复核可用 `tools/test/regression-holdout-probe.mts --handoff <04报告> --holdout <留出目录> --output <新证据目录>`。加 `--execute` 才运行模型。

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

使用 [旅程 MCP 地址切换](../tools/test/journey-mcp-loopback.mts)读取平台管理接口的有效配置，将 MCP 服务地址中的 `172.16.138.*` 主机临时改为 `127.0.0.1`。协议、端口、路径和服务 ID 沿用原登记。回读当前地址与运行投影后执行验证。结束、失败或取消时复原原地址，并回读 MCP 服务和分组配置。隔离安装时在当批平台上执行这项切换。

### 01～12 整批验收

在本次验收专用的工作区和平台上运行。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test journeys --chain --release <已完成发布目录> \
  --holdout <独立冻结目录> \
  --report .hep/evidence/journeys.json
```

命令使用一次私有安装，逐阶段验证原始报告、交接摘要和运行身份，遇到首个未通过阶段停止。整批报告保留各阶段的结果与 SHA-256。用 `--journey-target` 指向既有隔离平台可执行分项诊断。各目标架构分别保留安装包摘要和实际运行回执。

补齐停点所需证据后，在同一候选包和同一报告路径上续跑。阶段 06 使用预先冻结的 `--holdout`，历史人工复核可继续输入 `--feedback-review`。阶段 08 可传入 `--regression-proof`，后续阶段也可传入对应的独立证据。调度器重新计算已通过阶段的原报告和检查项摘要，复核连续交接，再从第一个未通过阶段开始。每次继续前的汇总保存在 `chain-attempts/`，原单项回执仍位于各自的运行证据目录。

```bash
./tools/hep-lab workspace test journeys --chain --resume-chain \
  --release <原候选包> --report <原整批报告> \
  --holdout <独立冻结目录>
```

JSON、HTML、Markdown 摘要及逐步骤日志保存同次运行的结果。报告副本和证据写到 `<报告名>.logs/<运行ID>/`，旧报告仍可按原路径回查。报告和日志避免记录凭据原值。

逐阶段依据上表的完成条件验收。公共套件、单个 Run 和局部浏览器验证作为对应阶段的证据。前置条件不可用时记录 `blocked`，已有证据尚不足以判断阶段完成时记录 `inconclusive`，观察到错误时记录 `fail`，完成条件有完整同批证据时记录 `pass`。阶段 07 和 09 的业务分流条件见上表，分流本身不构成该阶段的执行证据。

当前 `journeys` JSON 使用 `schemaVersion: 3`。01 至 12 均为必验，每个阶段的 `checkpoints` 记录实际检查、状态和同次证据文件。回执记录证据 SHA-256。任一必验检查失败、受阻或未取到证据时，该阶段无法通过。公共套件的结果单独记录。阶段 07 和 09 是项目必须验收的路径，可用有对应需求的专用场景执行。

在候选包测试完成后，正式签发使用同批通过报告。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab release --release <候选批次目录> --report .hep/evidence/journeys.json
```

签发核对五仓提交、工作区锁、架构、目标环境、Runtime、平台 ZIP、原始报告和同次证据摘要，并在候选目录写入 `evidence/journey-acceptance.json`。候选打包时生成 `C-CFG-02/03/04` 的原始检查记录，签发再核对其程序提交、检查器版本和执行范围。每次正式签发均要求 12 条旅程通过并回查各阶段的原始报告。

### 临时验收环境的清理

- 离线安装和同批组件复验会先核对已登记的旧批暂存，再为本次解包登记独立目录。安装前按 ZIP 清单分别检查解包盘和安装盘的空间及文件节点。安装退出时回收已登记且无引用的解包目录，回执随验收报告保存。阶段 02–12 继续读取原安装 HOME、PostgreSQL 和同批报告。
- 手动盘点使用 `./tools/hep-lab gc --operations --dry-run`，加 `--apply` 重新核对并回收到期或失去进程的已登记暂存。旧式 `RESOURCE.json` 批次按原归属单独复核。`./tools/hep-lab platform doctor storage --control-root "$PWD"` 查看验收目录逻辑容量和所在文件系统的可用空间。
- 开始前记录本批次目录、所用源码与配置摘要、预估空间。创建进程、容器和卷时补记其标识。使用当前源码验收时，优先隔离构建输出、HOME、数据库和端口，并复用可校验的只读依赖。需要复制整套依赖时，在验收记录里写明原因和实际占用。同批后续阶段复用仍需交接的临时环境。
- 成功、失败或取消时，先把所需报告、日志、摘要和复跑依据保存在临时环境之外，并确认可读。再按登记的 Docker 容器、镜像、网络与卷的身份停止服务、解除挂载，回收本批创建且已无引用的对象、解包目录和构建暂存。清理网络与镜像前一并核对已停止容器的配置。已登记的 Git 临时工作树从各所属仓用 `git worktree remove` 移除，普通验收副本按登记路径定向删除。保留其他批次、共享缓存、发布包和原始证据。
- 验收脚本应让退出清理覆盖成功、失败和取消。异常中断后，续跑前先核对上次目录及残留进程、挂载和卷。收尾时用 `du -sh` 核对 `.tmp/operations/` 的剩余暂存和 `.hep/operations/` 的批次记录，把已回收资源和残留写入报告。确需保留用于后续阶段或排障时，记录具体路径、占用、引用方、用途和回收日期。

### 评测与迭代的驱动输入

- 05 的 `evaluation` 填写 `agent` 和唯一完整基线 `commits`。驱动读取固定来源的全部适用用例，并核对预览与封存 Run 的用例集合。
- 06 的 `feedback` 填写隔离智能体 `agent`、启用反馈的匿名开发实例 `instance` 及完整来源 `commit`。驱动使用 `zz-test-` 临时 Harness 和 `ephemeral` 保留类，核对原生提交、页面确认、用例回读及固定基线补跑。只有历史反馈 `id` 时，回读和复测作为分项证据。
- 07 的 `improvement` 填写 `agent`、固定父版和候选的 `commits`、开发集 `cases`、`editPath` 及 `improvement_evidence.budget`。优化验证使用开发用例。
- 08 从正式交接读取基线、候选、开发集和独立留出集。全量配对须核对两侧同一适用用例集合和逐用例冻结摘要。
- 旧驱动的 `--journey 09 --preview-variant-pair` 读取 `variants.agent`、两个固定 `commits` 和明确的 `cases`，只核对两侧冻结预览。正式 09 使用同批 08 报告。

单项复验可在使工作区环境生效后执行 `"$HEP_NODE" tools/test/research-journeys.mts --journey 06 --target <隔离平台目标JSON> --output <新证据目录>`。`--journey` 可选择 05、06 或 07，09 的预览专项另加 `--preview-variant-pair`。06 单项可将 `feedback.browser` 设为 `host`，记录系统浏览器和 Playwright 来源。同批验收使用锁定的工具镜像。
