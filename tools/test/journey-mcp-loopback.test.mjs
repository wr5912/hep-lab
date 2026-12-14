import assert from 'node:assert/strict'
import test from 'node:test'
import { migrateServiceOrigins } from '../../harness-engineering-platform/packages/host/hep-mcp/contracts/resource-address.ts'
import { journeyMcpAddressChanges, withJourneyMcpLoopback } from './journey-mcp-loopback.mts'

const configuration = () => ({ revision: 'a'.repeat(64), value: {
  servers: [{ id: 'host', specUrl: 'https://172.16.138.223:8443/app/v2/api-docs' },
    { id: 'ai-knowledge', url: 'http://172.16.138.228:18140/mcp/ai-knowledge' },
    { id: 'fixture', url: 'http://127.0.0.1:53001/mcp/172.16.138.223' }],
  groups: [{ id: 'host-group', members: [{ serverId: 'host', names: [], resourceUris: ['https://172.16.138.223:8443/app/item'], resourceTemplates: [] }] }],
  sharedToken: 'fixture',
} })

test('旅程 MCP 只替换主机字段，保持端口、协议和路径', () => {
  const changes = journeyMcpAddressChanges(configuration())
  assert.deepEqual(changes.map(({ id, field, loopback }) => [id, field, loopback]), [
    ['host', 'specUrl', 'https://127.0.0.1:8443/app/v2/api-docs'],
    ['ai-knowledge', 'url', 'http://127.0.0.1:18140/mcp/ai-knowledge'],
  ])
})

test('旅程失败后复原服务和分组地址，包括保存回执丢失后的读回', async () => {
  const initial = configuration(), phases = []
  let current = structuredClone(initial), writes = 0
  const platform = async (method, payload) => {
    if (method === 'mcp/configuration') return structuredClone(current)
    assert.equal(method, 'mcp/saveConfiguration')
    assert.equal(payload.revision, current.revision)
    const value = structuredClone(current.value)
    for (const { path: [, index, field], value: address } of payload.ops) value.servers[Number(index)][field] = address
    migrateServiceOrigins(current.value, value)
    current = { revision: String(++writes).repeat(64), value }
    if (writes === 2) throw new Error('复原响应丢失')
    return structuredClone(current)
  }
  await assert.rejects(withJourneyMcpLoopback(platform, async view => {
    assert.equal(view.value.groups[0].members[0].resourceUris[0], 'https://127.0.0.1:8443/app/item')
    throw new Error('旅程失败')
  }, proof => phases.push(proof.phase)), /旅程失败/)
  assert.deepEqual(phases, ['planned', 'applied', 'restored'])
  assert.deepEqual(current.value, initial.value)
  assert.equal(writes, 2)
})
