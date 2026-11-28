import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { withHttpClient } from '../../harness-engineering-platform/platform/plugin/src/mcp/client-http.ts'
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

export async function verifyBaselineMockService() {
  const host = dockerBridgeAddress()
  assert.ok(host, '缺少评测容器可达的 Docker 网桥')
  const upstream = new URL(`http://${host}:18087/mcp/`)
  const health = await fetch(new URL('/health', upstream), { redirect: 'error', signal: AbortSignal.timeout(8000) })
  assert.equal(health.status, 200, '本地资产 Mock 健康检查失败')
  const local = await health.json()
  assert.ok(local.service === sourceId && local.status === 'ok' && local.simulated === true, '本地资产 Mock 身份不符')
  return { sourceId, toolName, assetId, upstream: upstream.href }
}

/** 固定候选使用 OpenAPI，桥接到本机 Mock 的唯一只读验收操作。 */
export async function startBaselineMock() {
  const identity = await verifyBaselineMockService()
  const upstream = new URL(identity.upstream)
  const host = upstream.hostname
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
