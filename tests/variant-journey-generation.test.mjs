import assert from 'node:assert/strict'
import { journeyAgentId } from './journey-contract.mts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { generateLowComputeVariant } from './variant-journey-generation.mts'

const agent = journeyAgentId
const fixedCommit = 'a'.repeat(40)
const fixedSource = `business:${agent}@${fixedCommit}`
const variantSource = `business:${agent}/variants/VAR-0123456789abcdef0123@${'b'.repeat(40)}`
const sourcePath = `agents/${agent}/variants/VAR-0123456789abcdef0123`
const candidateSha256 = 'c'.repeat(64)
const builtSha256 = 'd'.repeat(64)
const repeat = 'run-11111111-1111-4111-8111-000000000005'
const sessionId = 'session-11111111-1111-4111-8111-000000000007'
const caseId = 'U-ASSET-003'
const holdoutId = 'U-HOLDOUT-009'
const input = {
  sha256: 'e'.repeat(64), workspaceId: 'workspace-09',
  parent: { version: { sourceId: fixedSource, sourceRef: `git:${fixedCommit}`, candidateSha256 },
    caseIds: [caseId, holdoutId], holdoutCaseIds: [holdoutId], repeatRunIds: [repeat] },
}

function fixture(t, { runCase = caseId, status = 'registered', resultKind = 'completed', uncertain = false, inputRequired = false } = {}) {
  const data = mkdtempSync(`${tmpdir()}/hep-09-generation-`)
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const calls = []
  const evidence = new Map()
  let submission
  const statusFor = () => ({ status, request_id: submission.request_id, fixed_source_id: variantSource,
    parent_source_id: fixedSource, parent_sha256: candidateSha256, built_sha256: builtSha256,
    source_path: sourcePath, compute_tier: 'low', source_run_ids: [repeat] })
  const row = (seq, type, data = {}) => ({ seq, type, data })
  const events = () => submission ? [
    row(0, 'plugin:harness-platform/assistant', { kind: 'submission', state: 'pending', owner_session_id: sessionId,
      request_id: submission.request_id, native_request_id: 'native-generation' }),
    row(1, 'user/message', { source: { rpcId: 'native-generation' } }), row(2, 'request/header'),
    row(3, 'tool/call', { name: 'platform_agents', callId: 'edit', arguments: { action: 'edit/apply', input: { source_id: variantSource.split('@')[0] } } }),
    row(4, 'tool/result', { callId: 'edit', meta: { action: 'edit/apply', result: { ok: true } } }),
    row(5, 'tool/call', { name: 'platform_agents', callId: 'final', arguments: { action: 'compute-variants/finalize',
      input: { request_id: submission.request_id, expected_candidate_sha256: builtSha256 } } }),
    row(6, 'tool/result', { callId: 'final', meta: { action: 'compute-variants/finalize', result: { ok: true, value: statusFor() } } }),
    ...(inputRequired ? [] : [row(7, 'turn/end', { reason: { kind: resultKind } })]),
  ] : []
  const client = {
    async platform(method, payload) {
      calls.push([method, payload])
      if (method === 'agents/runs/show') return { run_id: repeat, manifest: { status: 'completed', agent_id: agent },
        source: { source_id: fixedSource, source_ref: `git:${fixedCommit}`, candidate_sha256: candidateSha256 }, cases: [{ case_id: runCase }] }
      if (method === 'assistant/prepare-session') return { session_id: sessionId }
      if (method === 'assistant/session') {
        submission = payload
        if (uncertain) throw new Error('回执丢失')
        return { session_id: sessionId, request_id: payload.request_id, accepted: true }
      }
      if (method === 'assistant/variant-generation/status') return statusFor()
      if (method === 'assistant/cancel') return { cancelled: true }
      if (method === 'agents/compute-variants/resolve') return { read_only: true, source_id: variantSource,
        source_path: sourcePath, commit: 'b'.repeat(40), asset_sha256: builtSha256 }
      if (method === 'agents/compute-variants/list') return { variants: [{ source_id: variantSource,
        source_path: sourcePath, parent_source_id: fixedSource, compute_tier: 'low' }] }
      assert.fail(`未预期的请求 ${method}`)
    },
    async native(method, payload) {
      calls.push([method, payload])
      if (method === 'session/wait' && inputRequired) return { reason: 'input-required' }
      assert.equal(method, 'session/events')
      assert.equal(payload.address.sessionId, sessionId)
      return { records: events().map(event => ({ event })), hasMore: false }
    },
  }
  const run = () => generateLowComputeVariant(client, data, input, (name, proof) => evidence.set(name, proof))
  return { calls, evidence, run }
}

test('09 自动生成仅传固定父版与已通过的资产只读开发 Run，回读同一会话真实登记且重跑不重复提交', async t => {
  const { calls, evidence, run } = fixture(t)
  const first = await run()
  assert.deepEqual(await run(), first)
  const requests = calls.filter(([method]) => method === 'assistant/session')
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0][1].context.source_run_ids, [repeat])
  assert.equal(requests[0][1].context.compute_tier, 'low')
  assert.equal(requests[0][1].context.execution_mode, 'code-only')
  assert.equal(requests[0][1].context.source_commit, fixedCommit)
  assert.ok(!JSON.stringify(requests).includes(holdoutId))
  assert.equal(first.sourceId, variantSource)
  assert.equal(first.conversion.modelRequests, 1)
  assert.deepEqual(evidence.get('generation-bootstrap.json'), first)
})

test('09 拒绝留作独立验证的 Run，不创建管理会话', async t => {
  const { calls, run } = fixture(t, { runCase: holdoutId })
  await assert.rejects(run(), /只读开发 Run/)
  assert.ok(!calls.some(([method]) => method.startsWith('assistant/')))
})

test('09 沿用原请求回查提交回执丢失的已登记结果', async t => {
  const { calls, run } = fixture(t, { uncertain: true })
  assert.equal((await run()).sourceId, variantSource)
  assert.equal(calls.filter(([method]) => method === 'assistant/session').length, 1)
})

test('09 生成草稿不冒充固定登记，异常原生结束也不发出生成回执', async t => {
  for (const overrides of [{ status: 'draft' }, { resultKind: 'error' }]) {
    const { evidence, run } = fixture(t, overrides)
    await assert.rejects(run(), /固定登记|原生管理会话/)
    assert.ok(!evidence.has('generation-bootstrap.json'))
  }
})

test('09 原生会话要求人工输入时取消该会话，不产出登记回执', async t => {
  const { evidence, calls, run } = fixture(t, { inputRequired: true })
  await assert.rejects(run(), /等待额外输入/)
  assert.deepEqual(calls.filter(([method]) => method === 'assistant/cancel'), [['assistant/cancel', { session_id: sessionId }]])
  assert.ok(!evidence.has('generation-bootstrap.json'))
})
