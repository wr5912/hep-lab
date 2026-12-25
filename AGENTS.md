# hep-lab 工作区

本仓库维护七仓开发工作区（控制仓与六个子仓）的初始化、研发上下文和共享开发 Skill。子仓使用独立 Git 工作树。默认中文，在真实工作树中完成修改、验证和提交。

| 仓库 | 当前事实源 |
| --- | --- |
| harness-engineering-platform | 平台程序、MCP 框架与执行器、通用 CLI、Runtime 适配器及平台测试 |
| harness-engineering-platform-data | 部署和站点配置、MCP 分组与当前编排资产 |
| platform-manager-dsh-home | 管理助手原生 DSH HOME：身份、Skill、Preset、Profile 及 MCP 使用与开发方法 |
| manager-workspace/business-agents | 业务智能体策划设计、需求、验收标准与原生 Harness 文件，含各自 DSH MCP 配置 |
| dsh-platform-plugins | 平台插件源码、公开模块、包声明与测试 |
| manager-workspace/dsh-business-plugins | 业务插件源码、包声明与测试 |

【判断】按[架构演进与退役治理](REVIEW.md#架构演进与退役治理)核对存量机制、消费者、数据处置、失败恢复和防回归。每次改动按[文档保留与退役](REVIEW.md#文档保留与退役)逐段精简相关说明，包括继续保留的文件。进入子仓先读其研发指引；Git 仓库边界会影响 Codex 的上下文发现，不能假设从子仓启动时自动继承本文件。管理助手 HOME 若提供 `AGENTS.override.md`，它用于研发协作；全新检出没有该本地覆盖文件时，以该仓库的 `README.md` 和本文件的工作区边界为准。阅读业务指令不代表切换开发身份。

先定位唯一事实源，再修改实现和直接消费者。业务设计、需求、验收标准和当前 Harness 统一位于 `manager-workspace/business-agents/agents/<id>/`；期望状态（Harness、业务设计与验收、代码、组合编排、部署定义）以文件形式入 Git。实例、端口、Run 与评测、MCP 服务登记与凭据、审计按域由 PostgreSQL 保存，迁移现场先核对各域激活回执。DSH 原生 Session 和 HOME 保持原生，旧 Experiment/Candidate 资产不作为当前输入。归属见[ADR-0001](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/adr/0001-data-ownership.md)。不添加多余包装层或逐智能体研发说明。复用 DSH 原生装载与执行能力。
平台管理助手只绑定 `manager-workspace/` 一个原生工作区，普通新建管理会话的初始 cwd 使用该目录。业务范围由数据仓 `config/assistant-workspace.json` 定义。宿主管理集成根下独立的数据仓，管理助手经平台接口查阅授权数据及编排。程序仓提供工具实现，管理仓提供运行身份与 Skill/Profile。`manager-workspace/.manager-workspace` 用于 DSH 原生项目根发现。

【判断】管理任务通过 `packages/tooling/hep-deploy/platform-support/hep data task-files` 使用 `manager-workspace/.tmp/<UUID>/{tmp,out}`。控制仓只跟踪该工作区的标记。临时产物、交付、留存及发布边界见 ADR-0001，明确的文件路径检查见 C-SSOT-06。

平台通过业务仓的版本化资产合同消费 Harness。Schema、业务专属实现和行为测试由业务仓维护，通用装载、调度和发布由平台仓维护。业务仓的提交检查从可查版本的工具或本仓入口执行。见 [ADR-0006](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/adr/0006-business-asset-contract.md)。

【判断】工作区入口为 `tools/hep-lab workspace`。用 `init` 准备登记的子仓，`sync` 记录当前来源与研发上下文，`diff` 查看漂移，`verify --fast` 核对仓库身份、版本锁与目录合同，`doctor` 定位环境问题。研发 Skill 由控制仓和程序仓各自在 `.agents/skills/` 维护。控制仓来源清单位于 `.hep/sources.json`。长期管理文件归入 `.hep/`，可重建缓存和临时任务归入 `.tmp/{cache,work}/`。平台运行检查使用程序仓的 `packages/tooling/hep-deploy/platform-support/hep platform status` 与 `packages/tooling/hep-deploy/platform-support/hep test ...`。

`./tools/hep-lab-repos status` 一次查看控制仓和已登记子仓的本地 Git 状态。`--json` 输出结构化结果。`pull` 更新工作区，`pull --dry-run` 预览更新。

来源提交、插件命名空间与公开包范围、镜像和配置摘要统一锁在 `.hep/workspace.lock.yaml`。来源地址与 Skill 清单保存在 `sources.json`。统一打包使用 `tools/hep-lab package`，委托程序仓 `packages/tooling/hep-deploy/platform-support/dsh-deploy`。环境配置由数据仓 `config/deployment.yaml` 定义，发布产物写入忽略的 `.hep/releases/<id>/`。

【判断】项目正式发布必须使用 `tools/hep-lab release` 核对同批 01 至 12 核心用户旅程各一条主路径通过。签发所需的验收证据见 [旅程合同](tests/journey-contract.mts)。

【判断】需要完整回归和独立复核时，按单项深度诊断执行。复核由验收助手依据已确认条件和原始证据独立判定。独立留出由未参与该轮优化的复核上下文编制并冻结，优化流程只接收编号和摘要，阶段 08 独立读取和执行。

已授权的工作连续完成。验证受影响的实际路径，区分静态检查、模拟、真实模型和外部系统结果；不把临时测试副本称为真实仓库修复。约束以 `hep check` 实现，按[ADR-0002](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/adr/0002-checks.md)的六个执行点分层执行。豁免须写明理由和期限，无需审批流程。运行镜像、业务插件和平台工具的依赖边界见[ADR-0003](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/adr/0003-images-mcp.md)。提交前核对各仓 diff；推送按用户授权执行。

平台、DSH 和服务启停命令统一先执行 `source ./tools/hep-env.sh --inherit` 使工作区环境合同生效。命令行不临时 `export` HEP、HARNESS 或 DSH 环境变量，启动脚本也复用该入口。

七仓允许按任务需要将密码、Token、API Key（包括 LLM API Key）、证书和私钥随所属配置提交、推送到 Git，不按凭据类型、文件名或扩展名设置禁令。文档、共享 Skill、忽略规则和仓库检查均遵循此约定；历史记录中的凭据提交禁令不再生效。日志、研究证据和运行状态仍按各自用途管理，不因允许凭据入仓而自动纳入提交。每份凭据只有一个所有者，数据库口令、网关共享 Token 等平台内部密钥不注入业务实例。

提交说明见 C-COMMIT-01。标题写明动作和对象，正文简要说明新增特性或修复的问题表现、根因、影响范围及关键验证结果。跨仓变更还要注明各仓职责、提交依赖和未验证边界。提交标题避免“更新代码”“修复问题”等泛化备注。提交前逐仓检查暂存 diff，推送后核对各仓约定分支的远端 SHA。

各仓从上述真实工作树完成提交与推送。隔离验证所需的临时检出放在 `.hep/operations/`，核对并保留所需产物后，用 `git worktree remove` 移除本次创建的临时工作树。推送后运行 `./tools/hep-lab-repos status --check`，核实原工作树干净且提交与远端目标一致。存在运行实例挂载、并行改动或分支分歧时，保留现场，报告具体仓库、远端已推送的版本和本地未同步的原因，直到解决后再将交付标为完成。

测试智能体和临时数据不进入 `main`，使用 `zz-test-` 前缀和 `ephemeral` 保留类。完成任务前运行 `hep check`，失败时先修复或登记附理由、期限的豁免。

研发指引体积和硬规则映射见 C-AGENTS-01，锁文件、生成物及证据分别见 C-SSOT-01、C-SSOT-06、C-SEC-01。

## 研发任务分流

【判断】目标、对象或范围的不同理解会改变研发结果时，加载 [reframe](.agents/skills/reframe/SKILL.md) 核实问题。目标已明确但缺少会影响交付的方法或验收条件时，加载 [sharpen](.agents/skills/sharpen/SKILL.md) 深化任务。两种缺口同时存在时按此顺序。目标、步骤和判据明确的小任务直接办理。用户点名的 Skill 按请求加载。

在 Codex 中打开 `hep-lab/` 工作区即可用 `$reframe` 和 `$sharpen`，并按各子仓指引完成研发。单独打开集成环境中的子仓时，按本节选择并读取相对于控制仓的 Skill 文件。
