import assert from 'node:assert/strict'

export type JourneyCheckpoint = { id: string, description: string }
export type JourneyDefinition = {
  id: string
  title: string
  suites: readonly string[]
  checkpoints: readonly JourneyCheckpoint[]
}

export const journeyContractVersion = 1
export const journeyAgentId = 'security-operations-expert'
export const journeyMockUrl = 'http://127.0.0.1:18087/mcp/'

type FeedbackService = { id: string; enabled?: boolean; url?: string; specUrl?: string; loginUrl?: string;
  managementUrl?: string; headers?: unknown[]; tools?: { mode: string; names: string[] } }

export function assertFeedbackMockSources(servers: readonly FeedbackService[]) {
  const active = servers.filter(server => server.enabled !== false)
  assert.ok(active.every(server => server.url === journeyMockUrl && !server.specUrl && !server.loginUrl
    && !server.managementUrl && !server.headers?.length), '反馈试用的已启用服务必须使用本机回环 Mock')
  const master = active.filter(server => server.id === 'ai-soc-master')
  assert.equal(master.length, 1, '反馈试用需要唯一的只读资产查询服务')
  assert.deepEqual(master[0].tools, { mode: 'selected', names: ['get_soc_asset_by_asset_id'] })
  assert.ok(active.every(server => server === master[0] || /^zz-test-02-src-[a-f0-9]{12}$/.test(server.id)),
    '反馈试用只允许本轮及 02 登记的隔离 MCP 来源')
}

export const journeyContract = [
  {
    id: '01',
    title: '平台装配与安装',
    suites: ['smoke', 'deploy', 'store', 'resilience'],
    checkpoints: [
      { id: 'artifact-install', description: '用当前五仓源码冻结候选包，离线安装到目标账户的 ~/hep-lab，记录批次、安装包 SHA-256、目标架构和依赖身份。' },
      { id: 'startup-and-access', description: '启动实际安装的平台，完成真实登录、数据读取和关键功能访问，核对进程所装载的五仓版本与安装包一致。' },
      { id: 'process-recovery', description: '在同一安装环境中触发并恢复平台进程故障，复核登录、数据与关键功能恢复。' },
      { id: 'database-recovery', description: '在同一安装环境中触发并恢复数据库故障，复核原有数据和关键读写恢复。' },
      { id: 'installation-handoff', description: '将安装回执、实际运行身份和两类恢复回执关联到同一目标环境，交接给阶段 02。' },
    ],
  },
  {
    id: '02',
    title: '平台基础配置',
    suites: ['deploy', 'assistant', 'compositions', 'composition-runtime', 'image'],
    checkpoints: [
      { id: 'image-and-assistant', description: '在阶段 01 交接的平台，通过统一入口配置标准镜像与管理助手，并回读实际生效身份。' },
      { id: 'models-and-mcp', description: '通过统一入口配置模型、MCP 服务与分组，核对已保存配置、依赖和实际路由。' },
      { id: 'access-and-runtime', description: '通过统一入口配置权限和运行参数，分别验证授权路径和预期拒绝。' },
      { id: 'live-probes', description: '使用配置后的管理助手实际发送模型请求、执行 MCP 工具调用并核对业务回执。' },
      { id: 'configuration-handoff', description: '将实际运行平台、验证通过的配置版本和依赖身份交接给阶段 03。' },
    ],
  },
  {
    id: '03',
    title: '业务智能体接入与实例创建',
    suites: ['instance', 'gui', 'image', 'agents'],
    checkpoints: [
      { id: 'selection-and-preview', description: '从阶段 02 交接的平台明确业务目标，选择或创建智能体，核对能力范围、来源、版本、镜像、配置和接入方式的创建预览。' },
      { id: 'instance-lifecycle', description: '按已核对的预览创建开发实例，通过实际入口执行启停和重启，回查实例状态及运行身份。' },
      { id: 'native-business-session', description: '在该实例的原生会话中执行真实业务任务，核对任务结果及会话所装载的 Harness 版本。' },
      { id: 'instance-handoff', description: '将智能体身份、业务能力、运行环境、开发实例和实际 Harness 版本交接给阶段 04。' },
    ],
  },
  {
    id: '04',
    title: 'Harness 开发与调试',
    suites: ['harness', 'assistant'],
    checkpoints: [
      { id: 'author-and-readback', description: '在阶段 03 交接的开发实例上，通过平台或管理助手编辑相关 Harness 资产，验证预览、保存和回读。' },
      { id: 'build-and-reload', description: '构建并重载修改后的 Harness，核对同一实例实际装载版本，并在重启后验证装载一致。' },
      { id: 'debug-and-recover', description: '在原生会话调试真实任务并核对预期效果，复现一次修改或装载失败并按约恢复。' },
      { id: 'candidate-and-evaluation', description: '归档经初步业务验证的候选版本、业务能力清单、典型场景、验收标准和首版评测用例，交接给阶段 05。' },
    ],
  },
  {
    id: '05',
    title: '全量基线评测与能力摸底',
    suites: ['research-journeys', 'browser'],
    checkpoints: [
      { id: 'coverage-and-freeze', description: '关联阶段 04 的候选版本、业务能力和验收标准，核对用例覆盖，冻结候选、用例、模型、配置和执行条件。' },
      { id: 'full-baseline', description: '通过浏览器发起冻结来源的全部适用用例，服务端受理后丢失回执，验证刷新后找回同一 Run。逐项核对封存输入与预览一致。' },
      { id: 'repeated-submit', description: '重复提交同一评测请求时找回原 Run，核对运行标识和冻结输入均不变。' },
      { id: 'evidence-and-review', description: '逐用例核对真实轨迹、决策过程、工具调用、业务判定、资源消耗和独立复核记录。' },
      { id: 'baseline-handoff', description: '将完整基线 Run、质量与资源基线、已知问题和逐能力覆盖缺口交接给阶段 06。' },
    ],
  },
  {
    id: '06',
    title: '业务试用与评测体系完善',
    suites: ['evaluation-feedback', 'research-journeys'],
    checkpoints: [
      { id: 'native-feedback', description: '使用阶段 05 已评测的智能体，在启用反馈模式的开发实例中执行真实任务，提交原生点赞、点踩与选轮反馈，并核对版本、会话、回复和授权 Trace。' },
      { id: 'confirm-and-persist', description: '从反馈提炼业务预期，经业务人员核实后转成正式用例，写入并回读 evaluation.md。' },
      { id: 'coverage-and-split', description: '主动补齐复杂与长尾场景、决策分支、边界、异常恢复和安全权限缺口，划分互不重叠的开发集与独立留出集。' },
      { id: 'baseline-replay', description: '对每个新增或修改的开发用例补跑原版本基线，关联新用例、原版本和完成的 Run。' },
      { id: 'feedback-handoff', description: '将已确认的用例与业务标准、覆盖分析、真实轨迹及待解决问题交接给阶段 07 或 08。' },
    ],
  },
  {
    id: '07',
    title: '问题分析与受控优化',
    suites: ['research-journeys', 'harness'],
    checkpoints: [
      { id: 'reproduction-and-scope', description: '关联固定父版本、基线 Run、业务反馈和正式用例，实际复现问题并确认根因、改进目标及授权范围。' },
      { id: 'candidate-generation', description: '按获准方案修改 Harness 或执行机制，形成可追溯到固定父版本的实际候选及修改记录。' },
      { id: 'development-regression', description: '在相同权限、反馈条件和资源预算下执行相关验证、影响范围评测和增量回归，仅使用开发集迭代。' },
      { id: 'recover-and-freeze', description: '验证失败恢复，冻结通过初步验证的候选并将其与基线及优化证据交接给阶段 08。' },
    ],
  },
  {
    id: '08',
    title: '全量回归评测与版本复核',
    suites: ['research-journeys'],
    checkpoints: [
      { id: 'full-paired-regression', description: '固定基线与最终候选及可比执行条件，对全部适用用例执行两侧配对评测，覆盖核心、历史、反馈、复杂、异常和安全权限场景。' },
      { id: 'key-scenario-repeat', description: '使用独立 Run 重复验证关键场景，记录每次实际结果和稳定性。' },
      { id: 'independent-holdout', description: '使用阶段 06 划分且未参与阶段 07 优化的独立留出集，验证泛化效果。' },
      { id: 'quality-and-attribution', description: '核对最终候选的轨迹、业务结果、模型和资源用量，经独立复核确认覆盖充分、业务达标、核心与关键安全能力无实质性退化，并说明效果归因。' },
      { id: 'final-version', description: '冻结与完整评测、能力和资源基线一致的最终版本，交接给阶段 09 或 10。验证质量不足返回 07、覆盖不足返回 06 的路径。' },
    ],
  },
  {
    id: '09',
    title: '算力变体生成与等效性验证',
    suites: ['research-journeys'],
    checkpoints: [
      { id: 'confirmed-parent-and-budget', description: '核对父版本对应阶段 08 已独立复核的版本、全量 Run、真实轨迹与资源基线，并预先确定算力路线和预算。' },
      { id: 'variant-generation', description: '从父版分析业务能力、执行路径、决策点及依赖，按选定的代码化、决策模型化或混合执行路线增量生成，保留局部验证、集成和实际转换记录。' },
      { id: 'full-paired-equivalence', description: '执行父版和最终变体全部适用用例的配对评测，补测因执行机制变化新增的业务场景。' },
      { id: 'independent-robustness', description: '执行未参与变体生成和调优的独立留出、异常和稳定性测试，核对核心业务能力与关键安全能力。' },
      { id: 'budget-and-freeze', description: '实测资源开销，核对业务效果近似等效、无关键退化且满足算力与预算要求，冻结选定变体并交接给阶段 10。验证未达标时能够调整复测或保留父版。' },
    ],
  },
  {
    id: '10',
    title: '版本定型与交付',
    suites: ['deploy', 'export', 'agents'],
    checkpoints: [
      { id: 'release-identity', description: '从阶段 08 或 09 已通过充分评测的目标版本冻结 Harness、程序、依赖、镜像、配置、用例和交付版本标识。' },
      { id: 'hosted-delivery', description: '将目标版本实际部署为平台托管实例，核对实际装载与评测及交付版本，并完成真实业务任务。' },
      { id: 'standalone-offline', description: '对同一目标版本导出独立运行包，在 ~/standalone/<agent_id> 实际完成离线安装、配置、启动和真实业务任务，核对装载及制品身份。' },
      { id: 'model-and-mcp', description: '在托管和独立两种交付方式下分别核对真实模型、MCP 工具调用和业务回执。' },
      { id: 'rollback-and-handoff', description: '验证两种方式可重复部署且能回退到已核对版本，将装载、业务和回退回执交接给运行运维。' },
    ],
  },
  {
    id: '11',
    title: '业务运行与运维保障',
    suites: ['instance', 'gui', 'image', 'agents', 'resilience'],
    checkpoints: [
      { id: 'business-and-observation', description: '在阶段 10 交付验收过的实例持续执行实际业务任务，核对监测、任务轨迹和运行结果。' },
      { id: 'lifecycle-and-sessions', description: '实际执行启停、重启、重载、删除和重新创建，回查操作结果以及已有会话保持和恢复。' },
      { id: 'configuration-isolation', description: '变更模型和 MCP 配置，核对实际生效作用域及变更前后的会话、在途请求和业务结果。' },
      { id: 'recover-and-offline-image', description: '验证运行、数据库、依赖和资源故障的恢复，实际演练离线只更新标准镜像并指定 Docker 镜像运行。' },
      { id: 'offline-component-updates', description: '分别应用业务仓和数据仓离线更新包，核对程序及其他仓库身份、既有进程与会话、目标资产的实际装载以及失败和回滚后的冷启动、登录和核心 RPC。' },
      { id: 'operations-feedback', description: '将业务场景、轨迹、运行问题、新需求与用户反馈关联到正式运行版本，交接给阶段 12。' },
    ],
  },
  {
    id: '12',
    title: '持续演进与再次交付',
    suites: [],
    checkpoints: [
      { id: 'classify-and-return', description: '关联阶段 11 的正式版本和真实输入，并验证新增能力、覆盖或反馈、质量及算力需求分别返回 04、06、07 或满足 08 后的 09。' },
      { id: 'iterate-assets-and-evals', description: '从正式运行反馈选取实际改进，更新 Harness、验收标准和用例，记录版本演进关系、业务能力变化和真实轨迹。' },
      { id: 'full-regression-and-redelivery', description: '对新版本执行全部适用用例回归与独立复核，并核对实际重新交付后所装载版本及结果。' },
      { id: 'controlled-switch-and-rollback', description: '受控切换到新版本，保留与原版本的质量及资源对照，并实际验证可回退。' },
      { id: 'operations-handoff', description: '以新版本执行阶段 11 的真实运行业务，回查新版本、切换记录和运行证据形成闭环。' },
    ],
  },
] as const satisfies readonly JourneyDefinition[]

export type JourneyId = (typeof journeyContract)[number]['id']
