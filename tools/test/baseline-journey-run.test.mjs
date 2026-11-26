import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { executeBaselineRun, freezeBaselineRun } from './baseline-journey-run.mts'

test('开发对照预览必须回显冻结策略，正式基线保持原请求', async () => {
  const commit = 'a'.repeat(40)
  const source = {
    source: `business:security-operations-expert-mock@${commit}`, sourceRef: `git:${commit}`,
    evaluationSha256: 'b'.repeat(64), imageId: `sha256:${'c'.repeat(64)}`, cases: ['U-ASSET-001'],
    model: { provider: 'deepseek-official', model: 'deepseek-flash' },
  }
  const runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  let actualRequest
  let strategy = 'always'
  const platform = async (method, request) => {
    assert.equal(method, 'agents/eval/preview')
    actualRequest = request
    return { run_id: runId, run_created: false,
      result: { source_id: source.source, source_ref: source.sourceRef, evaluation_source: 'source',
        executor: 'api', requested_mode: 'full', review_mode: 'ai', source_diagnosis: strategy,
        selection_mode: 'explicit', case_ids: source.cases, case_schedule: { concurrency: 1, parallel_cases: [] },
        inputs_sha256: 'd'.repeat(64), image_build_fingerprint: `sha256:${'e'.repeat(64)}`, missing_env_names: [] } }
  }
  const saved = []
  const save = (name, value) => saved.push({ name, value })
  const baseline = await freezeBaselineRun(platform, source, save)
  assert.equal(Object.hasOwn(actualRequest, 'source_diagnosis'), false)
  assert.equal(Object.hasOwn(baseline.preview, 'sourceDiagnosis'), false)

  const development = { ...source, sourceDiagnosis: 'on-failure' }
  await assert.rejects(freezeBaselineRun(platform, development, save), /评测预览未绑定本次源码诊断策略/)
  assert.equal(saved.length, 1)

  strategy = 'on-failure'
  const candidate = await freezeBaselineRun(platform, development, save)
  assert.equal(actualRequest.source_diagnosis, strategy)
  assert.equal(saved[1].value.sourceDiagnosis, strategy)
  assert.notEqual(candidate.requestSha256, baseline.requestSha256)
})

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
