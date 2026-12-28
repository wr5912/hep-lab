import assert from 'node:assert/strict'
import { installedRepositoryLayout } from './journey-layout.mts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { publicOutput } from '../tools/package.mts'
import { openPrivatePlatform } from './configuration.mts'
import { readDeliveryHandoff } from './delivery-journey-handoff.mts'
import { switchHostedDeliveryVersions } from './delivery-journey-hosted.mts'
import type { readEvolutionHandoff } from './evolution-journey-handoff.mts'
import { checkpointEvidence } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'

type Handoff = ReturnType<typeof readEvolutionHandoff>
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const revision = /^[a-f0-9]{40}$/
const digest = /^[a-f0-9]{64}$/
export const evolvedReplySha256 = sha('资产编号：9106\n主机名：mock-app\n是否为模拟数据：是')

function receipt(path: string) {
  const file = resolve(path)
  assert.equal(checkpointEvidence(dirname(file), basename(file)), file)
  const bytes = readFileSync(file)
  return { path: file, sha256: sha(bytes), value: JSON.parse(bytes.toString('utf8')) }
}

export function readEvolutionRegressionEvidence(directory: string, candidateFile: string, handoff: Handoff) {
  const result = receipt(join(directory, 'result.json'))
  const closure = receipt(join(directory, 'sealed.json'))
  const origin = receipt(candidateFile)
  const preview = receipt(join(directory, 'preflight.json'))
  const { sealed, process } = closure.value
  const { candidate } = origin.value
  assert.ok(revision.test(candidate.sha) && typeof candidate.checkout === 'string' && /^zz-test-12-/.test(basename(candidate.checkout))
    && realpathSync(candidate.checkout) === candidate.checkout && /^zz-test-12-/.test(candidate.branch), '后继必须为固定隔离 Git 来源')
  const sourceId = `business:security-operations-expert@${candidate.sha}`
  const applicable = [...new Set([...handoff.selection.caseIds, 'U-ASSET-004'])].toSorted()
  const observed = result.value
  assert.ok(sealed?.source === sourceId && sealed.sourceRef === `git:${candidate.sha}` && sealed.originWorkspaceId === handoff.workspaceId
    && sealed.workspaceId !== handoff.workspaceId && sealed.state === 'completed' && sealed.verdict === 'passed'
    && sealed.sealed === true && sealed.cleanupComplete === true && typeof process === 'object' && digest.test(sealed.candidateSha256)
    && sealed.programCommit === handoff.selection.version.programCommit && sealed.executionSha256 === handoff.selection.version.executionSha256
    && sealed.image === handoff.selection.image && sealed.imageFingerprint === handoff.selection.imageFingerprint
    && sealed.modelCallsComplete === true && sealed.tokenUsageComplete === true && sealed.trace && digest.test(sealed.trace.sourceSha256)
    && sealed.independentEvaluation && sealed.review === 'completed' && observed.state === 'observed' && observed.runId === sealed.runId
    && observed.addition?.passed === true && observed.previousDevelopment === 'pass' && observed.holdout?.every((row: any) => row.exactReadVerified && row.platformVerdict === 'passed'),
  '后继缺少同批真实全量回归、资源计量或独立复核')
  assert.deepEqual(sealed.caseIds.toSorted(), applicable)
  assert.deepEqual(observed.holdout.map((row: any) => row.caseId).toSorted(), handoff.selection.holdoutCaseIds.toSorted())
  const comparison = preview.value.developmentQualification
  assert.ok(preview.value.source === sourceId && preview.value.reusedPrevious08RunId === handoff.selection.runId && preview.value.pairReady === true
    && comparison?.source === sourceId && comparison.caseId === 'U-ASSET-004' && digest.test(comparison.sameInputSha256)
    && [comparison.reference, comparison.candidate].every(arm => typeof arm.runId === 'string' && digest.test(arm.traceSha256)
      && Number.isSafeInteger(arm.usage?.targetRequests) && arm.usage.targetRequests > 0 && Number.isSafeInteger(arm.usage?.tokens) && arm.usage.tokens > 0)
    && sealed.resources?.calls > 0 && sealed.resources.tokens?.total > 0, '缺少同一新增用例的参考版本实测或完整资源计量')
  return { sourceId, candidate, sealed, result: { path: result.path, sha256: result.sha256 },
    closure: { path: closure.path, sha256: closure.sha256 }, origin: { path: origin.path, sha256: origin.sha256 },
    preview: { path: preview.path, sha256: preview.sha256 }, comparison }
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, regression: { type: 'string' }, candidate: { type: 'string' },
    adoption: { type: 'string' }, output: { type: 'string' }, execute: { type: 'boolean' } } })
  assert.ok(values.handoff && values.regression && values.candidate && values.output, '需要正式11、全量回归目录、固定候选 JSON 和新证据目录')
  const { evolutionEvaluationPreflight, evolutionPlan, observeEvolutionCaseReadbacks, readEvolutionHandoff } = await import('./evolution-journey-handoff.mts')
  const source = readEvolutionHandoff(process.cwd(), values.handoff)
  const approved = readEvolutionRegressionEvidence(resolve(values.regression), resolve(values.candidate), source)
  const base = new URL(source.platform.base)
  assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && base.port !== '18120' && base.pathname === '/hep/')
  const { platform } = await openPrivatePlatform(base, source.platform.data, source.workspaceId)
  const readbacks = await observeEvolutionCaseReadbacks(source, platform)
  const preflight = evolutionEvaluationPreflight(evolutionPlan(source), readbacks)
  assert.ok(preflight?.inputs.some(input => input.state === 'observed' && input.caseReview.caseId === 'U-ASSET-004'),
    '缺少同一条 11 原生反馈已采纳、正式用例保存并回读的回执')
  const output = resolve(values.output)
  const inputs = values.adoption ? { adoption: resolve(values.adoption), regression: resolve(values.regression),
    candidate: resolve(values.candidate), redelivery: output } : undefined
  const continuation = inputs ? await import('./evolution-journey-evidence.mts') : undefined
  if (existsSync(output)) {
    assert.ok(values.execute && inputs && continuation, '已有再交付目录仅接受原执行输入以复核或补写续跑索引')
    const resumed = continuation.resumeEvolutionContinuation(inputs, source, readbacks)
    console.error(`旅程 12 续跑索引已核对 ${resumed.index.path}`)
    return
  }
  const raw11 = receipt(values.handoff).value
  const raw10 = receipt(raw11.operationsHandoff.report).value
  const handoff = readDeliveryHandoff(process.cwd(), raw10.deliveryHandoff.report)
  const adoption = inputs && continuation
    ? continuation.readEvolutionAdoptionEvidence(inputs.adoption, source, readbacks, approved.candidate) : undefined
  const expected = adoption?.input ?? source.inputs.find(input => input.category === 'coverage-or-feedback' && input.feedbackBinding)
  assert.ok(expected && expected.runtimeId !== source.delivery.hosted.runtimeId, '只允许从 11 正式重建并有原生反馈的同一托管实例接续')
  const name = source.delivery.hosted.instanceId
  const { instance } = await platform('instances/detail', { name })
  assert.ok(instance.state === 'running' && instance.source_id === source.selection.version.sourceId
    && instance.asset_status?.loaded?.container_id === expected.runtimeId && instance.asset_status?.status === 'current')
  const { url } = await platform('instances/url', { name })
  mkdirSync(output, { mode: 0o700 })
  const save = (stage: string, file: string, payload: unknown) => {
    const directory = stage ? join(output, stage) : output
    if (stage) mkdirSync(directory, { mode: 0o700, recursive: true })
    writeFileSync(join(directory, file), JSON.stringify(payload, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  }
  save('', 'preflight.json', { sourceReportSha256: source.sha256, workspaceId: source.workspaceId, approved,
    input: { feedbackId: expected.feedbackId, scope: preflight, runtimeId: expected.runtimeId }, execute: values.execute === true })
  if (!values.execute) return
  const repository = installedRepositoryLayout(dirname(source.platform.program)).business
  assert.equal(realpathSync(repository), resolve(repository))
  const { candidate, sealed } = approved
  const git = (args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', timeout: 20_000 }).trim()
  const originalHead = git(['rev-parse', 'HEAD'])
  const originalStatus = git(['status', '--porcelain'])
  git(['fetch', '--no-tags', '--', candidate.checkout, `${candidate.sha}:refs/heads/${candidate.branch}`])
  assert.equal(git(['rev-parse', `${candidate.sha}^{tree}`]), candidate.tree)
  git(['merge-base', '--is-ancestor', source.selection.version.sourceRef.slice(4), candidate.sha])
  assert.equal(git(['rev-parse', 'HEAD']), originalHead)
  assert.equal(git(['status', '--porcelain']), originalStatus)
  const detail = await platform('agents/business/detail', { source: approved.sourceId })
  assert.ok(detail.source_id === approved.sourceId && detail.commit === candidate.sha && detail.digest === `sha256:${sealed.candidateSha256}`)
  const switched = await switchHostedDeliveryVersions(handoff, { source: instance.source_id, workspaceId: source.workspaceId,
    containerId: expected.runtimeId, business: { instance: name, gatewayUrl: url, replyVerified: true } }, candidate.sha, save, console.error,
  { deliverTrial: true, probe: { prompt: mockAssetFollowup.inputs[0],
    verifyReply(reply) { assert.equal(sha(reply.trim()), evolvedReplySha256, '实际重新交付未保持已经通过评测的字段范围') },
  } })
  const final = switched.results.at(-1)!
  assert.equal(final.source, approved.sourceId)
  save('', 'result.json', { state: 'pass', sourceReportSha256: source.sha256, workspaceId: source.workspaceId, releaseId: source.releaseId,
    newRunId: sealed.runId, source: approved.sourceId, previous: source.selection.version.sourceId, ...switched,
    handoff: { instanceId: name, runtimeId: final.containerId, sessionId: final.business.sessionId, requestId: final.business.requestId,
      receivedResultSha256: final.business.replySha256 } })
  if (inputs && continuation) {
    const index = continuation.resumeEvolutionContinuation(inputs, source, await observeEvolutionCaseReadbacks(source, platform))
    console.error(`旅程 12 续跑索引已封存 ${index.index.path}`)
  }
}

if (import.meta.main) main().catch(error => {
  console.error(publicOutput((error as Error).message).split('\n', 1)[0])
  process.exitCode = 1
})
