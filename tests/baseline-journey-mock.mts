import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { withHttpClient } from '../harness-engineering-platform/packages/host/hep-mcp/src/client-http.ts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

const sourceId = 'ai-soc-master'
const toolName = 'get_soc_asset_by_asset_id'
const assetId = 9106
const assetPath = '/assets/details?assetId=9106'
const specPath = '/openapi.json'

function parseMockReceipt(result: any) {
  const receipt = result.structuredContent ?? JSON.parse(result.content?.find((item: any) => item?.type === 'text')?.text ?? 'null')
  assert.ok(result.isError !== true && receipt?.code === 200 && receipt.data?.assetId === assetId
    && receipt.data?.hostname === 'mock-app' && receipt.simulated === true && receipt.sideEffect === false, '本机 Mock 资产回执不匹配')
  return { code: 200, data: { assetId, hostname: 'mock-app' }, simulated: true, sideEffect: false }
}

export async function verifyBaselineMockService(access: 'bridge' | 'loopback' = 'bridge') {
  const host = access === 'loopback' ? '127.0.0.1' : dockerBridgeAddress()
  assert.ok(host, '缺少评测容器可达的 Docker 网桥')
  const upstream = new URL(`http://${host}:18087/mcp/`)
  const health = await fetch(new URL('/health', upstream), { redirect: 'error', signal: AbortSignal.timeout(8000) })
  assert.equal(health.status, 200, '本地资产 Mock 健康检查失败')
  const local = await health.json()
  assert.ok(local.service === sourceId && local.status === 'ok' && local.simulated === true, '本地资产 Mock 身份不符')
  return { sourceId, toolName, assetId, upstream: upstream.href }
}

/** 容器访问固定 OpenAPI 操作，适配器可在宿主复用已经运行的回环 Mock。 */
export async function startBaselineMock(access: 'bridge' | 'loopback' = 'bridge') {
  const { withHttpClient } = await import('../harness-engineering-platform/packages/host/hep-mcp/lib/client-http.js')
  const identity = await verifyBaselineMockService(access)
  const upstream = new URL(identity.upstream)
  const host = access === 'loopback' ? dockerBridgeAddress() : upstream.hostname
  const ledger: Array<{ outcome: 'ok' | 'failed'; status: number; elapsedMs: number }> = []
  let specification = ''
  const server = createServer(async (request, response) => {
    const send = (status: number, content: string) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(content)
    }
    if (request.method !== 'GET') return send(405, '{"error":"method_not_allowed"}')
    if (request.url === specPath) return send(200, specification)
    if (request.url !== assetPath) return send(404, '{"error":"not_found"}')
    const started = Date.now()
    try {
      const signal = AbortSignal.timeout(15_000)
      const result = await withHttpClient({ id: sourceId, url: upstream.href, platformSignal: signal,
        platformFetch(input: RequestInfo | URL, options?: RequestInit) {
          const url = new URL(input instanceof Request ? input.url : String(input))
          assert.equal(url.href, upstream.href, 'MCP 适配入口不得改写本机目标')
          return fetch(input, { ...options, redirect: 'error', signal })
        },
      }, client => client.callTool({ name: toolName, arguments: { assetId } }, { signal }))
      const receipt = parseMockReceipt(result)
      ledger.push({ outcome: 'ok', status: 200, elapsedMs: Date.now() - started })
      send(200, JSON.stringify(receipt))
    } catch {
      ledger.push({ outcome: 'failed', status: 502, elapsedMs: Date.now() - started })
      send(502, '{"error":"local_mock_unavailable"}')
    }
  })
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => { server.off('error', reject); done() })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string' && address.address === host)
  const origin = `http://${host}:${address.port}`
  specification = JSON.stringify({
    openapi: '3.0.3',
    info: { title: '资产详情本地验收', version: '1.0.0' },
    servers: [{ url: origin }],
    paths: { '/assets/details': { get: {
      operationId: toolName,
      description: '按资产 ID 只读查询本地模拟资产。固定验收资产编号为 9106。',
      parameters: [{ name: 'assetId', in: 'query', required: true, schema: { type: 'integer', enum: [assetId] } }],
      responses: { '200': { description: '只读 Mock 资产详情', content: { 'application/json': {
        schema: { type: 'object', properties: { code: { type: 'integer' }, data: { type: 'object', properties: {
          assetId: { type: 'integer' }, hostname: { type: 'string' },
        } }, simulated: { type: 'boolean' }, sideEffect: { type: 'boolean' } } },
      } } } },
    } } },
  })
  return {
    specUrl: origin + specPath,
    identity: { ...identity, specSha256: createHash('sha256').update(specification).digest('hex') },
    observations: () => structuredClone(ledger),
    async close() {
      await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
    },
  }
}

const qaListPath = '/soc/asset/list'
const qaListTool = 'list_soc_asset'
const qaRecordTool = 'get_soc_asset_vulnerabilities'
const qaRecordPath = '/soc/asset/{assetId}/vulnerabilities'
const qaUpstream = 'http://127.0.0.1:18087'
const qaRows = [
  { assetId: 9106, hostname: 'mock-app', status: 'online', lastSeenAt: '2026-11-15T00:00:00Z' },
  { assetId: 9107, hostname: 'mock-db', status: 'online', lastSeenAt: '2026-11-15T00:00:00Z' },
]
const qaPagination = new Map([['pageNum', '1'], ['pageSize', '2']])
const qaRecordIds = new Map(qaRows.map(({ assetId }) => [`/soc/asset/${assetId}/vulnerabilities`, assetId]))
const qaSha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

export function sourceQa016ReadRoute(method: string | undefined, target: string | undefined, origin: string) {
  if (method !== 'GET' || !target?.startsWith('/') || target.startsWith('//') || !URL.canParse(target, origin)) return undefined
  const url = new URL(target, origin)
  if (url.origin !== origin || url.hash || url.pathname !== target.split('?')[0]) return undefined
  if (url.pathname === qaListPath && [...url.searchParams].every(([key, value]) =>
    qaPagination.get(key) === value && url.searchParams.getAll(key).length === 1)) {
    return { tool: qaListTool, path: qaListPath + '?pageNum=1&pageSize=2' }
  }
  const assetId = qaRecordIds.get(url.pathname)
  if (assetId && !url.search) return { tool: qaRecordTool, path: url.pathname, assetId }
}

export async function startSourceQa016Mock() {
  const upstream = await verifyBaselineMockService('loopback')
  const host = dockerBridgeAddress()
  const observations: Array<{ route: string; assetId?: number; status: number; scope: 'denied' | 'matched' | 'failed';
    upstreamSha256?: string; projectedSha256?: string }> = []
  const specReads: number[] = []
  let origin = ''
  let spec: object
  const server = createServer(async (request, response) => {
    const send = (status: number, body: object) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    if (request.method === 'GET' && request.url === specPath) {
      specReads.push(Date.now())
      return send(200, spec)
    }
    const read = sourceQa016ReadRoute(request.method, request.url, origin)
    if (!read) {
      observations.push({ route: 'out_of_scope', scope: 'denied', status: 404 })
      return send(404, { error: 'out_of_scope' })
    }
    const entry = { route: read.tool, assetId: read.assetId }
    try {
      const reply = await fetch(new URL(read.path, qaUpstream), { redirect: 'error', signal: AbortSignal.timeout(4500) })
      assert.equal(reply.status, 200)
      const bytes = Buffer.from(await reply.arrayBuffer())
      const receipt = JSON.parse(bytes.toString('utf8'))
      assert.ok(receipt.code === 200 && receipt.simulated === true && receipt.sideEffect === false)
      const data = read.assetId === undefined
        ? { rows: receipt.data.rows.map(({ assetId, hostname, status, lastSeenAt }: any) => ({ assetId, hostname, status, lastSeenAt })), total: 2 }
        : { rows: [], total: 0 }
      assert.deepEqual(receipt.data.total, data.total)
      assert.deepEqual(receipt.total, data.total)
      assert.deepEqual(read.assetId === undefined ? data.rows : receipt.data.rows, read.assetId === undefined ? qaRows : [])
      const projected = { code: 200, total: data.total, data, simulated: true, sideEffect: false }
      observations.push({ ...entry, scope: 'matched', status: 200, upstreamSha256: qaSha256(bytes),
        projectedSha256: qaSha256(JSON.stringify(projected)) })
      send(200, projected)
    } catch {
      observations.push({ ...entry, scope: 'failed', status: 502 })
      send(502, { error: 'local_fixed_read_unavailable' })
    }
  })
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => { server.off('error', reject); done() })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string' && address.address === host)
  origin = `http://${host}:${address.port}`
  const page = (name: string, value: number) => ({ name, in: 'query', required: false,
    schema: { type: 'integer', default: value, enum: [value] } })
  const responses = { 200: { description: '本机只读回执', content: { 'application/json': { schema: { type: 'object' } } } } }
  spec = { openapi: '3.0.3', info: { title: '本机合成台账与已登记异常', version: '1.0.0' }, servers: [{ url: origin }], paths: {
    [qaListPath]: { get: { operationId: qaListTool, description: '读取本机合成设备台账的固定第一页。',
      parameters: [page('pageNum', 1), page('pageSize', 2)], responses } },
    [qaRecordPath]: { get: { operationId: qaRecordTool, description: '只读查询一台已列出设备的已登记异常。',
      parameters: [{ name: 'assetId', in: 'path', required: true, schema: { type: 'integer', enum: qaRows.map(row => row.assetId) } }],
      responses } },
  } }
  return { origin, port: address.port, spec, specUrl: origin + specPath, specReads: () => specReads.length,
    sourceId, upstream, rows: structuredClone(qaRows), tools: [qaListTool, qaRecordTool].map(tool => `mcp__${sourceId}__${tool}`),
    specSha256: qaSha256(JSON.stringify(spec)), observations: () => structuredClone(observations),
    async close() {
      server.closeAllConnections()
      await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
    },
  }
}
