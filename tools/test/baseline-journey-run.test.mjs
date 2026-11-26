import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { executeBaselineRun } from './baseline-journey-run.mts'

test('基线提交被平台明确拒绝时保留原因且不进入未知 Run 的轮询', async () => {
  const runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const request = { mcp_fixture: { connections: [], mode: 'mock', schema_version: 1 } }
  const requestSha256 = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  const frozen = { request, requestSha256, preview: { runId, inputsSha256: 'a'.repeat(64), fixtureSha256: 'b'.repeat(64) } }
  const failure = Object.assign(new Error('业务默认评审模型不在当前可用模型范围中'), { rpcCode: 'creation_failed' })
  const events = []
  const platform = async (method, payload) => {
    events.push(method)
    assert.equal(method, 'agents/eval/start')
    assert.deepEqual(payload, { ...request, run_id: runId })
    throw failure
  }
  const save = (name, receipt) => {
    events.push(name)
    assert.equal(receipt.runId, runId)
    assert.equal(receipt.requestSha256, requestSha256)
  }

  await assert.rejects(executeBaselineRun(platform, frozen, save, {
    verifyEnvironment: async () => { events.push('environment') },
  }), error => error === failure)
  assert.deepEqual(events, ['environment', 'baseline-operation.json', 'agents/eval/start'])
})
