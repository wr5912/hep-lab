import assert from 'node:assert/strict'
import test from 'node:test'
import { discoveryFetch, verifyMockProjection } from './journey-mcp-preflight.mts'

test('MCP 预检派发固定地址的初始化和目录请求，拦截重定向、其他地址和业务调用', async t => {
  const endpoint = 'http://172.17.0.1:18087/mcp/'
  const dispatch = discoveryFetch(endpoint)
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response())
  const post = method => ({ method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method }) })

  await dispatch(new URL(endpoint), post('initialize'))
  await dispatch(endpoint, post('notifications/initialized'))
  await dispatch(endpoint, post('tools/list'))
  assert.equal(fetchMock.mock.callCount(), 3)
  for (const { arguments: [, options] } of fetchMock.mock.calls) assert.equal(options.redirect, 'error')

  assert.throws(() => dispatch(endpoint, post('tools/call')), /只允许/)
  assert.throws(() => dispatch(endpoint, post('resources/read')), /只允许/)
  assert.throws(() => dispatch(endpoint, { method: 'DELETE' }), /禁止变更/)
  assert.throws(() => dispatch(new Request(endpoint, post('tools/call'))), /单一 JSON-RPC/)
  assert.throws(() => dispatch('http://172.17.0.1:18085/mcp/', post('tools/list')), /超出固定地址/)
  assert.throws(() => dispatch(endpoint + '?redirect=outside', post('tools/list')), /超出固定地址/)
  assert.equal(fetchMock.mock.callCount(), 3)
})

test('使用生产 Runtime 目录读写器核对 Mock 投影，更新资源地址并保留固定工具名单', () => {
  const id = 'journey-test-ai-soc-master'
  const groupId = 'journey-test-asset-management'
  const loopback = 'http://127.0.0.1:18087', bridge = 'http://172.17.0.1:18087'
  const template = '/soc/asset/{assetId}/importance'
  const previous = { servers: [{ id, specUrl: loopback + '/v3/api-docs/mcp' }], groups: [], sharedToken: 'original-token' }
  const candidate = { servers: [{ id, enabled: true, specUrl: bridge + '/v3/api-docs/mcp',
    tools: { mode: 'selected', names: ['get_soc_asset_by_asset_id'] } }], sharedToken: '',
    groups: [{ id: groupId, members: [{ serverId: id, names: [], resourceUris: [], resourceTemplates: [loopback + template] }] }] }
  const evidence = verifyMockProjection(previous, candidate)

  assert.deepEqual(evidence.serverIds, [id])
  assert.deepEqual(evidence.groupIds, [groupId])
  assert.deepEqual(candidate.groups[0].members[0].resourceTemplates, [bridge + template])
  assert.match(evidence.sha256, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(evidence).includes(previous.sharedToken))
  assert.notEqual(verifyMockProjection(previous, { ...candidate, groups: [] }).sha256, evidence.sha256)
})
