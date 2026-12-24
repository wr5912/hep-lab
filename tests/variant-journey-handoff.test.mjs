import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { journeyContract, journeyContractVersion } from './journey-deep.mts'
import { readVariantHandoff, variantJourneyCheckpoints, verifyRegressionProofs } from './variant-journey-handoff.mts'
import { observeArchivedVariantParent, observeVariantParent } from './variant-journey.mts'
import { observeVariantGeneration, readVariantEvidenceIndex } from './variant-journey-continuation.mts'

const ids = phase => journeyContract.find(row => row.id === phase).checkpoints.map(row => row.id)
const evaluationSha256 = 'a'.repeat(64)
const developmentCaseIds = ['U-READ-001', 'U-READ-002']
const holdoutCaseIds = ['U-READ-003']
const caseIds = [...developmentCaseIds, ...holdoutCaseIds]
const archiveSha256 = '7'.repeat(64)
const identity = { runId: '99999999-0000-4000-8000-000000000008', releaseId: 'test-batch', archiveSha256,
  workspaceId: 'workspace-11111111-1111-4111-8111-111111111111' }
const sha = char => char.repeat(64)
const runId = number => `run-11111111-1111-4111-8111-00000000000${number}`

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-variant-handoff-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (relative, value) => {
    const path = join(root, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(value))
    return path
  }
  return { root, write }
}

function report08(state = 'pass') {
  return { schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: '08', state, runId: identity.runId,
    journeys: [{ id: '08', state, checkpoints: ids('08').map(id => ({ id, state })) }] }
}

test('09 拒绝 08 阻塞、局部留出和无变体需求判断', t => {
  const { root, write } = fixture(t)
  write('08.json', report08('blocked'))
  assert.throws(() => readVariantHandoff(root, '08.json'), /旅程 08 单项通过报告.*full-paired-regression.*final-version/)
  write('local.json', { state: 'pass', runId: runId(1), scope: 'local-holdout' })
  assert.throws(() => readVariantHandoff(root, 'local.json'), /旅程 08 单项通过报告/)
  write('skip.json', { state: 'skipped', reason: '无算力优化需求', next: '10' })
  assert.throws(() => readVariantHandoff(root, 'skip.json'), /旅程 08 单项通过报告/)
})

test('09 读取同次 08 原件和正式前序报告', t => {
  const { root, write } = fixture(t)
  const evidence = `08.logs/${identity.runId}`
  const report = { ...report08(), evidence, regressionHandoff: { report: '07.json' } }
  write('08.json', report)
  write(`${evidence}/report.json`, { ...report, regressionHandoff: { report: 'other-07.json' } })
  assert.throws(() => readVariantHandoff(root, '08.json'), /同次原始报告不一致/)
  write(`${evidence}/report.json`, report)
  write('07.json', { ...report08('blocked'), journeyScope: '07' })
  assert.throws(() => readVariantHandoff(root, '08.json'), /旅程 07 单项通过报告/)
})

function proofFixture() {
  const sourceRef = `git:${'d'.repeat(40)}`
  const baseline = { sourceId: `business:fixture@${sourceRef.slice(4)}`, sourceRef, candidateSha256: sha('b'),
    programCommit: 'e'.repeat(40), executionSha256: sha('3') }
  const version = { ...baseline, executionSha256: sha('4') }
  const environment = { model: { provider: 'fixture', model: 'fixture' }, mcpRevision: sha('5') }
  const imageId = `sha256:${sha('6')}`
  const imageFingerprint = `sha256:${sha('8')}`
  const trace = { sourceSha256: sha('9'), observedEvents: 8 }
  const resources = { calls: 3, tokens: { input: 20, output: 10, total: 30 } }
  const pairedDocument = sha('1')
  const holdoutEvaluationSha256 = sha('2')
  const use = (fixed, number, cases, digest) => ({
    runId: runId(number), state: 'completed', sealed: true, cleanupComplete: true,
    source: fixed.sourceId, sourceRef: fixed.sourceRef, candidateSha256: fixed.candidateSha256,
    programCommit: fixed.programCommit, executionSha256: fixed.executionSha256,
    caseIds: cases, inputsSha256: sha('a'), trace, evaluationCasesSha256: sha(digest),
    evaluationDocumentSha256: [1, 2, 5].includes(number) ? pairedDocument : evaluationSha256,
    image: imageId, imageFingerprint, review: 'completed', verdict: 'passed', modelCallsComplete: true, tokenUsageComplete: true, resources,
  })
  const source = { ...identity, sha256: sha('f'), route: 'optimized',
    optimization: { baseline, candidate: version, evaluationSha256, developmentCaseIds, holdoutCaseIds, holdoutEvaluationSha256,
      developmentRunIds: [runId(7), runId(8)] },
    source: { source: { baseline: { environment, runId: runId(6), run: { image: imageId, imageFingerprint },
      coverage: { applicableCaseIds: [developmentCaseIds[0]] } } } },
  }
  const proofs = {
    'full-paired-regression': { caseIds, environment, causalComparable: true, evaluationDocumentSha256: pairedDocument,
      developmentEvaluationSha256: evaluationSha256, holdoutEvaluationSha256,
      left: use(baseline, 1, caseIds, 'c'), right: use(version, 2, caseIds, 'c') },
    'key-scenario-repeat': { caseIds: [developmentCaseIds[0]],
      runs: [use(version, 3, [developmentCaseIds[0]], 'a'), use(version, 4, [developmentCaseIds[0]], 'a')] },
    'independent-holdout': { caseIds: holdoutCaseIds, holdoutEvaluationSha256, runs: [use(version, 5, holdoutCaseIds, 'b')] },
    'quality-and-attribution': { runIds: [1, 2, 3, 4, 5].map(runId), reviewedBy: '独立复核', attribution: '已核对固定差异',
      independentReview: true, noCriticalRegression: true, coverageComplete: true, verdict: 'passed' },
    'final-version': { parentReportSha256: source.sha256, workspaceId: identity.workspaceId, releaseId: identity.releaseId,
      archiveSha256, evaluationSha256: pairedDocument, caseIds, version, baseline, baselineRunId: runId(1), runId: runId(2),
      evaluationCasesSha256: sha('c'), trace, resources },
  }
  return { source, proofs }
}

test('09 接续索引与原生生成回执绑定同一变体、父版和开发 Run', t => {
  const { write } = fixture(t)
  const { source, proofs } = proofFixture()
  const parent = verifyRegressionProofs(source, proofs)
  const input = { ...source, parent }
  const requestId = 'variant-generation-request'
  const sourceId = `business:fixture/variants/VAR-example@${'b'.repeat(40)}`
  const sourcePath = 'agents/fixture/variants/VAR-example'
  const newRun = n => `run-9a111111-1111-4111-8111-${String(n).padStart(12, '0')}`
  const index = {
    schemaVersion: 1, parentReportSha256: input.sha256, sourceId, evaluationSource: parent.version.sourceId,
    generation: { requestId, sessionId: 'session-11111111-1111-4111-8111-000000000001', tuningCaseIds: developmentCaseIds },
    instance: 'zz-test-09-example',
    runs: { parent: newRun(1), variant: newRun(2), holdout: [newRun(3)], exceptions: [newRun(4)], stability: [newRun(5), newRun(6)] },
    review: { reviewedBy: '独立复核', runs: [1, 2, 3, 4, 5, 6].map(n => ({
      runId: newRun(n), inputsSha256: sha('a'), traceSha256: sha('b'), verdict: 'passed',
    })) },
  }
  const valid = readVariantEvidenceIndex(write('index.json', index), input)
  const body = { request_id: requestId, status: 'registered', fixed_source_id: sourceId, source_path: sourcePath,
    parent_source_id: parent.version.sourceId, parent_sha256: parent.version.candidateSha256,
    built_sha256: sha('a'), compute_tier: 'low', source_run_ids: [parent.repeatRunIds[0]] }
  const events = [
    { seq: 0, type: 'plugin:harness-platform/assistant', data: { kind: 'submission', state: 'pending',
      owner_session_id: valid.generation.sessionId, request_id: requestId, native_request_id: 'native-09' } },
    { seq: 1, type: 'user/message', data: { source: { rpcId: 'native-09' } } },
    { seq: 2, type: 'request/header', data: {} },
    { seq: 3, type: 'tool/call', data: { name: 'platform_agents', callId: 'read', arguments: {
      action: 'runs/show', input: { run_id: body.source_run_ids[0] },
    } } },
    { seq: 4, type: 'tool/call', data: { name: 'platform_agents', callId: 'edit', arguments: {
      action: 'edit/apply', input: { experiment_id: sourceId.split('@')[0] },
    } } },
    { seq: 5, type: 'tool/result', data: { callId: 'edit', meta: { action: 'edit/apply', result: { ok: true } } } },
    { seq: 6, type: 'tool/call', data: { name: 'platform_agents', callId: 'finish', arguments: {
      action: 'compute-variants/finalize', input: { request_id: requestId, expected_candidate_sha256: sha('a') },
    } } },
    { seq: 7, type: 'tool/result', data: { callId: 'finish', meta: { action: 'compute-variants/finalize', result: { ok: true, value: body } } } },
    { seq: 8, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  assert.equal(observeVariantGeneration(events, valid, input, sourcePath, sha('a')).sourceId, sourceId)
  assert.throws(() => observeVariantGeneration(events, valid, input, 'agents/fixture', sha('a')), /自动登记回执/)
  events.find(row => row.data.callId === 'read').data.arguments.input.run_id = parent.holdoutRunIds[0]
  assert.throws(() => observeVariantGeneration(events, valid, input, sourcePath, sha('a')), /调优授权之外/)
  const repeated = { ...index, runs: { ...index.runs, variant: index.runs.parent } }
  assert.throws(() => readVariantEvidenceIndex(write('repeated.json', repeated), input), /独立的新 Run/)
})

test('08 签发证据要求每个评测侧保留 05 首轮工具和逐案原生轨迹', () => {
  const { source, proofs } = proofFixture()
  const required = [publishedAssetTool]
  source.source.source.baseline.run.requiredMcpTools = required
  const { left, right } = proofs['full-paired-regression']
  const repeated = proofs['key-scenario-repeat'].runs
  const reserved = proofs['independent-holdout'].runs
  for (const run of [left, right, ...repeated, ...reserved]) {
    run.requiredMcpTools = required
    run.cases = run.caseIds.map(caseId => ({ caseId, sources: { trace: { complete: true, sha256: sha('e') } } }))
    run.requiredToolsFirstRequest = { runId: run.runId, requiredMcpTools: required,
      cases: run.caseIds.map(caseId => ({ caseId, sessionId: `session-${caseId}`, traceSha256: sha('e') })) }
  }
  assert.doesNotThrow(() => verifyRegressionProofs(source, proofs))
  delete left.requiredMcpTools
  assert.throws(() => verifyRegressionProofs(source, proofs), /封存的首轮工具与 05 基线不一致/)
  left.requiredMcpTools = required
  repeated[1].requiredToolsFirstRequest.cases[0].traceSha256 = sha('f')
  assert.throws(() => verifyRegressionProofs(source, proofs), /必需工具证据未对应本次 Run/)
})

test('09 父版绑定实际评测、稳定性复验、留出及完整计量', () => {
  const { source, proofs } = proofFixture()
  const valid = verifyRegressionProofs(source, proofs)
  assert.equal(valid.runId, runId(2))
  assert.deepEqual(valid.repeatRunIds, [runId(3), runId(4)])
  assert.deepEqual(valid.holdoutRunIds, [runId(5)])
  assert.equal(valid.resources.tokens.total, 30)
  const alter = (mutation, message) => {
    const changed = structuredClone(proofs)
    mutation(changed)
    assert.throws(() => verifyRegressionProofs(source, changed), message)
  }
  alter(p => { p['final-version'].workspaceId = 'other-workspace' }, /前序批次/)
  alter(p => { p['full-paired-regression'].right.verdict = 'failed' }, /全量可比配对/)
  alter(p => { p['full-paired-regression'].right.tokenUsageComplete = false }, /完整资源计量/)
  alter(p => { p['key-scenario-repeat'].runs[1] = p['key-scenario-repeat'].runs[0] }, /独立业务复核/)
  alter(p => { p['independent-holdout'].runs[0].verdict = 'failed' }, /冻结留出集/)
  alter(p => { p['independent-holdout'].holdoutEvaluationSha256 = sha('0') }, /冻结留出集/)
  alter(p => { p['quality-and-attribution'].independentReview = false }, /独立业务复核/)
  alter(p => { p['final-version'].trace = { sourceSha256: sha('1'), observedEvents: 8 } }, /实际轨迹/)
})

test('08 私有全量配对和独立留出绑定实际工作区、固定程序、环境和各自封存资产', () => {
  const { source, proofs } = proofFixture()
  const { baseline, candidate } = source.optimization
  const program = (fixed, root, value) => ({ root, commit: fixed.programCommit, implementation: { 'dsh-eval': sha(value) } })
  Object.assign(baseline, { executionProgram: program(baseline, '/origin/program', 'b'), sourceDiagnosis: 'always' })
  Object.assign(candidate, { executionProgram: program(candidate, '/candidate/program', 'c'), sourceDiagnosis: 'on-failure' })
  const full = proofs['full-paired-regression']
  const execution = { workspaceId: 'workspace-independent-assessor', originWorkspaceId: source.workspaceId,
    setupSha256: sha('4'), modelPolicySha256: sha('5'), runtimeMcpRevision: sha('6'), effectiveMockSha256: sha('7'), verifiedStable: true }
  full.privateExecution = execution
  const bind = (run, version, root, manifestSha256, document) => Object.assign(run, {
    workspaceId: execution.workspaceId, originWorkspaceId: execution.originWorkspaceId, privateExecution: execution,
    modelPolicySha256: execution.modelPolicySha256, reviewPolicySha256: sha('8'), executionProgram: { ...version.executionProgram, root },
    sourceDiagnosis: version.sourceDiagnosis, independentEvaluation: { manifestSha256, evaluationSha256: document },
    evaluationDocumentSha256: document, inputsPath: `evolution/runs/${run.runId}/inputs.lock.json`,
    manifestSha256: sha('a'), inputsFileSha256: sha('b'), fileIndex: { count: 4, sha256: sha('c') },
    sealFiles: Object.fromEntries(['results.jsonl', 'summary.json', 'report.md', 'analysis.json'].map(name => [name, sha('d')])),
  })
  bind(full.left, baseline, '/private/original', sha('0'), full.evaluationDocumentSha256)
  bind(full.right, candidate, '/private/candidate', sha('0'), full.evaluationDocumentSha256)
  bind(proofs['independent-holdout'].runs[0], candidate, '/private/candidate', sha('1'), source.optimization.holdoutEvaluationSha256)
  for (const repeat of proofs['key-scenario-repeat'].runs) repeat.workspaceId = source.workspaceId
  // 正式交接和程序身份分别从 JSON 文件回读。
  const read = () => JSON.parse(JSON.stringify(proofs))
  assert.deepEqual(verifyRegressionProofs(source, read()).privateExecution, execution)
  const alter = (mutation, message) => {
    const changed = read()
    mutation(changed['full-paired-regression'], changed['independent-holdout'].runs[0], changed['key-scenario-repeat'].runs[0])
    assert.throws(() => verifyRegressionProofs(source, changed), message)
  }
  alter(full => { full.privateExecution.workspaceId = source.workspaceId }, /私有评测工作区/)
  alter(full => { full.right.workspaceId = source.workspaceId }, /全量配对的工作区/)
  alter(full => { full.right.privateExecution.runtimeMcpRevision = sha('0') }, /实际评测环境/)
  alter(full => { full.right.modelPolicySha256 = sha('0') }, /实际评测环境/)
  alter(full => { full.right.executionProgram.implementation['dsh-eval'] = sha('0') }, /私有封存资产/)
  alter(full => { delete full.right.manifestSha256 }, /私有封存资产/)
  alter(full => { delete full.privateExecution }, /全量配对的工作区/)
  alter((full, run) => { run.evaluationDocumentSha256 = full.evaluationDocumentSha256 }, /冻结留出集/)
  alter((full, run) => { run.independentEvaluation.manifestSha256 = full.right.independentEvaluation.manifestSha256 }, /留出评测环境/)
  alter((_full, _run, repeat) => { repeat.workspaceId = execution.workspaceId }, /关键场景独立复验/)
})

test('09 从原封存 Run 回读父版和实际计量，冻结索引缺失或计量漂移时拒绝', async () => {
  const { source, proofs } = proofFixture()
  const parent = verifyRegressionProofs(source, proofs)
  const { version, runId, resources } = parent
  const inputsPath = `evolution/runs/${runId}/inputs.lock.json`
  const bodies = {
    'agents/runs/show': { run_id: runId, manifest: { status: 'completed' }, source: {
      source_id: version.sourceId, source_ref: version.sourceRef, candidate_sha256: version.candidateSha256,
      program_origin: { commit: version.programCommit }, evaluation_sha256: parent.evaluationCasesSha256, inputs_lock_path: inputsPath,
    }, image: { local_image_id: parent.image, image_build_fingerprint: parent.imageFingerprint },
    cases: parent.caseIds.map(case_id => ({ case_id })), summary: { review_status: 'completed', effective_verdict: 'passed' } },
    'agents/runs/files': { sealed: true, files: [{ path: inputsPath }] },
    'agents/eval/status': { run_id: runId, status: 'completed', process_finished: true, cleanup_complete: true,
      model_calls_complete: true, token_usage_complete: true, actual_model_calls: resources.calls,
      token_usage: { input_tokens: resources.tokens.input, output_tokens: resources.tokens.output, total_tokens: resources.tokens.total } },
  }
  const platform = async (method, payload) => {
    assert.deepEqual(payload, { run_id: runId })
    assert.ok(Object.hasOwn(bodies, method))
    return bodies[method]
  }
  assert.deepEqual((await observeVariantParent(platform, parent)).developmentRunIds, parent.repeatRunIds)
  bodies['agents/eval/status'].token_usage_complete = false
  await assert.rejects(observeVariantParent(platform, parent), /全量资源计量/)
  bodies['agents/eval/status'].token_usage_complete = true
  bodies['agents/runs/files'].files = [{ path: 'evolution/runs/other/inputs.lock.json' }]
  await assert.rejects(observeVariantParent(platform, parent), /冻结输入索引/)
})

test('09 核对独立工作区的父 Run 封存索引，不依赖开发平台查询', () => {
  const { source, proofs } = proofFixture()
  const privateExecution = { workspaceId: 'workspace-assessor', originWorkspaceId: source.workspaceId,
    setupSha256: sha('1'), modelPolicySha256: sha('2'), runtimeMcpRevision: sha('3'), effectiveMockSha256: sha('4'), verifiedStable: true }
  const parent = { ...verifyRegressionProofs(source, proofs), privateExecution }
  const archive = { workspaceId: privateExecution.workspaceId, runId: parent.runId,
    inputsPath: `evolution/runs/${parent.runId}/inputs.lock.json`, inputsFileSha256: sha('1'), manifestSha256: sha('2'),
    fileIndex: { count: 8, sha256: sha('3') } }
  const observed = observeArchivedVariantParent(archive, parent)
  assert.equal(observed.archiveWorkspaceId, privateExecution.workspaceId)
  assert.equal(observed.fileIndexSha256, archive.fileIndex.sha256)
  assert.deepEqual(observed.resources, parent.resources)
  assert.throws(() => observeArchivedVariantParent({ ...archive, workspaceId: source.workspaceId }, parent), /封存工作区/)
  assert.throws(() => observeArchivedVariantParent({ ...archive, inputsPath: `evolution/runs/${runId(9)}/inputs.lock.json` }, parent))
  assert.throws(() => observeArchivedVariantParent({ ...archive, fileIndex: { count: 0, sha256: sha('3') } }, parent), /原件索引/)
})

test('09 子回执不能用探针代替正式同次证据', t => {
  const { root, write } = fixture(t)
  const checkpoints = ids('09').map(id => ({ id, state: 'pass', evidence: [`${id}.json`] }))
  const receipt = { journey: '09', state: 'pass', handoff: identity, mode: 'probe', checkpoints }
  for (const checkpoint of checkpoints) write(`variant/${checkpoint.evidence[0]}`, { example: true })
  write('variant/result.json', receipt)
  assert.throws(() => variantJourneyCheckpoints(root, identity, 'pass'), /缺少同次正式生成/)
  write('variant/result.json', { journey: '09', state: 'blocked', handoff: identity, checkpoints: [], failure: { message: '无同批父版' } })
  assert.deepEqual(variantJourneyCheckpoints(root, identity, 'blocked'), { checkpoints: [], reason: '无同批父版' })
})
