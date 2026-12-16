import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { deepSeekFlash1017 } from './configuration-settings.mts'
import { evolutionContinuationIndexFile, readEvolutionContinuation, resumeEvolutionContinuation, sealEvolutionContinuation } from './evolution-journey-evidence.mts'
import { evolvedReplySha256, readEvolutionRegressionEvidence } from './evolution-journey-redelivery.mts'

const hash = digit => digit.repeat(64)
const newCommit = 'a'.repeat(40)
const sourceId = `business:security-operations-expert-mock@${newCommit}`
const oldSource = `business:security-operations-expert-mock@${'b'.repeat(40)}`
const input = { id: 'feedback-input', feedbackId: 'feedback-id', feedbackBinding: {}, sourceId: oldSource,
  runtimeId: hash('1'), requestId: 'run-request-11', traceSha256: hash('2') }
const version = { sourceId: oldSource, candidateSha256: hash('3'), programCommit: 'd'.repeat(40), executionSha256: hash('4') }
const image = `sha256:${hash('5')}`
const imageFingerprint = `sha256:${hash('6')}`
const name = 'zz-test-12-mock'
const assetSha256 = hash('7')
const entry = 'http://127.0.0.1:19000/agents/security-operations-expert-mock/instances/zz-test-12-mock/'
const source = { sha256: hash('8'), workspaceId: 'workspace-test', releaseId: 'test-release', inputs: [input],
  selection: { version, caseIds: ['U-ASSET-003', 'U-ASSET-005'], holdoutCaseIds: ['U-ASSET-005'], runId: 'previous-run', image, imageFingerprint },
  delivery: { hosted: { instanceId: name } } }
const readback = { caseId: 'U-ASSET-004', evaluationSha256: hash('9'), case: { title: '固定 Mock 单资产三字段' } }
const readbacks = { sourceReportSha256: source.sha256, observations: [{ inputId: input.id, readback, feedback: { id: input.feedbackId } }] }

function evidence(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-evolution-evidence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scope = { adoption: join(root, 'adoption'), regression: join(root, 'regression'),
    candidate: join(root, 'candidate.json'), redelivery: join(root, 'redelivery') }
  const checkout = join(root, 'zz-test-12-checkout')
  mkdirSync(checkout)
  const write = (file, value) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value))
  }
  const adopted = { ...readback, inputId: input.id, state: 'applied', sourceReportSha256: source.sha256,
    workspaceId: source.workspaceId, releaseId: source.releaseId, sourceId: oldSource, approvedCandidate: newCommit,
    feedbackId: input.feedbackId, runtimeId: input.runtimeId, requestId: input.requestId, traceSha256: input.traceSha256 }
  const adoption = join(scope.adoption, 'result.json')
  write(adoption, adopted)
  write(join(scope.adoption, 'readbacks.json'), readbacks)
  write(scope.candidate, { candidate: { sha: newCommit, checkout, branch: 'zz-test-12-candidate' } })
  const runId = 'new-run'
  write(join(scope.regression, 'sealed.json'), { process: {}, sealed: { ...version, source: sourceId, sourceRef: `git:${newCommit}`,
    runId, originWorkspaceId: source.workspaceId, workspaceId: 'independent-workspace', state: 'completed', verdict: 'passed',
    sealed: true, cleanupComplete: true, candidateSha256: assetSha256, image, imageFingerprint, modelCallsComplete: true,
    tokenUsageComplete: true, trace: { sourceSha256: hash('a') }, independentEvaluation: {}, review: 'completed',
    caseIds: ['U-ASSET-003', 'U-ASSET-004', 'U-ASSET-005'], resources: { calls: 2, tokens: { total: 250 } } } })
  write(join(scope.regression, 'result.json'), { state: 'observed', runId, addition: { passed: true }, previousDevelopment: 'pass',
    holdout: [{ caseId: 'U-ASSET-005', exactReadVerified: true, platformVerdict: 'passed' }] })
  const arm = { runId, traceSha256: hash('b'), usage: { targetRequests: 1, tokens: 100 } }
  write(join(scope.regression, 'preflight.json'), { source: sourceId, reusedPrevious08RunId: source.selection.runId, pairReady: true,
    developmentQualification: { source: sourceId, caseId: readback.caseId, sameInputSha256: hash('c'), reference: arm, candidate: arm } })
  const results = ['trial', 'rollback', 'redeploy'].map((stage, index) => {
    const selected = index === 1 ? oldSource : sourceId
    const containerId = hash(String(index + 2))
    const loadedDigest = `sha256:${hash('d')}`
    const requestId = `${stage}-request`
    const tool = { assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false }
    const business = { instance: name, gatewayUrl: entry, sourceId: selected, harnessContainerId: containerId, harnessDigest: loadedDigest,
      sessionId: 'session-mock', requestId, turnEnd: 'completed', replyVerified: true, modelError: false, modelRoutes: [deepSeekFlash1017],
      tool, calls: [{ name: 'fixed-mock-asset-tool' }], replySha256: evolvedReplySha256 }
    const value = { source: selected, image, workspaceId: source.workspaceId, containerId, loadedDigest, business,
      sourceDigest: `sha256:${index === 1 ? version.candidateSha256 : assetSha256}` }
    write(join(scope.redelivery, stage, 'hosted-business.json'), value)
    write(join(scope.redelivery, stage, 'hosted-start.json'), { ok: true, operation: 'restart', name })
    write(join(scope.redelivery, stage, 'hosted-runtime.json'), { containerId, loadedDigest })
    write(join(scope.redelivery, stage, 'native-turn.json'), business)
    return { stage, previousRuntimeId: hash(String(index + 1)), ...value }
  })
  const final = results.at(-1)
  write(join(scope.redelivery, 'result.json'), { state: 'pass', sourceReportSha256: source.sha256, workspaceId: source.workspaceId,
    releaseId: source.releaseId, newRunId: runId, source: sourceId, previous: oldSource, entry, homeIdentity: '1:2', results,
    handoff: { instanceId: name, runtimeId: final.containerId, sessionId: final.business.sessionId, requestId: final.business.requestId,
      receivedResultSha256: final.business.replySha256 } })
  write(join(scope.redelivery, 'preflight.json'), { execute: true, sourceReportSha256: source.sha256, workspaceId: source.workspaceId,
    approved: readEvolutionRegressionEvidence(scope.regression, scope.candidate, source), input: { feedbackId: input.feedbackId, runtimeId: input.runtimeId } })
  return { scope, path: join(root, 'continuation.json'), write, adoption, adopted, opened: readbacks }
}

test('再交付自动封存的索引用正式读取器回读，并指向新版本最后一次原生运维请求', t => {
  const { path, scope, opened } = evidence(t)
  const sealed = sealEvolutionContinuation(path, scope, source, opened)
  assert.deepEqual(readEvolutionContinuation(path, source, opened), sealed)
  const index = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(index.sourceReportSha256, source.sha256)
  assert.equal(Object.keys(index.evidenceSha256).length, 19)
  assert.equal(sealed.operations.source, sourceId)
  assert.equal(sealed.operations.requestId, 'redeploy-request')
  assert.throws(() => sealEvolutionContinuation(path, scope, source, opened), /EEXIST/)
})

test('索引拒绝错误采纳证据，封存后改动任何已绑定的原件均不能回读', t => {
  const fixture = evidence(t)
  const { path, scope, opened, adoption, adopted, write } = fixture
  write(adoption, { ...adopted, requestId: 'different-request' })
  assert.throws(() => sealEvolutionContinuation(path, scope, source, opened), /原业务请求不一致/)
  assert.equal(existsSync(path), false)
  write(adoption, adopted)
  sealEvolutionContinuation(path, scope, source, opened)
  write(adoption, { ...adopted, note: '实际证据字节与封存时不同' })
  assert.throws(() => readEvolutionContinuation(path, source, opened), /封存时的原件摘要/)
})

test('再次进入已有成功的三段切换目录时只补写并重复回读同一续跑索引', t => {
  const { scope, opened } = evidence(t)
  const output = join(scope.redelivery, evolutionContinuationIndexFile)
  const resultFile = join(scope.redelivery, 'result.json')
  const originals = [resultFile, ...['trial', 'rollback', 'redeploy'].map(stage => join(scope.redelivery, stage, 'native-turn.json'))]
  const before = originals.map(file => readFileSync(file, 'utf8'))
  assert.equal(existsSync(output), false)
  const first = resumeEvolutionContinuation(scope, source, opened)
  assert.equal(first.operations.requestId, 'redeploy-request')
  assert.deepEqual(resumeEvolutionContinuation(scope, source, opened), first)
  assert.deepEqual(originals.map(file => readFileSync(file, 'utf8')), before)
})

test('再交付结果缺失、阶段缺失或执行预检漂移时，续跑拒绝封存', t => {
  const absent = evidence(t)
  rmSync(join(absent.scope.redelivery, 'result.json'))
  assert.throws(() => resumeEvolutionContinuation(absent.scope, source, absent.opened), /result.json/)
  assert.equal(existsSync(join(absent.scope.redelivery, evolutionContinuationIndexFile)), false)

  const incomplete = evidence(t)
  rmSync(join(incomplete.scope.redelivery, 'rollback', 'native-turn.json'))
  assert.throws(() => resumeEvolutionContinuation(incomplete.scope, source, incomplete.opened), /native-turn.json/)
  assert.equal(existsSync(join(incomplete.scope.redelivery, evolutionContinuationIndexFile)), false)

  const changed = evidence(t)
  const intent = join(changed.scope.redelivery, 'preflight.json')
  const saved = JSON.parse(readFileSync(intent, 'utf8'))
  changed.write(intent, { ...saved, input: { ...saved.input, runtimeId: hash('0') } })
  assert.throws(() => resumeEvolutionContinuation(changed.scope, source, changed.opened), /原执行预检/)
  assert.equal(existsSync(join(changed.scope.redelivery, evolutionContinuationIndexFile)), false)
})
