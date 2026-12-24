import { workspaceDirectoryLayout } from '../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts'
import { installedRepositoryLayout } from './journey-layout.mts'
import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, statfsSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { verifyBaselineMockService } from './baseline-journey-mock.mts'
import { observeFrozenMockHoldout, reviewBaseline } from './baseline-journey-review.mts'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { openPrivatePlatform } from './configuration.mts'
import { reviewAssetSummary } from './evolution-journey-minimization.mts'
import { readProjectionQualification } from './evolution-journey-projection.mts'
import { checkpointEvidence, firstRequiredToolsProof, readBaselineHandoff, readPassedJourneyReport } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { verifyAssetReadOnlySupport } from './read-only-support.mts'
import { preparePrivateRegressionRun } from './regression-private-run.mts'
import { resolveRegressionCredential, verifyEvaluationHomeControls } from './regression-private-workspace.mts'

const agent = journeyAgentId
const addedCase = 'U-ASSET-004'
const sha256 = (content: Buffer) => createHash('sha256').update(content).digest('hex')
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const saveAt = (directory: string) => (name: string, value: unknown) =>
  writeFileSync(join(directory, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })

export function nextCandidateScope(all: string[], reserved: string[]) {
  assert.ok(reserved.length > 0 && new Set(all).size === all.length && new Set(reserved).size === reserved.length
    && reserved.every(id => all.includes(id)) && !all.includes(addedCase))
  const previousDevelopment = all.filter(id => !reserved.includes(id))
  assert.ok(previousDevelopment.length)
  const development = [...previousDevelopment, addedCase]
  return { previousDevelopment, development, heldout: [...reserved], all: [...development, ...reserved] }
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, development: { type: 'string' }, evidence: { type: 'string' },
    setup: { type: 'string' }, pair: { type: 'string' }, 'projection-live': { type: 'string' }, reference: { type: 'string' },
    output: { type: 'string' }, execute: { type: 'boolean' } } })
  assert.ok(values.handoff && values.development && values.evidence && values.setup && values.output &&
    (values.pair ? !values['projection-live'] && !values.reference : values['projection-live'] && values.reference),
    '需要 --handoff <08>、--development <04>、--evidence <候选目录>、--setup <08独立复核>、--output，以及 --projection-live 和 --reference 或 --pair')
  const root = process.cwd()
  const prior = readBaselineHandoff(root, values.development)
  const passed = readPassedJourneyReport(root, values.handoff, '08')
  const proof = (id: string) => {
    const file = `regression/${id}.json`
    assert.ok(passed.phase.checkpoints.find((item: any) => item.id === id && item.state === 'pass')?.evidence?.includes(file))
    const bytes = readFileSync(checkpointEvidence(passed.directory, file))
    assert.equal(sha256(bytes), passed.report.evidenceSha256?.[file])
    return JSON.parse(bytes.toString('utf8'))
  }
  const { version, caseIds, runId: priorRunId, workspaceId: origin, releaseId, archiveSha256 } = proof('final-version')
  assert.deepEqual([origin, releaseId, archiveSha256], [prior.workspaceId, prior.releaseId, prior.archiveSha256])
  const reserved = proof('independent-holdout')
  const { privateExecution } = proof('full-paired-regression')
  const scope = nextCandidateScope(caseIds, reserved.caseIds)
  const evidence = realpathSync(resolve(root, values.evidence))
  const original = read(checkpointEvidence(evidence, 'evolution-candidate.json'))
  assert.equal(original.workspaceId, origin)
  assert.equal(version.sourceId, `business:${agent}@${original.originalCommit}`)
  assert.equal(original.caseId, addedCase)
  const setup = realpathSync(resolve(root, values.setup))
  const config = read(checkpointEvidence(setup, 'setup.json'))
  const privatePlan = read(checkpointEvidence(setup, 'private-review-plan.json'))
  const { data, candidateProgram, workspaceId, base: address } = config
  const base = new URL(address)
  const holdout = privatePlan.holdout
  assert.ok(config.originId === origin && config.source === version.sourceId && config.program === candidateProgram
    && config.workspaceId === privateExecution.workspaceId && privateExecution.originWorkspaceId === origin && config.workspaceId !== origin
    && base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && Number(base.port) >= 1024 && base.port !== '18120'
    && base.pathname === '/hep/' && !base.username && !base.password && !base.hash && !base.search)
  const install = join(setup, 'home', 'hep-lab')
  const { repositories } = workspaceDirectoryLayout(install)
  assert.ok(data === join(install, repositories.data) && candidateProgram === join(install, repositories.program))
  assert.deepEqual([holdout.caseIds, holdout.manifestSha256, holdout.evaluationSha256],
    [scope.heldout, reserved.holdoutManifestSha256, reserved.holdoutEvaluationSha256])
  assert.ok(typeof holdout.directory === 'string' && holdout.directory !== setup && !holdout.directory.startsWith(setup + '/'))
  const policy = read(checkpointEvidence(setup, 'model-policy-proof.json'))
  const modelPolicyPath = checkpointEvidence(setup, 'model-policy.json')
  assert.ok(policy.verified === true && policy.modelPolicyPath === modelPolicyPath && policy.modelPolicySha256 === sha256(readFileSync(modelPolicyPath))
    && policy.modelPolicySha256 === privateExecution.modelPolicySha256 && policy.inputFingerprint === policy.expectedInputFingerprint
    && policy.reviewPolicyDigest === policy.expectedReviewPolicyDigest)
  const program = { ...version.executionProgram, root: candidateProgram }
  assert.equal(execFileSync('git', ['-C', program.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), version.programCommit)
  verifyEvaluationHomeControls(program.root, version.executionProgram.root)
  const model = privatePlan.model, reviewer = privatePlan.reviewer
  assert.deepEqual(model, prior.development.environment.model)
  assert.deepEqual([config.image, config.imageFingerprint], [prior.development.instance.imageId, prior.source.source.configuration.imageFingerprint])
  const qualification = values['projection-live'] && values.reference
    ? readProjectionQualification({ evidence, liveDirectory: realpathSync(resolve(root, values['projection-live'])),
      referenceDirectory: realpathSync(resolve(root, values.reference)), privateData: data, originData: prior.source.instance.data,
      workspaceId, model, modelPolicySha256: policy.modelPolicySha256, image: config.image, imageFingerprint: config.imageFingerprint,
      releaseSha256: passed.sha256, original })
    : undefined
  const candidate = qualification?.candidate ?? original
  const source = `business:${agent}@${candidate.candidateCommit}`
  assert.match(source, /^business:security-operations-expert@[a-f0-9]{40}$/)
  const sharedEvaluation = checkpointEvidence(candidate.checkout, `agents/${agent}/evaluation.md`)
  assert.equal(sha256(readFileSync(sharedEvaluation)), candidate.evaluationSha256)
  const pair = values.pair ? resolve(root, values.pair) : undefined
  const pairBytes = pair && existsSync(pair) ? readFileSync(checkpointEvidence(dirname(pair), 'pair-observation.json')) : undefined
  assert.ok(!pairBytes || pair === checkpointEvidence(dirname(pair), 'pair-observation.json'))
  const compared = pairBytes && JSON.parse(pairBytes.toString('utf8'))
  const paired = compared?.improvedInThisPair === true && compared.comparisons?.some((entry: any) => entry.arm === 'candidate'
    && entry.source === source && entry.review?.passed === true && entry.meteringComplete === true)
  const handoffSha256 = qualification?.handoffSha256
  const pairObservationSha256 = paired && pairBytes ? sha256(pairBytes) : undefined
  const args = ['--data', data, '--program', program.root, '--holdout', holdout.directory, '--origin', origin, '--source', source,
    '--holdout-sha256', holdout.evaluationSha256, '--holdout-manifest-sha256', holdout.manifestSha256,
    '--handoff-sha256', handoffSha256 ?? '<待封存的单用例凭据 SHA>', '--development', sharedEvaluation,
    '--development-sha256', candidate.evaluationSha256, ...scope.development.flatMap(id => ['--development-case', id]),
    ...scope.heldout.flatMap(id => ['--holdout-case', id])]
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const save = saveAt(output)
  save('preflight.json', { state: 'preview-only', formal: false, dispatched: false, origin, workspaceId, source, scope, image: config.image,
    reusedPrevious08RunId: priorRunId, programCommit: program.commit, model, reviewer, holdout: { caseIds: scope.heldout,
      manifestSha256: holdout.manifestSha256, evaluationSha256: holdout.evaluationSha256 }, pairReady: Boolean(handoffSha256),
    ...(pairObservationSha256 ? { pairObservationSha256 } : {}),
    ...(qualification ? { developmentQualification: qualification.proof, qualificationSha256: handoffSha256 } : {}) })
  if (!values.execute) return console.log(JSON.stringify({ state: 'preview-only', output, pairReady: Boolean(handoffSha256) }))
  assert.ok(handoffSha256 && process.env.HEP_ENV_ACTIVE === '1' && process.env.HEP_PYTHON,
    '执行前须提供 --projection-live 和 --reference 的真实开发计量回执并加载运行环境')
  const storage = statfsSync(data)
  assert.ok(storage.bsize * storage.bavail >= 1024 ** 3, '私有评测磁盘余量不足 1 GiB')
  const live = managedState(data, program.root)
  assert.ok(live?.phase === 'running' && live.port === Number(base.port) && live.host === base.hostname && ownsPort(live.pid, base.hostname, live.port),
    '需先恢复 08 的独立复核协调器')
  const { platform } = await openPrivatePlatform(base, data, workspaceId)
  const verify = async () => {
    const [mcp, control] = await Promise.all([platform('mcp/configuration'), platform('mcp/control/status')])
    assert.equal(control.configuration.enabled, true)
    const mock = await verifyBaselineMockService()
    const runtimeMcpRevision = verifyMcpAssetPublication(mcp, data, base.hostname, mcp.revision, true)
    const effectiveMockSha256 = sha256(Buffer.from(JSON.stringify({ mock, control: control.configuration, groups: mcp.value.groups,
      sources: mcp.value.servers.filter((server: any) => server.enabled !== false)
        .map(({ id, url, tools }: any) => ({ id, url, tools })) })))
    assert.deepEqual([runtimeMcpRevision, effectiveMockSha256], [privateExecution.runtimeMcpRevision, privateExecution.effectiveMockSha256])
    return { runtimeMcpRevision, effectiveMockSha256 }
  }
  const before = await verify()
  const detail = await platform('agents/business/detail', { source })
  assert.ok(detail.source_id === source && detail.commit === candidate.candidateCommit && detail.repository === installedRepositoryLayout(dirname(program.root)).business && detail.dirty === false)
  const credential = await resolveRegressionCredential(prior.source.instance.program, prior.source.source.configuration.manager, prior.source.instance.data)
  const asset = JSON.parse(execFileSync(process.env.HEP_PYTHON, [join(root, 'tests/regression-independent-asset.py'), ...args],
    { cwd: setup, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.deepEqual(asset.case_ids.toSorted(), scope.all.toSorted())
  save('assessment-asset.json', asset)
  const progress = (message: string) => console.error('12 候选全量 ' + message)
  const frozen = await preparePrivateRegressionRun({ data, environment: { ...process.env, HARNESS_PLATFORM_SERVICE_ROOT: program.root, ...credential },
    workspaceId, originWorkspaceId: origin, node, program, modelPolicyPath, reviewPolicySha256: policy.reviewPolicyDigest,
    source, sourceRef: `git:${candidate.candidateCommit}`, candidateSha256: String(detail.digest).replace(/^sha256:/, ''),
    asset: { manifestSha256: asset.manifest_sha256, evaluationSha256: asset.evaluation_sha256 }, caseIds: scope.all,
    model, reviewer, imageId: config.image, imageFingerprint: config.imageFingerprint, sourceDiagnosis: 'on-failure', requiredMcpTools: [publishedAssetTool] }, { onProgress: progress })
  save('preview.json', frozen.preview)
  const actual = await frozen.execute({ onProgress: progress })
  assert.deepEqual(await verify(), before)
  save('sealed.json', { sealed: actual.sealed, process: actual.process })
  const review = actual.reviewInput
  const firstTool = firstRequiredToolsProof(review.run, [publishedAssetTool])
  const existing = review.run.cases.filter(row => scope.previousDevelopment.includes(row.caseId))
  const draft = review.run.cases.find(row => row.caseId === addedCase)!
  const control = await platform('mcp/configuration')
  const support = verifyAssetReadOnlySupport({ data, base, workspaceId, groups: control.value.groups, candidatePath: detail.path,
    profilePatch: detail.harness.loadable_assets.profile_patch.split('/').at(-1) })
  const previousDevelopment = reviewBaseline({ ...review, run: { ...review.run, cases: existing }, frozen: { ...review.frozen, caseIds: scope.previousDevelopment },
    onlyPublishedAsset: true, readOnlySupport: support }, prior.development.evaluation.authoredCase.id)
  const archived = review.run.cases.filter(row => scope.heldout.includes(row.caseId)).map(row => observeFrozenMockHoldout(row, model))
  const answer = JSON.parse(draft.files.answer ?? '{}')
  assert.ok(Array.isArray(answer.assistant_texts) && answer.assistant_texts.length === 1 && draft.sources.trace?.complete)
  const addition = reviewAssetSummary(answer.assistant_texts[0])
  const adequate = actual.sealed.verdict === 'passed' && actual.sealed.modelCallsComplete && actual.sealed.tokenUsageComplete
    && previousDevelopment.state === 'pass' && addition.passed && archived.every(item => item.exactReadVerified && item.platformVerdict === 'passed')
  save('result.json', { state: adequate ? 'observed' : 'inconclusive', formal: false, runId: actual.sealed.runId,
    assessmentCoverage: scope, firstTool, previousDevelopment: previousDevelopment.state, addition, holdout: archived.map(item => ({
      caseId: item.caseId, exactReadVerified: item.exactReadVerified, platformVerdict: item.platformVerdict })) })
  process.exitCode = adequate ? 0 : 3
}

if (import.meta.main) main().catch(error => { console.error(publicOutput(String(error.message).split('\n', 1)[0])); process.exitCode = 1 })
