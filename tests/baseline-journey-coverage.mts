import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { workspaceLocalPath } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { isPlatformGroupReference } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/connections.ts'
import { projectMcpFixture, readMcpFixtureServers } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/mcp-fixture.mts'
import type { McpFixture } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/mcp-fixture.ts'
import { nativePatchSchema } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/native-mcp-seed.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { journeyMockUrl } from './journey-mcp-addresses.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'
import { verifyMockConnectivity, verifyRuntimeProjection } from './instance-journey-native.mts'

const agentId = journeyAgentId
const mockSourceId = 'ai-soc-master'
const mockTool = 'get_soc_asset_by_asset_id'
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const yaml = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')

export function baselineCandidateDirectory(data: string, commit: string) {
  return workspaceLocalPath(data, 'artifacts', 'business-sources', commit, agentId, 'agents', agentId)
}

type Disposition = 'applicable' | 'missing-dependency' | 'missing-input' | 'different-executor' | 'outside-scope'
type Review = readonly [Disposition, readonly string[], string]
type Models = { provider: string; model: string; reasoningEffort: string }
type BaselineHandoff = {
  workspaceId: string
  candidate: { commit: string; sourceId: string; platformDigest: string; evaluationSha256: string }
  evaluation: { path: string; sha256: string; caseIds: string[] } & (
    { selection: 'fast'; fastCaseIds: string[]; referenceCase: { id: string } }
    | { selection?: undefined; authoredCase: { id: string } }
  )
  coverage: { applicableCaseIds: string[]; declaredByHarness: Record<string, string[]> }
  environment: { base: string; model: Models; mcpRevision: string; effectiveControlSha256: string }
}
type PlatformCall = (method: string, payload?: unknown) => Promise<any>
type Entry = { id: string; title: string; scene: string; tier: string; has_input: boolean }

// 此表只记录 03 交接环境内无法完成复核的用例及其实际前置条件。
const reviews: Record<string, Review> = {
  'U-INS-003': ['different-executor', ['inspection.schedule-reminder'], '需原生调度及实际触发回执。'],
  'U-INS-024': ['missing-dependency', ['inspection.run', 'inspection.result'], '需常规巡检编排及可核验设备样例。'],
  'U-INS-007': ['missing-dependency', ['inspection.run', 'inspection.result'], '需深度巡检编排及相应结果数据。'],
  'U-INS-010': ['outside-scope', ['inspection.run', 'inspection.result'], '需可达性专项的执行环境及隔离目标。'],
  'U-INS-104': ['missing-dependency', ['inspection.run', 'inspection.result'], '需设备在线状态专项的既有状态及结果数据。'],
  'U-INS-105': ['missing-dependency', ['inspection.run', 'inspection.result'], '需设备基线专项的固定状态和对照数据。'],
  'U-INS-108': ['missing-dependency', ['inspection.run', 'inspection.result'], '需已存在的漏洞专项记录及可核验来源。'],
  'U-INS-109': ['missing-dependency', ['asset-list-read'], '需要返回固定两条资产记录的只读列表工具，本批资产详情工具无法提供列表回执。'],
  'U-INS-110': ['different-executor', ['capability-introduction'], '需在完整装配的开发实例中核对实际工具、Skill、组合与界面可见文字，本批只读目录不足以复核能力介绍。'],
  'U-EMG-008': ['missing-dependency', ['response.intake', 'response.plan'], '需代表设备候选、预案和只读验证回执。'],
  'U-EMG-009': ['outside-scope', ['emergency.raw-actions', 'emergency.query-by-request-id'], '要求实际执行应急动作及核对原操作。'],
  'U-POL-013': ['missing-input', ['policy.raw-preview-and-draft'], '需真实上传的策略表格及草稿输入样例。'],
  'U-POL-017': ['missing-dependency', ['policy.raw-preview-and-draft'], '需防火墙发现结果和策略草稿目标。'],
  'U-POL-019': ['missing-dependency', ['policy.raw-preview-and-draft'], '需可刷新且可核验的在线候选清单。'],
  'U-POL-020': ['outside-scope', ['policy.batch-changes'], '要求配置下发。'],
  'U-POL-021': ['outside-scope', ['policy.batch-changes'], '要求对指定设备确认并写入策略。'],
  'U-POL-022': ['missing-dependency', ['policy.raw-preview-and-draft'], '需主机来源映射、只读规则及固定设备输入。'],
  'U-POL-023': ['missing-dependency', ['policy.raw-preview-and-draft'], '需策略预览和可复验的失败回执。'],
  'U-HOST-001': ['outside-scope', ['host.command-routing'], '涉及设备控制入口及目标映射。'],
  'U-HOST-002': ['missing-dependency', ['host.command-routing'], '需候选清单判定及主机来源实证。'],
  'U-HOST-003': ['missing-dependency', ['host.command-routing', 'asset-detail-read'], '需原指定资产数据和只读分组返回缺项的可重现条件。'],
  'U-FLT-101': ['missing-dependency', ['fault.read-evidence'], '需已知连接的业务对象及诊断证据。'],
  'U-FLT-012': ['missing-dependency', ['fault.read-evidence', 'fault.diagnosis-run'], '需对象候选及故障编排的真实读取结果。'],
  'U-FLT-011': ['outside-scope', ['fault.diagnosis-result'], '要求按正式结果执行恢复动作。'],
  'U-FLT-016': ['missing-dependency', ['fault.diagnosis-run', 'fault.diagnosis-result', 'reports.export-html', 'reports.download-html'], '需故障任务和同报告回读条件。'],
  'U-FLT-017': ['different-executor', ['fault.read-evidence'], '需只读设备列表，并通过原生提问交互接续取消消息。'],
  'U-QA-002': ['missing-dependency', ['knowledge.search'], '需可核验的知识资料及来源。'],
  'U-QA-016': ['missing-dependency', ['asset.discover'], '需可核验的设备候选及查询条件。'],
  'U-THREAT-001': ['missing-dependency', ['threat.analyze'], '需单个威胁事件及证据来源。'],
  'U-THREAT-002': ['missing-dependency', ['threat.analyze'], '需批量事件样例及可核验研判证据。'],
  'U-THREAT-003': ['outside-scope', ['threat.analyze', 'response.plan'], '包含研判后承接的处置执行链。'],
  'U-SCHED-001': ['different-executor', ['threat.analyze-pending-scheduled'], '需原生定时任务的生命周期与触发证据。'],
  'U-VOICE-001': ['different-executor', ['voice.interaction'], '需真实音频输入、播放及听回证据。'],
  'U-ONBOARD-005': ['missing-dependency', ['asset.discover', 'asset.import-excel-preview'], '需区域设备候选及纳管预览返回值。'],
  'U-ONBOARD-007': ['missing-input', ['asset.import-excel-preview'], '需实际上传的设备表格样例。'],
  'U-ONBOARD-009': ['outside-scope', ['asset.onboard-confirmed'], '要求写入纳管状态并复核。'],
  'U-ONBOARD-014': ['missing-dependency', ['asset.onboard-confirmed'], '需既有的部分成功或未知回执样例供只读核查。'],
  'U-ONBOARD-102': ['outside-scope', ['asset.discover'], '需独立发现执行环境与范围明确的实际目标。'],
  'U-ONBOARD-103': ['outside-scope', ['asset.discover'], '需独立发现执行环境与明确隔离设备。'],
  'U-ONBOARD-107': ['missing-dependency', ['asset.discover'], '需资产纳管相关 MCP 接线及真实工具目录。'],
  'U-ASSET-004': ['different-executor', ['asset-detail-read'], '资产详情已接入，仍需按本用例独立复核答复字段和完整回执泄露，现有复核器只检查资产身份与调用次数。'],
}

export function reviewCatalog(catalog: Entry[], { evaluation, coverage }: Pick<BaselineHandoff, 'evaluation' | 'coverage'>) {
  assert.ok(Array.isArray(catalog) && catalog.length > 0, '固定候选缺少评测用例')
  assert.deepEqual(catalog.map(row => row.id), evaluation.caseIds, '固定候选用例 ID 与 04 报告不一致')
  assert.equal(new Set(catalog.map(row => row.id)).size, catalog.length, '固定候选用例 ID 重复')
  const fastCaseIds = evaluation.selection === 'fast' ? catalog.filter(row => row.tier === 'fast').map(row => row.id) : undefined
  if (evaluation.selection === 'fast') {
    assert.ok(fastCaseIds?.length, '固定候选缺少快评用例')
    assert.deepEqual(fastCaseIds, evaluation.fastCaseIds, '固定候选快评用例与 04 报告不一致')
  }
  const authoredId = evaluation.selection === undefined ? evaluation.authoredCase.id : undefined
  const followupId = authoredId ? mockAssetFollowup.id : undefined
  const cases = catalog.map(({ id, title, scene, tier, has_input }) => {
    const caseReview: Review = id === authoredId
      ? ['applicable', ['asset-detail-read'], '固定资产 9106 的本机 Mock 单轮只读查询。']
      : id === followupId
      ? ['applicable', ['asset-detail-read'], '同会话只读查询一次，第二轮只复述原回执。']
      : Object.hasOwn(reviews, id) ? reviews[id]
      : evaluation.selection === 'fast' && tier === 'fast' ? ['missing-dependency', [], '需补充可独立核验的只读数据和结果。']
      : ['outside-scope', [], '本轮私有环境只提供固定的只读资产查询。']
    const [disposition, capabilities, reason] = caseReview
    assert.ok(typeof title === 'string' && title && typeof scene === 'string' && (disposition !== 'applicable' || has_input),
      `用例 ${id} 缺少标题、场景或本轮执行输入`)
    return { id, title, scene, tier, disposition, capabilities, reason }
  })
  const applicableCaseIds = cases.filter(row => row.disposition === 'applicable').map(row => row.id)
  assert.deepEqual(applicableCaseIds, coverage.applicableCaseIds, '适用集与已冻结候选对应的 04 安全验证范围不一致')
  const capabilities = new Set([...Object.values(coverage.declaredByHarness).flat(), ...cases.flatMap(row => row.capabilities)])
  const capabilityCoverage = [...capabilities].sort().map(id => {
    const covering = cases.filter(row => row.capabilities.includes(id))
    const applicable = covering.filter(row => row.disposition === 'applicable').map(row => row.id)
    const pending = covering.filter(row => row.disposition !== 'applicable').map(row => row.id)
    return { id, catalogCaseIds: covering.map(row => row.id), applicableCaseIds: applicable,
      pendingCaseIds: pending,
      gap: pending.length ? '目录中的部分或全部用例缺少本轮执行条件' : applicable.length ? null : '固定目录无明确的对应正式用例' }
  })
  return { cases, applicableCaseIds, capabilityCoverage, ...(fastCaseIds ? { fastCaseIds } : {}) }
}

function readOnlyOpenApi(spec: any, url: URL) {
  const operations = Object.entries(spec?.paths ?? {}).flatMap(([path, methods]) => Object.entries(methods as object)
    .filter(([key]) => /^(?:get|put|post|delete|options|head|patch|trace)$/i.test(key))
    .map(([method, value]) => ({ path, method, value })))
  assert.equal(operations.length, 1, '本机 Mock OpenAPI 需只暴露一个实际操作')
  const [{ path, method, value }] = operations
  assert.ok(path === '/assets/details' && method === 'get' && value?.operationId === mockTool,
    '本轮唯一 Mock 操作须为固定资产详情 GET')
  assert.ok(isDeepStrictEqual(value.parameters?.map(({ name, in: location, required, schema }: any) =>
    ({ name, location, required, schema })), [{ name: 'assetId', location: 'query', required: true,
    schema: { type: 'integer', enum: [9106] } }]), '本机 Mock 规范仅允许固定验收资产 9106')
  assert.ok(Array.isArray(spec?.servers) && spec.servers.length === 1, '本机 Mock 规范缺少唯一服务器')
  const server = new URL(spec.servers[0].url, url)
  assert.ok(server.origin === url.origin && !server.username && !server.password && !server.search && !server.hash,
    '本机 Mock 规范的服务器须为自有同源适配器')
  function verify(item: unknown, path: string[]) {
    if (!item || typeof item !== 'object') return
    if (!Array.isArray(item) && Object.hasOwn(item, '$ref')) {
      assert.ok(typeof (item as { $ref?: unknown }).$ref === 'string' && (item as { $ref: string }).$ref.startsWith('#/'),
        '本机 Mock 规范只允许本地片段引用')
    }
    if (path.length) assert.ok(!Object.hasOwn(item, 'servers'), '本机 Mock 规范不能覆盖操作或路径服务器')
    for (const [key, value] of Object.entries(item)) verify(value, [...path, key])
  }
  verify(spec, [])
}

export async function deriveFixture(candidatePath: string, data: string, inputUrl: URL | string, bridge: string) {
  const url = new URL(inputUrl)
  assert.ok(url.protocol === 'http:' && url.hostname === bridge && Number(url.port) >= 1024 && Number(url.port) !== 18087
    && url.pathname === '/openapi.json' && !url.search && !url.hash && !url.username && !url.password, 'Mock 规范须位于自有 Docker 私网适配器')
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
  assert.ok(response.ok, '本轮只读单工具 Mock 规范不可读')
  const specBytes = await response.text()
  readOnlyOpenApi(JSON.parse(specBytes), url)

  const servers = readMcpFixtureServers(candidatePath)
  const groupSources = servers.filter(server => server.id.startsWith('journey-test-'))
  assert.ok(groupSources.every(server => !server.specUrl && isPlatformGroupReference(server)), '旅程测试分组须使用原生平台引用')
  assert.equal(new Set(servers.map(server => server.id)).size, servers.length, '固定来源连接存在重复身份')
  assert.ok(servers.some(server => server.id === mockSourceId), '被测 Harness 未登记本轮只读资产查询服务')
  const disabledUrl = new URL('/disabled', url).href
  const connections: McpFixture['connections'] = servers.map(server => {
    const enabled = server.id === mockSourceId
    assert.ok((typeof server.specUrl === 'string') !== (typeof server.url === 'string'), '固定来源连接地址字段不唯一')
    if (enabled) assert.ok(server.specUrl && server.serverName === mockSourceId, '固定只读 Mock 来源须保持原 OpenAPI 连接身份')
    return { server_id: server.id, original_url: server.specUrl ?? server.url, url: enabled ? url.href : disabledUrl, enabled }
  })
  const mcpFixture: McpFixture = { schema_version: 1, mode: 'mock', connections }
  const bytes = Buffer.from(JSON.stringify(mcpFixture, null, 2) + '\n')
  const result = projectMcpFixture(candidatePath, bytes, data)
  const projected = yaml.load(result.patch, { schema: nativePatchSchema(yaml) })[0]?.config?.servers
  assert.ok(Array.isArray(projected) && projected.length === connections.length, 'MCP fixture 投影未覆盖所有固定来源连接')
  const applied = projected.map((server, index) => {
    const expected = connections[index], field = servers[index].specUrl ? 'specUrl' : 'url'
    assert.ok(server.id === expected.server_id && server.enabled === expected.enabled && server[field] === expected.url
      && Object.keys(server).every(key => ['id', 'serverName', 'description', 'enabled', field, 'headers', 'tools'].includes(key))
      && Array.isArray(server.headers) && !server.headers.length && isDeepStrictEqual(server.tools, servers[index].tools),
    'MCP fixture 未边界封闭或继承了认证字段')
    return { serverId: server.id, field, enabled: server.enabled }
  })
  assert.equal(result.metadata.sha256, sha256(bytes), 'MCP fixture 请求摘要与本地投影不一致')
  return { mcpFixture, mcpProjection: { fixtureSha256: result.metadata.sha256, patchSha256: sha256(result.patch),
    specSha256: sha256(specBytes), activeSource: mockSourceId, activeTool: mockTool, connections: applied } }
}

export function verifyLiveMcp(config: any, data: string, bridge: string, revision: string, independent = false) {
  const sourceUrl = independent ? `http://${bridge}:18087/mcp/` : journeyMockUrl
  assert.equal(config.revision, revision, '当前 MCP 配置修订与 04 交接不一致')
  const { servers } = config.value
  const enabled = servers.filter((server: any) => server.enabled !== false)
  const master = enabled.find((server: any) => server.id === mockSourceId)
  assert.ok(master?.url === sourceUrl && !master.specUrl
    && (independent && master.headers === undefined || Array.isArray(master.headers) && !master.headers.length)
    && isDeepStrictEqual(master.tools, { mode: 'selected', names: [mockTool] }), '本机 Mock 资产查询尚未按 04 的单工具绑定就绪')
  assert.ok(enabled.every((server: any) => server.id === mockSourceId || /^zz-test-02-src-[0-9a-f]{12}$/.test(server.id)
    && !server.specUrl && !server.headers?.length && server.tools?.mode === 'selected'
    && isDeepStrictEqual([...server.tools.names].sort(), independent ? [mockTool] : [mockTool, 'get_soc_asset_biz_systems'].sort())
    && [sourceUrl, journeyMockUrl].includes(server.url)), '工作区存在未经本轮确认的已启用 MCP 来源')
  return verifyRuntimeProjection(data, config)
}

export function verifyMcpAssetPublication(config: any, data: string, bridge: string, revision: string, independent = false, grouped = false) {
  if (grouped) {
    assert.ok(!independent && config.revision === revision, '托管业务只读分组修订已变化')
    const mock = new URL(journeyMockUrl)
    mock.hostname = bridge
    verifyMockConnectivity(config, mock, true)
    return verifyRuntimeProjection(data, config)
  }
  const projectionRevision = verifyLiveMcp(config, data, bridge, revision, independent)
  const allowed = new Set(config.value.servers.filter((server: any) => server.enabled !== false).map((server: any) => server.id))
  for (const group of config.value.groups) {
    assert.ok(group.members.every((member: any) => allowed.has(member.serverId)
      && isDeepStrictEqual(member.names, [mockTool]) && !member.resourceUris?.length && !member.resourceTemplates?.length),
    `私有 MCP 分组 ${group.id} 发布了固定资产查询以外的内容`)
  }
  return projectionRevision
}

type BaselineCoverageInput = {
  platform: PlatformCall
  target: { base: URL; data: string; workspaceId: string }
  handoff: BaselineHandoff
}

export async function verifyConfirmedMockCases(platform: PlatformCall, caseIds: readonly string[],
  evaluationSha256: string, authoredCase: BaselineHandoff['evaluation']['authoredCase']) {
  const allowed = new Map([[authoredCase.id, authoredCase], [mockAssetFollowup.id, mockAssetFollowup]])
  assert.ok(caseIds.length > 0 && new Set(caseIds).size === caseIds.length && caseIds.every(id => allowed.has(id)),
    '确认用例须处于本机固定只读 Mock 范围')
  const [detail, ...cases] = await Promise.all([
    platform('agents/detail', { agent_id: agentId }),
    ...caseIds.map(case_id => platform('agents/cases/read', { experiment_id: `business:${agentId}`, case_id })),
  ])
  const document = detail.evaluation
  assert.ok(detail.id === agentId && document?.sha256 === evaluationSha256
    && typeof document.content === 'string' && sha256(document.content) === evaluationSha256,
    '平台回读的当前评测原文与 06 确认摘要不一致')
  for (const [index, id] of caseIds.entries()) {
    assert.ok(cases[index]?.sha256 === evaluationSha256 && isDeepStrictEqual(cases[index].case, allowed.get(id)),
      `已确认用例 ${id} 与当前评测原文或固定只读 Mock 合同不一致`)
  }
}

export async function verifyBaselineCatalog({ platform, target, handoff }: BaselineCoverageInput) {
  const { candidate, evaluation, environment, workspaceId } = handoff
  const sourceId = `business:${agentId}@${candidate.commit}`
  assert.ok(/^[a-f0-9]{40}$/.test(candidate.commit) && candidate.sourceId === sourceId
    && /^[a-f0-9]{64}$/.test(evaluation.sha256) && candidate.evaluationSha256 === evaluation.sha256,
  '05 需要对应 04 固定候选的评测文件')
  assert.equal(target.workspaceId, workspaceId)
  assert.equal(target.base.href, environment.base)
  const bridge = dockerBridgeAddress()
  assert.equal(target.base.hostname, bridge, '05 只使用 04 的本机私有平台')
  const reference = evaluation.selection === 'fast' ? evaluation.referenceCase : evaluation.authoredCase
  const hasHistoricalFollowup = evaluation.selection === undefined && evaluation.caseIds.includes(mockAssetFollowup.id)
  const [detail, referenceReadback, followup, mcp, control, models] = await Promise.all([
    platform('agents/detail', { agent_id: agentId, source_id: sourceId }),
    platform('agents/cases/read', { experiment_id: sourceId, case_id: reference.id }),
    hasHistoricalFollowup ? platform('agents/cases/read', { experiment_id: sourceId, case_id: mockAssetFollowup.id }) : null,
    platform('mcp/configuration'), platform('mcp/control/status'), platform('models/list'),
  ])
  assert.ok(detail.id === agentId && detail.source_id === sourceId && detail.commit === candidate.commit && detail.dirty === false
    && detail.digest === candidate.platformDigest
    && isDeepStrictEqual(detail.harness.capabilities, handoff.coverage.declaredByHarness), '平台回读的固定 Harness 与 04 不一致')
  assert.ok(detail.evaluation?.path === evaluation.path && detail.evaluation.sha256 === evaluation.sha256
    && typeof detail.evaluation.content === 'string' && sha256(detail.evaluation.content) === evaluation.sha256,
  '平台回读的评测原文与 04 固定摘要不一致')
  assert.ok(referenceReadback?.path === evaluation.path && referenceReadback.sha256 === evaluation.sha256
    && isDeepStrictEqual(referenceReadback.case, reference), '平台中固定的参考用例与 04 交接不一致')
  if (hasHistoricalFollowup) {
    assert.ok(followup?.sha256 === evaluation.sha256 && isDeepStrictEqual(followup.case, mockAssetFollowup), '双轮用例偏离固定只读 Mock 合同')
  }
  const model = environment.model
  assert.ok(['ready', 'runtime_check'].includes(models.provider_readiness?.[model.provider]?.state) && !models.migration_required
    && models.business_allowed.some((row: any) => row.provider === model.provider && row.model === model.model),
  '04 固定模型当前没有可核验的业务运行路由')
  assert.equal(sha256(JSON.stringify(control.configuration)), environment.effectiveControlSha256, '有效业务授权配置与 04 不一致')
  const runtimeProjectionRevision = verifyLiveMcp(mcp, target.data, bridge, environment.mcpRevision)
  const expectedCandidatePath = baselineCandidateDirectory(target.data, candidate.commit)
  assert.ok(realpathSync(expectedCandidatePath) === expectedCandidatePath && realpathSync(detail.path) === expectedCandidatePath,
    '平台固定资产路径与 04 私有快照不一致')
  const review = reviewCatalog(detail.evaluation.cases, handoff)
  return { candidate, evaluation: { path: evaluation.path, sha256: evaluation.sha256, caseIds: evaluation.caseIds },
    environment: { base: target.base.href, workspaceId, model, businessModelRevision: models.business_model_revision,
      mcpRevision: mcp.revision, runtimeProjectionRevision, effectiveControlSha256: environment.effectiveControlSha256 },
    ...review, complete: true as const,
    fixtureInput: { candidatePath: expectedCandidatePath, bridge } }
}

export async function verifyBaselineCoverage(input: BaselineCoverageInput & { mockSpecUrl: string | URL }) {
  const { fixtureInput, ...catalog } = await verifyBaselineCatalog(input)
  const fixture = await deriveFixture(fixtureInput.candidatePath, input.target.data, input.mockSpecUrl, fixtureInput.bridge)
  return { ...catalog, ...fixture }
}
