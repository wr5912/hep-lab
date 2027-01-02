import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { McpConfigStore } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/configuration-store.ts'
import { platformMcpConfigurationScope } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/mcp-configuration-scope.ts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { useFileMcpRegistries, writeMcpFixture } from '../harness-engineering-platform/tests/support/mcp.mts'
import { confirmCodeOnlyAssetTurn, verifyRuntimeProjection, waitForMockAssetTool } from './instance-journey-native.mts'
import { journeyMockAssetSpec } from './journey-contract.mts'
import { localizeMcpAddresses, readJourneyMcpSnapshot, switchJourneyMcpAddresses } from './journey-mcp-addresses.mts'

const entry = new URL('http://127.0.0.1:18121/agents/security-operations-expert/instances/zz-test-03-fixture/')
const sessionId = 'session-794d44cb-9328-48d2-82d8-47ba2bd7ddbd'
const requiredTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'

test('MCP 切换和失败后的恢复经配置存储回读，续跑仍能应用同一份 Mock 配置', async t => {
  const program = useFileMcpRegistries(t)
  const installation = temporaryDirectory(t, 'hep-journey-mcp-')
  const data = join(installation, 'manager-workspace/harness-engineering-platform-data')
  const scope = { installation, workspaceId: 'workspace-fixture' }
  const original = { sharedToken: 'f'.repeat(64), servers: [
    { id: 'master', enabled: true, specUrl: 'http://192.0.2.10:9000/openapi.json', headers: [{ name: 'Authorization', value: 'fixture' }] },
    { id: 'api', enabled: true, specUrl: 'https://[2001:db8::1]:8443/openapi.json?region=lab',
      managementUrl: 'https://example.invalid:8443/console', authType: 'login', loginUrl: 'https://example.invalid:9443/login',
      loginUsername: 'fixture', loginPassword: 'fixture', loginTokenPath: 'token' },
  ], groups: [{ id: 'managed', members: [{ serverId: 'api', names: ['list'], resourceUris: ['https://[2001:db8::1]:8443/tables'] }] }] }
  const storeScope = platformMcpConfigurationScope(data, program)
  writeMcpFixture(storeScope.configFile(), original)
  const store = new McpConfigStore(storeScope, () => {})
  const before = store.view()
  let writes = 0
  const platform = async (method, payload) => {
    if (method === 'mcp/configuration') return store.view()
    assert.equal(method, 'mcp/saveConfiguration')
    assert.ok(readJourneyMcpSnapshot(scope), '保存前应已有恢复快照')
    const saved = store.mutate(payload.ops, payload.revision)
    if (++writes === 1) throw new Error('请按读回确认已提交的保存')
    return saved
  }
  const change = await switchJourneyMcpAddresses(platform, scope, 'mock', value => ({ ...value, servers: [
    { ...value.servers[0], specUrl: journeyMockAssetSpec, headers: [] }, { ...localizeMcpAddresses(value.servers[1]), enabled: false },
  ], groups: [{ id: 'managed', members: [] }] }))
  assert.equal(statSync(join(installation, '.hep/state/journey-mcp-addresses.json')).mode & 0o777, 0o600)
  assert.equal(change.readback.value.servers[1].specUrl, 'https://127.0.0.1:8443/openapi.json?region=lab')
  assert.equal(change.readback.value.servers[1].managementUrl, 'https://127.0.0.1:8443/console')
  assert.equal(change.readback.value.servers[1].loginUrl, 'https://127.0.0.1:9443/login')
  assert.equal(change.evidence.readbackSha256, change.evidence.mockSha256)
  const projection = verifyRuntimeProjection(data, change.readback)
  await switchJourneyMcpAddresses(platform, scope, 'mock')
  assert.equal(writes, 1)

  const restored = await switchJourneyMcpAddresses(platform, scope, 'restore')
  assert.deepEqual(restored.readback.value, before.value)
  assert.equal(restored.evidence.readbackSha256, change.evidence.originalSha256)
  assert.notEqual(verifyRuntimeProjection(data, restored.readback), projection)
  const resumed = await switchJourneyMcpAddresses(platform, scope, 'mock')
  assert.equal(resumed.readback.value.servers[0].specUrl, journeyMockAssetSpec)
  assert.equal(resumed.readback.revision, change.readback.revision)
  assert.equal(verifyRuntimeProjection(data, resumed.readback), projection)

  const drift = store.mutate([{ op: 'set', path: ['servers', '0', 'description'], value: 'manual update' }], resumed.readback.revision)
  await assert.rejects(switchJourneyMcpAddresses(platform, scope, 'restore'), /同批切换之外的变更/)
  assert.deepEqual(store.view(), drift)
  assert.equal(writes, 3)
})

test('10 低算力验收读出图内实际 Mock 回执，用完整原生轨迹拦截隐藏模型用量', () => {
  const config = { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' }
  const graph = { execution_id: 'local-execution', session_id: sessionId, tool_call_id: 'outer-tool', role: 'target',
    complete: true, status: 'completed', execution_mode: 'code-only', model_attempts: [],
    trace: [{ node: requiredTool, call_id: 'nested-read', status: 'completed', arguments: { assetId: 9106 },
      result: { code: 200, simulated: true, sideEffect: false, data: { assetId: 9106, hostname: 'mock-app' } } }] }
  const rows = [
    ['turn/start', { turn: 1 }], ['user/message', { source: { rpcId: 'turn-fixed' } }],
    ['step/start', { turn: 1, step: 1 }], ['request/header', { header: { config } }],
    ['assistant/message', { turn: 1, step: 1, message: { source: { kind: 'model', ...config } } }],
    ['tool/call', { callId: 'outer-tool' }], ['tool/result', { message: { toolCallId: 'outer-tool' }, meta: { graph_execution: graph } }],
    ['step/end', { turn: 1, step: 1 }], ['turn/end', { turn: 1 }],
  ].map(([type, data], seq) => ({ type, data, seq }))
  const proof = confirmCodeOnlyAssetTurn(rows.slice(2, -1), sessionId, rows)
  assert.equal(proof.modelCalls, 0)
  assert.match(proof.modelReceiptSha256, /^[a-f0-9]{64}$/)
  assert.equal(proof.tool.callId, 'nested-read')
  assert.equal(proof.tool.hostname, 'mock-app')
  const hidden = [
    { type: 'compaction/start', seq: rows.length, data: { compactionId: 'hidden' } },
    { type: 'compaction/summary', seq: rows.length + 1, data: { compactionId: 'hidden', provider: 'external', model: 'fixture', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } },
    { type: 'compaction/end', seq: rows.length + 2, data: { compactionId: 'hidden' } },
  ]
  assert.throws(() => confirmCodeOnlyAssetTurn(rows.slice(2, -1), sessionId, [...rows, ...hidden]), /无法证明零模型调用和零 Token/)
})

test('03 向同一原生会话核对固定只读工具并保存首轮前证据', async t => {
  const proof = new Map()
  const cookie = 'test-session=fixture-only'
  const call = t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url.href, new URL('api/evaluation.tools-ready', entry).href)
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.cookie, cookie)
    assert.deepEqual(JSON.parse(request.body), { session_id: sessionId, required_tools: [requiredTool] })
    assert.equal(proof.size, 0)
    return Response.json({ session_id: sessionId, ready: true })
  })
  await waitForMockAssetTool(entry, sessionId, { cookie, save: (name, value) => proof.set(name, value) })
  assert.equal(call.mock.callCount(), 1)
  const { elapsedMs, ...identity } = proof.get('native-readiness.json')
  assert.ok(elapsedMs >= 0)
  assert.deepEqual(identity, { method: 'evaluation.tools-ready', sessionId, requiredTool, ready: true })
})

for (const [status, body, expectedCode, message] of [
  [404, { error: 'fixture-only-private-detail' }, 'evaluation-tools-wait-failed', /缺少原生工具就绪接口（HTTP 404）/],
  [408, { error: 'evaluation-tools-timeout' }, 'evaluation-tools-timeout', /等待期限内注册固定 Mock 工具/],
  [200, { session_id: 'session-other', ready: true }, 'evaluation-tools-wait-invalid', /evaluation-tools-wait-invalid/],
]) {
  test(`03 工具就绪返回 ${status} 无法确认同一会话时保留原因并中止`, async t => {
    const proof = new Map()
    const call = t.mock.method(globalThis, 'fetch', async url => {
      assert.equal(url.href, new URL('api/evaluation.tools-ready', entry).href)
      return Response.json(body, { status })
    })
    await assert.rejects(waitForMockAssetTool(entry, sessionId, { save: (name, value) => proof.set(name, value) }), error => {
      assert.match(error.message, message)
      assert.match(error.message, /尚未提交模型请求/)
      return true
    })
    assert.equal(call.mock.callCount(), 1)
    const { elapsedMs, ...failure } = proof.get('native-readiness.json')
    assert.ok(elapsedMs >= 0)
    assert.deepEqual(failure, { method: 'evaluation.tools-ready', sessionId, requiredTool, ready: false, code: expectedCode, httpStatus: status })
  })
}

test('反馈与重启后回读按原始请求、轮末、消息及摘要选择答复，拒绝跨页替代', async () => {
  const { originalSession } = await import('./journey-operations.mts')
  const { createHash } = await import('node:crypto')
  const replySha256 = createHash('sha256').update('reply1').digest('hex')
  const url = 'http://127.0.0.1:1/'
  const turn = { gatewayUrl: url, sessionId: 'original', requestId: 'req1', requestSequence: 1,
    completionSequence: 3, messageId: 'msg1', replySha256 }
  const rows = [1, 2].flatMap(i => [
    { seq: 3 * i - 2, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req' + i } } },
    { seq: 3 * i - 1, type: 'assistant/message', data: { message: { id: 'msg' + i, content: [{ type: 'text', text: 'reply' + i }] } } },
    { seq: 3 * i, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ])
  const load = (history, pages, fields = {}) => originalSession(async () => ({ url }), { turn: { ...turn, ...fields } },
    async (_, method, { beforeSeq, address }) => {
      assert.equal(method, 'session/events')
      assert.equal(address.sessionId, 'original')
      const records = history.filter(row => row.seq < (beforeSeq ?? Infinity)).map(event => ({ event }))
      return { records: records.slice(-pages), hasMore: records.length > pages }
    })
  for (const pages of [10, 3, 2, 1]) {
    const receipt = await load(rows, pages)
    assert.equal(receipt.messageId, 'msg1')
    assert.equal(receipt.replySha256, replySha256)
  }
  const aborted = structuredClone(rows)
  aborted[2].data.reason.kind = 'aborted'
  for (const history of [rows.slice(3), rows.filter(row => row.seq !== 2), aborted]) await assert.rejects(load(history, 2))
  for (const fields of [{ messageId: 'msg2' }, { replySha256: 'e'.repeat(64) }, { completionSequence: 6 }]) {
    await assert.rejects(load(rows, 2, fields))
  }
})
