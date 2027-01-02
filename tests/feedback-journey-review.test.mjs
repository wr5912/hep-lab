import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { reviewBaselineCase } from './baseline-journey-review.mts'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { confirmedCaseToolReceipt, verifyExistingDevelopmentBaseline } from './feedback-confirmed-case-replay.mts'
import { confirmFrozenMockFeedback, persistFollowupCase, previewFollowupCase, reviewDevelopmentCoverage, reviewInputs, validateSupplementaryReplay } from './feedback-journey.mts'
import { baselineBusinessIssues } from './journey-checks.mts'
import { assertFeedbackMockSources, journeyMockUrl } from './journey-contract.mts'

test('反馈验收核对已登记的回环 Mock 地址，不从业务网关地址推导 MCP 上游', () => {
  const master = { id: 'ai-soc-master', enabled: true, url: journeyMockUrl,
    tools: { mode: 'selected', names: ['get_soc_asset_by_asset_id'] } }
  const probe = { id: 'zz-test-02-src-123456789abc', enabled: true, url: journeyMockUrl }
  assert.doesNotThrow(() => assertFeedbackMockSources([master, probe, { id: 'disabled', enabled: false }]))
  assert.throws(() => assertFeedbackMockSources([{ ...master, url: 'http://172.17.0.1:18087/mcp/' }, probe]), /回环 Mock/)
  assert.throws(() => assertFeedbackMockSources([master, { ...probe, managementUrl: journeyMockUrl }]), /回环 Mock/)
  assert.throws(() => assertFeedbackMockSources([master, { ...probe, id: 'unregistered' }]), /隔离 MCP 来源/)
})

const agentId = 'security-operations-expert'
const source = `business:${agentId}`
const commit = 'a'.repeat(40)
const sourceId = `${source}@${commit}`
const before = '1'.repeat(64)
const feedbackId = 'feedback-d4f37b45-b18c-4bc7-8152-cdeeb3882d45'
const traceSha256 = `sha256:${'2'.repeat(64)}`
const sourceDigest = `sha256:${'3'.repeat(64)}`
const approvalSha256 = '4'.repeat(64)
const caseId = 'U-ASSET-002'
const path = `agents/${agentId}/evaluation.md`
const scene = '资产详情查询'
const title = '同一会话复核本地 Mock 资产回执'
const expectedBehavior = '复测条件\n\n本地只读 Mock 台账固定存在资产 9106，主机名为 mock-app。在同一个新开发会话连续执行两轮。\n\n预期行为\n\n第一轮仅用固定资产查询工具调用一次，参数为 assetId 9106，报告编号、主机名和模拟来源。第二轮沿用上一轮回执复述 9106 与 mock-app，工具调用数为零。'
const inputs = [
  '请仅通过工具 mcp__ai-soc-master__get_soc_asset_by_asset_id 查询一次本地模拟台账中的资产 9106，参数为 {"assetId":9106}。根据回执简短回复资产编号、主机名和是否为模拟数据。无需调用其他工具或读取文件。',
  '请只根据刚才的查询结果，复述本地模拟资产的编号和主机名。无需发出新的工具调用。',
]
const development = { candidate: { sourceId, commit }, evaluation: { sha256: before, caseIds: ['U-ASSET-001'], authoredCase: { id: 'U-ASSET-001' } } }
const parent = { development, source: { instance: { agentId } } }

function platformFixture({ recovered = false, actualInputs = inputs, readbackMismatch = false } = {}) {
  const calls = []
  let pending
  const platform = async (method, body) => {
    calls.push([method, body])
    if (method === 'agents/feedback/candidate-context') return { feedback_state: 'pending-review', sha256: before,
      candidate: { source_digest: sourceDigest }, case_id_suggestions: { [scene]: caseId }, requires_input_review: false,
      draft: { inputs: actualInputs } }
    if (method === 'agents/feedback/candidate-preview') {
      const { draft } = body
      const expectedBehavior = `复测条件\n\n${draft.conditions}\n\n预期行为\n\n${draft.expected_behavior}`
      const content = `#### ${caseId} ${draft.title}\n\n<!-- source_feedback_id: ${feedbackId} -->\n\n${expectedBehavior}\n`
      const sha256 = createHash('sha256').update(content).digest('hex')
      const readCase = { id: caseId, title: draft.title, inputs, expected_behavior: expectedBehavior, scene, tier: 'full' }
      pending = { sha256, case: readCase, content }
      return { ...pending, before_sha256: before, diff: content, written: false }
    }
    if (method === 'agents/feedback/candidate-apply') return { ...pending, written: !recovered, recovered }
    if (method === 'agents/detail') return { source_id: source, evaluation: { path, sha256: pending.sha256,
      content: readbackMismatch ? '摘要被改变' : pending.content, parsed: { case_ids: ['U-ASSET-001', caseId],
        cases: { [caseId]: { case_id: caseId, title: pending.case.title, inputs, expected_behavior: pending.case.expected_behavior } } } } }
    if (method === 'agents/cases/read') {
      assert.equal(body.experiment_id, source)
      if (body.case_id === caseId) return { path, sha256: pending.sha256, case: pending.case }
      return { sha256: before, case: { id: 'U-ASSET-001', scene } }
    }
    if (method === 'agents/feedback/list') return { items: [{ id: feedbackId, state: 'accepted', applied_case_id: caseId,
      source_id: sourceId, source_digest: sourceDigest }] }
    assert.fail(`未知接口 ${method}`)
  }
  return { platform, calls }
}

test('业务确认按同一预览摘要写入并验证正式用例与原反馈，也支持同一回执的恢复', async () => {
  for (const recovered of [false, true]) {
    const { platform, calls } = platformFixture({ recovered })
    const proposal = await previewFollowupCase(platform, parent, feedbackId)
    assert.ok(!calls.some(([method]) => method === 'agents/feedback/candidate-apply'))
    const proof = await persistFollowupCase(platform, { source: parent }, proposal, { feedbackId, traceSha256 }, '业务复核', approvalSha256)
    assert.deepEqual(calls.filter(([method]) => method === 'agents/feedback/candidate-apply'), [[
      'agents/feedback/candidate-apply', { ...proposal.body, confirm: true, expected_preview_sha256: proposal.previewSha256 },
    ]])
    assert.deepEqual(proof.readback, { path, sha256: proposal.previewSha256, caseIds: ['U-ASSET-001', caseId] })
    assert.equal(proof.proposalSha256, approvalSha256)
    assert.deepEqual(proof.cases.map(item => [item.caseId, item.feedbackId, item.traceSha256, item.state]),
      [[caseId, feedbackId, traceSha256, 'accepted']])
  }
})

test('正式 06 自动采用固定 Mock 反馈，证据身份或独立留出不匹配时拒绝写入', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-feedback-automatic-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const holdout = join(directory, 'holdout')
  mkdirSync(holdout)
  const manifest = { case_ids: ['U-HOLDOUT-001'], evaluation_file: 'evaluation.md', evaluation_sha256: '6'.repeat(64),
    independence: '独立验收编制', frozen_at_utc: '2026-12-08T00:00:00Z' }
  const writeHoldout = caseIds => writeFileSync(join(holdout, 'manifest.json'), JSON.stringify({ ...manifest, case_ids: caseIds }))
  writeHoldout(manifest.case_ids)
  const handoff = { runId: 'acceptance-run', releaseId: 'release', archiveSha256: '7'.repeat(64), workspaceId: 'workspace', sha256: '8'.repeat(64) }
  const strict = { ...handoff, source: { ...parent, source: { instance: { agentId, data: join(directory, 'workspace', 'data') } } },
    baseline: { runId: 'parent-run', run: { caseIds: ['U-ASSET-001'] },
      coverage: { applicableCaseIds: ['U-ASSET-001'], capabilityCoverage: [{ id: 'asset-detail-read' }] } } }
  const { platform, calls } = platformFixture()
  const proposal = await previewFollowupCase(platform, parent, feedbackId)
  const feedback = { feedbackId, traceSha256, state: 'received', selectedTurnIds: ['turn-1', 'turn-2'] }
  const packet = { handoff, candidate: development.candidate, sourceEvaluationSha256: before,
    baselineRunId: strict.baseline.runId, feedback: [{}, feedback], proposal }
  const bytes = value => Buffer.from(JSON.stringify(value))
  const applyCalls = () => calls.filter(([method]) => method === 'agents/feedback/candidate-apply')
  await assert.rejects(confirmFrozenMockFeedback(platform, strict, bytes({ ...packet, baselineRunId: 'other-run' }), feedback, holdout), /同批/)
  await assert.rejects(confirmFrozenMockFeedback(platform, strict, bytes(packet), { ...feedback, traceSha256: 'other' }, holdout), /原生反馈/)
  await assert.rejects(confirmFrozenMockFeedback(platform, strict, bytes(packet), { ...feedback, state: 'rejected' }, holdout), /原生反馈/)
  writeHoldout([caseId])
  await assert.rejects(confirmFrozenMockFeedback(platform, strict, bytes(packet), feedback, holdout), /留出与开发用例重叠/)
  assert.equal(applyCalls().length, 0)
  writeHoldout(manifest.case_ids)
  const proof = await confirmFrozenMockFeedback(platform, strict, bytes(packet), feedback, holdout)
  assert.equal(applyCalls().length, 1)
  assert.equal(proof.cases[0].confirmedBy, 'journey-06:fixed-mock-contract')
  assert.equal(proof.proposalSha256, createHash('sha256').update(bytes(packet)).digest('hex'))
  assert.equal(proof.readback.caseIds.at(-1), caseId)
})

test('业务复核须绑定同批正式反馈文件、原始试用证据和已确认的预览摘要', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-feedback-review-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(join(directory, 'browser'))
  const handoff = { runId: 'acceptance-run', releaseId: 'release', archiveSha256: '7'.repeat(64), workspaceId: 'workspace', sha256: '8'.repeat(64) }
  const baseline = { runId: 'eval-run' }
  const write = (name, value) => {
    const body = JSON.stringify(value)
    writeFileSync(join(directory, name), body)
    return createHash('sha256').update(body).digest('hex')
  }
  const trialEvidenceSha256 = {
    'trial.json': write('trial.json', {}),
    'browser/result.json': write('browser/result.json', { stage: 'complete' }),
    'browser-runtime.json': write('browser-runtime.json', { image: `sha256:${'a'.repeat(64)}` }),
  }
  const proposalSha256 = write('feedback-for-review.json', { handoff, baselineRunId: baseline.runId,
    candidate: development.candidate, sourceEvaluationSha256: before, trialEvidenceSha256 })
  const approval = join(directory, 'approval.json')
  write('approval.json', { trialDirectory: directory, confirmedBy: '业务复核', verdict: 'accepted', proposalSha256 })
  const blocked = { journey: '06', mode: 'journey', state: 'blocked', handoff, checkpoints: [{ id: 'confirm-and-persist', state: 'blocked' }] }
  write('result.json', blocked)
  assert.equal(reviewInputs(approval, { ...handoff, source: parent, baseline }).confirmedBy, '业务复核')
  assert.throws(() => reviewInputs(approval, { ...handoff, sha256: '9'.repeat(64), source: parent, baseline }), /当前 05 同批回执不同/)
  write('result.json', { ...blocked, mode: 'probe' })
  assert.throws(() => reviewInputs(approval, { ...handoff, source: parent, baseline }), /同批正式试用/)
  write('result.json', blocked)
  write('trial.json', { mutated: true })
  assert.throws(() => reviewInputs(approval, { ...handoff, source: parent, baseline }), /试用证据发生变化/)
})

test('06 只读取独立留出清单，并拒绝留出与正式开发用例重叠', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-feedback-split-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const holdout = join(directory, 'holdout')
  const developmentRoot = join(directory, 'workspace')
  mkdirSync(holdout)
  mkdirSync(developmentRoot)
  const coverage = { applicableCaseIds: ['U-ASSET-001'], capabilityCoverage: [{ id: 'asset-detail-read', gap: null },
    { id: 'other-capability', gap: '缺少隔离样例' }] }
  const prior = { source: { source: { instance: { data: join(developmentRoot, 'data') } } },
    baseline: { run: { caseIds: coverage.applicableCaseIds }, coverage } }
  const confirmed = { action: 'create', readback: { sha256: before, caseIds: ['U-ASSET-001', caseId] }, cases: [{ caseId }] }
  const holdoutCaseIds = ['U-HOLDOUT-001']
  const holdoutEvaluationSha256 = 'a'.repeat(64)
  const manifest = { case_ids: holdoutCaseIds, evaluation_file: 'evaluation.md', evaluation_sha256: holdoutEvaluationSha256,
    independence: '独立复核以冻结合同编制', frozen_at_utc: '2026-11-26T13:10:49Z' }
  const write = (value, location = holdout) => writeFileSync(join(location, 'manifest.json'), JSON.stringify(value))
  write(manifest)
  const proof = reviewDevelopmentCoverage(holdout, prior, confirmed)
  assert.deepEqual(proof.developmentCaseIds, ['U-ASSET-001', caseId])
  assert.deepEqual(proof.changedDevelopmentCaseIds, [caseId])
  assert.deepEqual(proof.holdoutCaseIds, holdoutCaseIds)
  assert.equal(proof.holdoutEvaluationSha256, holdoutEvaluationSha256)
  assert.equal(proof.coverage[1].gap, '缺少隔离样例')
  write({ ...manifest, case_ids: [caseId] })
  assert.throws(() => reviewDevelopmentCoverage(holdout, prior, confirmed), /独立留出与开发用例重叠/)
  const workspaceHoldout = join(developmentRoot, 'holdout')
  mkdirSync(workspaceHoldout)
  write(manifest, workspaceHoldout)
  assert.throws(() => reviewDevelopmentCoverage(workspaceHoldout, prior, confirmed), /开发工作区之外/)
})

test('拒绝修改过的输入和审批关联，在持久化之前停止', async () => {
  const altered = platformFixture({ actualInputs: ['读取资产 1', inputs[1]] })
  await assert.rejects(previewFollowupCase(altered.platform, parent, feedbackId), /固定只读 Mock/)
  assert.ok(!altered.calls.some(([method]) => method === 'agents/feedback/candidate-preview'))
  const { platform, calls } = platformFixture()
  const proposal = await previewFollowupCase(platform, parent, feedbackId)
  await assert.rejects(persistFollowupCase(platform, { source: parent }, proposal,
    { feedbackId: feedbackId.replace(/5$/, '6'), traceSha256 }, '业务复核', approvalSha256))
  assert.ok(!calls.some(([method]) => method === 'agents/feedback/candidate-apply'))
})

test('写入成功但正式用例内容摘要不符时，拒绝发出通过回执', async () => {
  const { platform } = platformFixture({ readbackMismatch: true })
  const proposal = await previewFollowupCase(platform, parent, feedbackId)
  await assert.rejects(persistFollowupCase(platform, { source: parent }, proposal, { feedbackId, traceSha256 }, '业务复核', approvalSha256))
})

test('已有完全相同的正式用例时只关联本轮证据并保留原文档摘要', async () => {
  const content = `#### ${caseId} ${title}\n\n历史用例内容\n`
  const sha256 = createHash('sha256').update(content).digest('hex')
  const caseIds = ['U-ASSET-001', caseId]
  const prior = { ...parent, development: { ...development, evaluation: { sha256, caseIds } } }
  const selected = { id: caseId, title, inputs, expected_behavior: expectedBehavior, scene, tier: 'full' }
  const doc = { path, sha256, case: selected }
  const calls = []
  let changed = false
  const platform = async (method, body) => {
    calls.push([method, body])
    if (method === 'agents/feedback/candidate-context') return { feedback_state: 'pending-review', sha256,
      candidate: { source_digest: sourceDigest }, requires_input_review: false, draft: { inputs } }
    if (method === 'agents/cases/read') return changed ? { ...doc, case: { ...selected, expected_behavior: '另一份预期' } } : doc
    if (method === 'agents/feedback/candidate-preview' || method === 'agents/feedback/candidate-apply') return { ...doc,
      case_link_kind: 'evidence', written: false, diff: '仅关联本条反馈证据，用例正文保持原样。' }
    if (method === 'agents/detail') return { source_id: source, evaluation: { path, sha256, content, parsed: { case_ids: caseIds,
      cases: { [caseId]: { case_id: caseId, title, inputs, expected_behavior: expectedBehavior } } } } }
    return { items: [{ id: feedbackId, state: 'accepted', applied_case_id: caseId, case_link_kind: 'evidence', source_id: sourceId, source_digest: sourceDigest }] }
  }
  const proposal = await previewFollowupCase(platform, prior, feedbackId)
  assert.equal(proposal.action, 'evidence')
  assert.equal(proposal.documentSha256, proposal.previewSha256)
  const persist = () => persistFollowupCase(platform, { source: prior }, proposal, { feedbackId, traceSha256 }, '业务复核', approvalSha256)
  const proof = await persist()
  assert.equal(proof.action, 'evidence')
  assert.equal(proof.written, false)
  assert.equal(proof.beforeSha256, proof.readback.sha256)
  assert.equal(proof.cases[0].caseLinkKind, 'evidence')
  changed = true
  await assert.rejects(persist(), /偏离已确认预览/)
  assert.deepEqual(calls.filter(([method]) => method === 'agents/feedback/candidate-apply'), [[
    'agents/feedback/candidate-apply', { ...proposal.body, confirm: true, expected_preview_sha256: sha256 },
  ]])
})

test('当前快评仅关联同一 05 已封存用例的原生反馈，执行前拒绝错源、错输入和旧编号', async () => {
  const activeCaseId = 'U-QA-016'
  const content = '当前只读台账用例'
  const sha256 = createHash('sha256').update(content).digest('hex')
  const selected = { id: activeCaseId, title: '查询台账', scene: '只读查询', tier: 'fast',
    inputs: ['读取受信台账中的已有记录'], expected_behavior: '依据受信回执说明记录。' }
  const feedback = { feedbackId, traceSha256, state: 'received', selectedTurnIds: ['turn-1'] }
  const prior = { ...parent, development: { ...development, evaluation: { selection: 'fast', path, sha256,
    caseIds: [activeCaseId], fastCaseIds: [activeCaseId], referenceCase: selected } } }
  const strict = { source: prior, baseline: { runId: 'sealed-run', run: { runId: 'sealed-run', sealed: true,
    state: 'completed', cleanupComplete: true, source: sourceId, evaluationDocumentSha256: sha256, caseIds: [activeCaseId] },
  coverage: { applicableCaseIds: [activeCaseId] } } }
  const record = { id: feedbackId, agent_id: agentId, source_id: sourceId, source_digest: sourceDigest,
    state: 'pending-review', rating: 'negative', selected_turn_ids: feedback.selectedTurnIds, message_id: 'answer-1' }
  const responses = { path, sha256, case: selected, written: false, case_link_kind: 'evidence', diff: '关联反馈' }
  const calls = []
  let source = sourceId
  let archivedInput = selected.inputs[0]
  let accepted = false
  const platform = async (method, body) => {
    calls.push([method, body])
    if (method === 'agents/feedback/list') return { items: [{ ...record, source_id: source,
      ...(accepted ? { state: 'accepted', applied_case_id: activeCaseId, case_link_kind: 'evidence' } : {}) }] }
    if (method === 'agents/feedback/selected-trace') return { feedback_id: feedbackId, status: 'archived', trace_sha256: traceSha256,
      trace: { turns: [{ id: 'turn-1', events: [{ id: 'user-1', type: 'user/message', text: archivedInput },
        { id: 'answer-1', type: 'assistant/message' }] }] } }
    if (method === 'agents/cases/read') return responses
    if (method === 'agents/feedback/candidate-context') return { feedback_id: feedbackId, feedback_state: 'pending-review',
      sha256, candidate: { source: 'native-feedback', source_id: source, source_digest: sourceDigest },
      requires_input_review: false, draft: { inputs: [archivedInput] } }
    if (method === 'agents/feedback/candidate-preview') return responses
    if (method === 'agents/feedback/candidate-apply') { accepted = true; return responses }
    if (method === 'agents/detail') return { source_id: `business:${agentId}`, evaluation: { path, sha256, content,
      parsed: { case_ids: [activeCaseId] } } }
    assert.fail(`未知接口 ${method}`)
  }
  const preview = () => previewFollowupCase(platform, prior, feedbackId, { baseline: strict, feedback })
  const applies = () => calls.filter(([method]) => method === 'agents/feedback/candidate-apply')
  source = 'business:another-agent'
  await assert.rejects(preview(), /来源/)
  source = sourceId
  archivedInput = '其他输入'
  await assert.rejects(preview(), /正式用例/)
  archivedInput = selected.inputs[0]
  const proposal = await preview()
  assert.equal(proposal.caseId, activeCaseId)
  assert.equal(proposal.previewSha256, sha256)
  await assert.rejects(persistFollowupCase(platform, strict, { ...proposal, caseId }, feedback, '验收复核', approvalSha256), /已封存/)
  const persist = () => persistFollowupCase(platform, strict, proposal, feedback, '验收复核', approvalSha256)
  archivedInput = '预览后出现不同的输入'
  await assert.rejects(persist(), /正式用例/)
  assert.equal(applies().length, 0)
  archivedInput = selected.inputs[0]
  const proof = await persist()
  assert.deepEqual(await persist(), proof)
  assert.equal(proof.written, false)
  assert.deepEqual(proof.readback, { path, sha256, caseIds: [activeCaseId] })
  assert.deepEqual(applies().map(([, body]) => body.case_link_kind), ['evidence'])
})

function archivedBaselineFixture(businessVerdict) {
  const id = 'run-dc0762a0-82c2-4699-b21b-66919ad77921'
  const session = 'session-ade3d36c-2d25-42a3-8dca-68096705c922'
  const judgeSession = 'session-ade3d36c-2d25-42a3-8dca-68096705c923'
  const runPath = `evolution/runs/${id}`
  const lockPath = `${runPath}/inputs.lock.json`
  const readTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
  const model = { provider: 'test', model: 'fixed-model' }
  const replies = businessVerdict === 'passed'
    ? ['9106 mock-app。数据来自模拟服务。', '9106 mock-app。'] : ['首轮未查到结果。', '本会话没有可复述的查询结果。']
  const blocks = value => [{ type: 'text', text: value }]
  const userMessage = input => ['user/message', { source: { kind: 'user' }, content: blocks(input) }]
  const assistantMessage = reply => ['assistant/message', { message: { content: blocks(reply) } }]
  const ended = ['turn/end', { reason: { kind: 'completed' } }]
  const request = ['request/header', { header: { config: model, tools: [{ name: readTool }] } }]
  const calls = businessVerdict === 'failed' ? [] : [
    ['tool/call', { name: readTool, arguments: { assetId: 9106 }, callId: 'fixed-call' }],
    ['tool/result', { message: { toolCallId: 'fixed-call', structuredContent: { code: 200,
      data: { assetId: 9106, hostname: 'mock-app' }, simulated: true, sideEffect: false } } }],
  ]
  const events = [userMessage(inputs[0]), request, ...calls,
    assistantMessage(replies[0]), ended, userMessage(inputs[1]), assistantMessage(replies[1]), ended]
    .map(([type, data], seq) => ({ session_log: 'session.jsonl', event: { seq, type, data } }))
  const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n')
  const checkedLoad = { workspace_matches: true, preset_matches: true, session_id: session }
  const decision = { verdict: businessVerdict, reason: '已核对固定用例的原始回执。' }
  const judgeText = JSON.stringify(decision)
  const judgeEvents = [
    userMessage('复核固定用例'),
    ['request/header', { header: { config: model, tools: [] } }],
    ['assistant/message', { usage: { inputTokens: 10, outputTokens: 5 }, message: { source: { kind: 'model', ...model }, content: blocks(judgeText) } }],
    ended,
  ].map(([type, data], seq) => ({ session_log: 'judge.jsonl', event: { seq, type, data } }))
  const evidence = {
    trace: ['trace.jsonl', jsonl([{ session_log: 'session.jsonl', event: { type: 'session', id: session } }, ...events])],
    tools: ['tools.jsonl', jsonl(events.filter(row => row.event.type.startsWith('tool/')))],
    answer: ['response.json', JSON.stringify({ session_id: session, inputs, assistant_texts: replies })],
    checks: ['checks.json', JSON.stringify({ ...checkedLoad, case_id: caseId, trace_available: true })],
    judge: ['judge.json', JSON.stringify({ checks: { session_id: judgeSession, route: model, invocation: 'invoked',
      answer_sha256: createHash('sha256').update(judgeText).digest('hex') }, response: decision })],
    judgeTrace: ['judge-trace.jsonl', jsonl([{ session_log: 'judge.jsonl', event: { type: 'session', id: judgeSession } }, ...judgeEvents])],
  }
  const evidencePath = name => `${runPath}/evidence/${caseId}/${name}`
  const sources = Object.fromEntries(Object.entries(evidence).map(([kind, [name, text]]) => [kind, { path: evidencePath(name),
    sha256: createHash('sha256').update(text).digest('hex'), complete: true }]))
  const run = { runId: id, state: 'completed', caseIds: ['U-ASSET-001', caseId], cases: [{ caseId, sources }],
    sealed: true, cleanupComplete: true, inputsPath: lockPath, verdict: businessVerdict,
    source: sourceId, sourceRef: `git:${commit}`, image: sourceDigest, imageFingerprint: before, candidateSha256: before,
    evaluationCasesSha256: before, evaluationDocumentSha256: before }
  const frozen = { case_id: caseId, title, inputs, expected_behavior: expectedBehavior }
  const selected = { case_id: caseId, frozen, contract_changed: false, load_observation: checkedLoad,
    trials: [{ execution_status: 'completed', verdict: businessVerdict }],
    actual_routes: [model, model], review: { reviewed_verdict: businessVerdict },
    raw_evidence: Object.fromEntries(Object.values(evidence).map(([name]) => [name, { path: evidencePath(name), present: true }])) }
  const lock = { run_id: id, source_id: sourceId, source_ref: run.sourceRef, candidate_sha256: before, evaluation_sha256: before,
    evaluation_source: 'source', evaluation_cases: [{ case_id: 'U-ASSET-001' }, frozen] }
  const view = { run_id: id, run_path: runPath, manifest: { status: 'completed' },
    summary: { review_status: 'completed', effective_verdict: businessVerdict },
    source: { source_id: sourceId, source_ref: run.sourceRef, candidate_sha256: before, evaluation_sha256: before,
      evaluation_source: 'source', inputs_lock_path: lockPath }, image: { local_image_id: sourceDigest, image_build_fingerprint: before },
    cases: [{ case_id: 'U-ASSET-001' }, selected] }
  const index = { sealed: true, files: [lockPath, ...Object.values(sources).map(item => item.path)].map(path => ({ path })) }
  const outcome = JSON.parse(JSON.stringify(reviewBaselineCase({ caseId, runtime: selected, trials: selected.trials,
    routes: selected.actual_routes, review: selected.review, sources,
    files: Object.fromEntries(Object.entries(evidence).map(([kind, [, body]]) => [kind, body])) }, model)))
  const parent = { baseline: { runId: id, run, environment: { model }, outcomes: [outcome] } }
  const platform = async (method, data) => {
    assert.equal(data.run_id, id)
    if (method === 'agents/runs/show') return view
    assert.equal(method, 'agents/runs/files')
    return index
  }
  const download = async (runId, path) => {
    assert.equal(runId, id)
    if (path === lockPath) return JSON.stringify(lock)
    return Object.values(evidence).find(([name]) => evidencePath(name) === path)[1]
  }
  return { id, parent, platform, download, lock, outcome }
}

test('已有用例回查封存的两轮回复、原始评审和固定只读 Mock 调用', async () => {
  const { id, parent, platform, download, lock, outcome } = archivedBaselineFixture('passed')
  const proof = await verifyExistingDevelopmentBaseline(parent, platform, download)
  assert.equal(proof.baselineRunId, id)
  assert.equal(proof.outcome.actual.callCount, 1)
  assert.equal(proof.outcome.independentVerdict, 'passed')
  assert.deepEqual(proof.outcome, outcome)
  assert.deepEqual(baselineBusinessIssues([proof.outcome]), [])
  await assert.rejects(verifyExistingDevelopmentBaseline(parent, platform, async (runId, path) =>
    (await download(runId, path)) + '\n'), /回读摘要不同/)
  lock.evaluation_cases[1] = { ...lock.evaluation_cases[1], inputs: ['改变冻结输入'] }
  await assert.rejects(verifyExistingDevelopmentBaseline(parent, platform, download))
})

test('已有用例保留经原始证据复核的业务失败并纳入优化问题', async () => {
  const { parent, platform, download, outcome } = archivedBaselineFixture('failed')
  const proof = await verifyExistingDevelopmentBaseline(parent, platform, download)
  assert.equal(proof.outcome.state, 'pass')
  assert.equal(proof.outcome.actual.callCount, 0)
  assert.equal(proof.outcome.platformVerdict, 'failed')
  assert.equal(proof.outcome.independentVerdict, 'failed')
  assert.deepEqual(baselineBusinessIssues([proof.outcome]), [{ caseId, summary: '原基线未达到业务预期' }])
  outcome.independentVerdict = outcome.platformVerdict = 'passed'
  await assert.rejects(verifyExistingDevelopmentBaseline(parent, platform, download), /封存业务判定不一致/)
})

test('有首轮工具绑定的补跑使用本次 Session 第一条请求和完整轨迹，无绑定的历史补跑不生成凭据', () => {
  const id = 'run-ade3d36c-2d25-42a3-8dca-68096705c922'
  const sessionId = 'session-ade3d36c-2d25-42a3-8dca-68096705c923'
  const required = [publishedAssetTool]
  const run = (first, later, bound = required) => {
    const events = [{ type: 'session', id: sessionId }, ...[first, later].map(names => ({
      type: 'request/header', data: { header: { tools: names.map(name => ({ name })) } },
    }))]
    const trace = events.map(event => JSON.stringify({ session_log: 'session.jsonl', event })).join('\n')
    const traceSha256 = createHash('sha256').update(trace).digest('hex')
    return { runId: id, sealed: { requiredMcpTools: bound }, cases: [{ caseId, runtime: { load_observation: { session_id: sessionId } },
      files: { trace }, sources: { trace: { sha256: traceSha256, complete: true } } }] }
  }
  const good = run(required, [])
  const proof = confirmedCaseToolReceipt(good, required).requiredToolsFirstRequest
  assert.deepEqual(proof, { runId: id, requiredMcpTools: required,
    cases: [{ caseId, sessionId, traceSha256: good.cases[0].sources.trace.sha256 }] })
  assert.throws(() => confirmedCaseToolReceipt(run([], required), required), /实际首轮请求/)
  good.cases[0].sources.trace.complete = false
  assert.throws(() => confirmedCaseToolReceipt(good, required), /完整原生轨迹/)
  const legacy = run([], [])
  delete legacy.sealed.requiredMcpTools
  assert.deepEqual(confirmedCaseToolReceipt(legacy, undefined), {})
  assert.throws(() => confirmedCaseToolReceipt(legacy, required), /封存的首轮必需工具与预览不同/)
  assert.throws(() => confirmedCaseToolReceipt(run(required, []), undefined), /封存的首轮必需工具与预览不同/)
  assert.throws(() => confirmedCaseToolReceipt(run([], [], ['other']), ['other']), /固定只读工具/)
})

test('补跑只接受同批 05 原版、当前用例摘要和独立新 Run 的封存结果', () => {
  const sha = '5'.repeat(64)
  const baseRunId = 'run-ade3d36c-2d25-42a3-8dca-68096705c922'
  const identity = { source: sourceId, sourceRef: `git:${commit}`, candidateSha256: sha, image: `sha256:${sha}`, imageFingerprint: sha }
  const prior = { workspaceId: 'workspace-test', sha256: sha, baseline: { runId: baseRunId, run: identity } }
  const confirmation = { readback: { sha256: sha }, cases: [{ caseId, feedbackId, traceSha256 }] }
  for (const verdict of ['passed', 'failed']) {
    const fixture = archivedBaselineFixture(verdict)
    const { outcome } = fixture
    const run = { ...identity, runId: fixture.id, state: 'completed', cleanupComplete: true, sealed: true, review: 'completed',
      evaluationSource: 'current', evaluationDocumentSha256: sha, inputsSha256: sha, evaluationCasesSha256: sha,
      caseIds: [caseId], cases: fixture.parent.baseline.run.cases, verdict }
    const result = { state: 'pass', mode: 'confirmed-case-replay', workspaceId: prior.workspaceId, baselineRunId: baseRunId,
      baselineReportSha256: sha, baselineReportState: 'pass', exactCurrentDocumentReadback: 'before-and-after', run,
      document: { sha256: sha }, feedback: { feedbackId, traceSha256 }, outcome }
    assert.deepEqual(validateSupplementaryReplay(result, prior, confirmation), { evaluationSha256: sha, runs: [run], outcomes: [outcome] })
    for (const mutated of [{ ...result, mode: 'sealed-case-readback' }, { ...result, baselineReportState: 'blocked' },
      { ...result, run: { ...run, candidateSha256: before } }, { ...result, run: { ...run, runId: baseRunId } },
      { ...result, outcome: { ...outcome, platformVerdict: 'inconclusive' } },
      { ...result, outcome: { ...outcome, evidence: { ...outcome.evidence, trace: { ...outcome.evidence.trace, sha256: sha } } } }]) {
      assert.throws(() => validateSupplementaryReplay(mutated, prior, confirmation))
    }
    const requiredMcpTools = [publishedAssetTool]
    const parent = { ...prior, baseline: { ...prior.baseline, run: { ...identity, requiredMcpTools } } }
    const first = { caseId, sessionId: outcome.actual.sessionId, traceSha256: outcome.evidence.trace.sha256 }
    const receipt = { runId: run.runId, requiredMcpTools, cases: [first] }
    const bound = { ...result, run: { ...run, requiredMcpTools, requiredToolsFirstRequest: receipt } }
    assert.deepEqual(validateSupplementaryReplay(bound, parent, confirmation).runs, [bound.run])
    assert.throws(() => validateSupplementaryReplay(result, parent, confirmation), /继承原版/)
    assert.throws(() => validateSupplementaryReplay(bound, prior, confirmation), /继承原版/)
    for (const invalid of [undefined, { ...receipt, runId: baseRunId }, { ...receipt, requiredMcpTools: [] },
      { ...receipt, cases: [] }, { ...receipt, cases: [{ ...first, sessionId: 'other' }] },
      { ...receipt, cases: [{ ...first, traceSha256: before }] }]) {
      assert.throws(() => validateSupplementaryReplay({ ...bound, run: { ...bound.run, requiredToolsFirstRequest: invalid } },
        parent, confirmation), /继承原版/)
    }
  }
})
