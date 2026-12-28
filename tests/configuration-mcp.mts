import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { journeyMockUrl as mockUrl } from './journey-mcp-addresses.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

type Platform = (method: string, payload?: any) => Promise<any>
type ToolResult = {
  isError?: boolean
  structuredContent?: unknown
  content?: { type: string; text?: string }[]
}
type Server = {
  id: string; description?: string; enabled?: boolean; url?: string; specUrl?: string
  headers?: unknown[]; tools?: { mode: string; names: string[] }
}
type Member = { serverId: string; names: string[]; resourceUris: string[]; resourceTemplates: string[] }
type Group = { id: string; members: Member[] }
type Configuration = { revision: string; value: { servers: Server[]; groups: Group[]; sharedToken: string } }
type McpTestGroup = { groupId: string; serverId: string; groupUrl: string; revision: string; sourceIdentity: string }

const mockOrigin = new URL(mockUrl).origin
const toolName = 'get_soc_asset_by_asset_id'
const outsideTool = 'get_soc_asset_biz_systems'
const toolArguments = { assetId: 9106 }
const expected = { assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false }
const require = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))

function responsePayload(result: ToolResult) {
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent as Record<string, any>
  for (const item of result.content ?? []) if (item.type === 'text' && typeof item.text === 'string') {
    try {
      const value = JSON.parse(item.text)
      if (value && typeof value === 'object') return value as Record<string, any>
    } catch { /* 保留下一段结构化响应的读取机会。 */ }
  }
  return undefined
}

function verifySource(server: Server | undefined) {
  assert.ok(server?.enabled === true && server.url === mockUrl && !server.specUrl && !server.headers?.length
    && server.tools?.mode === 'selected' && server.tools.names.length === 2
    && server.tools.names.includes(toolName) && server.tools.names.includes(outsideTool), '私有 MCP 来源与固定只读配置不一致')
}

function verifyGroup(group: Group | undefined, serverId: string) {
  const member = group?.members[0]
  assert.ok(group?.members.length === 1 && member?.serverId === serverId
    && member.names.length === 1 && member.names[0] === toolName
    && !member.resourceUris?.length && !member.resourceTemplates?.length, '私有 MCP 分组应只发布选定的一个只读工具')
}

/** 新登记的来源在首次发现完成前可以返回空目录。已发布的内容仍按分组合同逐项校验。 */
export async function waitForGroupTools<T extends { tools: unknown[] }>(
  list: (signal: AbortSignal) => Promise<T>, signal = AbortSignal.timeout(60_000),
): Promise<T> {
  try {
    while (true) {
      signal.throwIfAborted()
      const catalog = await list(signal)
      if (catalog.tools.length > 0) return catalog
      await delay(500, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
    throw Error('带令牌的 v2 分组目录在等待期限内未发布工具', { cause: error })
  }
}

/** 先保存本机验收分组，再由整批流程切换私有安装的 MCP 地址。 */
export async function registerMcpTestGroup({ platform, base, workspaceId }: {
  platform: Platform; base: URL | string; workspaceId: string
}): Promise<McpTestGroup> {
  const entry = new URL(base)
  assert.ok(entry.protocol === 'http:' && (entry.hostname === '127.0.0.1' || entry.hostname === dockerBridgeAddress()) && entry.port
    && entry.pathname.endsWith('/') && !entry.username && !entry.password && !entry.search && !entry.hash, 'MCP 验收要求阶段 01 的本机隔离平台入口')
  assert.match(workspaceId, /^workspace-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, '阶段 01 的私有工作区标识无效')
  const { workspace } = await platform('inventory')
  assert.ok(workspace?.id === workspaceId, 'MCP 操作目标与阶段 01 交接的工作区不一致')

  const health = await fetch(`${mockOrigin}/health`, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
  assert.ok(health.ok, '本机无害 MCP 模拟服务未就绪')
  const identity = await health.json() as { status?: string; service?: string; simulated?: boolean }
  assert.ok(identity.status === 'ok' && identity.service === 'ai-soc-master' && identity.simulated === true,
    '本机 MCP 验收端口未提供预期的模拟服务')

  const suffix = createHash('sha256').update(workspaceId).digest('hex').slice(0, 12)
  const serverId = `zz-test-02-src-${suffix}`, groupId = `zz-test-02-group-${suffix}`
  const source: Server = { id: serverId, description: '旅程 02 本地模拟只读来源', enabled: true, url: mockUrl,
    headers: [], tools: { mode: 'selected', names: [toolName, outsideTool] } }
  const group: Group = { id: groupId, members: [{ serverId, names: [toolName], resourceUris: [], resourceTemplates: [] }] }
  const initial = await platform('mcp/configuration') as Configuration
  assert.ok(/^[a-f0-9]{64}$/.test(initial.revision) && Array.isArray(initial.value?.servers) && Array.isArray(initial.value?.groups), 'MCP 配置读取未返回可保存的版本')
  const existingSource = initial.value.servers.find(server => server.id === serverId)
  const existingGroup = initial.value.groups.find(item => item.id === groupId)
  if (existingSource) verifySource(existingSource)
  if (existingGroup) verifyGroup(existingGroup, serverId)
  const ops = [
    ...(!existingSource ? [{ op: 'set', path: ['servers', String(initial.value.servers.length)], value: source }] : []),
    ...(!existingGroup ? [{ op: 'set', path: ['groups', String(initial.value.groups.length)], value: group }] : []),
  ]
  const saved = ops.length ? await platform('mcp/saveConfiguration', { revision: initial.revision, ops }) as Configuration : initial
  const readback = await platform('mcp/configuration') as Configuration
  assert.ok(saved.revision === readback.revision && (!ops.length || initial.revision !== readback.revision), 'MCP 保存与读取的版本不一致')
  verifySource(readback.value.servers.find(server => server.id === serverId))
  verifyGroup(readback.value.groups.find(item => item.id === groupId), serverId)
  assert.ok(JSON.stringify(initial.value.servers.filter(item => item.id !== serverId)) === JSON.stringify(readback.value.servers.filter(item => item.id !== serverId))
    && JSON.stringify(initial.value.groups.filter(item => item.id !== groupId)) === JSON.stringify(readback.value.groups.filter(item => item.id !== groupId)),
  '本次验收改动了已有 MCP 来源或分组')
  return { groupId, serverId, groupUrl: new URL(`mcp/groups/${groupId}/v2`, entry).href, revision: readback.revision, sourceIdentity: identity.service }
}

/** 在已切换地址的配置修订上检查运行目录和真实工具回执。 */
export async function verifyMcpTestGroup({ platform, workspaceId, group, mockRevision }: {
  platform: Platform; workspaceId: string; group: McpTestGroup; mockRevision: string
}) {
  const { groupId, serverId } = group
  const readback = await platform('mcp/configuration') as Configuration
  assert.equal(readback.revision, mockRevision, '验证 MCP 分组前，本机 Mock 配置修订已改变')
  verifySource(readback.value.servers.find(server => server.id === serverId))
  verifyGroup(readback.value.groups.find(item => item.id === groupId), serverId)
  const runtimeCatalog = await platform('mcp/list')
  const loadedConnection = runtimeCatalog.connections?.find((item: { id: string }) => item.id === serverId)
  assert.ok(runtimeCatalog.workspace_id === workspaceId && /^[a-f0-9]{64}$/.test(runtimeCatalog.revision)
    && Array.isArray(runtimeCatalog.compositions) && loadedConnection?.kind === 'mcp-http'
    && loadedConnection.endpointUrl === mockUrl, '已保存的 MCP 来源尚未出现在目标工作区运行目录')

  const token = readback.value.sharedToken
  assert.ok(typeof token === 'string' && /^[a-f0-9]{64}$/.test(token), '平台未准备分组访问令牌')
  const groupUrl = new URL(group.groupUrl)
  const denied = await fetch(groupUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26',
      capabilities: {}, clientInfo: { name: 'hep-journey-02-no-auth', version: '1' } } }) })
  await denied.body?.cancel()
  assert.equal(denied.status, 401, '无令牌的 v2 分组连接应拒绝访问')

  const { Client, StreamableHTTPClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/client')).href)
  const client = new Client({ name: 'hep-journey-02', version: '1' }, { versionNegotiation: { mode: 'auto' } })
  try {
    await client.connect(new StreamableHTTPClientTransport(groupUrl, { requestInit: { redirect: 'error', headers: { Authorization: `Bearer ${token}` } } }))
    const catalog = await waitForGroupTools(signal => client.listTools(undefined, { signal }))
    const supported = catalog.tools[0]
    assert.ok(catalog.tools.length === 1 && supported?.name === toolName
      && supported.inputSchema?.properties?.assetId?.type === 'integer' && supported.inputSchema?.required?.includes('assetId'), '带令牌的 v2 组目录未按实际配置仅发布预期工具')
    const result: ToolResult = await client.callTool({ name: supported.name, arguments: toolArguments })
    const receipt = responsePayload(result)
    assert.ok(result.isError !== true && receipt?.code === 200 && receipt.data?.assetId === expected.assetId
      && receipt.data?.hostname === expected.hostname && receipt.simulated === true && receipt.sideEffect === false, 'MCP 组调用未返回预期的固定只读回执')

    const missing: ToolResult = await client.callTool({ name: supported.name, arguments: { assetId: 9105 } })
    const missingReceipt = responsePayload(missing)
    assert.ok(missing.isError === true && missingReceipt?.code === 404 && missingReceipt.simulated === true
      && missingReceipt.sideEffect === false, 'MCP 组未保留上游固定查询错误')
    await assert.rejects(() => client.callTool({ name: outsideTool, arguments: toolArguments }),
      error => error instanceof Error && error.message.includes('工具不属于当前 MCP 范围'), '分组应拒绝来源中存在但未授权发布的只读工具')

    return { ...group, toolName: supported.name, arguments: toolArguments, expected, sourceTransport: 'mcp-streamable-http',
      runtimeCatalog: { workspaceId, revision: runtimeCatalog.revision, connectionId: loadedConnection.id },
      access: { allowed: true, withoutToken: denied.status, unselectedTool: 'denied', unknownFixture: 404 } }
  } finally { await client.close() }
}
