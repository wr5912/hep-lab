import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInstanceOperationStore } from '../../harness-engineering-platform/platform/plugin/src/instances/operations.ts'
import { catalogIdentity, mcpInstallationHost, mcpInstanceOperation, privateGroupConnections, resourceIdentity } from './mcp.mts'

test('目录比较保留真实Schema差异，顺序和部署地址不造成差异', () => {
  const catalog = { tools: [{ name: 'b', inputSchema: { type: 'object', properties: { id: { type: 'integer' } } } }, { name: 'a', inputSchema: { type: 'object' } }],
    resources: [{ name: 'status', uri: 'http://first:18087/uat/status' }], resourceTemplates: [{ name: 'asset', uriTemplate: 'http://first:18087/uat/asset/{id}' }] }
  const moved = structuredClone(catalog)
  moved.tools.reverse(); moved.resources[0].uri = 'https://second:4443/uat/status'; moved.resourceTemplates[0].uriTemplate = 'https://second:4443/uat/asset/{id}'
  moved.tools[1].inputSchema = { properties: moved.tools[1].inputSchema.properties, type: 'object' }
  assert.deepEqual(catalogIdentity(catalog), catalogIdentity(moved))
  assert.equal(JSON.stringify(catalogIdentity(catalog)), JSON.stringify(catalogIdentity(moved)))
  moved.tools[1].inputSchema.properties.id.type = 'string'
  assert.notDeepEqual(catalogIdentity(catalog), catalogIdentity(moved))
})

test('分组模板比较解码唯一原生URI，不吞掉路径和模板参数差异', () => {
  const source = 'http://127.0.0.1:18087/uat/asset/{id}{?page}'
  const uri = 'mcp-group:/group/source/t/' + Buffer.from(source).toString('base64url') + '{?id,page}'
  assert.equal(resourceIdentity(uri), '/uat/asset/{id}{?page}')
  assert.notEqual(resourceIdentity(uri), resourceIdentity(uri.replace(Buffer.from(source).toString('base64url'), Buffer.from(source.replace('{id}', '{assetId}')).toString('base64url'))))
  assert.equal(resourceIdentity('native://resource/one'), 'native://resource/one')
})

test('MCP私有安装只选择已有Docker bridge IPv4，不退回容器不可达的loopback', () => {
  assert.equal(mcpInstallationHost({ docker0: [{ family: 'IPv6', address: '::1', internal: false }, { family: 'IPv4', address: '172.17.0.1', internal: false }] }), '172.17.0.1')
  assert.throws(() => mcpInstallationHost({ lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }), /已有 Docker docker0 IPv4/)
})

for (const succeed of [true, false]) {
  test(`MCP驱动消费当前真实文件回执${succeed ? 'responded.result' : 'unknown'}且只派发一次`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'hep-mcp-operation-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const store = createInstanceOperationStore(root), states = []
    let submissions = 0, executions = 0
    const invoke = async (endpoint, payload) => {
      let record
      if (endpoint === 'start-operation') {
        submissions++
        const { operation_id, ...request } = payload
        record = store.start(operation_id, request, async () => {
          executions++
          if (!succeed) throw new Error('专用夹具未留下最终回执')
          return { name: request.name, operation: request.operation, ok: true, value: { port: 18500 } }
        })
      } else {
        assert.equal(endpoint, 'operation')
        record = store.read(payload.operation_id, payload)
      }
      states.push(record.state)
      return record
    }
    const pending = mcpInstanceOperation(invoke, { name: 'mcp-fixture', operation: 'create', source: 'business:fixture' }, { intervalMs: 0, timeoutMs: 1000 })
    if (succeed) {
      const receipt = await pending
      assert.equal(receipt.value.port, 18500)
      assert.equal(receipt.ok, true)
      assert.ok(states.includes('responded'))
    } else {
      await assert.rejects(pending, /原操作未留下完整回执/)
      assert.ok(states.includes('unknown'))
    }
    assert.equal(submissions, 1)
    assert.equal(executions, 1)
  })
}

test('独立现场分组连接复用原绑定并保留所有选择，不改原seed或直接来源', () => {
  const mcp = { servers: [
    { id: 'soc-readonly', url: 'http://original:18120/hep/mcp/groups/soc-readonly/v2', headers: [{ name: 'Authorization', value: 'Bearer original' }, { name: 'X-Context', value: 'fixed' }], tools: { mode: 'selected', names: ['get_asset'] } },
    { id: 'ai-soc-master', specUrl: 'http://original:18087/v3/api-docs/mcp', apiKey: 'original-local-key', tools: { mode: 'all', names: [] } },
  ], groups: [{ id: 'local-assets', members: [{ serverId: 'ai-soc-master', names: ['read'], resourceTemplates: ['http://original:18087/asset/{id}'] }] }], mountServerIds: ['soc-readonly', 'ai-soc-master'] }
  const before = structuredClone(mcp), next = privateGroupConnections(mcp, new URL('http://172.17.0.1:38000/uat/hep/'), 'private-token')
  assert.deepEqual(mcp, before)
  assert.equal(next.servers[0].url, 'http://172.17.0.1:38000/uat/hep/mcp/groups/soc-readonly/v2')
  assert.deepEqual(next.servers[0].headers, [{ name: 'X-Context', value: 'fixed' }, { name: 'Authorization', value: 'Bearer private-token' }])
  assert.deepEqual(next.servers[0].tools, before.servers[0].tools)
  assert.deepEqual(next.servers[1], before.servers[1])
  assert.deepEqual(next.groups, before.groups)
  assert.deepEqual(next.mountServerIds, before.mountServerIds)
})
