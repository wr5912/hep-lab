import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  evolutionEvaluationPreflight, evolutionEvaluationPreflightFile, evolutionEvaluationReadbacksFile, evolutionJourneyCheckpoints, evolutionPlan,
  evolutionPlanningCheckpoints, observeEvolutionCaseReadbacks, readEvolutionHandoff, readOperationsEvolutionInputs,
} from './evolution-journey-handoff.mts'
import { journeyContract, journeyContractVersion } from './journey-contract.mts'

const identity = { runId: '99999999-0000-4000-8000-000000000011', releaseId: 'test-batch', workspaceId: 'test-workspace', archiveSha256: 'a'.repeat(64) }
const sourceId = `business:test-delivery@${'b'.repeat(40)}`
const feedback = 'operations/operations-feedback.json'
const model = { provider: 'fixture', name: 'test' }
const source = { ...identity, sha256: 'c'.repeat(64), selection: { version: { sourceId }, runId: 'run-evaluation' },
  delivery: { version: 'release-version', hosted: { runtimeId: 'hosted', instanceId: 'mock-12' }, standalone: { runtimeId: 'standalone' } },
  platform: { base: 'http://127.0.0.1:46711/hep/' }, hostedBusiness: { agentId: 'test-delivery', sessionId: 'session-case1',
    deliveredAt: 2000, requestId: 'request-delivery-1', model } }
const json = value => Buffer.from(JSON.stringify(value))
const trace = 'operations/trace.json'
const currentRequest = 'request-operations-2'
const mockTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const mockResult = { code: 200, simulated: true, sideEffect: false, data: { assetId: 9106, hostname: 'mock-app' } }
const turn = (requestId, callId, time) => [
  ['user/message', { source: { rpcId: requestId } }],
  ['request/header', { header: { config: { provider: model.provider, model: model.name } } }],
  ['tool/call', { name: mockTool, callId, arguments: { assetId: 9106 } }],
  ['tool/result', { message: { toolCallId: callId, structuredContent: mockResult } }],
  ['assistant/message', { message: { content: [{ type: 'text', text: '9106 mock-app，模拟台账回执。' }] } }],
  ['turn/end', { reason: { kind: 'completed' } }],
].map(([type, data], offset) => ({ type, data, time: time + offset }))
const traceEnvelope = { entry: 'http://127.0.0.1:46712/agents/test-delivery/instances/mock-12/', runtimeId: 'hosted', sessionId: 'session-case1',
  events: [...turn(source.hostedBusiness.requestId, 'delivery-readonly', 1000), ...turn(currentRequest, 'operations-readonly', 3000)]
    .map((event, seq) => ({ seq, ...event })) }
const traceBytes = json(traceEnvelope)
const traceSha256 = 'sha256:' + createHash('sha256').update(traceBytes).digest('hex')
const record = (category, id) => ({ id, category, sourceId, runtimeId: 'hosted', sessionId: 'session-case1', requestId: currentRequest,
  traceSha256, traceEvidence: trace })
const rawInputs = [record('new-capability', 'A'), record('coverage-or-feedback', 'B'), record('quality-issue', 'C'), record('compute-optimization', 'D')]

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-evolution-handoff-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function write(relative, value) {
    const path = join(root, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, json(value))
  }
  return { root, write }
}

function operationalEvidence(inputs) {
  const paths = inputs.map((_, index) => `operations/input-${index}.json`)
  return new Map([[feedback, json({ evolutionInputs: paths })], [trace, traceBytes], ...paths.map((path, index) => [path, json(inputs[index])])])
}

test('12 只接收当前合同中 11 的单项通过报告及正式 10 交接', t => {
  const { root, write } = fixture(t)
  const report = {
    schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: '11', state: 'blocked', runId: identity.runId,
    journeys: [{ id: '11', state: 'blocked', checkpoints: [] }],
  }
  write('isolated.json', { kind: 'isolated-operations-diagnostics', journey: '11' })
  assert.throws(() => readEvolutionHandoff(root, 'isolated.json'), /旅程 11 单项通过报告/)
  write('11.json', report)
  assert.throws(() => readEvolutionHandoff(root, '11.json'), /尚未通过.*operations-feedback/)
  report.state = 'pass'
  report.journeys[0] = { id: '11', state: 'pass', checkpoints: journeyContract[10].checkpoints.map(({ id }) => ({ id, state: 'pass' })) }
  report.evidence = `11.logs/${identity.runId}`
  report.operationsHandoff = { report: '11.json' }
  write('11.json', report)
  write(`${report.evidence}/report.json`, { ...report, operationsHandoff: { report: '10.json' } })
  assert.throws(() => readEvolutionHandoff(root, '11.json'), /同次原始报告不一致/)
  write(`${report.evidence}/report.json`, report)
  assert.throws(() => readEvolutionHandoff(root, '11.json'), /缺少正式 10 交付交接/)
})

test('12 从同版本、同运行会话的运维证据分流四类输入，并保留 08 前置条件', () => {
  const evidence = operationalEvidence(rawInputs)
  const scope = [...evidence.keys()]
  const inputs = readOperationsEvolutionInputs(evidence, scope, source)
  const plan = evolutionPlan({ ...source, inputs })
  assert.deepEqual(plan.inputs.map(({ returnTo }) => returnTo), ['04', '06', '07', '09'])
  assert.equal(plan.inputs[3].requiresPass, '08')
  assert.equal(plan.inputs[3].sourceId, sourceId)
  assert.match(plan.inputs[3].evidenceSha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(plan.inputs[0].turn, { beginSequence: 6, endSequence: 11, callId: 'operations-readonly' })
  assert.deepEqual(evolutionPlanningCheckpoints(plan).map(({ state }) => state), ['pass', 'blocked', 'blocked', 'blocked', 'blocked'])
  assert.throws(() => readOperationsEvolutionInputs(evidence, scope.slice(0, -1), source), /同次运维反馈验点/)
  const malformed = [
    { ...rawInputs[0], sourceId: 'other-version' }, { ...rawInputs[0], runtimeId: 'other-runtime' },
    { ...rawInputs[0], traceSha256: null }, { ...rawInputs[0], category: 'unknown' }, rawInputs[1],
  ]
  for (const changed of malformed) {
    assert.throws(() => readOperationsEvolutionInputs(operationalEvidence([changed, ...rawInputs.slice(1)]), scope, source), /同一运行版本/)
  }
  evidence.set(trace, json({ turns: [] }))
  assert.throws(() => readOperationsEvolutionInputs(evidence, scope, source), /Trace.*摘要不一致/)
  const wrongRequest = operationalEvidence([{ ...rawInputs[1], requestId: source.hostedBusiness.requestId }])
  assert.throws(() => readOperationsEvolutionInputs(wrongRequest, [...wrongRequest.keys()], source), /交付后同一请求/)
  const wrongSession = operationalEvidence([{ ...rawInputs[1], sessionId: 'session-wrong' }])
  assert.throws(() => readOperationsEvolutionInputs(wrongSession, [...wrongSession.keys()], source), /原生会话或托管运行代次/)
})

test('12 只沿用同次原生采纳和正式用例回读，缺失时给出阻塞证据', async t => {
  const { root, write } = fixture(t)
  const [input] = rawInputs.filter(row => row.category === 'coverage-or-feedback')
  const pending = operationalEvidence([input])
  const getInputs = evidence => readOperationsEvolutionInputs(evidence, [...evidence.keys()], source)
  const pendingPlan = evolutionPlan({ ...source, inputs: getInputs(pending) })
  assert.equal(evolutionEvaluationPreflight(pendingPlan).inputs[0].state, 'blocked')
  assert.match(evolutionPlanningCheckpoints(pendingPlan)[1].reason, /正式用例采纳/)
  const feedbackId = 'feedback-2374a184-66fb-4e2f-848c-0dd4bad23af6'
  const path = 'operations/feedback-selected-trace.json'
  const selectedCase = { id: 'U-ASSET-012', inputs: ['查询模拟台账中编号 9106 的资产'], expected_behavior: '核对模拟资产结果与唯一只读调用' }
  const caseSha256 = createHash('sha256').update(json(selectedCase)).digest('hex')
  const native = { id: feedbackId, source_id: sourceId, session_id: input.sessionId, message_id: 'message-reply',
    source_digest: `sha256:${'d'.repeat(64)}`, runtime_generation: 'e'.repeat(32) }
  const confirmed = operationalEvidence([{ ...input, feedbackId, native, archiveEvidence: path }])
  confirmed.set(path, json({ feedback_id: feedbackId, status: 'archived' }))
  const expected = { ...source, inputs: getInputs(confirmed) }
  const returnedFeedback = { ...native, state: 'accepted', applied_case_id: selectedCase.id }
  const calls = []
  const platform = async (method, body) => {
    calls.push(method)
    if (method === 'agents/feedback/list') {
      assert.deepEqual(body, { agent_id: 'test-delivery', instance_id: 'mock-12', feedback_id: feedbackId })
      return { items: [returnedFeedback] }
    }
    assert.equal(method, 'agents/cases/read')
    assert.deepEqual(body, { experiment_id: 'business:test-delivery', case_id: selectedCase.id })
    return { path: 'agents/test-delivery/evaluation.md', sha256: '5'.repeat(64), case: selectedCase }
  }
  const plan = evolutionPlan(expected)
  const observed = await observeEvolutionCaseReadbacks(expected, platform)
  assert.deepEqual(calls, ['agents/feedback/list', 'agents/cases/read'])
  const valid = evolutionEvaluationPreflight(plan, observed)
  assert.equal(valid.inputs[0].state, 'observed')
  assert.equal(valid.inputs[0].caseReview.caseSha256, caseSha256)
  const checkpoints = evolutionPlanningCheckpoints(plan, observed)
  assert.equal(checkpoints[1].state, 'blocked')
  write('evolution/classify-and-return.json', plan)
  write('evolution/result.json', { mode: 'journey', journey: '12', state: 'blocked', handoff: identity, sourceReportSha256: source.sha256, checkpoints })
  write(`evolution/${evolutionEvaluationPreflightFile}`, valid)
  write(`evolution/${evolutionEvaluationReadbacksFile}`, observed)
  assert.doesNotThrow(() => evolutionJourneyCheckpoints(root, expected, 'blocked'))
  write(`evolution/${evolutionEvaluationPreflightFile}`, { ...valid, inputs: [] })
  assert.throws(() => evolutionJourneyCheckpoints(root, expected, 'blocked'), /用例预检与同次运维确认/)
  const [proof] = observed.observations
  assert.throws(() => evolutionEvaluationPreflight(plan, { ...observed, observations: [
    { ...proof, feedback: { ...returnedFeedback, state: 'pending-review' } },
  ] }), /正式用例回读不符/)
  assert.throws(() => evolutionEvaluationPreflight(plan, { ...observed, observations: [
    { ...proof, readback: { ...proof.readback, case: { ...selectedCase, inputs: ['变更后输入'] } } },
  ] }), /正式用例回读不符/)
})

test('12 至少需要一条真实输入，拒绝篡改分流或跳过重新交付', t => {
  const { root, write } = fixture(t)
  const evidence = operationalEvidence(rawInputs.slice(0, 1))
  const inputs = readOperationsEvolutionInputs(evidence, [...evidence.keys()], source)
  const expected = { ...source, inputs }
  const plan = evolutionPlan(expected)
  const checkpoints = evolutionPlanningCheckpoints(plan)
  const receipt = { mode: 'journey', journey: '12', state: 'blocked', handoff: identity, sourceReportSha256: source.sha256, checkpoints }
  write('evolution/classify-and-return.json', plan)
  write('evolution/result.json', receipt)
  const verified = evolutionJourneyCheckpoints(root, expected, 'blocked')
  assert.deepEqual(verified.checkpoints.map(check => check.state), ['pass', 'blocked', 'blocked', 'blocked', 'blocked'])
  const empty = evolutionPlanningCheckpoints(evolutionPlan({ ...expected, inputs: [] }))
  assert.equal(empty[0].state, 'blocked')
  assert.match(empty[0].reason, /没有可回查的真实演进输入/)
  write('evolution/classify-and-return.json', { ...plan, inputs: [{ ...plan.inputs[0], returnTo: '09' }] })
  assert.throws(() => evolutionJourneyCheckpoints(root, expected, 'blocked'), /与同次运维证据不一致/)
  write('evolution/classify-and-return.json', plan)
  write('evolution/result.json', { ...receipt, state: 'pass', checkpoints: checkpoints.map(check => ({ ...check, state: 'pass', evidence: ['classify-and-return.json'] })) })
  assert.throws(() => evolutionJourneyCheckpoints(root, expected, 'pass'), /仍需真实完成改动/)
})
