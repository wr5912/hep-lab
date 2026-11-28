import assert from 'node:assert/strict'
import test from 'node:test'
import { waitForMockAssetTool } from './instance-journey-native.mts'

const entry = new URL('http://127.0.0.1:18121/agents/security-operations-expert-mock/instances/zz-test-03-fixture/')
const sessionId = 'session-794d44cb-9328-48d2-82d8-47ba2bd7ddbd'
const requiredTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'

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
