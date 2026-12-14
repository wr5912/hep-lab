import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deepSeekFlash1017 } from './configuration-settings.mts'
import { evolvedReplySha256, readEvolutionRegressionEvidence } from './evolution-journey-redelivery.mts'
import type { observeEvolutionCaseReadbacks, readEvolutionHandoff } from './evolution-journey-handoff.mts'
import { checkpointEvidence } from './journey-checks.mts'

type Handoff = ReturnType<typeof readEvolutionHandoff>
type CaseReadbacks = Awaited<ReturnType<typeof observeEvolutionCaseReadbacks>>
type ContinuationPaths = { adoption: string; regression: string; candidate: string; redelivery: string }
type FixedCandidate = ReturnType<typeof readEvolutionRegressionEvidence>['candidate']
const containerId = /^[a-f0-9]{64}$/

function receipt(path: string) {
  const file = resolve(path)
  assert.equal(checkpointEvidence(dirname(file), basename(file)), file)
  const bytes = readFileSync(file)
  return { path: file, sha256: createHash('sha256').update(bytes).digest('hex'), value: JSON.parse(bytes.toString('utf8')) }
}

function continuationPaths(scope: ContinuationPaths): ContinuationPaths {
  return { adoption: resolve(scope.adoption), regression: resolve(scope.regression),
    candidate: resolve(scope.candidate), redelivery: resolve(scope.redelivery) }
}

export function readEvolutionAdoptionEvidence(directory: string, source: Handoff, readbacks: CaseReadbacks, candidate: FixedCandidate) {
  assert.equal(readbacks.sourceReportSha256, source.sha256, '旅程 12 实际用例须来自同一次正式运维')
  const adoption = receipt(join(directory, 'result.json'))
  const savedReadbacks = receipt(join(directory, 'readbacks.json'))
  const adopted = adoption.value
  const { readback, feedback } = readbacks.observations.find(row => row.inputId === adopted.inputId) ?? {}
  const input = source.inputs.find(row => row.id === adopted.inputId)
  assert.ok(input?.feedbackBinding && readback && feedback && isDeepStrictEqual(readbacks, savedReadbacks.value)
    && adopted.state === 'applied' && adopted.sourceReportSha256 === source.sha256 && adopted.workspaceId === source.workspaceId
    && adopted.releaseId === source.releaseId && adopted.sourceId === input.sourceId && adopted.feedbackId === input.feedbackId
    && adopted.runtimeId === input.runtimeId && adopted.requestId === input.requestId && adopted.traceSha256 === input.traceSha256
    && adopted.evaluationSha256 === readback.evaluationSha256 && adopted.caseId === readback.caseId && adopted.caseId === 'U-ASSET-004'
    && isDeepStrictEqual(adopted.case, readback.case), '运维反馈的采纳、正式用例或回读与原业务请求不一致')
  if (adopted.approvedCandidate !== candidate.sha) {
    assert.match(adopted.approvedCandidate, /^[a-f0-9]{40}$/)
    assert.equal(adopted.evaluationPath, 'agents/security-operations-expert-mock/evaluation.md')
    const git = (...args: string[]) => execFileSync('git', ['-C', candidate.checkout, ...args], { timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    git('merge-base', '--is-ancestor', adopted.approvedCandidate, candidate.sha)
    assert.ok(git('show', `${adopted.approvedCandidate}:${adopted.evaluationPath}`)
      .equals(git('show', `${candidate.sha}:${adopted.evaluationPath}`)), '最终候选变更了已确认的反馈用例文件')
  }
  return { adoption, adopted, input, savedReadbacks }
}

function observeContinuation(scope: ContinuationPaths, source: Handoff, readbacks: CaseReadbacks) {
  const regression = readEvolutionRegressionEvidence(scope.regression, scope.candidate, source)
  const { sourceId, candidate, sealed, comparison } = regression
  const { adoption, adopted, input, savedReadbacks } = readEvolutionAdoptionEvidence(scope.adoption, source, readbacks, candidate)
  const redelivery = receipt(join(scope.redelivery, 'result.json'))
  const { results, handoff, previous, entry, homeIdentity } = redelivery.value
  assert.ok(redelivery.value.state === 'pass' && redelivery.value.sourceReportSha256 === source.sha256
    && redelivery.value.workspaceId === source.workspaceId && redelivery.value.releaseId === source.releaseId
    && redelivery.value.newRunId === sealed.runId && redelivery.value.source === sourceId && previous === source.selection.version.sourceId
    && handoff.instanceId === source.delivery.hosted.instanceId && typeof entry === 'string'
    && /^\d+:\d+$/.test(homeIdentity) && results?.length === 3, '重新交付与正式运维、全量复核或原业务实例不一致')

  const native = ['trial', 'rollback', 'redeploy'].map((stage, i) => {
    const expectedSource = i === 1 ? previous : sourceId
    const { stage: actualStage, previousRuntimeId, ...value } = results[i]
    const business = receipt(join(scope.redelivery, stage, 'hosted-business.json'))
    const operation = receipt(join(scope.redelivery, stage, 'hosted-start.json'))
    const runtime = receipt(join(scope.redelivery, stage, 'hosted-runtime.json'))
    const request = receipt(join(scope.redelivery, stage, 'native-turn.json'))
    const turn = request.value
    assert.ok(actualStage === stage && isDeepStrictEqual(value, business.value) && isDeepStrictEqual(value.business, turn)
      && value.source === expectedSource && value.workspaceId === source.workspaceId && value.image === source.selection.image
      && value.sourceDigest === `sha256:${i === 1 ? source.selection.version.candidateSha256 : sealed.candidateSha256}`
      && containerId.test(value.containerId) && runtime.value.containerId === value.containerId && runtime.value.loadedDigest === value.loadedDigest
      && previousRuntimeId === (i === 0 ? input.runtimeId : results[i - 1].containerId) && previousRuntimeId !== value.containerId
      && operation.value.ok === true && operation.value.operation === 'restart' && operation.value.name === handoff.instanceId
      && turn.gatewayUrl === entry && turn.sourceId === expectedSource && turn.instance === handoff.instanceId
      && turn.harnessContainerId === value.containerId && turn.harnessDigest === value.loadedDigest
      && turn.turnEnd === 'completed' && turn.replyVerified && turn.modelError === false && turn.modelRoutes?.length > 0
      && turn.modelRoutes.every((route: unknown) => isDeepStrictEqual(route, deepSeekFlash1017))
      && turn.calls?.length === 1 && turn.tool?.assetId === 9106 && turn.tool?.hostname === 'mock-app'
      && turn.tool?.simulated === true && turn.tool?.sideEffect === false && (i === 1 || turn.replySha256 === evolvedReplySha256),
    `重新交付的 ${stage} 原生请求、装载版本、工具结果或受控切换回执不一致`)
    return { stage, source: value.source, loadedDigest: value.loadedDigest, runtimeId: value.containerId, previousRuntimeId,
      sessionId: turn.sessionId, requestId: turn.requestId, ...(turn.replySha256 ? { receivedResultSha256: turn.replySha256 } : {}),
      evidence: [business, operation, runtime, request].map(({ path, sha256 }) => ({ path, sha256 })) }
  })
  const final = native[2]
  assert.ok(final.runtimeId === handoff.runtimeId && final.sessionId === handoff.sessionId && final.requestId === handoff.requestId
    && final.receivedResultSha256 === handoff.receivedResultSha256, '运维接续必须使用新版本最后一次实际业务请求')
  const observedRegression = [regression.result, regression.closure, regression.preview]
  const files = [adoption, savedReadbacks, regression.origin, ...observedRegression, redelivery, ...native.flatMap(stage => stage.evidence)]
  return {
    evidenceSha256: Object.fromEntries(files.map(({ path, sha256 }) => [path, sha256])),
    proof: { adoption: { path: adoption.path, sha256: adoption.sha256, caseId: adopted.caseId,
      feedbackId: adopted.feedbackId, evaluationSha256: adopted.evaluationSha256, candidateProofSha256: regression.origin.sha256 },
      regression: { runId: sealed.runId, sourceId, caseIds: sealed.caseIds, holdoutCaseIds: source.selection.holdoutCaseIds,
        resources: sealed.resources, traceSha256: sealed.trace.sourceSha256, previousRunId: source.selection.runId,
        observed: observedRegression, comparison },
      deployment: { path: redelivery.path, sha256: redelivery.sha256, entry, image: source.selection.image, homeIdentity, sequence: native },
      operations: { ...handoff, source: sourceId, loadedDigest: final.loadedDigest, businessEntry: entry, workspaceId: source.workspaceId } },
  }
}

export function readEvolutionContinuation(path: string, source: Handoff, readbacks: CaseReadbacks) {
  const index = receipt(path)
  const scope = index.value
  assert.ok(scope.schemaVersion === 1 && scope.sourceReportSha256 === source.sha256, '旅程 12 证据须来自同一次正式运维')
  const { proof, evidenceSha256 } = observeContinuation(scope, source, readbacks)
  if (scope.evidenceSha256 !== undefined) {
    assert.deepEqual(scope.evidenceSha256, evidenceSha256, '旅程 12 封存时的原件摘要已变化')
  }
  return { index: { path: index.path, sha256: index.sha256 }, ...proof }
}

export function sealEvolutionContinuation(path: string, scope: ContinuationPaths, source: Handoff, readbacks: CaseReadbacks) {
  const target = resolve(path)
  assert.equal(realpathSync(dirname(target)), dirname(target), '续跑索引目录不能经由链接')
  const paths = continuationPaths(scope)
  const { proof, evidenceSha256 } = observeContinuation(paths, source, readbacks)
  const bytes = JSON.stringify({ schemaVersion: 1, sourceReportSha256: source.sha256, ...paths, evidenceSha256 }, null, 2) + '\n'
  writeFileSync(target, bytes, { mode: 0o600, flag: 'wx' })
  return { index: { path: target, sha256: createHash('sha256').update(bytes).digest('hex') }, ...proof }
}

/** 再交付结果已经落盘时，只核对原请求并封存或验证索引。 */
export function resumeEvolutionContinuation(scope: ContinuationPaths, source: Handoff, readbacks: CaseReadbacks) {
  const paths = continuationPaths(scope)
  const { value: intent } = receipt(join(paths.redelivery, 'preflight.json'))
  const approved = readEvolutionRegressionEvidence(paths.regression, paths.candidate, source)
  const { input } = readEvolutionAdoptionEvidence(paths.adoption, source, readbacks, approved.candidate)
  assert.ok(intent.execute === true && intent.sourceReportSha256 === source.sha256 && intent.workspaceId === source.workspaceId
    && isDeepStrictEqual(intent.approved, approved) && intent.input?.feedbackId === input.feedbackId && intent.input?.runtimeId === input.runtimeId,
  '续跑输入与原执行预检的反馈、已回归候选或运行代次不一致')
  const path = join(paths.redelivery, evolutionContinuationIndexFile)
  try {
    return sealEvolutionContinuation(path, paths, source, readbacks)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const current = receipt(path).value
    assert.ok(current.evidenceSha256 && Object.entries(paths).every(([key, value]) => current[key] === value),
      '已封存续跑索引与原执行输入不一致')
    return readEvolutionContinuation(path, source, readbacks)
  }
}

export const evolutionContinuationFile = 'iteration-evidence.json'
export const evolutionContinuationIndexFile = 'continuation-input.json'
