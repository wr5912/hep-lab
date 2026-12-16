import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { verifyBaselineCatalog, verifyBaselineCoverage, verifyConfirmedMockCases, verifyLiveMcp, verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { startBaselineMock, verifyBaselineMockService } from './baseline-journey-mock.mts'
import { reviewBaseline } from './baseline-journey-review.mts'
import { executeBaselineRun, freezeBaselineRun } from './baseline-journey-run.mts'
import { openPrivatePlatform } from './configuration.mts'
import { checkpointEvidence, firstRequiredToolsProof, readBaselineHandoff } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { firstRequestHasTool, verifyAssetReadOnlySupport } from './read-only-support.mts'
import { validToolReadinessPrograms } from './regression-journey-handoff.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
type DiagnosisMode = 'always' | 'on-failure'
type DiagnosisArm = DiagnosisMode | 'original'
type Frozen = Awaited<ReturnType<typeof freezeBaselineRun>>
type Seal = Awaited<ReturnType<typeof executeBaselineRun>>['sealed']
type Review = ReturnType<typeof reviewBaseline>
type PlatformCall = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const readReceipt = (directory: string, file: string) => JSON.parse(readFileSync(checkpointEvidence(directory, file), 'utf8'))
const previewForRun = (preview: Frozen['preview'], runId: string) => JSON.parse(JSON.stringify({ ...preview, runId }))
const runIdPattern = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function comparePreviews(always: Frozen, onFailure: Frozen) {
  const stripStrategy = ({ source_diagnosis: _mode, ...request }: Frozen['request'] & { source_diagnosis?: DiagnosisMode }) => request
  assert.notEqual(always.preview.runId, onFailure.preview.runId, '配对策略必须使用各自预览和 Run')
  assert.deepEqual(stripStrategy(always.request), stripStrategy(onFailure.request), '配对请求中源码诊断策略以外的条件发生变化')
  assert.equal(always.preview.fixtureSha256, onFailure.preview.fixtureSha256, '配对必须使用同一 Mock 映射')
  assert.notEqual(always.requestSha256, onFailure.requestSha256, '请求摘要未绑定源码诊断策略')
  assert.notEqual(always.preview.inputsSha256, onFailure.preview.inputsSha256, '评测输入锁未绑定源码诊断策略')
}

export function businessQuality(review: Review, caseIds: string[], reproduceCase?: string) {
  // 来源、运行、轨迹和独立业务复核仍须通过；真实计量缺口单独保留。
  assert.ok(review.checks.filter(check => check.id !== 'resource-usage').every(check => check.state === 'pass'), '同一 Run 的独立业务复核证据不完整')
  assert.equal(review.platformReview.status, 'completed')
  if (reproduceCase) assert.ok(['passed', 'failed'].includes(review.platformReview.effectiveVerdict ?? ''))
  else assert.equal(review.platformReview.effectiveVerdict, 'passed')
  assert.deepEqual(review.cases.map(row => row.caseId).sort(), [...caseIds].sort())
  return review.cases.map(item => {
    const issue = item.checks?.find(check => check.state !== 'pass')
    assert.equal(item.state, 'pass', `用例 ${item.caseId} 未通过独立复核${issue?.reason ? '。' + issue.reason : '。'}`)
    assert.ok(item.actual, '缺少同一会话的实际工具轨迹')
    const toolCalls = item.actual.assetCallCount ?? item.actual.callCount
    if (item.caseId === reproduceCase && item.independentVerdict === 'failed') {
      assert.equal(item.actual.callCount, 0, '原执行器的失败与首轮缺少 Mock 工具的现象不同')
    } else {
      assert.equal(item.independentVerdict, 'passed', `用例 ${item.caseId} 未通过独立业务复核`)
      assert.equal(toolCalls, 1)
      assert.deepEqual(item.actual.mock, { assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false })
    }
    return { caseId: item.caseId, independentVerdict: item.independentVerdict, platformVerdict: item.platformVerdict,
      toolCalls, mock: item.actual.mock }
  })
}

export function compareObservedResources(always: Review['resources'], onFailure: Review['resources']) {
  assert.ok(always.observedCalls !== null && onFailure.observedCalls !== null && always.observedTokens && onFailure.observedTokens,
    '两侧必须能回读实际观察到的结算和 Token')
  return { complete: [always, onFailure].every(value => value.calls !== null && value.tokens !== null),
    observedSettlementsDifference: always.observedCalls - onFailure.observedCalls,
    observedTokenDifference: always.observedTokens.total - onFailure.observedTokens.total }
}

function timedOutBeforeSeal(directory: string, arm: DiagnosisMode, runId: string) {
  return ['baseline-status.json', 'baseline-sealed.json', 'independent-review.json'].every(file => !existsSync(join(directory, arm, file)))
    && existsSync(join(directory, 'failure.json'))
    && readReceipt(directory, 'failure.json').message === `Run ${runId} 尚未返回可核对的封存状态，应查询原 Run`
}

export async function verifyResumedDiagnosisArm(directory: string, mode: DiagnosisMode, fresh: Frozen, platform: PlatformCall,
  observed?: Awaited<ReturnType<PlatformCall>>) {
  const archived = (file: string) => readReceipt(directory, `${mode}/${file}`)
  const preview = archived('baseline-preview.json')
  const runId = preview?.runId
  assert.match(runId ?? '', runIdPattern)
  assert.notEqual(runId, fresh.preview.runId, '复用 Run 必须与本次未执行的预览 ID 分开')
  assert.deepEqual(preview, previewForRun(fresh.preview, runId), '实测侧预览与续跑的冻结输入不一致')
  const expected = { runId, inputsSha256: fresh.preview.inputsSha256, requestSha256: fresh.requestSha256 }
  assert.deepEqual(archived('baseline-operation.json'), expected, '实测侧原始请求或输入摘要与续跑不一致')
  const lateSeal = timedOutBeforeSeal(directory, mode, runId)
  let previousSeal: Seal | undefined
  if (!lateSeal) {
    const previous = archived('baseline-status.json')
    assert.ok(previous.runId === runId && previous.status === 'completed' && previous.processFinished === true
      && previous.cleanupComplete === true, '仅可复用原已完成并确认清理的 Run')
    const sealed = archived('baseline-sealed.json')
    const review = archived('independent-review.json')
    assert.ok(sealed.runId === runId && sealed.state === 'completed' && sealed.sealed === true && sealed.cleanupComplete === true
      && sealed.verdict === 'passed' && sealed.review === 'completed' && review.runId === runId, '实测侧缺少同一次业务通过的原封存与复核')
    assert.deepEqual(sealed.caseIds, fresh.caseIds)
    assert.equal(sealed.sourceDiagnosis, mode)
    assert.equal(sealed.inputsSha256, expected.inputsSha256)
    assert.equal(sealed.image, fresh.preview.imageId)
    assert.deepEqual(sealed.executionProgram, fresh.preview.executionProgram)
    assert.deepEqual(sealed.requiredMcpTools, fresh.preview.requiredMcpTools)
    assert.notEqual(review.state, 'fail', '先前的独立业务复核未通过')
    businessQuality(review, fresh.caseIds)
    previousSeal = sealed
  }
  const submitted = archived('baseline-submit.json')
  const receipt = submitted.first?.receipt
  assert.ok(submitted.verified === true && submitted.duplicate?.via === 'submission' && submitted.inputsSha256 === expected.inputsSha256
    && receipt?.runId === runId && receipt.requestSha256 === expected.requestSha256, '复用 Run 缺原实测的同请求重复回执')
  assert.deepEqual(receipt, submitted.duplicate.receipt, '原重复提交回执与首次提交不同')
  const live = observed ?? await platform('agents/eval/status', { run_id: runId })
  assert.ok(live.run_id === runId && live.run_created === true && live.frozen_inputs_available === true
    && live.status === 'completed' && live.process_finished === true && live.cleanup_complete === true
    && live.request_sha256 === expected.requestSha256, '在线回读未确认同一已完成 Run，不能重复提交续跑')
  assert.deepEqual({ source: live.source, sourceRef: live.source_ref, caseIds: live.cases,
    candidateSha256: live.candidate_sha256, evaluationCasesSha256: live.evaluation_sha256 },
  { source: fresh.request.source, sourceRef: fresh.request.source_ref, caseIds: fresh.caseIds,
    candidateSha256: receipt.candidateSha256, evaluationCasesSha256: receipt.evaluationCasesSha256 }, '复用 Run 的在线来源、版本或用例与原回执不一致')
  assert.equal(live.evaluation_source, fresh.request.evaluation_source, '复用 Run 的用例来源与本次预览不一致')
  const program = fresh.preview.executionProgram
  if (program) {
    assert.equal(live.program_origin?.root, program.root)
    assert.equal(live.program_origin?.commit, program.commit)
    for (const [file, hash] of Object.entries(program.implementation)) {
      assert.equal(live.evaluation_implementation?.[file], hash, `复用 Run 的执行制品已变化 ${file}`)
    }
  }
  return { frozen: { ...fresh, preview: { ...fresh.preview, runId } }, previousSeal,
    receipt: { mode, ...expected, ...(lateSeal ? { lateSeal: true } : {}) } }
}

export async function planResumedDiagnosisArm(directory: string, arm: DiagnosisArm, fresh: Frozen, platform: PlatformCall,
  requirePassed = false) {
  const prior = (file: string) => existsSync(join(directory, arm, file)) ? readReceipt(directory, `${arm}/${file}`) : undefined
  const preview = prior('baseline-preview.json')
  const operation = prior('baseline-operation.json')
  const sealed = prior('baseline-sealed.json')
  const review = prior('independent-review.json')
  const submitted = prior('baseline-submit.json')
  const status = prior('baseline-status.json')
  const hasRunEvidence = Boolean(sealed || review || submitted || status)
  const failedBusiness = sealed?.verdict === 'failed' || review?.state === 'fail' || review?.platformReview?.effectiveVerdict === 'failed'
  const claimedPass = !failedBusiness && (sealed?.verdict === 'passed' || review?.platformReview?.effectiveVerdict === 'passed')
  if (!preview) {
    assert.ok(!operation && !hasRunEvidence && !requirePassed, `上次 ${arm} 缺少可对应的冻结预览`)
    return { frozen: fresh }
  }
  const runId = preview.runId
  assert.match(runId ?? '', runIdPattern, `上次 ${arm} 缺少有效 Run ID`)
  assert.deepEqual(preview, previewForRun(fresh.preview, runId), '重跑侧预览不再对应原有冻结输入')
  assert.ok([sealed, review, status].every(value => !value || value.runId === runId)
    && (!submitted || submitted.first?.receipt?.runId === runId), '上次对照的证据与预览 Run ID 不一致')
  if (operation) {
    assert.deepEqual(operation, { runId, inputsSha256: fresh.preview.inputsSha256, requestSha256: fresh.requestSha256 },
      '重跑侧请求与上次实测不同')
  }
  let live
  try { live = await platform('agents/eval/status', { run_id: runId }) }
  catch (error) {
    if ((error as { rpcCode?: string }).rpcCode !== 'not_found') throw error
    assert.ok(!hasRunEvidence && !requirePassed, `上次 ${arm} 有受理证据，无法确认原 Run ${runId} 的状态`)
    return { frozen: fresh }
  }
  assert.equal(live.run_id, runId, '在线回执与上次预览的 Run ID 不一致')
  if (live.status === 'prepared' && live.run_created === false) {
    assert.equal(live.source, fresh.request.source)
    assert.ok(!hasRunEvidence && !requirePassed, `上次 ${arm} 的受理证据与原预留状态不一致`)
    return { frozen: { ...fresh, preview: { ...fresh.preview, runId } } }
  }
  if (!['completed', 'failed', 'cancelled'].includes(live.status) || live.process_finished !== true) {
    throw Object.assign(new Error(`上次 ${arm} 的 Run ${runId} 仍在执行或状态待核对，确认结束后再续跑`), { state: 'blocked' })
  }
  assert.ok(operation && live.request_sha256 === fresh.requestSha256, '在线终态与原冻结请求不一致')
  assert.ok(live.run_created === false || live.cleanup_complete === true, `上次 ${arm} 的 Run ${runId} 尚未确认清理`)
  if (arm === 'original') return { frozen: fresh }
  const lateSeal = timedOutBeforeSeal(directory, arm, runId)
  if (requirePassed || claimedPass) return verifyResumedDiagnosisArm(directory, arm, fresh, platform, live)
  if (live.status === 'completed' && !failedBusiness) {
    const actual = await platform('agents/runs/show', { run_id: runId })
    assert.equal(actual.run_id, runId, '在线封存证据与上次 Run ID 不一致')
    assert.equal(actual.manifest.status, 'completed', '在线封存证据缺少实际完成状态')
    if (actual.summary.effective_verdict === 'failed') return { frozen: fresh }
    if (lateSeal && actual.summary.effective_verdict === 'passed') {
      return verifyResumedDiagnosisArm(directory, arm, fresh, platform, live)
    }
    throw Object.assign(new Error(`上次 ${arm} 的 Run ${runId} 已结束，缺少可核验的复核或等待超时回执`), { state: 'blocked' })
  }
  return { frozen: fresh }
}

export function diagnosisResumeExpansion(previous: Record<string, unknown>, current: Record<string, unknown> & { caseIds: readonly string[] },
  allowExpansion: boolean) {
  const { caseIds: previousCases, ...previousIdentity } = previous
  const { caseIds, ...identity } = current
  assert.deepEqual(previousIdentity, identity, '续跑的来源、执行环境、程序或 Mock 与原配对不一致')
  if (isDeepStrictEqual(previousCases, caseIds)) return
  assert.ok(allowExpansion && Array.isArray(previousCases) && previousCases.length > 0 && previousCases.length < caseIds.length
    && new Set(previousCases).size === previousCases.length && previousCases.every(id => typeof id === 'string' && caseIds.includes(id)),
  '续跑的开发用例范围与原配对不一致')
  return previousCases as string[]
}

export async function runDiagnosisPair(source: ReturnType<typeof readBaselineHandoff>, output: string,
  options: { execute: boolean; evaluationSha256?: string; caseId?: string; caseIds?: readonly string[]; baselineEnvironment?: unknown; freezeProgram?: boolean;
    readiness?: { candidateProgramRoot: string; caseId: string; regressionCases: string[] }; resumeDirectory?: string;
    requiredMcpTools?: readonly string[] }) {
  const { readiness, resumeDirectory, requiredMcpTools } = options
  assert.ok(!requiredMcpTools || options.freezeProgram && !readiness, '继承首轮工具门槛只用于同条件的源码诊断对照')
  if (resumeDirectory !== undefined) {
    assert.ok(options.execute && (options.freezeProgram || readiness), '继续已有 Run 需要实际执行的固定程序对照')
    assert.ok(realpathSync(resumeDirectory) === resumeDirectory && lstatSync(resumeDirectory).isDirectory()
      && resumeDirectory !== output && !output.startsWith(resumeDirectory + sep), '继续评测须读取原配对目录并写入独立的新证据目录')
  }
  const { development, workspaceId } = source
  const { candidate, instance, evaluation } = development
  const { data, program, agentId } = source.source.instance
  assert.equal(agentId, journeyAgentId)
  const base = new URL(development.environment.base)
  assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && Number(base.port) >= 1024
    && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash, '配对只能使用 04 交接的本机隔离平台')
  const checkProcess = () => {
    const state = managedState(data, program)
    assert.ok(state && state.host === base.hostname && state.port === Number(base.port)
      && new URL(state.publicUrl ?? state.url).href === base.href && ownsPort(state.pid, state.host, state.port), '隔离平台须已启动并拥有实际监听')
    return { pid: state.pid, birth: state.birth }
  }
  const processIdentity = checkProcess()
  const { platform, downloadRunEvidence } = await openPrivatePlatform(base, data, workspaceId)
  mkdirSync(output, { mode: 0o700 })
  const save = (name: string, value: unknown) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  const progress = (message: string) => console.error(`07 源码诊断配对 ${message}`)
  const published = Boolean(readiness || options.freezeProgram)
  const mock = published ? undefined : await startBaselineMock()
  try {
    const target = { base, data, workspaceId }
    const fixture = mock ? await verifyBaselineCoverage({ platform, target, handoff: development, mockSpecUrl: mock.specUrl }) : undefined
    const catalog = fixture ? undefined : await verifyBaselineCatalog({ platform, target, handoff: development })
    const coverage = fixture ?? catalog
    const mockIdentity = mock?.identity ?? await verifyBaselineMockService()
    assert.ok(coverage?.complete)
    const authoredCase = options.caseId ?? 'U-ASSET-001'
    const caseIds = [...(options.caseIds ?? readiness?.regressionCases ?? [authoredCase])]
    if (options.caseIds) {
      assert.ok(options.evaluationSha256, '已确认的开发用例需要 06 当前评测文档摘要')
      await verifyConfirmedMockCases(platform, caseIds, options.evaluationSha256, evaluation.authoredCase)
    } else {
      assert.ok(caseIds.every(id => coverage.applicableCaseIds.includes(id)), '开发配对只执行已核实的本机只读资产场景')
    }
    if (mock) assert.ok(fixture?.mcpFixture, '配对缺少关闭其他来源的 Mock 映射')
    const supportProfile = published && authoredCase === 'U-ASSET-003' && evaluation.authoredCase.id === authoredCase
      && caseIds.includes(authoredCase) ? catalog?.fixtureInput : undefined
    const model = development.environment.model
    const checkEnvironment = async () => {
      const [mcp, control, models] = await Promise.all([platform('mcp/configuration'), platform('mcp/control/status'), platform('models/list')])
      const verifyMcp = published ? verifyMcpAssetPublication : verifyLiveMcp
      const runtimeMcpRevision = verifyMcp(mcp, data, base.hostname, development.environment.mcpRevision)
      const controlSha256 = digest(control.configuration)
      assert.equal(controlSha256, development.environment.effectiveControlSha256)
      const reviewer = models.business_default
      assert.ok(reviewer && !models.migration_required && [reviewer, model].every(route => models.business_allowed.some((item: any) =>
        item.provider === route.provider && item.model === route.model)), '评审模型与被测模型须能在固定环境中读取')
      assert.deepEqual(checkProcess(), processIdentity, '隔离平台运行代次在配对中发生变化')
      const environment = { modelRevision: models.business_model_revision, reviewer, model, mcpRevision: mcp.revision, runtimeMcpRevision, controlSha256 }
      return { environment, readOnlySupport: supportProfile
        ? verifyAssetReadOnlySupport({ data, base, workspaceId, groups: mcp.value.groups, ...supportProfile }) : undefined }
    }
    const { environment, readOnlySupport } = await checkEnvironment()
    const { modelRevision, reviewer, mcpRevision, controlSha256 } = environment
    if (options.baselineEnvironment) assert.deepEqual({ modelRevision, reviewer, mcpRevision, model,
      effectiveControlSha256: controlSha256 }, options.baselineEnvironment, '对照运行环境偏离 05 正式基线')
    const verifyEnvironment = async () => {
      assert.deepEqual(await checkEnvironment(), { environment, readOnlySupport }, '配对运行环境已发生变化')
      if (options.evaluationSha256) {
        const detail = await platform('agents/detail', { agent_id: agentId })
        assert.equal(detail.evaluation?.sha256, options.evaluationSha256, '06 已确认的开发用例文档已发生变化')
      }
    }
    const revision = (cwd: string) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', timeout: 8000 }).trim()
    const programCommit = revision(program)
    const order = readiness ? ['on-failure', 'always', 'original'] : ['on-failure', 'always']
    const pairInputs = { workspaceId, candidate, environment, programCommit, processIdentity, imageId: instance.imageId,
      ...(fixture ? { fixtureSha256: fixture.mcpProjection.fixtureSha256 } : {}), caseIds, mock: mockIdentity, order }
    const earlierCases = resumeDirectory ? diagnosisResumeExpansion(readReceipt(resumeDirectory, 'pair-inputs.json'), pairInputs,
      Boolean(options.caseIds && requiredMcpTools && !readiness)) : undefined
    const reuseDirectory = earlierCases ? undefined : resumeDirectory
    if (readOnlySupport) {
      save('read-only-support.json', { caseId: authoredCase, runtimeMcpRevision: environment.runtimeMcpRevision, ...readOnlySupport })
    }
    const input = { source: candidate.sourceId, sourceRef: `git:${candidate.commit}`, candidateDigest: candidate.platformDigest,
      evaluationSha256: options.evaluationSha256 ?? evaluation.sha256,
      evaluationSource: options.evaluationSha256 ? 'current' as const : 'source' as const,
      imageId: instance.imageId, imageFingerprint: source.source.source.configuration.imageFingerprint,
      programCommit, cases: caseIds, model, ...(fixture ? { mcpFixture: fixture.mcpFixture, mockEndpoint: mock!.specUrl } : {}) }
    const publishedMock = published ? { data, mcpRevision, runtimeProjectionRevision: environment.runtimeMcpRevision } : undefined
    const toolName = `mcp__${mockIdentity.sourceId}__${mockIdentity.toolName}`
    if (requiredMcpTools) assert.deepEqual(requiredMcpTools, [toolName], '对照必需工具与 05 固定 Mock 不一致')
    function freezeArm(mode: DiagnosisMode, cases: string[], original: boolean, savePreview: (name: string, value: unknown) => void) {
      const programRoot = readiness && !original ? readiness.candidateProgramRoot : published ? program : undefined
      const requiredTools = readiness && !original ? [toolName] : requiredMcpTools
      return freezeBaselineRun(platform, { ...input, cases, sourceDiagnosis: mode,
        ...(requiredTools ? { requiredMcpTools: requiredTools } : {}),
        ...(programRoot ? { programRoot, programCommit: revision(programRoot) } : {}) }, savePreview)
    }
    if (earlierCases && resumeDirectory) {
      const previousPair = readReceipt(resumeDirectory, 'result.json')
      assert.ok(previousPair.state === 'compared' && previousPair.sameBusinessEffect, '补齐开发用例前须确认旧配对已封存')
      const verified = []
      for (const mode of ['always', 'on-failure'] as const) {
        await verifyEnvironment()
        const oldPreview = await freezeArm(mode, earlierCases, false, () => {})
        const { receipt } = await verifyResumedDiagnosisArm(resumeDirectory, mode, oldPreview, platform)
        assert.equal(receipt.runId, (mode === 'always' ? previousPair.always : previousPair.onFailure)?.runId)
        verified.push(receipt)
      }
      save('prior-development-scope.json', { directory: resumeDirectory, previousCaseIds: earlierCases,
        currentCaseIds: caseIds, runs: verified, verified: true })
      progress('已回查旧范围的两条封存 Run，继续执行尚未评测的完整开发范围')
    }
    save('pair-inputs.json', pairInputs)
    async function prepare(mode: DiagnosisMode, original = false) {
      const label: DiagnosisArm = original ? 'original' : mode
      const path = join(output, label)
      mkdirSync(path, { mode: 0o700 })
      const saveStage = (name: string, value: unknown) => writeFileSync(join(path, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      await verifyEnvironment()
      progress(`预览 ${label}`)
      const requiredTools = readiness && !original ? [toolName] : requiredMcpTools
      const fresh = await freezeArm(mode, caseIds, original, reuseDirectory ? () => {} : saveStage)
      const resumed = reuseDirectory ? await planResumedDiagnosisArm(reuseDirectory, label, fresh, platform,
        Boolean(readiness) && label === 'on-failure') : undefined
      const frozen = resumed?.frozen ?? fresh
      if (reuseDirectory) saveStage('baseline-preview.json', frozen.preview)
      assert.equal(frozen.preview.fixtureSha256, fixture?.mcpProjection.fixtureSha256)
      assert.deepEqual(frozen.previewResult.required_mcp_tools ?? [], requiredTools ?? [])
      return { frozen, saveStage, resumed: resumed?.receipt, previousSeal: resumed?.previousSeal }
    }

    async function runStage(mode: DiagnosisMode, { frozen, saveStage, resumed, previousSeal }: Awaited<ReturnType<typeof prepare>>, original = false) {
      progress(`${resumed ? '回读已完成的' : '执行'} ${original ? 'original' : mode} ${frozen.preview.runId}`)
      const started = performance.now()
      const start = mock?.observations().length ?? 0
      const run = await executeBaselineRun(platform, frozen, saveStage, { verifyEnvironment, downloadEvidence: downloadRunEvidence,
        publishedMock, onProgress: progress, ...(mode === 'always' ? { timeoutMs: 1_500_000 } : {}) })
      assert.equal(run.sealed.state, 'completed')
      assert.equal(run.sealed.cleanupComplete, true)
      assert.equal(run.repeated.verified, true)
      assert.equal(run.view.source.source_diagnosis_mode, mode, 'Run 封存的源码诊断策略与预览不一致')
      if (previousSeal) {
        assert.deepEqual(run.sealed.trace, previousSeal.trace, '续跑回读的轨迹与原封存不同')
        assert.deepEqual(run.sealed.cases, previousSeal.cases, '续跑回读的逐案证据与原封存不同')
      }
      if (frozen.preview.requiredMcpTools) {
        saveStage('required-tools-first-request.json', firstRequiredToolsProof(run, frozen.preview.requiredMcpTools))
      }
      if (readOnlySupport) await verifyEnvironment()
      const review = reviewBaseline({ run, frozen: { ...frozen, reviewer: environment.reviewer }, onlyPublishedAsset: Boolean(publishedMock),
        ...(readOnlySupport ? { readOnlySupport } : {}) }, authoredCase)
      saveStage('independent-review.json', review)
      const quality = businessQuality(review, caseIds, original ? readiness?.caseId : undefined)
      let firstToolVisible: boolean | undefined
      if (readiness) {
        const selected = run.cases.find(item => item.caseId === readiness.caseId)
        const sessionId = review.cases.find(item => item.caseId === readiness.caseId)?.actual?.sessionId
        assert.ok(selected && sessionId)
        firstToolVisible = firstRequestHasTool(selected.files.trace, sessionId, toolName)
        saveStage('tool-readiness.json', { caseId: readiness.caseId, sessionId, firstToolVisible, toolName })
        if (!original) assert.equal(firstToolVisible, true, '候选首轮的实际模型请求没有固定 Mock 工具')
      }
      const observations = mock?.observations().slice(start)
      if (observations) assert.deepEqual(observations.map(item => [item.outcome, item.status]),
        quality.filter(item => item.mock).map(() => ['ok', 200]), '实测 Mock 读取须与同一 Run 的原生回执一致')
      const diagnosis = run.view.source_diagnosis ?? run.view.summary?.source_diagnosis
      assert.ok(diagnosis && typeof diagnosis.status === 'string', '封存 Run 缺少独立源码诊断结论')
      if (mode === 'on-failure') {
        assert.equal(diagnosis.status, 'not_requested', '业务证据通过时按需模式仍执行了源码诊断')
        assert.equal(diagnosis.conclusion, 'inconclusive')
        assert.ok((diagnosis.required_parts ?? diagnosis.scope?.length) === 0, '按需跳过后仍留下源码诊断读取')
      } else assert.notEqual(diagnosis.status, 'not_requested', '对照组须保留全源码诊断')
      return { runId: run.runId, elapsedMs: resumed ? null : Math.round(performance.now() - started), quality, resources: review.resources,
        observedSettlementsByRole: run.status.model_calls_by_role, diagnosis: { status: diagnosis.status,
        conclusion: diagnosis.conclusion, requiredParts: diagnosis.required_parts ?? diagnosis.scope?.length,
        readParts: diagnosis.read_parts ?? diagnosis.scope?.filter((item: any) => item.complete).length },
        evaluationCasesSha256: run.sealed.evaluationCasesSha256, reviewPolicySha256: review.platformReview.modelPolicySha256,
        ...(firstToolVisible === undefined ? {} : { firstToolVisible }),
        sealed: { ...run.sealed, programCommit: frozen.programCommit ?? programCommit,
          executionSha256: digest({ sourceDiagnosis: mode, ...(run.sealed.executionProgram ? { implementation: run.sealed.executionProgram.implementation } : {}) }),
          modelCallsComplete: run.status.model_calls_complete === true, tokenUsageComplete: run.status.token_usage_complete === true,
          resources: { calls: review.resources.calls, tokens: review.resources.tokens } },
        observations }
    }

    const original = readiness ? await prepare('always', true) : undefined
    const control = await prepare('always')
    const experiment = await prepare('on-failure')
    comparePreviews(control.frozen, experiment.frozen)
    if (original) {
      const { program_root: _left, ...before } = original.frozen.request
      const { program_root: _right, required_mcp_tools: _tools, ...after } = control.frozen.request
      assert.deepEqual(before, after, '首轮就绪对照的业务输入或执行条件发生变化')
      assert.ok(validToolReadinessPrograms(original.frozen.preview.executionProgram, control.frozen.preview.executionProgram),
        '首轮工具对照使用同一程序根时须冻结相同程序，使用不同程序根时须有执行文件变化')
    }
    if (!options.execute) {
      save('result.json', { state: 'previewed', workspaceId,
        previews: [...(original ? [original.frozen.preview] : []), control.frozen.preview, experiment.frozen.preview] })
      return undefined
    }
    let reproduced: Awaited<ReturnType<typeof runStage>> | undefined
    let always: Awaited<ReturnType<typeof runStage>>, onFailure: Awaited<ReturnType<typeof runStage>>
    const readControlFirst = !original && Boolean(control.resumed) && !experiment.resumed
    if (readControlFirst) {
      always = await runStage('always', control)
      onFailure = await runStage('on-failure', experiment)
    } else {
      onFailure = await runStage('on-failure', experiment)
      always = await runStage('always', control)
    }
    if (reuseDirectory) {
      const runs = [experiment.resumed, control.resumed].filter(Boolean)
      save('resumed-runs.json', { directory: reuseDirectory, runs, verified: true,
        readbackOrder: readControlFirst ? ['always', 'on-failure'] : order })
    }
    // 实例启动共用模型设置准入锁，逐组启动并等待上一组封存。
    if (original) reproduced = await runStage('always', original, true)
    await verifyEnvironment()
    assert.deepEqual(always.quality, onFailure.quality, '两侧独立业务效果不同')
    assert.equal(always.evaluationCasesSha256, onFailure.evaluationCasesSha256)
    assert.equal(always.reviewPolicySha256, onFailure.reviewPolicySha256)
    if (reproduced) {
      assert.equal(reproduced.evaluationCasesSha256, always.evaluationCasesSha256)
      assert.equal(reproduced.reviewPolicySha256, always.reviewPolicySha256)
    }
    const comparison = compareObservedResources(always.resources, onFailure.resources)
    const left = reproduced ?? always
    const rollback = original?.frozen ?? control.frozen
    const [before, candidateBefore] = await Promise.all([platform('agents/eval/status', { run_id: left.runId }),
      platform('agents/eval/status', { run_id: onFailure.runId })])
    const runCount = mock?.observations().length
    await assert.rejects(platform('agents/eval/start', { ...rollback.request, run_id: onFailure.runId }), { rpcCode: 'conflict' })
    const [after, candidateAfter] = await Promise.all([platform('agents/eval/status', { run_id: left.runId }),
      platform('agents/eval/status', { run_id: onFailure.runId })])
    for (const [initial, observed] of [[before, after], [candidateBefore, candidateAfter]]) {
      assert.equal(observed.run_id, initial.run_id)
      assert.equal(observed.request_sha256, initial.request_sha256)
      assert.match(observed.request_sha256, /^[a-f0-9]{64}$/)
      assert.equal(observed.status, 'completed')
      assert.equal(observed.cleanup_complete, true)
    }
    const restored = await freezeBaselineRun(platform, { ...input, sourceDiagnosis: 'always',
      ...(requiredMcpTools ? { requiredMcpTools } : {}),
      ...(published ? { programRoot: program } : {}) }, (name, value) => save(`recovered-${name}`, value))
    assert.equal(restored.requestSha256, rollback.requestSha256)
    assert.equal(restored.preview.inputsSha256, rollback.preview.inputsSha256)
    assert.deepEqual(restored.preview.executionProgram, rollback.preview.executionProgram)
    assert.equal(mock?.observations().length, runCount, '冲突与恢复预览不得额外执行 Mock 请求')
    await verifyEnvironment()
    const recovery = { tested: true as const, baselineRunId: left.runId, rejectedCandidateRunId: onFailure.runId,
      restoredRequestSha256: restored.requestSha256, restoredInputsSha256: restored.preview.inputsSha256, conflictCode: 'conflict' }
    const reproducedIssue = reproduced && reproduced.firstToolVisible === false && reproduced.quality.some(item =>
      item.caseId === readiness?.caseId && item.independentVerdict === 'failed' && item.toolCalls === 0)
    const result = { state: 'compared', workspaceId, mode: 'development-diagnosis-pair', sameBusinessEffect: true,
      measurement: comparison.complete ? 'complete' : 'observed-only', comparison, always, onFailure, recovery,
      ...(reproduced ? { original: reproduced, reproducedIssue: Boolean(reproducedIssue) } : {}) }
    save('result.json', result)
    progress(`已封存两侧 Run ${always.runId} / ${onFailure.runId}`)
    return result
  } catch (error) {
    const message = publicOutput((error as Error).message.split('\n', 1)[0])
    save('failure.json', { state: 'failed', message })
    throw error
  } finally { await mock?.close() }
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, output: { type: 'string' }, execute: { type: 'boolean' } } })
  assert.ok(values.handoff && values.output, '配对需要 --handoff 与 --output；提供 --execute 才提交真实运行')
  await runDiagnosisPair(readBaselineHandoff(root, values.handoff), resolve(root, values.output), { execute: Boolean(values.execute) })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(publicOutput(String(error.message).split('\n', 1)[0])); process.exitCode = 1 })
}
