import { readConfiguredCatalog } from './configuration-mcp.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openPrivatePlatform, probeFeedbackReadiness, verifyConfigurationForInstance } from './configuration.mts'

test('封存回读在临时故障后只查询原 Run，权限拒绝和缺失原件立即报错', async t => {
  const data = await mkdtemp(join(tmpdir(), 'hep-sealed-evidence-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const credentials = join(data, '.hep/state/credentials')
  await mkdir(credentials, { recursive: true })
  await writeFile(join(credentials, 'admin.json'), JSON.stringify({ username: 'fixture', password: 'fixture' }), { mode: 0o600 })
  const observed = []
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (url.pathname === '/hep/login') {
      request.resume()
      response.writeHead(303, { 'set-cookie': 'fixture=session; Path=/hep' }).end()
    } else if (url.pathname === '/hep/harness-platform/inventory') {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const { rpcId } = JSON.parse(Buffer.concat(chunks).toString())
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ rpcId, result: { ok: true, value: { root: data, workspace: { id: 'fixture' } } } }))
    } else {
      const record = { method: request.method, url: url.pathname, run: url.searchParams.get('run_id'),
        path: url.searchParams.get('path') ?? '', cookie: request.headers.cookie }
      observed.push(record)
      const queries = observed.filter(item => item.path === record.path).length
      if (record.path.endsWith('/pending.json') && queries === 1) {
        response.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'run_not_sealed' } }))
      } else if (record.path.endsWith('/pending.json') && queries === 2) response.writeHead(503).end()
      else if (record.path.endsWith('/conflict.json')) {
        response.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'conflict' } }))
      }
      else if (record.path.endsWith('/missing.json')) response.writeHead(404).end()
      else if (record.path.endsWith('/private.json')) response.writeHead(403).end()
      else response.writeHead(200, { 'content-type': 'text/plain' }).end('同一 Run 的封存原件')
    }
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')

  const { downloadRunEvidence } = await openPrivatePlatform(new URL(`http://127.0.0.1:${server.address().port}/hep/`), data, 'fixture')
  const run = 'run-00000000-0000-4000-8000-000000000001'
  const path = `evolution/runs/${run}/pending.json`
  assert.equal(await downloadRunEvidence(run, path), '同一 Run 的封存原件')
  await assert.rejects(downloadRunEvidence(run, `evolution/runs/${run}/conflict.json`), /HTTP 409/)
  await assert.rejects(downloadRunEvidence(run, `evolution/runs/${run}/missing.json`), /HTTP 404/)
  await assert.rejects(downloadRunEvidence(run, `evolution/runs/${run}/private.json`), /HTTP 403/)
  const request = { method: 'GET', url: '/hep/api/harness-platform/runs/download', run, path, cookie: 'fixture=session' }
  assert.deepEqual(observed, [request, request, request, ...['conflict', 'missing', 'private'].map(name => (
    { ...request, path: `evolution/runs/${run}/${name}.json` }
  ))])
})

test('02 提前只读检查反馈存储，不把实际反馈写入证据', async () => {
  const result = await probeFeedbackReadiness(async (method, body, signal) => {
    assert.equal(method, 'agents/feedback/list')
    assert.deepEqual(body, { limit: 1 })
    assert.ok(signal instanceof AbortSignal)
    return { items: [{ content: '仅为测试，回执不应保留正文' }] }
  })
  assert.deepEqual(result, { state: 'ready' })
  const unavailable = await probeFeedbackReadiness(async () => { throw new Error('反馈存储未启用，请先完成评测 PostgreSQL 迁移') })
  assert.equal(unavailable.state, 'warning')
  assert.match(unavailable.reason, /反馈存储未启用/)
  assert.match(unavailable.action, /备份并迁移评测数据/)
  const malformed = await probeFeedbackReadiness(async () => ({ records: [] }))
  assert.equal(malformed.state, 'warning')
})

test('03 新回执按有效权限内容续跑，旧报告仍要求权限修订一致', () => {
  const configuration = { schemaVersion: 1, enabled: true, agents: ['fixture'] }
  const effectiveControlSha256 = createHash('sha256').update(JSON.stringify(configuration)).digest('hex')
  const mcp = { revision: 'a'.repeat(64) }
  const original = { revision: 'b'.repeat(64), configuration }
  const changedRegistry = { ...original, revision: 'c'.repeat(64) }
  const expected = { mcpRevision: mcp.revision, controlRevision: original.revision }
  assert.doesNotThrow(() => verifyConfigurationForInstance(expected, mcp, original))
  assert.throws(() => verifyConfigurationForInstance(expected, mcp, changedRegistry), /旧版 02 交接/)
  const current = { ...expected, effectiveControlSha256 }
  assert.doesNotThrow(() => verifyConfigurationForInstance(current, mcp, changedRegistry))
  assert.throws(() => verifyConfigurationForInstance(current, mcp, { ...original, configuration: { ...configuration, enabled: false } }), /有效运行权限/)
  assert.throws(() => verifyConfigurationForInstance(current, { revision: 'd'.repeat(64) }, original), /MCP 配置/)
})

test('首次发布只等待本来源待采集的空目录，已发布或故障目录立即交给合同核对', async () => {
  const snapshot = (tools, issue) => ({ tools, _meta: { 'io.deepseek.dsh/mcp-group-discovery': { unavailable: [issue] } } })
  const pending = snapshot([], 'sample: stage=catalog state=pending')
  const ready = snapshot([{ name: 'selected' }], undefined)
  const sequence = [pending, ready]
  assert.deepEqual(await readConfiguredCatalog('sample', async () => sequence.shift()), { catalog: ready, polls: 2 })
  for (const catalog of [snapshot([], 'other: stage=catalog state=pending'), snapshot([], 'sample: stage=catalog state=unreachable'),
    snapshot([{ name: 'unexpected' }], 'sample: stage=catalog state=pending'), { tools: [] }]) {
    assert.deepEqual(await readConfiguredCatalog('sample', async () => catalog), { catalog, polls: 1 })
  }
  await assert.rejects(readConfiguredCatalog('sample', async () => pending, AbortSignal.timeout(30)), { name: 'AbortError' })
})
