import assert from 'node:assert/strict'
import test from 'node:test'
import { catalogIdentity, mcpInstallationHost, resourceIdentity } from './mcp.mts'

test('目录比较保留真实Schema差异，顺序和部署地址不造成差异', () => {
  const catalog = { tools: [{ name: 'b', inputSchema: { type: 'object', properties: { id: { type: 'integer' } } } }, { name: 'a', inputSchema: { type: 'object' } }],
    resources: [{ name: 'status', uri: 'http://first:18087/uat/status' }], resourceTemplates: [{ name: 'asset', uriTemplate: 'http://first:18087/uat/asset/{id}' }] }
  const moved = structuredClone(catalog)
  moved.tools.reverse(); moved.resources[0].uri = 'https://second:4443/uat/status'; moved.resourceTemplates[0].uriTemplate = 'https://second:4443/uat/asset/{id}'
  assert.deepEqual(catalogIdentity(catalog), catalogIdentity(moved))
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
