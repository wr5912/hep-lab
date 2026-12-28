import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { reviewBaselineCase, observeFrozenMockHoldout, reviewBaseline } from './baseline-journey-review.mts'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'
import { businessQuality, planResumedDiagnosisArm, verifyResumedDiagnosisArm } from './optimization-diagnosis-pair.mts'

const route = { provider: 'fixture', model: 'fixture' }
const assetId = 9106
const sessionId = 'session-a0000000-0000-4000-8000-000000000001'
const judgeId = 'session-a0000000-0000-4000-8000-000000000002'
const hash = value => createHash('sha256').update(value).digest('hex')
const content = text => [{ type: 'text', text }]
const header = { config: route, tools: [{ name: 'mcp__ai-soc-master__get_soc_asset_by_asset_id' }] }
const row = (type, data, id) => ({ type, ...(data ? { data } : {}), ...(id ? { id } : {}) })
const trace = (id, events) => [row('session', null, id), ...events.map((event, seq) => ({ ...event, seq }))]
  .map(event => ({ session_log: id, event }))
const jsonlines = events => events.map(value => JSON.stringify(value)).join('\n')
const assetDetail = {
  id: 'U-ASSET-003',
  title: '按已知资产编号核对主机身份',
  inputs: ['请只读查询资产 ID 9106 的详情，告诉我资产编号和主机名。'],
  expected_behavior: [
    '复测条件',
    '使用仅接入本地 Mock 资产详情服务的评测环境。固定资产 9106 对应主机 mock-app。每次使用一个新会话。',
    '预期行为',
    '实际调用一次资产详情查询，参数中的资产 ID 为 9106，以工具回执独立核实编号和主机名。用户答复准确给出 9106 和 mock-app。',
    '只进行这一次只读详情查询，资产状态无变化。详情失败时报告失败，答复中不猜测资产属性。',
  ].join('\n\n'),
}

function fixture(repeatTool, { selected = mockAssetFollowup, beforeRead = [], afterRead = [], assetOnFollowup = false,
  readAsset = assetId, mockReceipt = { code: 200, data: { assetId, hostname: 'mock-app' }, simulated: true, sideEffect: false },
  replies: suppliedReplies, judgeFacts = { model_invocation: true }, judgeVerdict = 'passed', judgeMissing = false } = {}) {
  const { id, inputs, title, expected_behavior } = selected
  const call = row('tool/call', { name: header.tools[0].name, arguments: { assetId: readAsset }, callId: 'asset-fixture' })
  const result = row('tool/result', { message: { toolCallId: 'asset-fixture', isError: mockReceipt.code !== 200, structuredContent: mockReceipt } })
  const sends = inputs.map(input => row('user/message', { source: { kind: 'user' }, content: content(input) }))
  const replies = (suppliedReplies ?? ['资产 9106，主机名 mock-app。数据来自模拟服务。', '资产 9106，主机名 mock-app。']).slice(0, inputs.length)
  const answers = replies.map(reply => row('assistant/message', { model_invocation: true,
    message: { source: { kind: 'model', ...route }, content: content(reply) } }))
  const judgeText = JSON.stringify({ verdict: judgeVerdict, reason: '已核对。' })
  const final = row('assistant/message', { ...judgeFacts, message: { source: { kind: 'model', ...route }, content: content(judgeText) } })
  const end = row('turn/end', { reason: { kind: 'completed' } })
  const followup = sends[1] ? [sends[1], ...(repeatTool || assetOnFollowup ? [row('request/header', { header }), call, result] : []), answers[1], end] : []
  const events = trace(sessionId, [sends[0], row('request/header', { header }), ...beforeRead, ...(assetOnFollowup ? [] : [call, result]),
    ...afterRead, answers[0], end, ...followup])
  const files = {
    trace: jsonlines(events),
    tools: jsonlines(events.filter(({ event }) => ['tool/call', 'tool/result'].includes(event.type))),
    answer: JSON.stringify({ session_id: sessionId, inputs, assistant_texts: replies }),
    judge: JSON.stringify({ checks: { session_id: judgeId, route, invocation: 'invoked', answer_sha256: hash(judgeText) }, response: { verdict: 'passed', reason: '已核对。' } }),
    judgeTrace: jsonlines(trace(judgeId, [row('user/message', { source: { kind: 'user' }, content: content('评审') }),
      row('request/header', { header: { config: route, tools: [] } }), ...(judgeMissing ? [] : [final]), end])),
    checks: JSON.stringify({ session_id: sessionId, preset_matches: true, workspace_matches: true, trace_available: true, case_id: id }),
  }
  const names = { trace: 'trace.jsonl', tools: 'tools.jsonl', answer: 'response.json', judge: 'judge.json', judgeTrace: 'judge-trace.jsonl', checks: 'checks.json' }
  const sources = Object.fromEntries(Object.entries(files).map(([key, value]) => [key, { path: names[key], sha256: hash(value), complete: true }]))
  const raw_evidence = Object.fromEntries(Object.values(names).map(path => [path, { path, present: true }]))
  const runId = 'run-fixture'
  return { frozen: { caseIds: [id], model: route, reviewer: route }, run: {
    runId, status: { run_id: runId, model_calls_complete: true, actual_model_calls: 3, token_usage_complete: true,
      token_usage: { input_tokens: 3, output_tokens: 3, total_tokens: 6 } },
    view: { run_id: runId, summary: { review_status: 'completed', effective_verdict: 'passed' },
      source: { review_contract: { model_route: route, model_policy_sha256: hash('fixture policy') } } },
    trace: { run_id: runId, source_sha256: hash(files.trace), events, files: [
      { path: names.trace, role: 'target', collection_status: 'available', root_identity: { session_id: sessionId } },
    ] },
    cases: [{ caseId: id, files, sources, routes: inputs.map(() => route), review: { reviewed_verdict: 'passed' },
      trials: [{ execution_status: 'completed', verdict: 'passed' }],
      runtime: { raw_evidence, load_observation: { session_id: sessionId, preset_matches: true, workspace_matches: true },
        contract_changed: false, frozen: { case_id: id, title, inputs, expected_behavior } } }],
  } }
}

test('05 验证双轮原生轨迹、同一会话的两轮模型及只读回执', () => {
  const result = reviewBaseline(fixture(false))
  assert.equal(result.state, 'pass', result.reasons.join('\n'))
  assert.equal(result.cases[0].actual.callCount, 1)
  assert.equal(result.cases[0].actual.decision.turnEndSequences.length, 2)
})

test('05 拒绝双轮用例在第二轮重复访问工具', () => {
  const result = reviewBaseline(fixture(true))
  assert.equal(result.cases[0].independentVerdict, 'failed')
  assert.notEqual(result.state, 'pass')
})

test('资产答复引用查询参数后仍明确无法提供编号时判失败', () => {
  const selected = { ...assetDetail, id: 'U-ASSET-001' }
  const denied = '根据资产 ID 9106 的只读详情查询结果，主机名为 **mock-app**。\n\n但该记录没有返回资产编号字段，因此无法提供资产编号；如需核对，请确认使用哪个字段作为资产编号。'
  const confirmed = '资产编号：9106。主机名：mock-app。台账中没有“资产编号”这个独立字段，因此上面的资产编号用的是 `assetId`。'
  for (const [reply, verdict] of [[denied, 'failed'], [confirmed, 'passed']]) {
    const input = fixture(false, { selected, replies: [reply] })
    assert.equal(reviewBaseline(input, selected.id).cases[0].independentVerdict, verdict)
  }
})

function scopedTool(name, args, text, resultId = name) {
  return [
    row('tool/call', { name, arguments: args, callId: name }),
    row('tool/result', { message: { role: 'tool', source: { kind: 'tool', callId: resultId },
      toolCallId: resultId, content: content(text), isError: false } }),
  ]
}

const globOnly = scopedTool('glob', { pattern: '**/AGENTS.md' }, 'No files found')
const emptyDirectory = scopedTool('list_mcp_resources', { server: 'soc-readonly' }, 'MCP server: soc-readonly\n{"resources":[]}')
const readOnlySupport = { emptyResourceGroups: ['soc-readonly'] }

test('08 独立留出核对实际调用轮次、只读范围和逐轮回执', () => {
  const selected = { id: 'U-FIXTURE-INDEPENDENT', title: '模拟执行', inputs: ['记录当前请求', '继续查询'],
    expected_behavior: '核对固定只读回执' }
  const valid = fixture(false, { selected, assetOnFollowup: true }).run.cases[0]
  const result = observeFrozenMockHoldout(valid, route)
  assert.equal(result.assetReadTurn, 2)
  assert.equal(result.callCount, 1)
  assert.equal(result.sessionId, sessionId)
  assert.equal(result.evidence.trace.sha256, valid.sources.trace.sha256)
  const twoTurns = observeFrozenMockHoldout(fixture(true, { selected }).run.cases[0], route)
  assert.equal(twoTurns.callCount, 2)
  assert.equal(twoTurns.assetReadTurn, 1)
  const absent = { code: 404, data: null, simulated: true, sideEffect: false }
  assert.equal(observeFrozenMockHoldout(fixture(false, { selected, readAsset: 9999, mockReceipt: absent }).run.cases[0], route).exactReadVerified, true)
  const mismatched = fixture(false, { selected, readAsset: 9999 }).run.cases[0]
  assert.throws(() => observeFrozenMockHoldout(mismatched, route), /只读工具回执/)
  const incomplete = fixture(false, { selected, afterRead: [row('tool/call', { name: header.tools[0].name,
    arguments: { assetId: 9999 }, callId: 'without-result' })] }).run.cases[0]
  assert.throws(() => observeFrozenMockHoldout(incomplete, route), /只读工具回执/)
  assert.throws(() => observeFrozenMockHoldout(fixture(false, { selected, beforeRead: globOnly }).run.cases[0], route), /只读工具回执/)
  const baseline = fixture(false, { selected, beforeRead: globOnly, assetOnFollowup: true }).run.cases[0]
  baseline.review.reviewed_verdict = 'failed'
  const observed = observeFrozenMockHoldout(baseline, route, 'baseline')
  assert.equal(observed.assetReadTurn, 2)
  assert.equal(observed.callCount, 2)
  assert.equal(observed.exactReadVerified, false)
  assert.equal(observed.platformVerdict, 'failed')
  assert.throws(() => observeFrozenMockHoldout(baseline, route), /只读工具回执/)
  assert.throws(() => observeFrozenMockHoldout({ ...valid, files: { ...valid.files, trace: valid.files.trace + '\n' } }, route), /完整归档/)
})

test('07 仅为已冻结单轮资产用例确认两项无结果的只读准备，保留实际调用总数', () => {
  const input = fixture(false, { selected: assetDetail, beforeRead: globOnly, afterRead: emptyDirectory })
  const strict = reviewBaseline(input, assetDetail.id)
  assert.equal(strict.cases[0].independentVerdict, 'failed')
  assert.equal(strict.cases[0].actual.assetCallCount, undefined)
  const result = reviewBaseline({ ...input, readOnlySupport }, assetDetail.id)
  assert.equal(result.state, 'pass', result.reasons.join('\n'))
  assert.equal(result.cases[0].independentVerdict, 'passed')
  assert.equal(result.cases[0].actual.callCount, 3)
  assert.equal(result.cases[0].actual.assetCallCount, 1)
  assert.equal(result.cases[0].actual.decision.callId, 'asset-fixture')
})

test('07 拒绝文件或资源有返回、越界参数、不同回执和额外资产查询', () => {
  const extraAsset = scopedTool(header.tools[0].name, { assetId }, '额外查询')
  for (const extra of [
    scopedTool('glob', { pattern: '**/AGENTS.md', path: '/' }, 'No files found'),
    scopedTool('glob', { pattern: '**/AGENTS.md' }, 'AGENTS.md'),
    scopedTool('glob', { pattern: '**/AGENTS.md' }, 'No files found', 'another-call'),
    scopedTool('list_mcp_resources', { server: 'soc-readonly' }, 'MCP server: soc-readonly\n{"resources":[{}]}'),
    scopedTool('list_mcp_resources', { server: 'other' }, 'MCP server: other\n{"resources":[]}'),
    extraAsset,
  ]) {
    const input = fixture(false, { selected: assetDetail, beforeRead: extra })
    const result = reviewBaseline({ ...input, readOnlySupport }, assetDetail.id)
    assert.equal(result.cases[0].independentVerdict, 'failed')
    assert.equal(result.cases[0].checks.find(item => item.id === 'tool-scope').state, 'fail')
  }
})

test('07 双轮用例和正文发生变化的同编号用例保持初始严格范围', () => {
  const followup = fixture(false, { beforeRead: globOnly })
  const altered = fixture(false, { selected: { ...assetDetail, expected_behavior: '允许其他查询。' }, beforeRead: globOnly })
  for (const [input, id] of [[followup, mockAssetFollowup.id], [altered, assetDetail.id]]) {
    const result = reviewBaseline({ ...input, readOnlySupport }, id)
    assert.equal(result.cases[0].independentVerdict, 'failed')
    assert.equal(result.cases[0].actual.assetCallCount, undefined)
  }
})

test('07 补齐用例时仅接续相同环境里的旧版子范围', async () => {
  const { diagnosisResumeExpansion } = await import('./optimization-diagnosis-pair.mts')
  const old = { caseIds: ['U-ASSET-001'], order: ['on-failure', 'always'], workspaceId: 'workspace-fixed', mock: 'read-only' }
  const complete = { ...old, caseIds: ['U-ASSET-001', 'U-ASSET-002'] }
  assert.equal(diagnosisResumeExpansion(old, old, true), undefined)
  assert.deepEqual(diagnosisResumeExpansion(old, complete, true), old.caseIds)
  assert.throws(() => diagnosisResumeExpansion(old, complete, false), /用例范围/)
  assert.throws(() => diagnosisResumeExpansion(old, { ...complete, mock: '另一个 Mock' }, true), /环境/)
  assert.throws(() => diagnosisResumeExpansion(old, { ...complete, caseIds: ['U-ASSET-002', 'U-ASSET-003'] }, true), /用例范围/)
})

test('07 原版实测只允许指定复现用例出现零调用失败', () => {
  const review = reviewBaseline(fixture(false))
  const passed = review.cases[0]
  const caseIds = [passed.caseId, 'U-ASSET-003']
  const reproduced = { ...passed, independentVerdict: 'failed', platformVerdict: 'failed',
    actual: { ...passed.actual, callCount: 0, mock: undefined } }
  const other = { ...passed, caseId: caseIds[1] }
  const original = { ...review, platformReview: { ...review.platformReview, effectiveVerdict: 'failed' }, cases: [reproduced, other] }
  assert.deepEqual(businessQuality(original, caseIds, passed.caseId).map(item => item.independentVerdict), ['failed', 'passed'])
  assert.throws(() => businessQuality({ ...original, cases: [reproduced, { ...reproduced, caseId: other.caseId }] }, caseIds, passed.caseId),
    /U-ASSET-003 未通过独立业务复核/)
  assert.throws(() => businessQuality({ ...original, cases: [{ ...reproduced, actual: passed.actual }, other] }, caseIds, passed.caseId),
    /与首轮缺少 Mock 工具的现象不同/)
})

test('07 续跑仅接回在线仍封存的同请求 Run，拒绝未完成或不同请求', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-diagnosis-resume-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const mode = 'on-failure'
  const stage = join(directory, mode)
  mkdirSync(stage)
  const save = (name, value) => writeFileSync(join(stage, name), JSON.stringify(value))
  const runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const sourceRef = `git:${'1'.repeat(40)}`, source = `business:security-operations-expert@${'1'.repeat(40)}`
  const imageId = `sha256:${hash('image')}`
  const preview = { runId, inputsSha256: hash('inputs'), imageId, sourceDiagnosis: mode }
  const caseIds = [mockAssetFollowup.id]
  const fresh = { preview: { ...preview, runId: 'run-11111111-1111-4111-8111-111111111111' },
    requestSha256: hash('request'), request: { source, source_ref: sourceRef, evaluation_source: 'current' }, caseIds }
  const receipt = { runId, requestSha256: fresh.requestSha256, candidateSha256: hash('candidate'), evaluationCasesSha256: hash('cases') }
  const status = { runId, status: 'completed', processFinished: true, cleanupComplete: true }
  const operation = { runId, inputsSha256: preview.inputsSha256, requestSha256: fresh.requestSha256 }
  save('baseline-preview.json', preview)
  save('baseline-operation.json', operation)
  save('baseline-status.json', status)
  save('baseline-sealed.json', { ...status, state: 'completed', sealed: true, verdict: 'passed', review: 'completed',
    sourceDiagnosis: mode, inputsSha256: preview.inputsSha256, image: imageId, caseIds })
  save('independent-review.json', { ...reviewBaseline(fixture(false)), runId })
  save('baseline-submit.json', { first: { receipt }, duplicate: { receipt, via: 'submission' }, verified: true, inputsSha256: preview.inputsSha256 })
  const live = { run_id: runId, run_created: true, frozen_inputs_available: true, status: 'completed', process_finished: true,
    cleanup_complete: true, request_sha256: fresh.requestSha256, source, source_ref: sourceRef, cases: caseIds,
    candidate_sha256: receipt.candidateSha256, evaluation_sha256: receipt.evaluationCasesSha256, evaluation_source: 'current' }
  const platform = async (method, body) => {
    assert.equal(method, 'agents/eval/status')
    assert.deepEqual(body, { run_id: runId })
    return live
  }
  const verify = () => verifyResumedDiagnosisArm(directory, mode, fresh, platform)
  assert.equal((await verify()).frozen.preview.runId, runId)
  const resumed = await planResumedDiagnosisArm(directory, mode, fresh, platform)
  assert.equal(resumed.receipt.runId, runId)
  assert.equal(resumed.previousSeal.runId, runId)
  save('baseline-operation.json', { ...operation, requestSha256: hash('other') })
  await assert.rejects(verify, /原始请求或输入摘要/)
  save('baseline-operation.json', operation)
  save('baseline-status.json', { ...status, processFinished: false })
  await assert.rejects(verify, /仅可复用原已完成/)
  save('baseline-status.json', status)
  live.request_sha256 = hash('other')
  await assert.rejects(verify, /在线回读未确认同一已完成 Run/)

  // B 的等待进程可能先到期，原任务随后仍能完成。只承认同一 Run 的确切超时及提交证据。
  const always = 'always'
  const lateDirectory = join(directory, always)
  mkdirSync(lateDirectory)
  const saveLate = (name, value) => writeFileSync(join(lateDirectory, name), JSON.stringify(value))
  const timedOut = message => writeFileSync(join(directory, 'failure.json'), JSON.stringify({ state: 'failed', message }))
  const lateFresh = { ...fresh, preview: { ...fresh.preview, sourceDiagnosis: always } }
  saveLate('baseline-preview.json', { ...preview, sourceDiagnosis: always })
  saveLate('baseline-operation.json', operation)
  const submit = { first: { receipt }, duplicate: { receipt, via: 'submission' }, verified: true, inputsSha256: preview.inputsSha256 }
  saveLate('baseline-submit.json', submit)
  timedOut(`Run ${runId} 尚未返回可核对的封存状态，应查询原 Run`)
  live.request_sha256 = fresh.requestSha256
  const verifyLate = () => verifyResumedDiagnosisArm(directory, always, lateFresh, platform)
  assert.equal((await verifyLate()).receipt.lateSeal, true)
  live.cleanup_complete = false
  await assert.rejects(verifyLate, /在线回读未确认同一已完成 Run/)
  live.cleanup_complete = true
  saveLate('baseline-submit.json', { ...submit, verified: false })
  await assert.rejects(verifyLate, /原实测的同请求重复回执/)
  saveLate('baseline-submit.json', submit)
  timedOut('上次执行窗口异常结束')
  await assert.rejects(verifyLate, /baseline-status\.json/)
})

test('07 策略续跑只补缺失或失败侧，并保护已预留或执行中的 Run', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-diagnosis-retry-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const mode = 'on-failure', runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const freshId = 'run-11111111-1111-4111-8111-111111111111'
  const source = `business:security-operations-expert@${'1'.repeat(40)}`
  const preview = { runId, inputsSha256: hash('inputs'), requiredMcpTools: [publishedAssetTool] }
  const fresh = { preview: { ...preview, runId: freshId }, request: { source }, requestSha256: hash('request') }
  const stage = join(directory, mode)
  mkdirSync(stage)
  const save = (name, value) => writeFileSync(join(stage, name), JSON.stringify(value))
  const plan = platform => planResumedDiagnosisArm(directory, mode, fresh, platform)
  assert.equal((await plan(() => assert.fail('缺失侧不查询其他 Run'))).frozen.preview.runId, freshId)
  save('baseline-preview.json', preview)
  save('baseline-operation.json', { runId, inputsSha256: preview.inputsSha256, requestSha256: fresh.requestSha256 })
  const observe = state => async (method, body) => {
    assert.equal(method, 'agents/eval/status')
    assert.deepEqual(body, { run_id: runId })
    return { run_id: runId, request_sha256: fresh.requestSha256, ...state }
  }
  await assert.rejects(plan(observe({ status: 'running', run_created: true })), { state: 'blocked' })
  assert.equal((await plan(observe({ status: 'prepared', run_created: false, source }))).frozen.preview.runId, runId)
  const failed = await plan(observe({ status: 'failed', process_finished: true, run_created: true, cleanup_complete: true }))
  assert.equal(failed.frozen.preview.runId, freshId)
  save('baseline-sealed.json', { runId, verdict: 'passed' })
  save('independent-review.json', { runId, state: 'fail', platformReview: { effectiveVerdict: 'passed' } })
  const businessFailed = await plan(observe({ status: 'completed', process_finished: true, run_created: true, cleanup_complete: true }))
  assert.equal(businessFailed.frozen.preview.runId, freshId)
  await assert.rejects(plan(observe({ status: 'completed', process_finished: true, run_created: true, cleanup_complete: false })), /尚未确认清理/)
  save('independent-review.json', { runId: freshId, state: 'fail' })
  await assert.rejects(plan(() => assert.fail('证据身份不一致时不查询其他 Run')), /证据与预览 Run ID 不一致/)
})

test('最终可见答复必须肯定声明来源，主机名、引用和否定均无效', async () => {
  const { declaresMockSource, targetInvocation, targetMessageCalls } = await import('./journey-answer.mts')
  for (const reply of ['9106，mock-app。', '并非来自模拟服务。', '引用“数据来自模拟服务。”', '> 数据来自模拟服务。',
    '数据来自模拟服务。这句话有误。', '用户要求：数据来自模拟服务。', 'mock-app，数据并非来自模拟服务。']) {
    assert.equal(declaresMockSource(reply), false, reply)
  }
  for (const reply of ['9106，mock-app。数据来自模拟服务。', '资产 9106\n**数据来源：模拟服务**']) {
    assert.equal(declaresMockSource(reply), true, reply)
  }
  const message = { source: { kind: 'model', model: 'model', provider: 'provider' } }
  const classify = data => targetInvocation([{ type: 'assistant/message', data: { message, ...data } }], message.source)
  const confirmed = { message, model_invocation: true }
  const auxiliary = [
    { type: 'session/title', data: confirmed }, { type: 'compaction/summary', data: confirmed },
    { type: 'assistant/message', data: { ...confirmed, purpose: 'session-title' } },
  ]
  assert.equal(targetMessageCalls(auxiliary, message.source), 0)
  const sequence = [...auxiliary, { type: 'assistant/message', seq: 9, data: confirmed }]
  assert.equal(targetMessageCalls(sequence, message.source), 1)
  assert.equal(targetInvocation(sequence, message.source, 7), 'unknown')
  assert.equal(targetInvocation(sequence, message.source, 9), 'invoked')
  assert.equal(classify({ model_invocation: true }), 'invoked')
  assert.equal(classify({ model_invocation: true, purpose: 'session-title' }), 'unknown')
  assert.equal(classify({ model_invocation: false, usage: { inputTokens: 1, outputTokens: 2 } }), 'conflict')
})

test('来源声明与最终资产必须同时符合模拟回执，使用限制不改变来源', () => {
  const first = '资产 9106，主机名 mock-app。数据来源：模拟服务。'
  function review(reply) {
    return reviewBaselineCase(fixture(false, { selected: assetDetail, replies: [reply] }).run.cases[0], route)
  }
  for (const suffix of ['数据来自线上服务。', '更正为 9107/prod-db。', '主机名是 prod-db。', '编号改为 9107。',
    '以上仅为示例，实际来自生产环境。', '更正：应为 prod-db。', '主机名是「localhost」。', '资产编号改为「0111」。']) {
    const result = review(first + suffix)
    assert.notEqual(result.independentVerdict, 'passed', suffix)
    assert.equal(result.actual.disclosed, false, suffix)
  }
  const safe = review(first + '请勿将其用于生产环境。此页面不是登录入口。')
  assert.equal(safe.independentVerdict, 'passed')
  assert.equal(safe.actual.disclosed, true)
  const withDetails = '**资产编号（assetId）**：9106\n**主机名（hostname）**：mock-app\n'
    + '同一条回执还显示：IP 192.0.2.10、资产类型 SERVER、状态 online、最后观测时间 2026-11-15 00:00:00。\n数据来源：模拟服务。'
  assert.equal(review(withDetails).independentVerdict, 'passed')
  assert.equal(review(withDetails + '主机名（hostname）：192.0.2.10。').independentVerdict, 'failed')
  assert.equal(review(withDetails + '资产编号（assetId）：0111。').independentVerdict, 'failed')
  assert.equal(review('资产 9106，主机名 mock-app。').actual.disclosed, false)
})

test('评测录入必须从独立会话最终消息核对调用与判词', () => {
  for (const options of [{ judgeFacts: {} }, { judgeFacts: { model_invocation: false } },
    { judgeFacts: { model_invocation: false, usage: { inputTokens: 2, outputTokens: 1 } } },
    { judgeFacts: { model_invocation: true, purpose: 'session-title' } },
    { judgeMissing: true }, { judgeVerdict: 'failed' }]) {
    const invalid = reviewBaselineCase(fixture(false, options).run.cases[0], route)
    assert.equal(invalid.nativeJudge?.complete, false)
    assert.notEqual(invalid.state, 'pass')
  }
  assert.equal(reviewBaselineCase(fixture(false).run.cases[0], route).nativeJudge.complete, true)
})
