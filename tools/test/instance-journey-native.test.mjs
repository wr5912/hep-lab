import assert from 'node:assert/strict'
import test from 'node:test'
import { confirmCodeOnlyAssetTurn, waitForMockAssetTool } from './instance-journey-native.mts'

const entry = new URL('http://127.0.0.1:18121/agents/security-operations-expert-mock/instances/zz-test-03-fixture/')
const sessionId = 'session-794d44cb-9328-48d2-82d8-47ba2bd7ddbd'
const requiredTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'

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
