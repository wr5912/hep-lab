import { workspaceDirectoryLayout } from '../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts'
import { readStatus } from './journey-status.mts'
import { directAssetTool, groupedAssetTool, journeyAgentId, journeyAssetGroup, journeyAssetOperation as rawTool,
  journeyAssetTemplate, journeyMockAssetSpec, type JourneyAssetTool } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { assessMockReply, mockAsset, finalMessage, requestHistory, targetInvocation } from './journey-answer.mts'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { businessIdentity } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { contractDigest } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/contract-catalog.ts'
import { resourceAddressIdentity } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/resource-address.ts'
import { GROUP_TOOL_META_KEY } from '../harness-engineering-platform/packages/host/hep-mcp/src/group-publication.ts'
import { mcpRuntimeCatalogPath } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/runtime-catalog.ts'
import { CODE_ONLY_MODEL, CODE_ONLY_PROVIDER, isCodeOnlyModelBinding, isCodeOnlyModelRoute } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/workflow-model-route.ts'
import { measureModelUsage } from '../harness-engineering-platform/packages/host/hep-evaluation/src/model-usage.ts'
import { waitForSessionTools } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/evaluation-wait.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { waitForPublishedTools } from './configuration-mcp.mts'
import { journeyMockUrl, localizeMcpAddresses, switchJourneyMcpAddresses } from './journey-mcp-addresses.mts'
import { mockAssetDetailPrompt } from './mock-asset-followup.mts'

const agentId = journeyAgentId
const toolArguments = { assetId: mockAsset.assetId }
const expected = mockAsset
const sha256 = /^sha256:[0-9a-f]{64}$/
const loopback = ['127.0.0.1', 'localhost', '[::1]']
const discoveryBudgetMs = 10_000
const sessionToolBudgetMs = 15_000
const connectionFields = new Set(['specUrl', 'url', 'managementUrl', 'insecureSkipVerify', 'headers',
  'authType', 'authHeader', 'apiKey', 'loginUrl', 'loginUsername', 'loginPassword', 'loginTokenPath'])
const sourceId = 'ai-soc-master'
const require = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))

type Platform = (method: string, payload?: unknown, signal?: AbortSignal) => Promise<any>
type PrivateTarget = { base: URL; data: string; workspaceId: string }
type McpServer = { id: string; enabled: boolean; url?: string; specUrl?: string; tools?: { mode: string; names: string[] } } & Record<string, unknown>
type McpGroup = { id: string; members: Array<{
  serverId: string; names: string[]; resourceUris?: string[]; resourceTemplates?: string[]
}> } & Record<string, unknown>
type McpConfiguration = { revision: string; value: { servers: McpServer[]; groups: McpGroup[]; sharedToken: string; sourceTokenDigests?: unknown } }
type InstanceSessionContext = {
  platform: Platform
  target: PrivateTarget & { businessOrigin?: URL | string; gatewayOrigin?: string; imageId: string }
  instance: { name: string; source_id: string }
  modelSelection: { provider: string; model: string; reasoningEffort?: string }
  cookie?: string
  signal?: AbortSignal
  checkpoint?: { sessionId: string; requestId: string; instance: string; sourceId: string }
  resumable?: boolean
  toolReady?: (entry: URL, sessionId: string) => Promise<boolean>
  progress?: (message: string) => void
  save?: (name: string, evidence: unknown) => void
  prompt?: string
  verifyReply?: (reply: string) => void
  codeOnly?: boolean
  assetTool?: JourneyAssetTool
}

function mockEndpoint() {
  const url = new URL(journeyMockUrl)
  url.hostname = dockerBridgeAddress()
  return url
}

async function readMcpConfiguration(platform: Platform): Promise<McpConfiguration> {
  const current = await platform('mcp/configuration')
  assert.ok(/^[0-9a-f]{64}$/.test(current?.revision) && Array.isArray(current.value?.servers)
    && Array.isArray(current.value?.groups), '未取得私有工作区的 MCP 配置版本')
  return current
}

function stage02MockConnection(server: McpServer, mock: URL) {
  return /^zz-test-02-src-[a-f0-9]{12}$/.test(server.id) && !server.specUrl
    && Array.isArray(server.headers) && !server.headers.length && server.tools?.mode === 'selected'
    && isDeepStrictEqual([...server.tools.names].sort(), [rawTool, 'get_soc_asset_biz_systems'].sort())
    && (server.url === journeyMockUrl || server.url === mock.href)
}

function onlyMockAssetGroups(configuration: McpConfiguration['value'], mock: URL, grouped: boolean) {
  const readSources = new Set(configuration.servers.filter(server => server.enabled !== false
    && (!grouped && server.id === sourceId || stage02MockConnection(server, mock))).map(server => server.id))
  if (grouped) assert.ok(configuration.groups.some(group => group.id === journeyAssetGroup), '私有安装缺少业务只读分组')
  return configuration.groups.map(group => {
    if (grouped && group.id === journeyAssetGroup) {
      const path = resourceAddressIdentity(journeyAssetTemplate)
      assert.ok(group.members.some(member => member.serverId === sourceId
        && member.resourceTemplates?.some(uri => resourceAddressIdentity(uri) === path)), '业务只读分组缺少资产详情模板')
      return { ...group, members: [{ serverId: sourceId, names: [], resourceUris: [], resourceTemplates: [journeyAssetTemplate] }] }
    }
    return { ...group,
      members: group.members.filter(member => readSources.has(member.serverId) && member.names.includes(rawTool))
        .map(member => ({ ...member, names: [rawTool], resourceUris: [], resourceTemplates: [] })) }
  })
}

export function verifyMockConnectivity(configuration: McpConfiguration, mock: URL, grouped: boolean) {
  const master = configuration.value.servers.find(server => server.id === sourceId)
  const addressField = grouped ? 'specUrl' : 'url'
  assert.ok(master?.enabled === true && master[addressField] === (grouped ? journeyMockAssetSpec : journeyMockUrl)
    && !Object.keys(master).some(key => connectionFields.has(key) && key !== addressField && key !== 'headers')
    && Array.isArray(master.headers) && master.headers.length === 0, '本轮资产来源须使用无凭据的本机 Mock')
  assert.ok(master.tools?.mode === 'selected', '本轮资产来源须只开放固定的只读查询工具')
  assert.deepEqual(master.tools.names, [rawTool], '本轮资产来源开放了额外工具')
  // 新建原生会话会自动发现已启用的连接，先核查平台投影的上游。
  for (const server of configuration.value.servers.filter(item => item.enabled !== false && item.id !== sourceId)) {
    assert.ok(stage02MockConnection(server, mock), `本轮无需启用的 MCP 来源仍处于启用状态：${server.id}`)
  }
  assert.deepEqual(configuration.value.groups, onlyMockAssetGroups(configuration.value, mock, grouped), '私有验收分组仍发布固定资产查询以外的工具或资源')
  return master
}

export function verifyRuntimeProjection(data: string, configuration: McpConfiguration) {
  const projection = JSON.parse(readFileSync(mcpRuntimeCatalogPath(data), 'utf8'))
  const expectedServers = configuration.value.servers.map(({ id, enabled, tools, specUrl, url }) => ({
    id, enabled, ...(tools === undefined ? {} : { tools }), ...(specUrl === undefined ? {} : { specUrl }), ...(url === undefined ? {} : { url }),
  }))
  assert.ok(projection?.schemaVersion === 'runtime' && /^[0-9a-f]{64}$/.test(projection.revision)
    && isDeepStrictEqual(projection.servers, expectedServers) && isDeepStrictEqual(projection.groups, configuration.value.groups)
    && projection.publicationAuth?.bearerToken === configuration.value.sharedToken, '业务容器将读取的 MCP 投影与已验证的本机登记不一致')
  return projection.revision as string
}

function isMockAssetTool(tool: any) {
  return tool.name === rawTool && tool.inputSchema?.properties?.assetId?.type === 'integer'
    && tool.inputSchema?.required?.includes('assetId')
}

async function verifyMockPublication(platform: Platform, target: PrivateTarget, configuration: McpConfiguration, server: McpServer,
  grouped: boolean) {
  const { sharedToken } = configuration.value
  assert.match(sharedToken, /^[a-f0-9]{64}$/, '平台未准备 v2 发布令牌')
  const endpoint = new URL(grouped ? `mcp/groups/${journeyAssetGroup}/v2` : `mcp/servers/${sourceId}/v2`, target.base)
  const { Client, StreamableHTTPClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/client')).href)
  const client = new Client({ name: 'hep-journey-mock-publication', version: '1' }, { versionNegotiation: { mode: 'auto' } })
  const signal = AbortSignal.timeout(60_000)
  let acceptedDigest: string | undefined
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { redirect: 'error', headers: { Authorization: `Bearer ${sharedToken}` } } }), { signal })
    const { tools } = await waitForPublishedTools(async signal => {
      const catalog = await client.listTools(undefined, { signal })
      if (catalog.tools.length || acceptedDigest) return catalog
      const runtime = await platform('mcp/list', {}, signal)
      const connection = runtime.connections?.find((item: { id: string }) => item.id === sourceId)
      const address = grouped ? connection?.specUrl : connection?.endpointUrl
      assert.ok(runtime.workspace_id === target.workspaceId && connection?.kind === (grouped ? 'openapi' : 'mcp-http')
        && address === (grouped ? journeyMockAssetSpec : journeyMockUrl)
        && connection.credential_configured === false, '资产来源未在私有工作区装载指定 Mock')
      const status = connection.contract
      if (status?.state !== 'spec_drift' || status.stage !== (grouped ? 'specification' : 'catalog')) return catalog

      // 审批对象由私有 Mock 的实测原生目录计算，避免接受切换前的待确认合同。
      const { probeMcpContract } = await import('../harness-engineering-platform/packages/host/hep-mcp/src/contract-probe.ts')
      const observed = await probeMcpContract({ ...server,
        platformFetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, { ...init, redirect: 'error' }),
      }, signal)
      assert.ok('catalog' in observed && observed.catalog.tools.some(tool => isMockAssetTool(tool.definition ?? {})
        && (!grouped || tool.route === `GET ${resourceAddressIdentity(journeyAssetTemplate)}`)),
        '本机待确认 MCP 合同缺少固定的资产查询')
      const digest = contractDigest(observed.catalog)
      assert.equal(status.pendingDigest, digest, '平台待确认合同与实测 Mock 目录不一致')
      assert.equal((await readMcpConfiguration(platform)).revision, configuration.revision, '确认 Mock 合同前配置修订已改变')
      const confirmed = await platform('mcp/acceptContract', { serverId: sourceId, digest }, signal)
      assert.ok(confirmed?.state === 'ready' && confirmed.lkgDigest, '平台未确认 Mock 合同')
      acceptedDigest = digest
      return catalog
    }, signal)
    assert.ok(tools.length === 1 && isMockAssetTool(tools[0]), '平台 v2 目录须仅发布固定 Mock 资产查询')
    if (grouped) {
      assert.deepEqual(tools[0]._meta?.[GROUP_TOOL_META_KEY], {
        serverId: sourceId, kind: 'template', sourceName: rawTool, sourceUri: journeyAssetTemplate,
      }, '业务只读分组须通过固定的 OpenAPI 资产模板发布')
      const receipt = await client.callTool({ name: rawTool, arguments: toolArguments }, undefined, { signal })
      assert.ok(!receipt.isError && mockResponse(receipt), '业务只读分组未返回固定 Mock 资产')
    }
    assert.equal((await readMcpConfiguration(platform)).revision, configuration.revision, '验证 Mock 发布后配置修订已改变')
    return { endpoint: endpoint.href, tool: rawTool, ...(acceptedDigest ? { acceptedDigest } : {}) }
  } finally { await client.close() }
}

async function discoverMockAssetTool(mock: URL, signal?: AbortSignal) {
  const { Client, StreamableHTTPClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/client')).href)
  const client = new Client({ name: 'hep-journey-03-discovery', version: '1' }, { versionNegotiation: { mode: 'auto' } })
  const timeout = AbortSignal.timeout(discoveryBudgetMs)
  const request = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
  try {
    await client.connect(new StreamableHTTPClientTransport(mock, { requestInit: { redirect: 'error' } }), request)
    const { tools } = await client.listTools(undefined, request)
    const matching = tools.filter((item: { name: string }) => item.name === rawTool)
    assert.ok(matching.length === 1 && isMockAssetTool(matching[0]), 'Mock MCP 源目录缺少预期的固定资产只读工具或参数合同已变化')
    return { source: sourceId, endpoint: mock.href, method: 'tools/list', tool: rawTool, requiredInteger: 'assetId' }
  } finally { await client.close() }
}

/** 等待本次会话登记验收所需的工具，把就绪回执与实际请求分开保存。 */
export async function waitForMockAssetTool(entry: URL, sessionId: string,
  { cookie, signal, save, assetTool: toolName = directAssetTool }: Pick<InstanceSessionContext, 'cookie' | 'signal' | 'save' | 'assetTool'> = {}) {
  const identity = { method: 'evaluation.tools-ready', sessionId, requiredTool: toolName }
  const started = performance.now()
  const elapsedMs = () => Math.ceil(performance.now() - started)
  try {
    await waitForSessionTools({ baseUrl: entry, cookie }, sessionId, [toolName], sessionToolBudgetMs, signal)
  } catch (error) {
    const diagnostic = error as { http_status?: number; error_code?: string }
    const status = diagnostic.http_status
    const code = diagnostic.error_code ?? (signal?.aborted ? 'case-hard-timeout' : 'evaluation-tools-wait-failed')
    save?.('native-readiness.json', { ...identity, ready: false, elapsedMs: elapsedMs(), code, ...(status === undefined ? {} : { httpStatus: status }) })
    if (status === 404 || status === 405) throw new Error(`当前运行版本缺少原生工具就绪接口（HTTP ${status}），尚未提交模型请求`)
    if (code === 'evaluation-tools-timeout') throw new Error('原生会话未能在等待期限内注册固定 Mock 工具，尚未提交模型请求')
    const reason = status === undefined ? code : `HTTP ${status}，${code}`
    throw new Error(`无法核对原生会话是否已注册固定 Mock 工具（${reason}），尚未提交模型请求`)
  }
  save?.('native-readiness.json', { ...identity, ready: true, elapsedMs: elapsedMs() })
}

/** 保留上游与分组身份，在验收安装内用现有注册表覆盖本轮连接。 */
export async function prepareMockConnectivity({ platform, target, installation, grouped = false }: {
  platform: Platform; target: PrivateTarget & { program: string }; installation: string; grouped?: boolean
}) {
  const mock = mockEndpoint()
  const { repositories } = workspaceDirectoryLayout(installation)
  assert.ok(target.base.protocol === 'http:' && (target.base.hostname === '127.0.0.1' || target.base.hostname === mock.hostname)
    && target.base.port && target.base.pathname.endsWith('/') && !target.base.username && !target.base.password && !target.base.search && !target.base.hash
    && realpathSync(installation) === installation
    && target.program === join(installation, repositories.program) && realpathSync(target.program) === target.program
    && target.data === join(installation, repositories.data) && realpathSync(target.data) === target.data,
  'Mock 接入准备仅接受 01 交接的本机隔离安装')
  const inventory = await platform('inventory')
  assert.ok(inventory.workspace?.id === target.workspaceId && inventory.root === target.data, 'Mock 接入准备工作区与交接不符')
  const response = await fetch(new URL('/health', mock), { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert.ok(response.ok, 'Docker 私网的 Mock 服务未就绪')
  const health = await response.json()
  assert.ok(health.service === sourceId && health.status === 'ok' && health.simulated === true, 'Docker 私网端口未提供预期 Mock 服务')
  const change = await switchJourneyMcpAddresses(platform, { installation, workspaceId: target.workspaceId }, 'mock', initial => {
    assert.ok(initial.servers.some(server => server.id === sourceId), '私有安装未登记旅程使用的资产来源')
    const servers = initial.servers.map(server => {
      if (server.id === sourceId) {
        const attributes = Object.fromEntries(Object.entries(server).filter(([field]) => !connectionFields.has(field)))
        const address = grouped ? { specUrl: journeyMockAssetSpec } : { url: journeyMockUrl }
        return { ...attributes, id: sourceId, enabled: true, ...address, headers: [], tools: { mode: 'selected', names: [rawTool] } }
      }
      const local = localizeMcpAddresses(server)
      return stage02MockConnection(local, mock) ? local : { ...local, enabled: false }
    })
    return { ...initial, servers, groups: onlyMockAssetGroups({ ...initial, servers }, mock, grouped) }
  })
  async function verify() {
    const readback = await readMcpConfiguration(platform)
    const server = verifyMockConnectivity(readback, mock, grouped)
    assert.equal(readback.revision, change.readback.revision, '私有安装的 MCP 配置修订已改变')
    assert.ok(isDeepStrictEqual(readback.value, change.readback.value), '实际读回的 MCP 配置超出了本轮改动')
    return {
      ...change.evidence, beforeRevision: change.snapshot.original.revision, afterRevision: readback.revision,
      endpoint: grouped ? journeyMockAssetSpec : journeyMockUrl, runtimeProjectionRevision: verifyRuntimeProjection(target.data, readback),
      publication: await verifyMockPublication(platform, target, readback, server, grouped),
      disabledSourceIds: readback.value.servers.filter(server => server.enabled === false).map(server => server.id),
      narrowedGroupIds: readback.value.groups.filter((group, index) => !isDeepStrictEqual(group, change.snapshot.original.value.groups[index])).map(group => group.id),
      retainedSourceIds: readback.value.servers.filter(server => server.enabled !== false && server.id !== sourceId).map(server => server.id),
    }
  }
  return { evidence: await verify(), verify }
}

function modelRoute(config: any) {
  return { provider: config?.provider, model: config?.model, reasoningEffort: config?.reasoningEffort }
}

export function codeOnlyVariantModel(harness: { model_bindings?: { main?: unknown } } | undefined) {
  const selected = modelRoute(harness?.model_bindings?.main)
  assert.ok(isCodeOnlyModelBinding(selected), '低算力变体须声明关闭推理的本机 main 路由')
  return selected
}

function mockResponse(value: any): typeof expected | undefined {
  if (typeof value === 'string') {
    try { return mockResponse(JSON.parse(value)) } catch { return undefined }
  }
  if (!value || typeof value !== 'object') return undefined
  if (value.code === 200 && value.simulated === true && value.sideEffect === false
    && value.data?.assetId === expected.assetId && value.data?.hostname === expected.hostname) return expected
  for (const item of Object.values(value)) {
    const match = mockResponse(item)
    if (match) return match
  }
}

/** 从原生图复核固定资产调用，并以完整会话重算模型用量。 */
export function readCodeOnlyAssetTrace(turn: any[], sessionId: string, rows: any[], status: 'completed' | 'failed', toolName: JourneyAssetTool = directAssetTool) {
  const headers = turn.filter(row => row.type === 'request/header').map(row => row.data?.header?.config)
  assert.ok(headers.every(isCodeOnlyModelBinding)
    && !turn.some(row => /^(?:request|model|llm)\/(?:error|failed)$/.test(row.type)), '低算力业务轮次出现外部模型路由或模型错误')
  const calls = turn.filter(row => row.type === 'tool/call')
  assert.equal(calls.length, 1, '低算力业务轮次应仅派发一次工作流')
  const callId = calls[0].data?.callId
  const receipts = turn.filter(row => row.type === 'tool/result')
  const receipt = receipts[0]
  const graph = receipt?.data?.meta?.graph_execution
  assert.ok(callId && receipts.length === 1 && receipt.seq > calls[0].seq
    && receipt.data?.message?.toolCallId === callId && graph?.session_id === sessionId
    && graph.tool_call_id === callId && graph.role === 'target' && graph.complete === true && graph.status === status
    && graph.execution_mode === 'code-only' && Array.isArray(graph.model_attempts) && graph.model_attempts.length === 0
    && Array.isArray(graph.trace), '低算力业务轮次缺少本地图与零模型调用回执')
  const actions = graph.trace.filter((item: any) => item?.call_id)
  const action = actions[0]
  assert.ok(actions.length === 1 && action.node === toolName && action.status === status
    && typeof action.call_id === 'string' && isDeepStrictEqual(action.arguments, toolArguments), '低算力工作流未执行指定的只读 Mock 调用')
  const trace = rows.some(row => row.type === 'session') ? rows : [{ type: 'session', id: sessionId }, ...rows]
  const usage = measureModelUsage([{ path: 'evidence/target/trace.jsonl', rows: trace.map(event => ({ session_log: sessionId, event })) }],
    { localModelRoutes: [{ provider: CODE_ONLY_PROVIDER, model: CODE_ONLY_MODEL }] })
  assert.ok(usage.model_calls_complete && usage.token_usage_complete && usage.actual_model_calls === 0
    && usage.token_usage?.total_tokens === 0, '低算力原生轨迹无法证明零模型调用和零 Token')
  return { action, receipt, usage: { modelCalls: 0 as const, localHeaderCount: headers.length,
    workflowReceiptSha256: createHash('sha256').update(JSON.stringify(graph)).digest('hex'),
    modelReceiptSha256: createHash('sha256').update(JSON.stringify(trace)).digest('hex'),
  } }
}

export function confirmCodeOnlyAssetTurn(turn: any[], sessionId: string, rows: any[], toolName: JourneyAssetTool = directAssetTool) {
  const { action, receipt, usage } = readCodeOnlyAssetTrace(turn, sessionId, rows, 'completed', toolName)
  const observation = mockResponse(action.result)
  assert.ok(observation && !receipt.data.message.isError, '低算力工作流未实际取得指定的只读 Mock 响应')
  return { ...usage, tool: { name: action.node as string, callId: action.call_id as string, arguments: toolArguments,
    resultSequence: receipt.seq, ...observation } }
}

export function codeOnlyAssetReplyMatches(reply: string, asset: typeof mockAsset) {
  return reply.startsWith('模拟服务资产详情 ') && reply.includes(String(asset.assetId)) && reply.includes(asset.hostname)
}

/** 通过业务网关验收原生会话的运行路由、工具目录与固定 Mock 回执。 */
export async function probeInstanceSession({ platform, target, instance, modelSelection, cookie, signal, progress, save, toolReady,
  checkpoint, resumable = false, prompt, verifyReply, codeOnly = false, assetTool: toolName = directAssetTool }: InstanceSessionContext) {
  const { name, source_id } = instance
  const selection = modelRoute(modelSelection)
  const selectedSource = businessIdentity(source_id)
  assert.ok(/^zz-test-[a-z0-9-]+$/.test(name) && source_id.startsWith('business:') && selectedSource.id === agentId
    && (!codeOnly || selectedSource.variantId), '原生会话仅使用本次专用 Mock 实例')
  const inventory = await platform('inventory')
  assert.ok(inventory.workspace?.id === target.workspaceId && inventory.root === target.data, '原生会话验收工作区与交接不符')
  const [detail, registered] = await Promise.all([
    platform('instances/detail', { name }),
    platform('instances/url', { name }),
  ])
  const current = detail.instance, assets = current?.asset_status, loaded = assets?.loaded
  assert.ok(current?.name === name && current.source_id === source_id && current.state === 'running'
    && current.business_gateway === true && current.image_id === target.imageId, '已登记运行实例与验收来源、镜像或网关不符')
  assert.ok(assets?.status === 'current' && loaded?.verification === 'runtime-observer'
    && loaded.source_id === source_id && loaded.preset_id === agentId
    && sha256.test(assets.current_digest) && assets.current_digest === loaded.digest, '当前运行代次未提供匹配的 Harness 实际装载回执')
  assert.deepEqual(modelRoute(current.model_policy?.default), selection, '实例登记的默认模型与已验收模型不符')
  const mock = mockEndpoint()
  const entry = new URL(registered.url)
  const gateway = new URL(target.businessOrigin ?? target.gatewayOrigin ?? target.base.origin)
  assert.ok(gateway.protocol === 'http:' && (loopback.includes(gateway.hostname) || gateway.hostname === mock.hostname)
    && entry.origin === gateway.origin
    && entry.pathname === `/agents/${agentId}/instances/${name}/`
    && !entry.username && !entry.password && !entry.search && !entry.hash, '实例接入地址与私有业务网关或登记路径不符')
  const configuration = await readMcpConfiguration(platform)
  verifyMockConnectivity(configuration, mock, toolName === groupedAssetTool)
  const runtimeProjectionRevision = verifyRuntimeProjection(target.data, configuration)
  const verifyMcpUnchanged = async () => {
    const finalMcp = await readMcpConfiguration(platform)
    assert.equal(finalMcp.revision, configuration.revision, '本轮执行期间 MCP 配置发生了变化')
    assert.equal(verifyRuntimeProjection(target.data, finalMcp), runtimeProjectionRevision, '本轮执行期间 MCP 运行投影发生了变化')
  }
  const native = async (method: string, request: unknown, parentSignal = signal) => {
    const rpcId = randomUUID(), timeout = AbortSignal.timeout(45_000)
    const response = await fetch(new URL(`api/${method}`, entry), {
      method: 'POST',
      redirect: 'error',
      headers: { origin: entry.origin, 'content-type': 'application/json', ...(cookie && entry.origin === target.base.origin ? { cookie } : {}) },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }),
      signal: parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout,
    })
    if (response.status !== 200) {
      const body = await response.text().catch(() => '')
      let error
      try { error = JSON.parse(body) } catch { /* 非 JSON 响应仍可识别固定拒绝类别。 */ }
      const code = error?.result?.error?.code ?? error?.error?.code ?? error?.code
      const reason = typeof code === 'string' && /^[a-z0-9_-]{1,64}$/i.test(code) ? code : undefined
      const rejection = error?.error === '业务请求被拒绝' ? 'runtime-request'
        : error?.error === '业务访问被拒绝' ? 'gateway-access'
        : body.trim() === '业务访问被拒绝' ? 'runtime-admission'
        : body.trim() === '' ? 'empty-response' : undefined
      save?.('native-http-failure.json', { method, rpcId, status: response.status, code: reason, rejection })
      const detail = reason ?? rejection
      throw new Error(`实例原生 ${method} 收到 HTTP ${response.status}${detail ? `（${detail}）` : ''}`)
    }
    assert.ok(response.headers.get('content-type')?.includes('application/json'), `实例原生 ${method} 未返回 RPC 回执`)
    const envelope = await response.json()
    assert.ok(envelope.rpcId === rpcId && envelope.result?.ok === true, `实例原生 ${method} 缺少成功回执`)
    return envelope.result.value
  }
  async function createSession() {
    const created = await native('session/create', {})
    assert.ok(/^session-[a-z0-9-]+$/i.test(created?.sessionId) && created.agentPreset === agentId, '业务网关未创建指定 Preset 的原生会话')
    return created
  }
  // MCP 源目录、会话工具注册和实际请求头分别取证。
  progress?.('核对本机 Mock 的 MCP 源目录和固定资产参数合同')
  const upstream = await discoverMockAssetTool(mock, signal)
  save?.('native-source-discovery.json', { ...upstream, runtimeProjectionRevision })
  await verifyMcpUnchanged()
  if (checkpoint) assert.ok(checkpoint.instance === name && checkpoint.sourceId === source_id && checkpoint.requestId && checkpoint.sessionId)
  let created = checkpoint ? { sessionId: checkpoint.sessionId, agentPreset: agentId } : await createSession()
  if (!checkpoint && toolReady) {
    const discovery: Array<{ sessionId: string; ready: boolean; polls: number }> = []
    for (let attempt = 0; attempt < 2; attempt++) {
      const candidate = { sessionId: created.sessionId, ready: false, polls: 0 }
      discovery.push(candidate)
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        candidate.polls++
        candidate.ready = await toolReady(entry, candidate.sessionId)
        if (candidate.ready) break
        await delay(1000, undefined, { signal })
      }
      save?.('native-readiness.json', { discovery, selected: candidate.ready ? candidate.sessionId : undefined })
      if (candidate.ready) break
      assert.equal(attempt, 0, '原生工具发现重试后仍未注册固定 Mock 工具，尚未提交模型请求')
      await verifyMcpUnchanged()
      progress?.('原生会话工具目录未就绪，通过新会话触发一次来源发现恢复')
      created = await createSession()
    }
  } else if (!checkpoint) {
    progress?.('等待本次原生会话注册固定 Mock 资产查询工具')
    await waitForMockAssetTool(entry, created.sessionId, { cookie: entry.origin === target.base.origin ? cookie : undefined,
      signal, save, assetTool: toolName })
    await verifyMcpUnchanged()
  }
  const sessionId = created.sessionId
  const identity = { instance: name, sourceId: source_id, gatewayUrl: entry.href, imageId: current.image_id,
    harnessDigest: loaded.digest, harnessContainerId: loaded.container_id, harnessLoadedAt: loaded.loaded_at,
    mcpRevision: configuration.revision, runtimeProjectionRevision, mockEndpoint: mock.href,
    sessionId, agentPreset: created.agentPreset }
  const requestIds: string[] = []
  const readiness = { firstToolExposure: 'unknown', finalToolExposure: 'unknown' }
  const attempts: Array<{ requestId: string; requestSequence: number; completionSequence: number; turnEnd: string;
    toolExposure: string; modelError: boolean; modelRoutes: ReturnType<typeof modelRoute>[]; calls: Array<{ name: string; callId: string }> }> = []
  let pendingRequestId: string | undefined
  async function runTurn() {
    const requestId = checkpoint?.requestId ?? randomUUID()
    requestIds.push(requestId)
    save?.('native-request.json', { ...identity, requestId: requestIds[0], requestIds })
    pendingRequestId = requestId
    const started = Date.now(), deadline = started + 180_000
    let nextNotice = started + 20_000
    const text = prompt ?? (codeOnly ? mockAssetDetailPrompt
      : `请仅用 ${toolName} 只读查询一次资产，参数 assetId 为整数 9106。请根据工具回执告诉我资产编号和主机名。`)
    const accepted = checkpoint ? { accepted: true } : await native('session/prompt', { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] })
    assert.equal(accepted?.accepted, true, '业务实例未受理原生请求')
    let turn: any[] = [], rows: any[] = [], begin: any, end: any
    let observed = -1
    while (resumable || Date.now() < deadline) {
      const history = await requestHistory(sessionId, requestId, request =>
        readStatus(() => native('session/events', request), signal))
      const sequence = history.rows.at(-1)?.seq ?? -1
      if (resumable && sequence > observed) {
        observed = sequence
        progress?.(`会话 ${sessionId} · 事件 ${sequence}`)
      }
      if (history.end && history.begin) {
        pendingRequestId = undefined
        rows = history.rows
        begin = history.begin
        end = history.end
        turn = history.turn
        break
      }
      if (!resumable && Date.now() >= nextNotice) {
        progress?.(`等待业务实例模型和 Mock 回执，已用时 ${Math.floor((Date.now() - started) / 1000)} 秒`)
        nextNotice = Date.now() + 20_000
      }
      await delay(1000, undefined, { signal })
    }
    assert.ok(end, '原生业务请求在 180 秒内未完成')
    const headers = turn.filter(row => row.type === 'request/header').map(row => row.data?.header)
    const routes = headers.filter(header => !codeOnly || !isCodeOnlyModelRoute(header?.config)).map(header => modelRoute(header?.config))
    const catalogs = headers.map(header => header?.tools)
    const toolExposure = catalogs.some(items => Array.isArray(items) && items.some(item => item?.name === toolName)) ? 'exposed'
      : catalogs.length && catalogs.every(Array.isArray) ? 'not-exposed' : 'unknown'
    const calls = turn.filter(row => row.type === 'tool/call')
    const modelError = Boolean(end.data?.reason?.error) || turn.some(row => /^(?:request|model|llm|step)\/(?:error|failed)$/.test(row.type))
    const outcome = { requestId, requestSequence: begin.seq, completionSequence: end.seq, turnEnd: end.data?.reason?.kind,
      toolExposure, modelError, modelRoutes: routes, calls: calls.map(row => ({ name: row.data?.name, callId: row.data?.callId })) }
    attempts.push(outcome)
    if (Array.isArray(catalogs[0])) readiness.firstToolExposure = catalogs[0].some(item => item?.name === toolName) ? 'exposed' : 'not-exposed'
    readiness.finalToolExposure = toolExposure
    save?.('native-turn.json', { ...identity, ...outcome, readiness, attempts })
    if (outcome.turnEnd !== 'completed') {
      const diagnostic = end.data?.reason?.error?.message ?? end.data?.reason?.message ?? ''
      if (/\b(401|402|429)\b|余额|insufficient balance|invalid api key/i.test(diagnostic)) {
        throw new Error('真实模型请求被提供方拒绝，请核对已配置模型的鉴权、余额或限流')
      }
      throw new Error(`原生业务请求结束状态异常：${outcome.turnEnd ?? 'unknown'}`)
    }
    assert.equal(modelError, false, '原生模型请求出现错误，验收中止')
    assert.ok(codeOnly ? routes.length === 0 : routes.length > 0, '业务轮次的实际模型请求与算力路线不符')
    for (const route of routes) assert.deepEqual(route, selection, '原生模型请求的实际路由与实例登记不符')
    return { turn, rows, calls, outcome }
  }

  progress?.('提交业务实例原生会话，查询固定模拟资产 9106')
  try {
    const { turn, rows, calls, outcome } = await runTurn()
    if (codeOnly) {
      const proof = confirmCodeOnlyAssetTurn(turn, sessionId, rows, toolName)
      const reply = turn.filter(row => row.type === 'assistant/message').slice(-1).flatMap(row => row.data?.message?.content ?? row.data?.content ?? [])
        .filter(part => part.type === 'text').map(part => part.text).join('\n')
      assert.ok(codeOnlyAssetReplyMatches(reply, proof.tool), '低算力业务答复未回读本次 Mock 结果')
      verifyReply?.(reply)
      await verifyMcpUnchanged()
      const result = { ...identity, ...outcome, calls: [{ name: proof.tool.name, callId: proof.tool.callId }],
        invocation: 'none', modelCalls: proof.modelCalls, modelReceiptSha256: proof.modelReceiptSha256, workflowReceiptSha256: proof.workflowReceiptSha256,
        readiness, attempts, tool: proof.tool, replyVerified: true }
      save?.('native-turn.json', result)
      return result
    }
    if (!toolReady) assert.equal(readiness.firstToolExposure, 'exposed', '首个原生模型请求头未暴露本轮固定 Mock 工具')
    assert.equal(outcome.toolExposure, 'exposed', '原生模型请求目录未暴露本轮固定 Mock 工具')
    const names = calls.map(row => typeof row.data?.name === 'string' && /^[\w-]{1,128}$/.test(row.data.name) ? row.data.name : '未知工具')
    assert.ok(calls.length === 1 && names[0] === toolName && calls[0].data?.callId,
      `本轮只允许调用一次 ${toolName}，实际调用 ${calls.length} 次（${names.join('、') || '无调用'}）`)
    const call = calls[0].data, args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
    assert.deepEqual(args, toolArguments, '原生 MCP 实际参数与固定模拟资产不符')
    const receipts = turn.filter(row => row.type === 'tool/result' && row.data?.message?.toolCallId === call.callId)
    const message = receipts[0]?.data?.message, observation = mockResponse(message)
    assert.ok(receipts.length === 1 && message?.isError !== true && observation, '本轮工具调用未取得匹配的真实 Mock 响应')
    const { messageId, reply, replySha256 } = finalMessage(turn)
    const assessment = assessMockReply(reply, observation)
    assert.ok(assessment.matches, '原生会话最终答复与模拟资产回执不符')
    const invocation = targetInvocation(turn, selection)
    assert.equal(invocation, 'invoked', '最终答复没有目标模型调用凭据')
    verifyReply?.(reply)
    await verifyMcpUnchanged()
    const result = { ...identity, ...outcome, readiness, attempts,
      tool: { name: call.name, callId: call.callId, arguments: args, resultSequence: receipts[0].seq, ...observation },
      invocation, messageId, finalAnswer: reply, disclosed: assessment.disclosed, replySha256,
      replyVerified: true }
    save?.('native-turn.json', result)
    return result
  } finally {
    if (pendingRequestId && !resumable) {
      const cancelled = await native('session/cancel', { sessionId }, AbortSignal.timeout(8000)).then(() => true, () => false)
      save?.('native-cancel.json', { sessionId, requestId: pendingRequestId, cancelled })
    }
  }
}
