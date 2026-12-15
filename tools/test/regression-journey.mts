import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isDeepStrictEqual } from 'node:util'
import { managedState, ownsPort } from '../../harness-engineering-platform/platform/lifecycle.mts'
import { publicOutput } from '../package.mts'
import { deriveFixture, verifyBaselineCatalog, verifyLiveMcp, verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { startBaselineMock, verifyBaselineMockService } from './baseline-journey-mock.mts'
import { reviewBaseline } from './baseline-journey-review.mts'
import { executeBaselineRun, freezeBaselineRun, publishedAssetTool } from './baseline-journey-run.mts'
import { openPrivatePlatform } from './configuration.mts'
import { checkpointEvidence, firstRequiredToolsProof, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { journeyAgentId, journeyContractVersion } from './journey-contract.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'
import { firstRequestHasTool, verifyAssetReadOnlySupport } from './read-only-support.mts'
import {
  baselineRegressionMcpTools, readIndependentHoldoutManifest, readRegressionHandoff, regressionExecutionDigest, regressionMcpTools,
} from './regression-journey-handoff.mts'
import { verifyEvaluationHomeControls } from './regression-private-workspace.mts'
import { originRegressionInputDigests, readPrivateRegressionProof } from './regression-private-handoff.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const digest = (data: string) => createHash('sha256').update(data).digest('hex')
const evalRunId = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
type Frozen = Awaited<ReturnType<typeof freezeBaselineRun>>
type Platform = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']
type ResourceCount = { calls: number; tokens: number }
type SupplementaryResources = ResourceCount & { runId: string; caseIds: readonly string[] }
type ResourceBudget = ResourceCount & { supplementaryRunIds?: string[] }

export function regressionBudgetForCases(cases: readonly string[], originalCases: readonly string[], original: ResourceCount,
  supplements: readonly SupplementaryResources[]): ResourceBudget {
  const additions = supplements.filter(run => run.caseIds.some(id => cases.includes(id) && !originalCases.includes(id)))
  if (!additions.length) return original
  const base = cases.some(id => originalCases.includes(id)) ? original : { calls: 0, tokens: 0 }
  const totals = additions.reduce(({ calls, tokens }, run) => ({ calls: calls + run.calls, tokens: tokens + run.tokens }), base)
  assert.ok(Object.values(totals).every(Number.isSafeInteger), '已封存原版的合计资源用量超出可核验范围')
  return { ...totals, supplementaryRunIds: additions.map(run => run.runId) }
}

export function regressionResourceComparison(side: 'baseline' | 'candidate', observed: ResourceCount, budget: ResourceBudget, runId: string) {
  const { supplementaryRunIds, ...reference } = budget
  const excess = { calls: Math.max(0, observed.calls - reference.calls), tokens: Math.max(0, observed.tokens - reference.tokens) }
  const exceeds = excess.calls > 0 || excess.tokens > 0
  if (side === 'candidate') assert.ok(!exceeds, `候选回归超出对应开发用例的原版封存资源预算 ${runId}`)
  return { ...(supplementaryRunIds ? { reference, supplementaryRunIds } : { reference05: reference }),
    observed, excess, exceeds, use: side === 'baseline' ? 'reference' : 'acceptance' }
}

type RegressionResume = { read(name: string, required?: boolean): any }

export function readRegressionResume(directory: string, input: ReturnType<typeof readRegressionHandoff>) {
  assert.ok(basename(directory) === 'regression' && realpathSync(directory) === directory && lstatSync(directory).isDirectory(),
    '续跑须使用上次 08 的原始 regression 证据目录')
  const reportDirectory = dirname(directory)
  const outerDirectory = dirname(reportDirectory)
  const bytes = readFileSync(checkpointEvidence(reportDirectory, 'report.json'))
  const report = JSON.parse(bytes.toString('utf8'))
  assert.ok(outerDirectory.endsWith('.logs') && report.runId === basename(reportDirectory)
    && bytes.equals(readFileSync(checkpointEvidence(dirname(outerDirectory), basename(outerDirectory).slice(0, -5) + '.json'))),
  '上次外层报告与同次原件不一致')
  const { sha256, runId, workspaceId, releaseId, archiveSha256 } = input
  assert.ok(report.schemaVersion === 3 && report.journeyContractVersion === journeyContractVersion
    && report.suite === 'journeys' && report.journeyScope === '08' && report.state === 'fail'
    && resolve(report.environment?.root ?? root, report.evidence) === reportDirectory && report.options?.environment === input.environment,
  '只接续同次保留原件的 08 开发回归失败报告')
  const { report: _parentReport, ...handoff } = report.regressionHandoff ?? {}
  assert.deepEqual(handoff, { sha256, runId, workspaceId, releaseId, archiveSha256 }, '上次 08 的 07 交接身份已变化')
  return { read(name: string, required = true) {
    const bound = report.evidenceSha256?.[`regression/${name}`]
    if (!bound && !required) {
      assert.ok(!lstatSync(join(directory, name), { throwIfNoEntry: false }), '上次回执存在但未纳入报告摘要')
      return
    }
    const artifact = readFileSync(checkpointEvidence(directory, name))
    assert.equal(createHash('sha256').update(artifact).digest('hex'), bound, `上次回执的摘要已变化 ${name}`)
    return JSON.parse(artifact.toString('utf8'))
  } } satisfies RegressionResume
}

export async function resumeDevelopmentRun(archive: RegressionResume, label: string, fresh: Frozen, platform: Platform) {
  const read = (name: string, required = true) => archive.read(`${label}-${name}`, required)
  const preview = read('baseline-preview.json', false)
  const operation = read('baseline-operation.json', false)
  if (!preview) {
    assert.equal(operation, undefined, '上次开发 Run 缺少冻结预览')
    return { frozen: fresh }
  }
  const runId = preview.runId
  assert.match(runId, evalRunId)
  assert.deepEqual(preview, JSON.parse(JSON.stringify({ ...fresh.preview, runId })), '上次开发预览与当前冻结输入不同')
  const frozen = { ...fresh, preview: { ...fresh.preview, runId } }
  const expected = { runId, inputsSha256: fresh.preview.inputsSha256, requestSha256: fresh.requestSha256 }
  if (operation) assert.deepEqual(operation, expected, '上次开发 Run 的请求或输入摘要已变化')
  let actual
  try { actual = await platform('agents/eval/status', { run_id: runId }) }
  catch (error) {
    if (!operation && (error as { rpcCode?: string }).rpcCode === 'not_found') return { frozen: fresh }
    throw error
  }
  assert.equal(actual.run_id, runId)
  if (actual.status === 'prepared' && actual.run_created === false) {
    assert.equal(actual.source, frozen.request.source)
    assert.equal(read('baseline-submit.json', false), undefined, '预留 Run 已有受理回执，状态待核对')
    return { frozen }
  }
  if (actual.status !== 'completed' || actual.process_finished !== true || actual.cleanup_complete !== true) {
    throw Object.assign(new Error(`上次开发 Run ${runId} 尚未完成或清理待核对，请先核对原 Run`), { state: 'blocked' })
  }
  assert.ok(operation && actual.run_created === true && actual.frozen_inputs_available === true
    && actual.request_sha256 === expected.requestSha256, '在线 Run 与上次开发冻结请求不符')
  const submitted = read('baseline-submit.json')
  const receipt = submitted.first?.receipt
  assert.ok(submitted.verified === true && submitted.duplicate?.via === 'submission' && submitted.inputsSha256 === expected.inputsSha256
    && receipt?.runId === runId && receipt.requestSha256 === expected.requestSha256, '上次开发 Run 缺少同请求的原始受理回执')
  assert.deepEqual(receipt, submitted.duplicate.receipt)
  assert.deepEqual([actual.source, actual.source_ref, actual.evaluation_source, actual.cases, actual.candidate_sha256, actual.evaluation_sha256],
    [frozen.request.source, frozen.request.source_ref, frozen.request.evaluation_source, frozen.caseIds, receipt.candidateSha256,
      receipt.evaluationCasesSha256], '在线 Run 的实际来源或用例与上次受理回执不同')
  const status = read('baseline-status.json')
  const sealed = read('baseline-sealed.json')
  const review = read('independent-review.json')
  assert.ok(status.runId === runId && status.status === 'completed' && status.processFinished === true && status.cleanupComplete === true
    && sealed.runId === runId && sealed.state === 'completed' && sealed.sealed === true && sealed.cleanupComplete === true
    && review.runId === runId && review.state === 'pass', '只复用已封存、清理并取得独立业务复核的开发 Run')
  assert.equal(sealed.inputsSha256, expected.inputsSha256)
  assert.deepEqual(sealed.requiredMcpTools, fresh.preview.requiredMcpTools)
  const firstRequests = fresh.preview.requiredMcpTools && read('required-tools-first-request.json', false)
  return { frozen, previous: { sealed, review, firstRequests } }
}

export function regressionExecutionPlan(input: ReturnType<typeof readRegressionHandoff>) {
  const { source, optimization, route } = input
  const { baseline, candidate, developmentCaseIds } = optimization
  const previous = source.source
  const { candidate: authorized, evaluation: { authoredCase } } = previous.source.development
  const approved = [authoredCase.id, mockAssetFollowup.id]
  const evaluated = new Set([...previous.baseline.run.caseIds, ...(source.supplementaryRuns ?? []).flatMap(run => run.caseIds)])
  const budget = { calls: previous.baseline.resources.calls, tokens: previous.baseline.resources.tokens.total }
  if (!developmentCaseIds.every(id => approved.includes(id) && evaluated.has(id))
    || !developmentCaseIds.includes(authoredCase.id)
    || ![baseline, candidate].every(version => version.sourceId === authorized.sourceId
      && version.sourceRef === `git:${authorized.commit}` && `sha256:${version.candidateSha256}` === authorized.platformDigest)
    || !Object.values(budget).every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('当前执行范围须为同批 05 或 06 已核验的固定 Mock Harness 开发用例，并有完整计量预算')
  }
  const leftMode = 'always'
  const rightMode = route === 'optimized' ? 'on-failure' : 'always'
  const leftProgram = input.route === 'optimized' ? input.optimization.baseline.executionProgram : undefined
  const rightProgram = input.route === 'optimized' ? input.optimization.candidate.executionProgram : undefined
  const toolReadiness = input.route === 'optimized' ? input.optimization.toolReadiness : undefined
  const inheritedRequiredMcpTools = baselineRegressionMcpTools(source)
  if (route === 'optimized' && (Boolean(leftProgram) !== Boolean(rightProgram)
    || input.optimization.baseline.executionSha256 !== regressionExecutionDigest(leftMode, leftProgram)
    || input.optimization.candidate.executionSha256 !== regressionExecutionDigest(rightMode, rightProgram))) {
    throw new Error('冻结执行策略不同于本轮已核验的源码诊断对照')
  }
  return { authorized, authoredCase, budget, leftMode, rightMode,
    ...(leftProgram && rightProgram ? { leftProgram, rightProgram } : {}), ...(toolReadiness ? { toolReadiness } : {}),
    ...(inheritedRequiredMcpTools ? { inheritedRequiredMcpTools } : {}) } as const
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, holdout: { type: 'string' },
    output: { type: 'string' }, 'preview-only': { type: 'boolean' }, 'regression-proof': { type: 'string' },
    'resume-regression': { type: 'string' } } })
  assert.ok(values.handoff && values.output, '08 需要 --handoff 与 --output')
  const resumeDirectory = values['resume-regression'] && resolve(root, values['resume-regression'])
  assert.ok(!resumeDirectory || !values['preview-only'] && !values['regression-proof'], '开发回归续跑须单独执行')
  const input = readRegressionHandoff(root, values.handoff)
  const { runId, releaseId, archiveSha256, workspaceId, source, optimization, route } = input
  const { baseline, candidate, evaluationSha256, developmentCaseIds, holdoutCaseIds } = optimization
  const previous = source.source
  const { data, program, agentId } = previous.source.source.instance
  const output = resolve(root, values.output)
  assert.ok(!resumeDirectory || output !== resumeDirectory && !output.startsWith(resumeDirectory + '/'), '续跑须写入新的证据目录')
  mkdirSync(output, { mode: 0o700 })
  const save = (name: string, data: unknown) => writeFileSync(join(output, name), JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  const checkpoints: CheckpointReceipt[] = []
  let phase = 'full-paired-regression'
  const stop = (reason: string, evidence: string[], state: Exclude<ResultState, 'pass'> = 'blocked') => {
    save('result.json', { journey: '08', mode: 'journey', state,
      handoff: { runId, releaseId, archiveSha256, workspaceId },
      checkpoints: [...checkpoints, { id: phase, state, reason, evidence }], failure: { message: reason } })
    process.exitCode = { blocked: 2, fail: 1, inconclusive: 3 }[state]
  }
  if (values['regression-proof'] !== undefined) {
    assert.ok(!values['preview-only'], '回读归档的私有评测证据与预览须分开执行')
    try {
      const proofs = readPrivateRegressionProof(root, resolve(root, values['regression-proof']), input)
      for (const [id, proof] of Object.entries(proofs)) {
        const name = id + '.json'
        save(name, proof)
        checkpoints.push({ id, state: 'pass', evidence: [name] })
      }
      save('result.json', { journey: '08', mode: 'journey', state: 'pass',
        handoff: { runId, releaseId, archiveSha256, workspaceId }, checkpoints })
    } catch (error) {
      const reason = publicOutput((error as Error).message).split('\n', 1)[0]
      save('failure.json', { phase, reason })
      stop(reason, ['failure.json'], 'fail')
    }
    return
  }

  console.error('阶段：full-paired-regression')
  const base = new URL(previous.source.development.environment.base)
  const configured = previous.source.source.source.configuration
  assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && base.pathname === '/hep/'
    && Number(base.port) >= 1024 && !base.username && !base.password && !base.search && !base.hash
    && data === configured.data && program === configured.program && base.href === configured.base
    && realpathSync(data) === data && agentId === journeyAgentId, '须接续同批私有只读 Mock 平台')
  const processIdentity = () => {
    const state = managedState(data, program)
    assert.ok(state?.phase === 'running' && state.host === base.hostname && state.port === Number(base.port)
      && new URL(state.publicUrl ?? state.url).href === base.href && ownsPort(state.pid, state.host, state.port), '同批私有平台监听不可用')
    return { pid: state.pid, birth: state.birth }
  }
  const platformProcess = processIdentity()
  const { platform, downloadRunEvidence } = await openPrivatePlatform(base, data, workspaceId)
  const [detail, original] = await Promise.all([platform('agents/detail', { agent_id: agentId }),
    platform('agents/runs/show', { run_id: previous.baseline.runId })])
  assert.equal(detail.source_id, `business:${agentId}`)
  assert.equal(detail.evaluation.sha256, evaluationSha256, '当前评测文档与正式交接的版本不同')
  assert.equal(digest(detail.evaluation.content), evaluationSha256)
  const catalog = detail.evaluation.parsed.case_ids
  assert.ok(Array.isArray(catalog) && developmentCaseIds.every(id => catalog.includes(id))
    && holdoutCaseIds.every(id => !catalog.includes(id))
    && previous.baseline.coverage.applicableCaseIds.every((id: string) => developmentCaseIds.includes(id)),
  '回归范围缺少交接用例或原基线适用用例')
  const programCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: program, encoding: 'utf8', timeout: 8000 }).trim()
  assert.equal(original.run_id, previous.baseline.runId)
  assert.equal(original.manifest.status, 'completed')
  assert.equal(original.source.candidate_sha256, baseline.candidateSha256)
  const originalProgram = original.source.program_origin?.commit
  assert.match(originalProgram, /^[a-f0-9]{40}$/, '封存基线缺实际程序提交')
  const expectedPrograms = route === 'optimized'
    ? [input.optimization.baseline.programCommit, input.optimization.candidate.programCommit] : [originalProgram, originalProgram]
  const preflight = { workspaceId, priorRunId: runId, dispatchedRuns: 0, route, evaluationSha256,
    developmentCaseIds, holdoutCaseIds, baseline, candidate, expectedPrograms, availableProgramCommit: programCommit }
  save('preflight.json', preflight)

  const evidence = ['preflight.json']
  let plan: ReturnType<typeof regressionExecutionPlan>
  let knownFailureCase: string | undefined
  try {
    plan = regressionExecutionPlan(input)
    for (const [index, selected] of [plan.leftProgram, plan.rightProgram].entries()) {
      const observed = selected ? execFileSync('git', ['rev-parse', 'HEAD'],
        { cwd: selected.root, encoding: 'utf8', timeout: 8000 }).trim() : programCommit
      assert.equal(observed, expectedPrograms[index], '当前隔离安装需要按 07 冻结身份提供两侧程序制品')
      verifyEvaluationHomeControls(selected?.root ?? program)
    }
    if (plan.leftProgram) assert.equal(plan.leftProgram.commit, originalProgram, '原版执行程序与 05 封存提交不同')
    if (plan.toolReadiness) {
      const caseId = plan.toolReadiness.caseId
      const outcome = previous.baseline.outcomes.find((row: { caseId: string }) => row.caseId === caseId)
      assert.ok(outcome?.state === 'pass' && outcome.independentVerdict === 'failed'
        && outcome.platformVerdict === 'failed' && outcome.actual?.callCount === 0,
      '05 封存回执未证实首轮工具问题属于已知零调用失败')
      knownFailureCase = caseId
    }
  } catch (error) {
    stop(publicOutput((error as Error).message).split('\n', 1)[0], evidence)
    return
  }

  const holdout = values.holdout ? resolve(root, values.holdout) : undefined
  const holdoutIdentity = { holdoutCaseIds, holdoutEvaluationSha256: optimization.holdoutEvaluationSha256,
    holdoutManifestSha256: source.feedback.holdoutManifestSha256 }
  if (holdout) {
    const fromWorkspace = relative(dirname(data), holdout)
    if (!isAbsolute(fromWorkspace) && fromWorkspace !== '..' && !fromWorkspace.startsWith('../')) {
      stop('独立留出须位于隔离开发工作区之外', evidence)
      return
    }
    try {
      save('holdout-manifest.json', readIndependentHoldoutManifest(holdout, holdoutIdentity))
      evidence.push('holdout-manifest.json')
    } catch (error) {
      stop(publicOutput((error as Error).message).split('\n', 1)[0], evidence)
      return
    }
  }
  const { authorized, authoredCase, budget, leftMode, rightMode, leftProgram, rightProgram, toolReadiness, inheritedRequiredMcpTools } = plan
  const { model, reviewer, mcpRevision, modelRevision, effectiveControlSha256 } = previous.baseline.environment
  const verifyEnvironment = async (publishedMock?: { runtimeProjectionRevision: string }, localMock?: Awaited<ReturnType<typeof verifyBaselineMockService>>) => {
    const [mcp, control, models, current] = await Promise.all([
      platform('mcp/configuration'), platform('mcp/control/status'), platform('models/list'), platform('agents/detail', { agent_id: agentId }),
    ])
    assert.deepEqual(processIdentity(), platformProcess, '同批私有平台进程发生变化')
    if (publishedMock) {
      assert.equal(verifyMcpAssetPublication(mcp, data, base.hostname, mcpRevision), publishedMock.runtimeProjectionRevision,
        '05 发布的只读 Mock 投影发生变化')
      assert.deepEqual(await verifyBaselineMockService(), localMock, '05 发布的只读 Mock 身份发生变化')
    } else verifyLiveMcp(mcp, data, base.hostname, mcpRevision)
    assert.equal(digest(JSON.stringify(control.configuration)), effectiveControlSha256, '实例授权发生变化')
    assert.equal(models.business_model_revision, modelRevision, '业务模型修订发生变化')
    assert.deepEqual(models.business_default, reviewer, '评审模型发生变化')
    assert.ok(!models.migration_required && [model, reviewer].every(route => models.business_allowed.some((item: any) =>
      item.provider === route.provider && item.model === route.model)), '被测与评审模型须保持已授权状态')
    assert.equal(digest(current.evaluation.content), evaluationSha256, '已复核开发用例发生变化')
    return mcp
  }
  const { case: authored } = await platform('agents/cases/read', { experiment_id: `business:${agentId}`, case_id: authoredCase.id })
  assert.deepEqual(authored, authoredCase, '同批 authored 用例与 04 复核不同')
  if (developmentCaseIds.includes(mockAssetFollowup.id)) {
    const { case: followup } = await platform('agents/cases/read', { experiment_id: `business:${agentId}`, case_id: mockAssetFollowup.id })
    assert.deepEqual(followup, mockAssetFollowup, '双轮只读用例与 05 复核不同')
  }
  const fixed = await platform('agents/detail', { agent_id: agentId, source_id: authorized.sourceId })
  assert.equal(fixed.source_id, authorized.sourceId)
  assert.equal(fixed.commit, authorized.commit)
  assert.equal(fixed.digest, authorized.platformDigest)
  const candidatePath = join(data, '.hep/state/business-sources', authorized.commit, agentId, 'agents', agentId)
  assert.equal(realpathSync(candidatePath), candidatePath, '固定 Harness 须为同批私有快照')
  assert.equal(realpathSync(fixed.path), candidatePath)

  const mock = leftProgram || inheritedRequiredMcpTools ? undefined : await startBaselineMock()
  try {
    const catalog = mock ? undefined : await verifyBaselineCatalog({ platform, target: { base, data, workspaceId }, handoff: previous.source.development })
    const originalCases: string[] = previous.baseline.run.caseIds
    if (catalog) assert.ok(catalog.complete && originalCases.every(id => catalog.applicableCaseIds.includes(id)),
      '托管回归缺少 05 已核对的固定 Mock 用例')
    const supplementaryRuns = source.supplementaryRuns.filter(run => run.caseIds.some(id =>
      developmentCaseIds.includes(id) && !originalCases.includes(id)))
    const supplements = await Promise.all(supplementaryRuns.map(async run => {
      const status = await platform('agents/eval/status', { run_id: run.runId })
      assert.ok(status.run_id === run.runId && status.status === 'completed' && status.process_finished === true
        && status.cleanup_complete === true && status.frozen_inputs_available === true
        && status.source === run.source && status.source_ref === run.sourceRef && status.evaluation_source === 'current'
        && status.candidate_sha256 === run.candidateSha256 && status.evaluation_sha256 === run.evaluationCasesSha256,
      '补充基线的在线身份须与 06 封存回执一致')
      assert.deepEqual(status.cases, run.caseIds)
      const calls = status.actual_model_calls, tokens = status.token_usage?.total_tokens
      assert.ok(status.model_calls_complete === true && status.token_usage_complete === true
        && [calls, tokens].every(value => Number.isSafeInteger(value) && value > 0),
      '06 封存的补充基线缺少完整资源计量')
      return { runId: run.runId, caseIds: run.caseIds, calls, tokens }
    }))
    const budgetFor = (cases: readonly string[]) => regressionBudgetForCases(cases, originalCases, budget, supplements)
    const publishedMock = catalog ? { data, mcpRevision, runtimeProjectionRevision: catalog.environment.runtimeProjectionRevision } : undefined
    const localMock = publishedMock ? await verifyBaselineMockService() : undefined
    const fixture = mock ? await deriveFixture(candidatePath, data, mock.specUrl, base.hostname) : undefined
    const checkedSupport = async () => {
      const mcp = await verifyEnvironment(publishedMock, localMock)
      return publishedMock && authoredCase.id === 'U-ASSET-003' && catalog?.fixtureInput
        ? verifyAssetReadOnlySupport({ data, base, workspaceId, groups: mcp.value.groups, ...catalog.fixtureInput }) : undefined
    }
    const readOnlySupport = await checkedSupport()
    const verifyRunEnvironment = async () => {
      assert.deepEqual(await checkedSupport(), readOnlySupport, '开发回归的只读辅助范围发生变化')
    }
    const budgetProof = { perRunAcceptanceBudget: budgetFor(developmentCaseIds), plannedRuns: 4, modelRevision, mcpRevision,
      ...(fixture ? { fixture: fixture.mcpProjection } : { publishedMock, localMock }) }
    save('development-budget.json', budgetProof)
    evidence.push('development-budget.json')
    const supportProof = readOnlySupport && publishedMock
      ? { caseId: authoredCase.id, runtimeMcpRevision: publishedMock.runtimeProjectionRevision, ...readOnlySupport } : undefined
    if (readOnlySupport && publishedMock) {
      save('read-only-support.json', supportProof)
      evidence.push('read-only-support.json')
    }
    const archive = resumeDirectory ? readRegressionResume(resumeDirectory, input) : undefined
    if (archive) {
      assert.ok(publishedMock, '续跑须使用同批平台发布的固定只读 Mock')
      assert.deepEqual(archive.read('preflight.json'), preflight, '上次开发回归的工作区、版本或评测范围已变化')
      assert.deepEqual(archive.read('development-budget.json'), budgetProof, '上次开发回归的模型、Mock 或冻结预算已变化')
      assert.deepEqual(archive.read('read-only-support.json', false), supportProof, '上次开发回归的只读辅助范围已变化')
    }
    const frozenRun = async (label: string, side: 'baseline' | 'candidate', cases: string[]) => {
      const saveRun = (name: string, value: unknown) => {
        const file = `${label}-${name}`
        save(file, value)
        evidence.push(file)
      }
      await verifyRunEnvironment()
      console.error(`08 开发回归 预览 ${label}`)
      const isCandidate = side === 'candidate'
      const requiredMcpTools = regressionMcpTools(input, side)
      const sourceDiagnosis = isCandidate ? rightMode : leftMode
      const selected = isCandidate ? rightProgram : leftProgram
      const fresh = await freezeBaselineRun(platform, { source: authorized.sourceId, sourceRef: `git:${authorized.commit}`,
        candidateDigest: authorized.platformDigest, evaluationSha256, evaluationSource: 'current', programCommit: selected?.commit ?? programCommit,
        ...(selected ? { programRoot: selected.root } : {}),
        imageId: previous.baseline.run.image, imageFingerprint: previous.baseline.run.imageFingerprint,
        ...(requiredMcpTools ? { requiredMcpTools } : {}),
        cases, model, sourceDiagnosis, mcpFixture: fixture?.mcpFixture, mockEndpoint: mock?.specUrl }, archive ? () => {} : saveRun)
      const restored = archive ? await resumeDevelopmentRun(archive, label, fresh, platform) : undefined
      const frozen = restored?.frozen ?? fresh
      if (archive) saveRun('baseline-preview.json', frozen.preview)
      assert.equal(frozen.preview.fixtureSha256, fixture?.mcpProjection.fixtureSha256)
      assert.deepEqual(frozen.preview.executionProgram, selected, '实际评测程序目录或执行文件已偏离 07 冻结版本')
      return { frozen, saveRun, label, side, sourceDiagnosis, requiredMcpTools, archived: restored?.previous }
    }
    const left = await frozenRun('baseline', 'baseline', developmentCaseIds)
    const right = await frozenRun('candidate', 'candidate', developmentCaseIds)
    const comparable = ({ source_diagnosis: _mode, program_root: _program, required_mcp_tools, ...request }: typeof left.frozen.request) =>
      toolReadiness ? request : { ...request, required_mcp_tools }
    assert.notEqual(left.frozen.preview.runId, right.frozen.preview.runId)
    assert.deepEqual(comparable(left.frozen.request), comparable(right.frozen.request))
    if (values['preview-only']) {
      stop('开发集双侧冻结预览已完成，本次仅预览，未提交 Run', evidence)
      return
    }

    const keyCase = toolReadiness?.caseId ?? authoredCase.id
    const repeat1Plan = archive && await frozenRun('key-repeat-1', 'candidate', [keyCase])
    const repeat2Plan = archive && await frozenRun('key-repeat-2', 'candidate', [keyCase])
    const seenRuns = new Set<string>([previous.baseline.runId, ...source.supplementaryRuns.map(run => run.runId), ...optimization.developmentRunIds])
    const seenSessions = new Set<string>()
    const runDevelopment = async ({ frozen, saveRun, label, side, sourceDiagnosis, requiredMcpTools, archived }: Awaited<ReturnType<typeof frozenRun>>) => {
      assert.ok(!seenRuns.has(frozen.preview.runId), '回归必须使用新的独立 Run')
      seenRuns.add(frozen.preview.runId)
      const start = mock?.observations().length
      console.error(`08 开发回归 ${archived ? '回读已完成的' : '执行'} ${label} ${frozen.preview.runId}`)
      const run = await executeBaselineRun(platform, frozen, saveRun, { verifyEnvironment: verifyRunEnvironment, publishedMock, downloadEvidence: downloadRunEvidence,
        onProgress: message => console.error(`08 开发回归 ${label} ${message}`), ...(sourceDiagnosis === 'always' ? { timeoutMs: 1_500_000 } : {}) })
      assert.ok(run.sealed.state === 'completed' && run.sealed.cleanupComplete && run.repeated.verified,
        run.status.failure_reason || '回归缺少封存、清理或原提交回执')
      assert.deepEqual(run.sealed.requiredMcpTools, requiredMcpTools, '开发回归实际冻结工具与预览不同')
      const requiredToolsFirstRequest = inheritedRequiredMcpTools && firstRequiredToolsProof(run, inheritedRequiredMcpTools)
      if (requiredToolsFirstRequest) saveRun('required-tools-first-request.json', requiredToolsFirstRequest)
      if (readOnlySupport) await verifyRunEnvironment()
      const reviewed = reviewBaseline({ run, frozen: { ...frozen, reviewer }, onlyPublishedAsset: Boolean(publishedMock),
        ...(readOnlySupport ? { readOnlySupport } : {}) }, authoredCase.id)
      saveRun('independent-review.json', reviewed)
      if (archived) {
        assert.deepEqual(JSON.parse(JSON.stringify(run.sealed)), archived.sealed, '续跑回读的封存输入、轨迹或逐用例原始证据与上次不同')
        assert.deepEqual(JSON.parse(JSON.stringify(reviewed)), archived.review, '续跑回读的逐用例业务复核或计量结果与上次不同')
        if (requiredToolsFirstRequest) assert.deepEqual(requiredToolsFirstRequest, archived.firstRequests, '续跑首轮工具与上次原生请求证据不同')
        saveRun('resumed.json', { runId: run.runId, inputsSha256: frozen.preview.inputsSha256,
          requestSha256: frozen.requestSha256, directory: resumeDirectory, verified: true })
      }
      const calls = mock?.observations().slice(start)
      if (calls) saveRun('mock-observations.json', calls)
      assert.notEqual(reviewed.state, 'fail', `开发回归未通过业务复核 ${run.runId}`)
      if (reviewed.state === 'inconclusive' || reviewed.resources.calls === null || !reviewed.resources.tokens) {
        throw Object.assign(new Error('开发 Run 已封存，完整业务复核或资源计量证据仍不足'), { state: 'inconclusive' })
      }
      const resourceComparison = regressionResourceComparison(side, { calls: reviewed.resources.calls, tokens: reviewed.resources.tokens.total },
        budgetFor(frozen.caseIds), run.runId)
      saveRun('resource-comparison.json', resourceComparison)
      if (side === 'baseline' && resourceComparison.exceeds) console.error('08 原版复测超过对应原版历史用量，保留实际读数供配对比较')
      const businessCases = reviewed.cases.map(({ caseId, independentVerdict, actual }) => {
        assert.ok(actual?.sessionId && !seenSessions.has(actual.sessionId), '回归用例须使用新的原生会话')
        const traced = run.cases.find(item => item.caseId === caseId)
        const firstToolVisible = caseId === toolReadiness?.caseId
          ? firstRequestHasTool(traced?.files.trace, actual.sessionId, publishedAssetTool) : undefined
        if (side === 'candidate') assert.notEqual(firstToolVisible, false, '候选首轮实际请求缺少固定资产查询工具')
        const assetCallCount = actual.assetCallCount ?? actual.callCount
        assert.ok(independentVerdict === 'passed' && actual.mockMatched && assetCallCount === 1
          || side === 'baseline' && caseId === knownFailureCase && independentVerdict === 'failed'
            && actual.callCount === 0 && firstToolVisible === false,
        `开发回归出现未经确认的业务失败或 Mock 调用不符：${caseId}`)
        seenSessions.add(actual.sessionId)
        return { caseId, verdict: independentVerdict, sessionId: actual.sessionId, callCount: actual.callCount, assetCallCount,
          ...(firstToolVisible === undefined ? {} : { firstToolVisible }) }
      })
      if (calls) assert.deepEqual(calls.map(item => [item.outcome, item.status]), businessCases.filter(item => item.assetCallCount === 1).map(() => ['ok', 200]),
        '实际 Mock 读取须与同一 Run 的原生证据对应')
      console.error(`08 开发回归 已封存并复核 ${label} ${run.runId}`)
      return { ...run.sealed, programCommit: frozen.programCommit ?? programCommit,
        executionSha256: regressionExecutionDigest(sourceDiagnosis, run.sealed.executionProgram),
        modelCallsComplete: run.status.model_calls_complete === true, tokenUsageComplete: run.status.token_usage_complete === true,
        resources: reviewed.resources, resourceComparison, reviewPolicySha256: reviewed.platformReview.modelPolicySha256, businessCases,
        ...(requiredToolsFirstRequest ? { requiredToolsFirstRequest } : {}) }
    }
    const before = await runDevelopment(left)
    const after = await runDevelopment(right)
    assert.equal(before.evaluationCasesSha256, after.evaluationCasesSha256, '双侧开发冻结用例不同')
    assert.equal(before.reviewPolicySha256, after.reviewPolicySha256, '双侧固定复核策略不同')
    save('development-pair.json', { phase: 'development', baseline: before, candidate: after })
    checkpoints.push({ id: phase, state: 'blocked', reason: '开发集配对已完成，等待独立复核环境的全量配对结果',
      evidence: [...evidence, 'development-pair.json'] })
    phase = 'key-scenario-repeat'
    console.error(`阶段：${phase}`)
    const repeat1 = await runDevelopment(repeat1Plan ?? await frozenRun('key-repeat-1', 'candidate', [keyCase]))
    const repeat2 = await runDevelopment(repeat2Plan ?? await frozenRun('key-repeat-2', 'candidate', [keyCase]))
    assert.equal(repeat1.evaluationCasesSha256, repeat2.evaluationCasesSha256)
    assert.notEqual(repeat1.businessCases[0]?.sessionId, repeat2.businessCases[0]?.sessionId, '关键用例复验须使用不同原生会话')
    const repeats = { caseIds: [keyCase], runs: [repeat1, repeat2] }
    const lockDigests = inheritedRequiredMcpTools && originRegressionInputDigests(input, repeats)
    save('key-scenario-repeat.json', { ...repeats, runs: lockDigests
      ? repeats.runs.map(run => ({ ...run, inputsFileSha256: lockDigests.get(run.runId) })) : repeats.runs })
    checkpoints.push({ id: phase, state: 'pass', evidence: ['key-scenario-repeat.json'] })
    phase = 'independent-holdout'
    await verifyRunEnvironment()
    save('independent-review-handoff.json', { handoffSha256: input.sha256, workspaceId, releaseId, archiveSha256,
      ...holdoutIdentity, developmentEvaluationSha256: evaluationSha256, developmentCaseIds,
      requiredRuns: ['baseline', 'candidate', 'holdout'] })
    stop('关键场景已复验。请由复核者在隔离工作区执行全量配对和留出评测，再用 --regression-proof 汇总。',
      ['independent-review-handoff.json'])
  } catch (error) {
    const fault = error as Error & { state?: 'blocked' | 'inconclusive' }
    stop(publicOutput(fault.message).split('\n', 1)[0], evidence, fault.state ?? 'fail')
  } finally { await mock?.close() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(publicOutput(String(error.message).split('\n', 1)[0])); process.exitCode = 1 })
}
