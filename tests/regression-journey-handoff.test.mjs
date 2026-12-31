import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { behaviorCaseIds, behaviorSkillNames } from './assistant-behavior-contract.mts'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { journeyContract, journeyContractVersion } from './journey-deep.mts'
import { firstRequestHasTool, verifyAssetReadOnlySupport } from './read-only-support.mts'
import {
  noOptimizationVersions, readIndependentHoldoutManifest, readRegressionHandoff, regressionExecutionDigest, regressionJourneyCheckpoints,
  regressionMcpTools, verifyOptimizationAssistantEvidence, verifyOptimizationProofs,
} from './regression-journey-handoff.mts'
import { readRegressionResume, regressionBudgetForCases, regressionExecutionPlan, regressionResourceComparison, resumeDevelopmentRun } from './regression-journey.mts'
import { verifyRawRequiredTools } from './regression-private-handoff.mts'

const ids = phase => journeyContract.find(row => row.id === phase).checkpoints.map(row => row.id)
const harness = 'b'.repeat(64)
const document = 'c'.repeat(64)
const holdoutEvaluationSha256 = 'd'.repeat(64)
const sourceRef = 'git:' + 'd'.repeat(40)
const agentId = 'test-agent'
const leftRun = 'run-11111111-1111-4111-8111-111111111111'
const rightRun = 'run-22222222-2222-4222-8222-222222222222'
const baselineRun = 'run-33333333-3333-4333-8333-333333333333'
const identity = { runId: '99999999-0000-4000-8000-000000000007', releaseId: 'test-batch',
  archiveSha256: 'a'.repeat(64), workspaceId: 'workspace-11111111-1111-4111-8111-111111111111' }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-regression-handoff-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (relative, value) => {
    const path = join(root, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(value))
    return path
  }
  return { root, write }
}

function previousReport(state = 'pass') {
  return {
    schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: '07', state, runId: identity.runId,
    journeys: [{ id: '07', state, checkpoints: ids('07').map(id => ({ id, state })) }],
  }
}

test('08 拒绝未通过的 07 和只有源码诊断配对的回执', t => {
  const { root, write } = fixture(t)
  write('07.json', previousReport('blocked'))
  assert.throws(() => readRegressionHandoff(root, '07.json'), /旅程 07 单项通过报告/)
  write('diagnostic.json', { state: 'compared', sameBusinessEffect: true, always: { runId: leftRun }, onFailure: { runId: rightRun } })
  assert.throws(() => readRegressionHandoff(root, 'diagnostic.json'), /旅程 07 单项通过报告/)
})

test('08 开发复验只校验留出清单，并核对 06 的原始清单摘要', t => {
  const { root, write } = fixture(t)
  const content = '## 固定合成用例\n\n#### U-HOLDOUT-001 核对固定台账\n'
  const sha256 = createHash('sha256').update(content).digest('hex')
  const manifest = { evaluation_sha256: sha256, case_ids: ['U-HOLDOUT-001'] }
  const manifestSha256 = createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
  write('manifest.json', manifest)
  const expected = { holdoutEvaluationSha256: sha256, holdoutCaseIds: manifest.case_ids, holdoutManifestSha256: manifestSha256 }
  assert.deepEqual(readIndependentHoldoutManifest(root, expected), { manifestSha256, evaluationSha256: sha256, caseIds: manifest.case_ids })
  assert.throws(() => readIndependentHoldoutManifest(root, { ...expected, holdoutCaseIds: ['U-DEV-001'] }), /冻结摘要/)
  write('manifest.json', { ...manifest, changed: true })
  assert.throws(() => readIndependentHoldoutManifest(root, expected), /冻结摘要/)
})

test('08 只提交已实测、冻结且计量预算明确的只读开发用例', () => {
  const modeHash = sourceDiagnosis => createHash('sha256').update(JSON.stringify({ sourceDiagnosis })).digest('hex')
  const authoredCase = { id: 'U-AUTHORED-001' }
  const candidate = { commit: sourceRef.slice(4), sourceId: `business:${agentId}@${sourceRef.slice(4)}`, platformDigest: `sha256:${harness}` }
  const version = { sourceId: candidate.sourceId, sourceRef, candidateSha256: harness }
  const caseIds = [authoredCase.id, 'U-ASSET-002']
  const input = {
    route: 'optimized',
    source: { source: {
      baseline: { run: { caseIds: [...caseIds] }, resources: { calls: 6, tokens: { total: 500 } } },
      source: { development: { candidate, evaluation: { authoredCase } } },
    } },
    optimization: { baseline: { ...version, executionSha256: modeHash('always') },
      candidate: { ...version, executionSha256: modeHash('on-failure') }, developmentCaseIds: [...caseIds] },
  }
  assert.deepEqual(regressionExecutionPlan(input), {
    authorized: candidate, authoredCase, budget: { calls: 6, tokens: 500 }, leftMode: 'always', rightMode: 'on-failure',
  })
  const rejects = (change, reason) => {
    const altered = structuredClone(input)
    change(altered)
    assert.throws(() => regressionExecutionPlan(altered), reason)
  }
  rejects(value => value.optimization.developmentCaseIds.push('U-MOCK-HOLDOUT-001'), /当前执行范围/)
  rejects(value => value.source.source.baseline.run.caseIds.pop(), /当前执行范围/)
  rejects(value => { value.source.source.baseline.resources.calls = null }, /计量预算/)
  rejects(value => { value.optimization.candidate.candidateSha256 = '1'.repeat(64) }, /当前执行范围/)
  rejects(value => { value.optimization.candidate.executionSha256 = modeHash('always') }, /冻结执行策略/)

  const withSupplement = structuredClone(input)
  withSupplement.source.source.baseline.run.caseIds = [authoredCase.id]
  withSupplement.source.supplementaryRuns = [{ runId: rightRun, caseIds: ['U-ASSET-002'] }]
  assert.deepEqual(regressionExecutionPlan(withSupplement), regressionExecutionPlan(input))

  const withPrograms = structuredClone(input)
  const leftProgram = { root: '/private/old', commit: 'e'.repeat(40), implementation: { 'dsh-eval': '1'.repeat(64) } }
  const rightProgram = { root: '/private/candidate', commit: 'f'.repeat(40), implementation: { 'dsh-eval': '2'.repeat(64) } }
  Object.assign(withPrograms.optimization.baseline, { executionProgram: leftProgram, executionSha256: regressionExecutionDigest('always', leftProgram) })
  Object.assign(withPrograms.optimization.candidate, { executionProgram: rightProgram, executionSha256: regressionExecutionDigest('on-failure', rightProgram) })
  const readiness = { caseId: 'U-ASSET-002', fixedWithFullDiagnosisRunId: 'run-44444444-4444-4444-8444-444444444444' }
  withPrograms.optimization.toolReadiness = readiness
  assert.deepEqual(regressionExecutionPlan(withPrograms), { ...regressionExecutionPlan(input), leftProgram, rightProgram, toolReadiness: readiness })
  delete withPrograms.optimization.baseline.executionProgram
  assert.throws(() => regressionExecutionPlan(withPrograms), /冻结执行策略/)
})

test('08 原版保留超出历史用量的观察，候选和复验仍执行原预算', () => {
  const reference05 = { calls: 52, tokens: 2_890_000 }
  const observed = { calls: 54, tokens: 3_520_000 }
  assert.deepEqual(regressionResourceComparison('baseline', observed, reference05, leftRun), {
    reference05, observed, exceeds: true, excess: { calls: 2, tokens: 630_000 }, use: 'reference',
  })
  assert.throws(() => regressionResourceComparison('candidate', observed, reference05, rightRun), /候选回归超出/)
  assert.throws(() => regressionResourceComparison('candidate', { calls: 51, tokens: 2_890_001 }, reference05, rightRun), /候选回归超出/)
  assert.equal(regressionResourceComparison('candidate', reference05, reference05, rightRun).exceeds, false)
})

test('08 开发集计入已封存的新增用例，原用例复验沿用单独预算', () => {
  const original = { calls: 6, tokens: 500 }
  const originalCases = ['U-BASELINE-001']
  const supplements = [{ runId: baselineRun, caseIds: ['U-ASSET-002'], calls: 4, tokens: 300 }]
  assert.deepEqual(regressionBudgetForCases(originalCases, originalCases, original, supplements), original)
  assert.deepEqual(regressionBudgetForCases(['U-ASSET-002'], originalCases, original, supplements),
    { calls: 4, tokens: 300, supplementaryRunIds: [baselineRun] })
  const budget = regressionBudgetForCases([...originalCases, 'U-ASSET-002'], originalCases, original, supplements)
  assert.deepEqual(budget, { calls: 10, tokens: 800, supplementaryRunIds: [baselineRun] })
  assert.deepEqual(regressionResourceComparison('candidate', { calls: 9, tokens: 700 }, budget, rightRun), {
    reference: { calls: 10, tokens: 800 }, supplementaryRunIds: [baselineRun], observed: { calls: 9, tokens: 700 },
    excess: { calls: 0, tokens: 0 }, exceeds: false, use: 'acceptance',
  })
})

test('08 续跑读取原报告的同请求封存回执，保护活动 Run 和证据摘要', async t => {
  const { root, write } = fixture(t)
  const requiredMcpTools = [publishedAssetTool]
  const source = `business:security-operations-expert@${sourceRef.slice(4)}`
  const caseIds = ['U-ASSET-003']
  const inputsSha256 = '1'.repeat(64), requestSha256 = '2'.repeat(64)
  const preview = { runId: leftRun, inputsSha256, requiredMcpTools }
  const fresh = { preview: { ...preview, runId: rightRun }, request: { source, source_ref: sourceRef, evaluation_source: 'current' },
    requestSha256, caseIds }
  const receipt = { runId: leftRun, requestSha256, candidateSha256: harness, evaluationCasesSha256: document }
  const seal = { runId: leftRun, state: 'completed', sealed: true, cleanupComplete: true, inputsSha256, requiredMcpTools }
  const independent = { runId: leftRun, state: 'pass' }
  const evidenceDir = `old.logs/${identity.runId}`
  const files = {
    'baseline-baseline-preview.json': preview, 'baseline-baseline-operation.json': { runId: leftRun, inputsSha256, requestSha256 },
    'baseline-baseline-status.json': { runId: leftRun, status: 'completed', processFinished: true, cleanupComplete: true },
    'baseline-baseline-submit.json': { verified: true, inputsSha256, first: { receipt }, duplicate: { receipt, via: 'submission' } },
    'baseline-baseline-sealed.json': seal, 'baseline-independent-review.json': independent,
  }
  const evidenceSha256 = Object.fromEntries(Object.entries(files).map(([name, value]) => {
    write(`${evidenceDir}/regression/${name}`, value)
    return [`regression/${name}`, createHash('sha256').update(JSON.stringify(value)).digest('hex')]
  }))
  const prior = { ...identity, sha256: 'f'.repeat(64), environment: 'lab' }
  const { environment, ...handoff } = prior
  const report = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: '08', state: 'inconclusive',
    runId: identity.runId, evidence: evidenceDir, environment: { root }, options: { environment }, evidenceSha256,
    regressionHandoff: { report: '07.json', ...handoff } }
  write('old.json', report)
  write(`${evidenceDir}/report.json`, report)
  const archive = readRegressionResume(join(root, evidenceDir, 'regression'), prior)
  const actual = { run_id: leftRun, status: 'completed', process_finished: true, cleanup_complete: true, run_created: true,
    frozen_inputs_available: true, request_sha256: requestSha256, source, source_ref: sourceRef, evaluation_source: 'current',
    cases: caseIds, candidate_sha256: harness, evaluation_sha256: document }
  const platform = async (method, payload) => {
    assert.equal(method, 'agents/eval/status')
    assert.deepEqual(payload, { run_id: leftRun })
    return actual
  }
  assert.equal((await resumeDevelopmentRun(archive, 'baseline', fresh, platform)).frozen.preview.runId, leftRun)
  assert.equal((await resumeDevelopmentRun(archive, 'key-repeat-1', fresh, platform)).frozen.preview.runId, rightRun)
  const interrupted = { read(name, required) {
    if (/baseline-status\.json|baseline-sealed\.json|independent-review\.json/.test(name)) {
      assert.equal(required, false)
      return
    }
    return archive.read(name, required)
  } }
  const continued = await resumeDevelopmentRun(interrupted, 'baseline', fresh, platform)
  assert.equal(continued.frozen.preview.runId, leftRun)
  assert.equal(continued.previous.sealed, undefined)
  actual.status = 'running'
  await assert.rejects(resumeDevelopmentRun(archive, 'baseline', fresh, platform), { state: 'blocked' })
  actual.process_finished = false
  assert.equal((await resumeDevelopmentRun(interrupted, 'baseline', fresh, platform)).frozen.preview.runId, leftRun)
  actual.status = 'completed'
  actual.process_finished = true
  actual.request_sha256 = '3'.repeat(64)
  await assert.rejects(resumeDevelopmentRun(archive, 'baseline', fresh, platform), /在线 Run 与上次开发冻结请求不符/)
  write(`${evidenceDir}/regression/baseline-baseline-operation.json`, { runId: leftRun })
  await assert.rejects(resumeDevelopmentRun(archive, 'baseline', fresh, platform), /回执的摘要已变化/)

  const retryId = '62948cc1-c13c-4d50-aea9-3b1d5b34ac06'
  const retryDir = `old.logs/${retryId}`
  const command = ['node', 'tests/regression-journey.mts', '--resume-regression', `./${evidenceDir}/regression`]
    .map(item => JSON.stringify(item)).join(' ')
  const retry = { ...report, runId: retryId, evidence: retryDir,
    results: [{ steps: [{ name: 'regression-journey-e2e', command }] }] }
  write('old.json', retry)
  write(`${retryDir}/report.json`, retry)
  assert.equal(readRegressionResume(join(root, evidenceDir, 'regression'), prior).read('baseline-baseline-preview.json').runId, leftRun)
})

test('07 和 08 仅认可与当前私有入口绑定的空资源组', t => {
  const { root, write } = fixture(t)
  const base = new URL('http://172.17.0.1:43499/hep/')
  const entry = { schemaVersion: 1, workspaceId: identity.workspaceId, publicUrl: base.href }
  write('.hep/state/platform-service/public/entry.json', entry)
  write('candidate/harness.yaml', { schema_version: '3.0', loadable_assets: { home: 'dsh-home', profile: 'web' } })
  const profile = 'candidate/dsh-home/profiles/web/cordis.patch.yml'
  const reference = { id: 'soc-readonly', serverName: 'soc-readonly', url: '/mcp/groups/soc-readonly/v2' }
  const writeServers = servers => write(profile, [{ id: 'mcp-session-manager', config: { servers } }])
  writeServers([reference])
  const groups = [{ id: 'soc-readonly', members: [] }]
  const input = { data: root, base, workspaceId: identity.workspaceId, groups, candidatePath: join(root, 'candidate') }
  assert.deepEqual(verifyAssetReadOnlySupport(input), { emptyResourceGroups: ['soc-readonly'] })
  assert.deepEqual(verifyAssetReadOnlySupport({ ...input, groups: [{ id: 'soc-readonly', members: [{}] }] }), { emptyResourceGroups: [] })
  writeServers([reference, { ...reference, id: 'alias' }])
  assert.deepEqual(verifyAssetReadOnlySupport(input), { emptyResourceGroups: [] })
  writeServers([{ ...reference, url: `http://example.invalid${reference.url}` }])
  assert.deepEqual(verifyAssetReadOnlySupport(input), { emptyResourceGroups: [] })
  write('.hep/state/platform-service/public/entry.json', { ...entry, publicUrl: 'http://example.invalid/hep/' })
  assert.throws(() => verifyAssetReadOnlySupport(input), /当前私有平台分组入口/)
})

test('07 和 08 用原生会话首轮请求判断工具是否已经就绪', () => {
  const sessionId = 'session-current'
  const request = (session_log, tools) => ({ session_log, event: { type: 'request/header', data: { header: { tools } } } })
  const available = [{ name: publishedAssetTool }]
  const trace = [request('other', available), { session_log: 'current', event: { type: 'session', id: sessionId } },
    request('current', []), request('current', available)].map(row => JSON.stringify(row)).join('\n')
  assert.equal(firstRequestHasTool(trace, sessionId, publishedAssetTool), false)
  assert.throws(() => firstRequestHasTool(trace, 'different', publishedAssetTool), /根轨迹/)
})

test('08 归档从输入锁和首条原生请求重算必需工具证明', t => {
  const { root, write } = fixture(t)
  const required = [publishedAssetTool]
  const caseId = 'U-ASSET-003', sessionId = 'session-11111111-1111-4111-8111-111111111111'
  const base = `evolution/runs/${leftRun}`, prefix = `${base}/evidence/${caseId}`
  const source = `business:security-operations-expert@${sourceRef.slice(4)}`
  const lock = { run_id: leftRun, source_id: source, source_ref: sourceRef,
    evaluation_cases: [{ case_id: caseId }], required_mcp_tools: required }
  const inputsPath = `${base}/inputs.lock.json`
  write(inputsPath, lock)
  const content = (name, bytes) => {
    const path = `${prefix}/${name}`
    const file = write(path, null)
    writeFileSync(file, bytes)
    return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: Buffer.byteLength(bytes), complete: true }
  }
  const checks = content('checks.json', JSON.stringify({ case_id: caseId, session_id: sessionId }))
  const observed = firstTools => {
    const session_log = 'native-session'
    const header = tools => ({ session_log, event: { type: 'request/header', data: { header: { tools } } } })
    const trace = content('trace.jsonl', [{ session_log, event: { type: 'session', id: sessionId } },
      header(firstTools), header([{ name: publishedAssetTool }])].map(row => JSON.stringify(row)).join('\n'))
    return { runId: leftRun, source, sourceRef, inputsPath, caseIds: [caseId], cases: [{ caseId, sources: { checks, trace } }],
      requiredToolsFirstRequest: { runId: leftRun, requiredMcpTools: required, cases: [{ caseId, sessionId, traceSha256: trace.sha256 }] } }
  }
  const sealed = observed([{ name: publishedAssetTool }])
  assert.doesNotThrow(() => verifyRawRequiredTools(root, sealed, required))
  const withLockedBytes = { ...sealed, inputsFileSha256: createHash('sha256').update(JSON.stringify(lock)).digest('hex') }
  assert.doesNotThrow(() => verifyRawRequiredTools(root, withLockedBytes, required))
  write(inputsPath, { ...lock, extra: 'different serialization' })
  assert.throws(() => verifyRawRequiredTools(root, withLockedBytes, required), /原始输入锁与封存摘要不同/)
  write(inputsPath, { ...lock, required_mcp_tools: [] })
  assert.throws(() => verifyRawRequiredTools(root, sealed, required), /首轮必需工具与 05 不同/)
  write(inputsPath, lock)
  const withLateTool = observed([])
  assert.throws(() => verifyRawRequiredTools(root, withLateTool, required), /实际首轮请求缺少/)
})

test('08 交接必须回读 07 同次原始报告及关联 06', t => {
  const { root, write } = fixture(t)
  const evidence = `07.logs/${identity.runId}`
  const report = { ...previousReport(), evidence, optimizationHandoff: { report: '06.json' } }
  write('07.json', report)
  write(`${evidence}/report.json`, { ...report, optimizationHandoff: { report: 'other-06.json' } })
  assert.throws(() => readRegressionHandoff(root, '07.json'), /同次原始报告不一致/)
  write(`${evidence}/report.json`, report)
  write('06.json', { ...previousReport('blocked'), journeyScope: '06', journeys: [{ id: '06', state: 'blocked', checkpoints: [] }] })
  assert.throws(() => readRegressionHandoff(root, '07.json'), /旅程 06 单项通过报告/)
  assert.throws(() => readRegressionHandoff(root, '06.json'), /旅程 06 单项通过报告/)
})

function proofFixture() {
  const environment = { model: { provider: 'test', model: 'test' }, mcpRevision: '4'.repeat(64) }
  const sourceId = `business:${agentId}@${sourceRef.slice(4)}`
  const left = { sourceId, sourceRef, candidateSha256: harness, programCommit: 'e'.repeat(40), executionSha256: '5'.repeat(64) }
  const right = { ...left, executionSha256: '6'.repeat(64) }
  const source = { ...identity, sha256: 'f'.repeat(64),
    feedback: { developmentCaseIds: ['U-DEV-001'], holdoutCaseIds: ['U-HOLDOUT-001'], holdoutEvaluationSha256, evaluationSha256: document, issues: [] },
    source: { source: { source: { instance: { agentId } } }, baseline: {
      runId: baselineRun, environment, resources: { calls: 3, tokens: { total: 50 } },
      run: { source: sourceId, sourceRef, candidateSha256: harness, image: `sha256:${'7'.repeat(64)}`, caseIds: ['U-DEV-001'] },
    } },
  }
  const use = (version, runId) => ({
    runId, state: 'completed', sealed: true, cleanupComplete: true, source: version.sourceId, sourceRef: version.sourceRef,
    candidateSha256: harness, programCommit: version.programCommit, executionSha256: version.executionSha256,
    inputsSha256: '1'.repeat(64), trace: { sourceSha256: '2'.repeat(64), observedEvents: 3 }, evaluationCasesSha256: '3'.repeat(64),
    evaluationDocumentSha256: document, image: source.source.baseline.run.image, caseIds: ['U-DEV-001'], review: 'completed',
    verdict: 'passed', modelCallsComplete: true, tokenUsageComplete: true, resources: { calls: 1, tokens: { input: 6, output: 4, total: 10 } },
  })
  return { source, proofs: {
    'reproduction-and-scope': { baselineRunId: baselineRun, reproductionRunId: baselineRun, authorizedScope: '固定用例',
      rootCause: '诊断重复', objective: '减少诊断', caseIds: ['U-DEV-001'], diagnosis: { status: 'completed', requiredParts: 3, readParts: 3 } },
    'candidate-generation': { baseline: left, candidate: right, changeSha256: '8'.repeat(64) },
    'development-regression': { caseIds: ['U-DEV-001'], environment, budget: { max_model_calls: 3, max_tokens: 50 }, causalComparable: true,
      left: use(left, leftRun), right: use(right, rightRun) },
    'recover-and-freeze': { baseline: left, candidate: right, changeSha256: '8'.repeat(64), parentReportSha256: source.sha256,
      releaseId: identity.releaseId, archiveSha256: identity.archiveSha256, workspaceId: identity.workspaceId, baselineRunId: baselineRun,
      evaluationSha256: document, developmentCaseIds: ['U-DEV-001'], holdoutCaseIds: ['U-HOLDOUT-001'], holdoutEvaluationSha256,
      recovery: { tested: true, restored: left }, developmentRunIds: [leftRun, rightRun] },
  } }
}

test('08 入口绑定 07 同次开发 Run、实际改动、恢复和独立留出', () => {
  const { source, proofs } = proofFixture()
  assert.deepEqual(verifyOptimizationProofs(source, proofs).developmentRunIds, [leftRun, rightRun])
  assert.deepEqual(verifyOptimizationProofs(source, proofs).holdoutCaseIds, ['U-HOLDOUT-001'])
  const alter = (change, reason) => {
    const modified = structuredClone(proofs)
    change(modified)
    assert.throws(() => verifyOptimizationProofs(source, modified), reason)
  }
  alter(input => { input['recover-and-freeze'].workspaceId = 'other-workspace' }, /06 批次/)
  alter(input => { input['recover-and-freeze'].holdoutEvaluationSha256 = '1'.repeat(64) }, /留出分集/)
  alter(input => { input['recover-and-freeze'].recovery.tested = false }, /失败恢复/)
  alter(input => { input['development-regression'].caseIds.push('U-HOLDOUT-001') }, /仅含开发集/)
  alter(input => { input['development-regression'].right.tokenUsageComplete = false }, /资源计量/)
  alter(input => { input['development-regression'].right.runId = leftRun }, /可比回归/)
  alter(input => { input['development-regression'].right.trace.observedEvents = 0 }, /可比回归/)
})

test('07 对照必须覆盖已封存的补充开发用例，完整资源上限取自原版回执', () => {
  const { source, proofs } = proofFixture()
  const originalCase = source.feedback.developmentCaseIds[0]
  const addedCase = 'U-ASSET-002'
  const runId = 'run-55555555-5555-4555-8555-555555555555'
  const supplement = { runId, caseIds: [addedCase],
    source: source.source.baseline.run.source, sourceRef, candidateSha256: harness, evaluationCasesSha256: '1'.repeat(64) }
  source.supplementaryRuns = [supplement]
  source.feedback.developmentCaseIds.push(addedCase)
  proofs['recover-and-freeze'].developmentCaseIds.push(addedCase)
  assert.throws(() => verifyOptimizationProofs(source, proofs), /开发用例范围/)

  const regression = proofs['development-regression']
  const both = [originalCase, addedCase]
  for (const record of [regression, regression.left, regression.right, proofs['reproduction-and-scope']]) record.caseIds = both
  const supplementReceipt = { ...supplement, calls: 4, tokens: 70 }
  regression.budgetSources = { original: { runId: baselineRun, caseIds: [originalCase], calls: 3, tokens: 50 },
    supplements: [supplementReceipt] }
  regression.budget = { max_model_calls: 7, max_tokens: 120 }
  assert.doesNotThrow(() => verifyOptimizationProofs(source, proofs))
  regression.budget.max_tokens++
  assert.throws(() => verifyOptimizationProofs(source, proofs), /资源预算.*原版/)
  regression.budget.max_tokens--
  supplementReceipt.evaluationCasesSha256 = '2'.repeat(64)
  assert.throws(() => verifyOptimizationProofs(source, proofs), /06.*补充基线/)
})

test('05 固定首轮工具须被 07 配对和 08 各评测侧继承', () => {
  const { source, proofs } = proofFixture()
  const required = [publishedAssetTool]
  const input = { source, route: 'optimized', optimization: {} }
  assert.equal(regressionMcpTools(input, 'candidate'), undefined)
  input.optimization.toolReadiness = { caseId: 'U-ASSET-002' }
  assert.equal(regressionMcpTools(input, 'baseline'), undefined)
  assert.deepEqual(regressionMcpTools(input, 'candidate'), required)
  assert.deepEqual(regressionMcpTools(input, 'holdout'), required)
  delete input.optimization.toolReadiness
  source.source.baseline.run.requiredMcpTools = required
  for (const arm of ['baseline', 'candidate', 'holdout']) assert.deepEqual(regressionMcpTools(input, arm), required)
  assert.deepEqual(regressionMcpTools({ ...input, route: 'no-optimization' }, 'baseline'), required)
  const { left, right } = proofs['development-regression']
  right.requiredMcpTools = required
  assert.throws(() => verifyOptimizationProofs(source, proofs), /首轮工具与 05 基线不一致/)
  left.requiredMcpTools = required
  assert.doesNotThrow(() => verifyOptimizationProofs(source, proofs))
  source.source.baseline.run.requiredMcpTools = ['mcp__another__tool']
  assert.throws(() => regressionMcpTools(input, 'baseline'), /已发布的固定 Mock/)
})

test('07 只改诊断策略时两侧冻结同一评测程序并保留不同执行摘要', () => {
  const { source, proofs } = proofFixture()
  const generation = proofs['candidate-generation']
  const regression = proofs['development-regression']
  const executionProgram = { root: '/private/program', commit: generation.baseline.programCommit,
    implementation: { 'dsh-eval': '1'.repeat(64), 'packages/host/hep-compute-variants/tools/evaluation_contract.py': '2'.repeat(64) } }
  proofs['reproduction-and-scope'].reproductionRunId = leftRun
  for (const [version, run, sourceDiagnosis] of [
    [generation.baseline, regression.left, 'always'], [generation.candidate, regression.right, 'on-failure'],
  ]) {
    const execution = { sourceDiagnosis, executionProgram, executionSha256: regressionExecutionDigest(sourceDiagnosis, executionProgram) }
    Object.assign(version, execution)
    Object.assign(run, execution)
  }
  const result = verifyOptimizationProofs(source, proofs)
  assert.deepEqual(result.baseline.executionProgram, result.candidate.executionProgram)
  assert.notEqual(result.baseline.executionSha256, result.candidate.executionSha256)
  assert.equal(result.toolReadiness, undefined)
})

function toolReadinessProofs() {
  const { source, proofs } = proofFixture()
  const id = 'U-ASSET-002'
  source.feedback.issues = [{ caseId: id, summary: '首轮工具尚未就绪' }]
  source.feedback.developmentCaseIds.push(id)
  source.source.baseline.run.caseIds.push(id)
  const scope = proofs['reproduction-and-scope']
  scope.caseIds.push(id)
  scope.reproductionRunId = leftRun
  scope.toolReadiness = { caseId: id, fixedWithFullDiagnosisRunId: 'run-44444444-4444-4444-8444-444444444444' }
  const generation = proofs['candidate-generation']
  const regression = proofs['development-regression']
  const frozen = proofs['recover-and-freeze']
  frozen.developmentCaseIds.push(id)
  regression.caseIds.push(id)
  for (const [version, run, root, sourceDiagnosis, fileSha] of [
    [generation.baseline, regression.left, '/private/old', 'always', '1'.repeat(64)],
    [generation.candidate, regression.right, '/private/candidate', 'on-failure', '2'.repeat(64)],
  ]) {
    const executionProgram = { root, commit: version.programCommit, implementation: { 'dsh-eval': fileSha } }
    const executionSha256 = regressionExecutionDigest(sourceDiagnosis, executionProgram)
    Object.assign(version, { sourceDiagnosis, executionProgram, executionSha256 })
    Object.assign(run, { sourceDiagnosis, executionProgram, executionSha256, caseIds: [...regression.caseIds] })
  }
  regression.left.verdict = 'failed'
  regression.right.requiredMcpTools = [publishedAssetTool]
  return { source, proofs, scope, generation, regression }
}

test('07 双程序交接须覆盖 06 首轮工具问题并保持三次独立 Run 及执行摘要', () => {
  const { source, proofs, scope, generation } = toolReadinessProofs()
  const result = verifyOptimizationProofs(source, proofs)
  assert.deepEqual(result.toolReadiness, scope.toolReadiness)
  assert.deepEqual(result.developmentRunIds, [leftRun, rightRun])
  assert.deepEqual(result.candidate.executionProgram, generation.candidate.executionProgram)
  const alter = (change, reason) => {
    const modified = structuredClone(proofs)
    change(modified)
    assert.throws(() => verifyOptimizationProofs(source, modified), reason)
  }
  alter(input => { input['reproduction-and-scope'].caseIds.pop() }, /覆盖 06 待解决问题/)
  alter(input => { input['development-regression'].caseIds.pop() }, /覆盖 06 待解决问题/)
  alter(input => { input['reproduction-and-scope'].reproductionRunId = baselineRun }, /实际复现/)
  alter(input => { input['reproduction-and-scope'].toolReadiness.fixedWithFullDiagnosisRunId = rightRun }, /修复对照/)
  alter(input => { input['development-regression'].left.verdict = 'passed' }, /实际复现/)
  alter(input => { delete input['development-regression'].right.requiredMcpTools }, /修复对照/)
  alter(input => { input['candidate-generation'].candidate.executionProgram.implementation['dsh-eval'] = '3'.repeat(64) }, /冻结执行策略/)
  alter(input => {
    const { baseline, candidate } = input['candidate-generation']
    candidate.executionProgram.implementation = structuredClone(baseline.executionProgram.implementation)
  }, /修复对照/)
})

test('07 同程序根启用首轮等待时须有相同的执行身份及不同的固定工具设置', () => {
  const { source, proofs, scope, generation, regression } = toolReadinessProofs()
  const setCandidateProgram = program => {
    const execution = { programCommit: program.commit, executionProgram: program,
      executionSha256: regressionExecutionDigest('on-failure', program) }
    Object.assign(generation.candidate, execution)
    Object.assign(regression.right, execution)
  }
  const program = generation.baseline.executionProgram
  setCandidateProgram(structuredClone(program))
  const result = verifyOptimizationProofs(source, proofs)
  assert.deepEqual(result.toolReadiness, scope.toolReadiness)
  assert.deepEqual(result.baseline.executionProgram, result.candidate.executionProgram)
  regression.left.requiredMcpTools = [publishedAssetTool]
  assert.throws(() => verifyOptimizationProofs(source, proofs), /修复对照/)
  delete regression.left.requiredMcpTools
  setCandidateProgram({ ...program, commit: 'f'.repeat(40) })
  assert.throws(() => verifyOptimizationProofs(source, proofs), /修复对照/)
  setCandidateProgram({ ...program, implementation: { 'dsh-eval': '3'.repeat(64) } })
  assert.throws(() => verifyOptimizationProofs(source, proofs), /修复对照/)
})

test('07 附加复核必须绑定原始报告、同次私有安装及实际管理规则和配置', () => {
  const { source } = proofFixture()
  const configuration = { program: '/test/program', data: '/test/manager-workspace/data', manager: '/test/manager',
    selection: { provider: 'test', model: 'test', reasoningEffort: 'low' } }
  source.source.source.source.source = { configuration }
  const loaded = { principlesSha256: '1'.repeat(64), profileSha256: '2'.repeat(64),
    skillSha256: Object.fromEntries(behaviorSkillNames.map(name => [name, '3'.repeat(64)])),
    referenceSha256: Object.fromEntries(['scenarioExamples', 'controlledImprovement', 'glossary'].map(name => [name, '8'.repeat(64)])),
    permissionSha256: '9'.repeat(64) }
  const report = { schemaVersion: 1, mode: 'candidate', state: 'pass', identity: {
    workspaceId: source.workspaceId, programRoot: configuration.program, dataRoot: configuration.data,
    managerHome: configuration.manager, model: configuration.selection, ...loaded,
  }, review: { reviewer: '独立复核人', observationsSha256: '4'.repeat(64), baselineSha256: '5'.repeat(64) },
  cases: behaviorCaseIds.map(id => ({ id, state: 'pass', reason: '已查实际会话与回执' })) }
  const bytes = Buffer.from(JSON.stringify(report))
  const reference = { sha256: createHash('sha256').update(bytes).digest('hex'), ...loaded }
  assert.doesNotThrow(() => verifyOptimizationAssistantEvidence(source, reference, bytes))
  assert.throws(() => verifyOptimizationAssistantEvidence(source, reference, Buffer.concat([bytes, Buffer.from('\n')])), /证据.*摘要不一致/)
  assert.throws(() => verifyOptimizationAssistantEvidence(source, { ...reference, profileSha256: '6'.repeat(64) }, bytes), /Profile/)
  assert.throws(() => verifyOptimizationAssistantEvidence(source, { ...reference, referenceSha256: {} }, bytes), /方法资料摘要/)
  assert.throws(() => verifyOptimizationAssistantEvidence(source, { ...reference, permissionSha256: '0'.repeat(64) }, bytes), /工具权限摘要/)
  assert.throws(() => verifyOptimizationAssistantEvidence({ ...source, workspaceId: 'other-workspace' }, reference, bytes), /workspaceId/)
  assert.throws(() => verifyOptimizationAssistantEvidence(source, { ...reference, principlesSha256: '7'.repeat(64) }, bytes), /principlesSha256/)
  report.cases.find(row => row.id === 'attribution-platform').state = 'inconclusive'
  const changed = Buffer.from(JSON.stringify(report))
  assert.throws(() => verifyOptimizationAssistantEvidence(source,
    { ...reference, sha256: createHash('sha256').update(changed).digest('hex') }, changed), /attribution-platform/)
})

test('06 零问题直达 08 绑定同一已安装且经 05 原始输入锁验证的程序', () => {
  const { source } = proofFixture()
  const program = { root: '/installation/harness-engineering-platform', commit: 'e'.repeat(40), implementation: { 'dsh-eval': '4'.repeat(64) } }
  const installed = { path: program.root, declared: program.commit, actual: program.commit }
  const configuration = { program: program.root }
  const installation = { install: { repositories: [installed] }, release: { repositories: { platform: { commit: program.commit } } } }
  source.source.source.source.source = { configuration, source: { installation } }
  Object.assign(source.source.baseline.run, {
    executionProgram: program, sourceDiagnosis: 'always',
    inputsPath: `evolution/runs/${baselineRun}/inputs.lock.json`, inputsFileSha256: '9'.repeat(64),
  })
  const result = noOptimizationVersions(source)
  assert.deepEqual(result.candidate, result.baseline)
  assert.deepEqual(result.baseline.executionProgram, program)
  assert.equal(result.baseline.executionSha256, regressionExecutionDigest('always', program))
  assert.equal(result.baseline.sourceId, source.source.baseline.run.source)
  assert.equal(result.baseline.candidateSha256, harness)
  assert.deepEqual(result.developmentRunIds, [])
  for (const change of [
    value => { delete value.source.baseline.run.executionProgram },
    value => { delete value.source.baseline.run.inputsFileSha256 },
    value => { value.source.baseline.run.inputsPath = 'evolution/runs/another/inputs.lock.json' },
    value => { value.source.baseline.run.sourceDiagnosis = 'on-failure' },
    value => { value.source.baseline.run.executionProgram.commit = 'a'.repeat(40) },
    value => { value.source.baseline.run.executionProgram.root = '/somewhere-else' },
    value => { value.source.source.source.source.source.installation.install.repositories[0].actual = 'a'.repeat(40) },
  ]) {
    const changed = structuredClone(source)
    change(changed)
    assert.throws(() => noOptimizationVersions(changed), /05 原始 Run 输入锁/)
  }
  source.feedback.issues.push({ caseId: 'U-DEV-001', summary: '仍需复核' })
  assert.throws(() => noOptimizationVersions(source), /存在待优化问题/)
})

test('07 复现只接收已完整读取的正数源码分片', () => {
  const { source, proofs } = proofFixture()
  for (const diagnosis of [undefined, { status: 'incomplete', requiredParts: 2, readParts: 2 },
    { status: 'completed', requiredParts: 0, readParts: 0 }, { status: 'completed', requiredParts: 2, readParts: 1 },
    { status: 'completed', requiredParts: 0.5, readParts: 0.5 }]) {
    proofs['reproduction-and-scope'].diagnosis = diagnosis
    assert.throws(() => verifyOptimizationProofs(source, proofs), /已完成源码诊断/)
  }
})

test('08 子回执证据不足可回查，局部探针无法声明通过', t => {
  const { root, write } = fixture(t)
  const checkpoints = ids('08').map(id => ({ id, state: 'pass', evidence: [`${id}.json`] }))
  const receipt = { journey: '08', state: 'pass', handoff: identity, mode: 'probe', checkpoints }
  for (const checkpoint of checkpoints) write(`regression/${checkpoint.evidence[0]}`, { example: true })
  write('regression/result.json', receipt)
  assert.throws(() => regressionJourneyCheckpoints(root, identity, 'pass'), /缺少同次正式全量回归/)
  write('regression/result.json', { journey: '08', state: 'blocked', handoff: identity, checkpoints: [],
    failure: { message: '未冻结正式候选' } })
  assert.deepEqual(regressionJourneyCheckpoints(root, identity, 'blocked'), { checkpoints: [], reason: '未冻结正式候选' })
})
