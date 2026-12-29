import assert from 'node:assert/strict'

export type JourneyCheckpoint = { id: string, description: string }
export type JourneyDefinition = {
  id: string
  title: string
  suites: readonly string[]
  checkpoints: readonly JourneyCheckpoint[]
}

export const journeyContractVersion = 3
export const journeyAgentId = 'security-operations-expert'
export const journeyMockUrl = 'http://127.0.0.1:18087/mcp/'
export const journeyMockAssetSpec = 'http://127.0.0.1:18087/v3/api-docs/mcp'
export const journeyAssetTemplate = 'http://127.0.0.1:18087/soc/asset/{assetId}'
export const journeyAssetGroup = 'soc-readonly'
export const journeyAssetOperation = 'get_soc_asset_by_asset_id'
export const directAssetTool = `mcp__ai-soc-master__${journeyAssetOperation}`
export const groupedAssetTool = `mcp__${journeyAssetGroup}__${journeyAssetOperation}`
export type JourneyAssetTool = typeof directAssetTool | typeof groupedAssetTool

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
  { id: '01', title: '隔离安装与登录', suites: [],
    checkpoints: [{ id: 'installation-handoff', description: '离线安装指定候选，使用默认管理员登录并回读隔离工作区、镜像与数据库身份。' }] },
  { id: '02', title: '模型与服务配置', suites: [],
    checkpoints: [{ id: 'models-and-mcp', description: '配置标准镜像和真实模型，切换全部服务到本机 Mock 并回读运行投影。' }] },
  { id: '03', title: '业务实例与会话', suites: [],
    checkpoints: [{ id: 'native-business-session', description: '从固定版本创建托管实例，使用真实模型和只读 MCP 查询资产 9106。' }] },
  { id: '04', title: '编写与重载', suites: [],
    checkpoints: [{ id: 'build-and-reload', description: '在隔离工作区修改并重载 Harness，写入一条资产查询评测用例。' }] },
  { id: '05', title: '基线评测', suites: [],
    checkpoints: [{ id: 'baseline', description: '对原版执行指定用例，核对封存结果、真实模型和 Mock 调用。' }] },
  { id: '06', title: '业务反馈', suites: [],
    checkpoints: [{ id: 'native-feedback', description: '对原生会话回复提交一次反馈，回读反馈和候选预览。' }] },
  { id: '07', title: '生成受控候选', suites: [],
    checkpoints: [{ id: 'candidate-generation', description: '应用预置改动并冻结一个以原版为父提交的候选版本。' }] },
  { id: '08', title: '样例回归', suites: [],
    checkpoints: [{ id: 'sample-regression', description: '在候选上执行相同用例，与 05 的已封存基线核对。' }] },
  { id: '09', title: '低算力变体', suites: [],
    checkpoints: [{ id: 'variant-run', description: '登记一条低算力变体并通过只读 MCP 运行同一业务样例。' }] },
  { id: '10', title: '托管与离线交付', suites: [],
    checkpoints: [{ id: 'standalone-offline', description: '核对托管版本并安装预备的同版独立包，验证标准镜像原件和业务结果。' }] },
  { id: '11', title: '实例运维', suites: [],
    checkpoints: [{ id: 'lifecycle-and-sessions', description: '重启托管实例，核对实际容器代次和原会话。' }] },
  { id: '12', title: '隔离版本切换', suites: [],
    checkpoints: [{ id: 'version-switch', description: '在同一实例切换至候选，回读实际装载版本并查询一次资产。' }] },
] as const satisfies readonly JourneyDefinition[]

export type JourneyId = (typeof journeyContract)[number]['id']
