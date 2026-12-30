import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { probeFeedbackReadiness, verifyConfigurationForInstance } from './configuration.mts'
import { registerMcpTestGroup, verifyMcpTestGroup, waitForPublishedTools } from './configuration-mcp.mts'

test('02 容许新增 MCP 来源发现期间目录为空，保留发布内容供严格校验', async () => {
  const declared = { tools: [{ name: 'get_soc_asset_by_asset_id' }] }
  const responses = [{ tools: [] }, declared]
  const attempts = []
  const result = await waitForPublishedTools(async signal => {
    assert.ok(signal instanceof AbortSignal)
    const reading = responses.shift()
    assert.ok(reading)
    attempts.push(reading)
    return reading
  }, AbortSignal.timeout(5_000))
  assert.deepEqual(attempts, [{ tools: [] }, declared])
  assert.equal(result, declared)
  const controller = new AbortController()
  await assert.rejects(waitForPublishedTools(async () => {
    controller.abort()
    return { tools: [] }
  }, controller.signal), /等待期限内未发布工具/)
})

test('02 先登记测试分组，待私有安装切换后再读取运行目录', async t => {
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input), 'http://127.0.0.1:18087/health')
    return Response.json({ status: 'ok', service: 'ai-soc-master', simulated: true })
  })
  const workspaceId = 'workspace-00000000-0000-4000-8000-000000000001'
  const initial = { revision: 'a'.repeat(64), value: { servers: [], groups: [] } }
  let configuration = initial
  const calls = []
  const platform = async (method, payload) => {
    calls.push(method)
    if (method === 'inventory') return { workspace: { id: workspaceId } }
    if (method === 'mcp/configuration') return configuration
    assert.equal(method, 'mcp/saveConfiguration')
    assert.equal(payload.revision, initial.revision)
    assert.deepEqual(payload.ops.map(({ path }) => path), [['servers', '0'], ['groups', '0']])
    configuration = { revision: 'b'.repeat(64), value: { servers: [payload.ops[0].value], groups: [payload.ops[1].value] } }
    return configuration
  }
  const group = await registerMcpTestGroup({ platform, base: 'http://127.0.0.1:12000/hep/', workspaceId })
  assert.equal(group.revision, configuration.revision)
  assert.deepEqual(calls, ['inventory', 'mcp/configuration', 'mcp/saveConfiguration', 'mcp/configuration'])
  await assert.rejects(verifyMcpTestGroup({ platform, workspaceId, group, mockRevision: 'c'.repeat(64) }), /Mock 配置修订已改变/)
  assert.equal(calls.at(-1), 'mcp/configuration')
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
  assert.match(unavailable.action, /核对当前私有安装的评测 PostgreSQL 启用回执/)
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
