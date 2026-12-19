import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { readCompositions, versionConfig, type Catalog } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/composition-catalog.ts'
import { COMPOSITION_SERVICE_ID, isPlatformGroupReference } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/connections.ts'
import { nativeHarnessBundle, nativeHarnessHome } from '../harness-engineering-platform/packages/host/hep-assets/contracts/harness-runtime-config.ts'
import { mcpConnectionsFromPatches } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/harness-connections.ts'
import { compositionQueries } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/composition-queries.ts'
import { lfxBundleDependencies, loadFrozenLfxBundle } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { decode, encode } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/configuration-codec.ts'
import { McpConfigStore } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/configuration-store.ts'
import type { McpConfiguration } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/configuration-shape.ts'
import { readMcpRuntimeCatalog } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/runtime-catalog.ts'
import { platformMcpConfigurationScope } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/mcp-configuration-scope.ts'
import { limitedText } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/limits.ts'
import { migrateServiceOrigins, resolveGroupResourceAddress } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/resource-address.ts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { journeyAgentId as mockAgent } from './journey-contract.mts'

const scope = 'journey-test-'
const specPath = '/v3/api-docs/mcp'
const hostMockId = 'journey-test-host'
const hostSpec = 'https://127.0.0.1:8443/app/v2/api-docs'
const hostOperations = { sendHmCmdUsingPOST: '/app/ai/sendHmCmd', sendHmPolicyUsingPOST: '/app/ai/sendHmPolicy' }
const mockPorts = new Map(Object.entries({ correlate: 18085, detect: 18084, event: 8083,
  graph: 18088, ingest: 18081, master: 18087, response: 18083 }).map(([service, port]) => [`${scope}ai-soc-${service}`, port]))
const yaml = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
type Receipt = { origin: string; specUrl: string; names: Set<string>; nativeNames?: Set<string>; resources: Set<string>; templates: Set<string> }
type Member = { serverId: string; names: string[]; resourceUris: string[]; resourceTemplates: string[] }

function endpointFetch(input: string | URL | Request, endpoint: string, init: RequestInit = {}) {
  const address = input instanceof Request ? input.url : String(input)
  assert.ok(address === endpoint, 'Mock 预检请求超出固定地址')
  return fetch(input, { ...init, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(5_000) })
}

/** MCP 初始化和工具目录发现可发送 POST。其他 JSON-RPC 方法在网络派发前拒绝。 */
export function discoveryFetch(endpoint: string) {
  return (input: string | URL | Request, init: RequestInit = {}) => {
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    if (method === 'POST') {
      assert.equal(typeof init.body, 'string', 'MCP 发现请求必须为单一 JSON-RPC 消息')
      const request = JSON.parse(String(init.body))
      assert.ok(['initialize', 'notifications/initialized', 'tools/list'].includes(request?.method),
        'Mock 预检只允许 MCP 初始化及 tools/list')
    } else assert.equal(method, 'GET', 'Mock 预检禁止变更 MCP 服务')
    return endpointFetch(input, endpoint, init)
  }
}

async function discoverSource(id: string, origin: string) {
  const [{ readApiDescription, structuredSchema }, { listCatalog, withHttpClient }] = await Promise.all([
    import('../harness-engineering-platform/packages/host/hep-mcp/src/openapi-client.ts'),
    import('../harness-engineering-platform/packages/host/hep-mcp/lib/client-http.js'),
  ])
  const identity = await endpointFetch(origin + '/health', origin + '/health')
  assert.ok(identity.ok, 'Mock 健康检查失败')
  const health = JSON.parse(await limitedText(identity, 8 * 1024))
  assert.ok(health.simulated === true && health.status === 'ok' && health.service === id.slice(scope.length), '本机服务未证明 Mock 身份')
  const specUrl = origin + specPath
  const api = await readApiDescription(specUrl, async (url, stage) => {
    assert.equal(stage, 'specification', 'Mock OpenAPI 不允许读取外部文档')
    const response = await endpointFetch(url, specUrl)
    assert.ok(response.ok, 'Mock OpenAPI 目录不可读')
    return limitedText(response, 2 * 1024 * 1024)
  })
  const names = new Set<string>(), resources = new Set<string>(), templates = new Set<string>()
  for (const operation of api.operations.values()) {
    assert.ok(operation.base.href === origin + '/' && new URL(operation.uri).origin === origin,
      'OpenAPI 操作服务器超出固定 Mock 地址')
    names.add(operation.name)
    if (operation.method !== 'get' || operation.body || operation.parameters.some(parameter =>
      !['path', 'query'].includes(parameter.in) || structuredSchema(operation.inputSchema.properties[parameter.name])
      || parameter.in === 'query' && !/^[A-Za-z0-9_.-]+$/.test(parameter.name))) continue
    const query = operation.parameters.filter(parameter => parameter.in === 'query').map(parameter => parameter.name)
    if (operation.parameters.length) templates.add(operation.httpOperation.urlTemplate + (query.length ? `{?${query.join(',')}}` : ''))
    else resources.add(operation.uri)
  }
  assert.ok(names.size, 'Mock OpenAPI 没有登记操作')
  const endpoint = origin + '/mcp/'
  const signal = AbortSignal.timeout(8_000)
  const tools = await withHttpClient({ id, enabled: true, url: endpoint, platformSignal: signal, platformFetch: discoveryFetch(endpoint) },
    client => listCatalog(client, 'tools', signal))
  const nativeNames = new Set<string>(tools.map(tool => tool.name))
  assert.ok(nativeNames.size && nativeNames.size === tools.length, 'Mock tools/list 为空或工具名重复')
  return { origin, specUrl, nativeNames, names, resources, templates, openApiSha256: sha256(api.documents[specUrl]),
    nativeCatalogSha256: sha256(JSON.stringify(tools.sort((left, right) => left.name.localeCompare(right.name)))) }
}

async function readHostFixture(mockRoot: string) {
  // 复用原版 FastAPI，只在子进程内发送两个 GET，无监听端口和上游连接。
  const probe = `import asyncio, json, os, sys
import httpx
sys.path.insert(0, os.getcwd())
from app.host_mock import app
async def read():
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://127.0.0.1:8443", trust_env=False) as client:
        health = (await client.get("/health")).raise_for_status().json()
        spec = (await client.get("/app/v2/api-docs")).raise_for_status().text
        print(json.dumps({"health": health, "spec": spec}))
asyncio.run(read())`
  const fixture = JSON.parse(execFileSync(join(mockRoot, '.venv/bin/python'), ['-I', '-B', '-c', probe],
    { cwd: mockRoot, timeout: 8_000, maxBuffer: 256 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  assert.deepEqual(fixture.health, { status: 'ok', service: 'host', simulated: true })
  const { readApiDescription } = await import('../harness-engineering-platform/packages/host/hep-mcp/src/openapi-client.ts')
  const api = await readApiDescription(hostSpec, async (url, stage) => {
    assert.ok(url === hostSpec && stage === 'specification', 'Host Mock 规范不允许读取外部文档')
    return fixture.spec
  })
  assert.equal(api.operations.size, Object.keys(hostOperations).length, 'Host Mock 操作数与固定合同不符')
  const origin = new URL(hostSpec).origin
  for (const [name, path] of Object.entries(hostOperations)) {
    const operation = api.operations.get(name)
    assert.ok(operation?.method === 'post' && operation.uri === origin + path, 'Host Mock 操作与固定合同不符')
  }
  return { origin, specUrl: hostSpec, names: new Set(Object.keys(hostOperations)), resources: new Set<string>(), templates: new Set<string>(),
    sourceSha256: sha256(readFileSync(join(mockRoot, 'app/host_mock.py'))), openApiSha256: sha256(fixture.spec) }
}

async function probeHostAsset(source: Receipt) {
  const endpoint = source.origin + '/soc/asset/9106'
  const response = await endpointFetch(endpoint, endpoint)
  assert.ok(response.ok, 'Mock 主机资产只读请求失败')
  const receipt = JSON.parse(await limitedText(response, 32 * 1024))
  const { assetId, ip, source: assetSource, sourceSoftwareId } = receipt.data ?? {}
  assert.ok(receipt.simulated === true && receipt.sideEffect === false && assetId === 9106 && ip === '192.0.2.10',
    '资产回执未证明 XX 组合使用的本机固定身份')
  return { status: 'verified', assetId, ip, simulated: true, sideEffect: false, xxLookup: 'verified',
    directHarnessRouting: assetSource === 'XX3AG' && sourceSoftwareId === '00071' ? 'verified' : 'blocked',
    sourceMatched: assetSource === 'XX3AG', sourceSoftwareIdMatched: sourceSoftwareId === '00071' }
}

function fixedComposition(data: string, catalog: Catalog, compositionId: string, versionId: string, visited = new Set<string>()) {
  const key = `${compositionId}:${versionId}`
  assert.ok(compositionId.startsWith(scope) && !visited.has(key), '子组合超出旅程或包含循环')
  const config = versionConfig(catalog, compositionId, versionId)
  assert.ok(config.connectionId === COMPOSITION_SERVICE_ID && config.workflow?.startsWith(scope)
    && config.engine === 'lfx' && config.flowDigest, '缺少旅程固定 LFX 版本')
  const sources = [...new Set(Object.values(config.connections ?? {}))]
  assert.ok(sources.every(id => mockPorts.has(id) || id === hostMockId), '固定组合含未批准的来源')
  const bundle = loadFrozenLfxBundle(data, config.workflow, config.flowDigest, catalog)
  const dependencies = lfxBundleDependencies(bundle, config)
  for (const child of dependencies) {
    const proof = fixedComposition(data, catalog, child.compositionId, child.versionId, new Set([...visited, key]))
    for (const id of proof.sources) if (!sources.includes(id)) sources.push(id)
  }
  return { compositionId, versionId, toolName: config.toolName, flowDigest: config.flowDigest, dependencies, sources }
}

function memberGaps(member: Member, sources: Map<string, Receipt>, publishedTools: Map<string, string[]>) {
  if (member.serverId === COMPOSITION_SERVICE_ID) {
    return member.names.flatMap(name => !publishedTools.has(name) ? [`组合版本不可用 ${name}`]
      : publishedTools.get(name)!.filter(id => !sources.has(id)).map(id => `组合来源未核实 ${name} / ${id}`))
  }
  const source = sources.get(member.serverId)
  if (!source) return [`本机模拟来源未核实 ${member.serverId}`]
  const allowedOrigin = source.origin.replace(new URL(source.origin).hostname, '127.0.0.1')
  if ([...member.resourceUris, ...member.resourceTemplates].some(uri => !uri.startsWith(allowedOrigin + '/'))) {
    return [`资源地址超出固定 Mock 来源 ${member.serverId}`]
  }
  return [
    ...member.names.filter(name => !source.names.has(name) || source.nativeNames && !source.nativeNames.has(name))
      .map(name => `登记工具不在相应目录 ${name}`),
    ...member.resourceUris.filter(uri => !resolveGroupResourceAddress(source, uri, source.resources)).map(uri => `OpenAPI 资源缺失 ${uri}`),
    ...member.resourceTemplates.filter(uri => !resolveGroupResourceAddress(source, uri, source.templates)).map(uri => `OpenAPI 模板缺失 ${uri}`),
  ]
}

/** 使用独立数据根生成 Runtime 投影，通过生产读取器回读；凭据不进入证据。 */
export function verifyMockProjection(previous: McpConfiguration, candidate: McpConfiguration) {
  const root = mkdtempSync(join(tmpdir(), 'hep-journey-mcp-'))
  try {
    migrateServiceOrigins(previous, candidate)
    mkdirSync(join(root, 'mcp'))
    writeFileSync(join(root, 'mcp/manager.json'), JSON.stringify(encode(candidate)), { mode: 0o600 })
    new McpConfigStore(platformMcpConfigurationScope(root, join(root, 'program')), () => {}).prepareRuntimeCatalog()
    const projected = readMcpRuntimeCatalog(root)!
    const servers = candidate.servers.map(({ id, enabled, tools, specUrl }) => ({ id, enabled, tools, specUrl }))
    assert.deepEqual(projected, { servers, groups: candidate.groups, sharedToken: '' })
    return { serverIds: servers.map(server => server.id), groupIds: projected.groups.map(group => group.id),
      sha256: sha256(JSON.stringify({ servers, groups: projected.groups })) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export async function preflightJourneyMcp(root: string, hostMockRoot?: string) {
  const data = join(root, repositoryPathsFor(root).data)
  const business = join(root, 'manager-workspace/business-agents')
  const agent = join(business, 'agents', mockAgent)
  const manifest = readFileSync(join(agent, 'harness.yaml'), 'utf8')
  const declaration = yaml.load(manifest)
  const assets = declaration.loadable_assets
  assert.equal(declaration.agent?.id, mockAgent, 'Mock Harness 的智能体身份不符')
  const home = nativeHarnessHome(declaration.schema_version)
  const bundle = home && nativeHarnessBundle(assets?.profile, home)
  const patchPath = bundle ? `${bundle}/cordis.patch.yml` : assets?.profile_patch
  assert.ok(home ? assets?.home === home && assets?.profile === 'web'
    : assets?.managed_root === 'dsh/managed' && typeof patchPath === 'string' && /^dsh\/managed\/[A-Za-z0-9-]+\.patch\.yml$/.test(patchPath), 'Mock Harness 装载声明不符')
  const seed = join(agent, bundle ? `${dirname(bundle)}/cordis.patch.yml` : 'dsh/managed/web-profile.seed.patch.yml')
  const profile = join(agent, patchPath)
  const seedSha256 = sha256(readFileSync(seed)), profileSha256 = sha256(readFileSync(profile))
  const harness = mcpConnectionsFromPatches([seed, profile])
  const refs = harness.servers.filter(server => server.id.startsWith(scope))
  const manager = readFileSync(join(data, 'mcp/manager.json'))
  const config = decode(JSON.parse(String(manager)))
  assert.equal(refs.length, 11, 'Mock Harness 须覆盖 11 个有业务消费者的旅程分组')
  assert.ok(refs.every(server => server.enabled === true && !server.headers?.length && isPlatformGroupReference(server)),
    '旅程引用必须启用同名 v2 分组')
  const groupIds = refs.map(server => server.id).sort()
  assert.equal(new Set(groupIds).size, groupIds.length, 'Mock Harness 旅程分组存在重复')
  const groups = config.groups.filter(group => group.id.startsWith(scope))
  assert.deepEqual(groupIds, groups.map(group => group.id).sort(), 'Mock Harness 与数据仓旅程分组不同步')
  const bridge = dockerBridgeAddress()
  const sources = new Map<string, Receipt>()
  const sourceChecks = await Promise.all([...mockPorts].map(async ([id, port]) => {
    const item = config.servers.find(server => server.id === id)
    if (item?.enabled !== false || item.specUrl !== `http://127.0.0.1:${port}${specPath}`
      || item.authType || item.apiKey || item.loginUrl || item.headers?.length) {
      return { id, status: 'blocked', reason: '来源登记与本机 Mock 固定合同不符' }
    }
    try {
      const receipt = await discoverSource(id, `http://${bridge}:${port}`)
      sources.set(id, receipt)
      return { id, status: 'verified', openApi: receipt.specUrl, nativeToolCount: receipt.nativeNames.size,
        openApiSha256: receipt.openApiSha256, nativeCatalogSha256: receipt.nativeCatalogSha256,
        resourceCount: receipt.resources.size, templateCount: receipt.templates.size }
    } catch (error) {
      return { id, status: 'blocked', reason: error instanceof Error ? error.message : 'Mock 发现失败' }
    }
  }))
  const hostServer = config.servers.find(server => server.id === hostMockId)
  const hostRegistration = hostServer?.enabled === false && hostServer.specUrl === hostSpec
    && !hostServer.authType && !hostServer.apiKey && !hostServer.loginUrl && !hostServer.headers?.length
  sourceChecks.push({ id: hostMockId, status: 'blocked', reason: hostRegistration
    ? '登记仅有 loopback HTTPS OpenAPI；需独立验证容器可达地址、证书和业务请求鉴权' : 'Host 来源登记与固定 Mock 合同不符' })
  const isolatedSources = new Map(sources)
  let hostFixture
  if (hostRegistration && hostMockRoot) {
    try {
      const host = await readHostFixture(resolve(hostMockRoot))
      isolatedSources.set(hostMockId, host)
      hostFixture = { status: 'verified', transport: 'asgi-in-process', operationIds: [...host.names],
        sourceSha256: host.sourceSha256, openApiSha256: host.openApiSha256 }
    } catch {
      hostFixture = { status: 'blocked', reason: 'Host Mock 进程内健康检查或 OpenAPI 合同核验失败' }
    }
  }
  const master = sources.get('journey-test-ai-soc-master')
  const hostAsset = master ? await probeHostAsset(master).catch(() => ({ status: 'blocked', reason: '固定资产只读回执不匹配' }))
    : { status: 'blocked', reason: '合成资产上游未验' }
  const { catalog, revision } = readCompositions(join(data, 'mcp/compositions.json'))
  const publishedTools = new Map<string, string[]>(compositionQueries.map(tool => [tool.toolName, []]))
  const publishedEntries = catalog.compositions.filter(entry => entry.id.startsWith(scope))
  assert.equal(publishedEntries.length, 12, '数据仓须覆盖 12 个旅程组合')
  const compositions = publishedEntries.map(entry => {
    try {
      const raw = JSON.parse(readFileSync(join(data, 'mcp/compositions', entry.id, 'composition.json'), 'utf8'))
      assert.ok(raw.publishedVersionId && raw.publishedVersionId === entry.publishedVersionId, '缺少显式发布版本指针')
      const proof = fixedComposition(data, catalog, entry.id, raw.publishedVersionId)
      publishedTools.set(proof.toolName, proof.sources)
      return { ...proof, status: 'verified' }
    } catch (error) {
      return { compositionId: entry.id, status: 'blocked', reason: error instanceof Error ? error.message : '固定组合读取失败' }
    }
  })
  const groupChecks = groups.map(group => {
    const gaps = group.members.flatMap((member: Member) => memberGaps(member, sources, publishedTools))
    const fixtureGaps = group.members.flatMap((member: Member) => memberGaps(member, isolatedSources, publishedTools))
    if (!group.members.length) {
      gaps.push('分组没有可验收成员')
      fixtureGaps.push(...gaps)
    }
    return { id: group.id, gaps, fixtureGaps }
  })
  const readyIds = new Set(groupChecks.filter(group => !group.gaps.length).map(group => group.id))
  const readyGroups = groups.filter(group => readyIds.has(group.id))
  const servers = sourceChecks.flatMap(check => {
    const source = sources.get(check.id)
    if (!source) return []
    const names = [...new Set(readyGroups.flatMap(group => group.members.filter((member: Member) => member.serverId === check.id)
      .flatMap((member: Member) => member.names)))].sort()
    return [{ id: check.id, enabled: true, specUrl: source.specUrl, tools: { mode: 'selected', names } }]
  })
  const projection = verifyMockProjection(config, { servers, groups: structuredClone(readyGroups), sharedToken: '' })
  const status = groupChecks.every(group => !group.gaps.length) && sourceChecks.every(check => check.status === 'verified')
    && compositions.every(check => check.status === 'verified') ? 'passed' : 'blocked'
  const head = (cwd: string) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
  return { schemaVersion: 1, status, agentId: mockAgent,
    scope: '本机 MCP 目录、固定 LFX 资产、临时 Runtime 投影和固定 Mock 资产只读回执',
    snapshots: { dataCommit: head(data), businessCommit: head(business), managerSha256: sha256(manager),
      compositionRevision: revision, harnessSha256: sha256(manifest), seedSha256, profileSha256 },
    sourceChecks, compositions, groupChecks, projection, hostFixture, hostAsset,
    excludedHarnessConnections: harness.servers.filter(server => !server.id.startsWith(scope)).map(server => server.id),
    excludedDataSources: config.servers.filter(server => !sources.has(server.id)).map(server => server.id) }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' },
    output: { type: 'string' }, 'host-mock-root': { type: 'string' } } })
  if (values.help) {
    process.stdout.write([
      '用法  "$HEP_NODE" tools/test/journey-mcp-preflight.mts [--host-mock-root <目录>] [--output <报告.json>]',
      '核对本机运行的 SOC Mock 目录、固定旅程组合和私有 Runtime 投影。',
      '--host-mock-root  复用指定 Mock 仓的 .venv，仅在进程内读取 Host Mock 健康状态和 OpenAPI。',
      '--output  报告路径。省略时使用标准输出。前置条件缺失时记录 blocked，并以状态码 1 退出。',
    ].join('\n') + '\n')
  } else {
    const report = await preflightJourneyMcp(fileURLToPath(new URL('../..', import.meta.url)), values['host-mock-root'])
    const output = JSON.stringify(report, null, 2) + '\n'
    if (values.output) {
      mkdirSync(dirname(values.output), { recursive: true })
      writeFileSync(values.output, output, { mode: 0o600 })
    } else process.stdout.write(output)
    if (report.status !== 'passed') process.exitCode = 1
  }
}
