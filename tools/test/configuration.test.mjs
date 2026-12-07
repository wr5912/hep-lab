import { readConfiguredCatalog } from './configuration-mcp.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { probeFeedbackReadiness, verifyConfigurationForInstance } from './configuration.mts'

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
