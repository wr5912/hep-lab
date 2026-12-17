import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { verifyAssistantAttribution } from './assistant-behavior-contract.mts'
import { checkProgramOrigin, executionProgram, publishedAssetTool } from './baseline-journey-run.mts'
import { regressionBudgetForCases, supplementaryBaselines, type ResourceCount,
  type SupplementaryBaseline } from './development-resource-budget.mts'
import {
  checkpointEvidence, optimizationJourneyCheckpoints, readOptimizationHandoff, readPassedJourneyReport, scopedDriverCheckpoints,
  type CheckpointReceipt, type ResultState,
} from './journey-checks.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'
import { withOriginRunFiles } from './regression-origin-runs.mts'

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const digest = /^[a-f0-9]{64}$/
const commit = /^[a-f0-9]{40}$/
const runId = /^run-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const validCases = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0
  && new Set(value).size === value.length && value.every(id => typeof id === 'string' && /^U-[A-Z0-9-]+$/.test(id))
const sameCases = (actual: unknown, expected: string[]) => validCases(actual) && isDeepStrictEqual(actual.toSorted(), expected.toSorted())
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function readIndependentHoldoutManifest(directory: string, expected: {
  holdoutCaseIds: string[], holdoutEvaluationSha256: string, holdoutManifestSha256?: string
}) {
  if (realpathSync(directory) !== directory) throw new Error('独立留出目录须使用真实路径')
  const rawManifest = readFileSync(checkpointEvidence(directory, 'manifest.json'))
  const manifest = JSON.parse(rawManifest.toString('utf8'))
  const manifestSha256 = sha256(rawManifest)
  if (!digest.test(expected.holdoutEvaluationSha256) || manifest.evaluation_sha256 !== expected.holdoutEvaluationSha256
    || expected.holdoutManifestSha256 !== undefined && manifestSha256 !== expected.holdoutManifestSha256
    || !sameCases(manifest.case_ids, expected.holdoutCaseIds)) {
    throw new Error('独立留出的清单、编号或冻结摘要与 06 交接不符')
  }
  return { manifestSha256, evaluationSha256: manifest.evaluation_sha256 as string, caseIds: manifest.case_ids as string[] }
}

type OptimizationSource = ReturnType<typeof readOptimizationHandoff>
type DiagnosisMode = 'always' | 'on-failure'
type ExecutionProgram = { root: string; commit: string; implementation: Record<string, string> }
type ToolReadiness = { caseId: string; fixedWithFullDiagnosisRunId: string }
type VersionIdentity = { sourceId: string; sourceRef: string; candidateSha256: string; programCommit: string; executionSha256: string;
  sourceDiagnosis?: DiagnosisMode; executionProgram?: ExecutionProgram }
type Proofs = Record<'reproduction-and-scope' | 'candidate-generation' | 'development-regression' | 'recover-and-freeze', any>

export function optimizationBudgetInputs(source: OptimizationSource) {
  const { baseline } = source.source
  const cases = source.feedback.developmentCaseIds
  const original = { runId: baseline.runId as string, caseIds: baseline.run.caseIds as string[],
    calls: baseline.resources?.calls as number, tokens: baseline.resources?.tokens?.total as number }
  if (!validCases(cases) || !validCases(original.caseIds) || !runId.test(original.runId)
    || ![original.calls, original.tokens].every(value => count(value) && value > 0)) {
    throw new Error('旅程 07 缺少 05 原版完整资源计量')
  }
  const supplements = supplementaryBaselines(cases, original.caseIds, source.supplementaryRuns ?? [])
  const covered = new Set([...original.caseIds, ...supplements.flatMap(run => run.caseIds)])
  if (!cases.every(id => covered.has(id)) || supplements.some(run => run.caseIds.some(id => !cases.includes(id) || original.caseIds.includes(id)))) {
    throw new Error('旅程 07 开发用例范围须由同批 05 和 06 原版 Run 完整覆盖')
  }
  return { original, supplements }
}

function verifyOptimizationBudget(source: OptimizationSource, development: Proofs['development-regression']) {
  const cases = source.feedback.developmentCaseIds
  const { original, supplements: expected } = optimizationBudgetInputs(source)
  const sources = development.budgetSources
  const supplements = sources?.supplements ?? []
  if (sources && !isDeepStrictEqual(sources.original, original)) throw new Error('旅程 07 资源预算须绑定 05 原版用量')
  if (!Array.isArray(supplements) || supplements.length !== expected.length || !supplements.every((row, index) => {
    if (!row) return false
    const { calls, tokens, ...identity } = row as SupplementaryBaseline & ResourceCount
    return isDeepStrictEqual(identity, expected[index]) && [calls, tokens].every(value => count(value) && value > 0)
  })) throw new Error('旅程 07 资源预算须绑定 06 已封存补充基线的实际用量')
  const { calls, tokens } = regressionBudgetForCases(cases, original.caseIds, original, supplements)
  if (!isDeepStrictEqual(development.budget, { max_model_calls: calls, max_tokens: tokens })) {
    throw new Error('旅程 07 资源预算与所选原版基线计量不一致')
  }
}

export function baselineRegressionMcpTools(source: OptimizationSource) {
  const required = source.source.baseline.run.requiredMcpTools
  if (required === undefined) return
  if (!isDeepStrictEqual(required, [publishedAssetTool])) throw new Error('05 冻结的首轮工具须为已发布的固定 Mock 资产查询工具')
  return [publishedAssetTool]
}

export function regressionMcpTools(input: ReturnType<typeof readRegressionHandoff>, arm: 'baseline' | 'candidate' | 'holdout') {
  return baselineRegressionMcpTools(input.source)
    ?? (input.route === 'optimized' && input.optimization.toolReadiness && arm !== 'baseline' ? [publishedAssetTool] : undefined)
}

export function verifyRegressionFirstRequests(run: any, proof: any, required: readonly string[]) {
  if (proof?.runId !== run.runId || !isDeepStrictEqual(proof.requiredMcpTools, required)
    || !Array.isArray(proof.cases) || !Array.isArray(run.cases)
    || !sameCases(proof.cases.map((item: any) => item.caseId), run.caseIds)
    || new Set(proof.cases.map((item: any) => item.sessionId)).size !== proof.cases.length
    || !proof.cases.every((item: any) => {
      const trace = run.cases.find((row: any) => row.caseId === item.caseId)?.sources?.trace
      return text(item.sessionId) && digest.test(item.traceSha256) && trace?.complete === true && item.traceSha256 === trace.sha256
    })) {
    throw new Error('首轮必需工具证据未对应本次 Run 的全部用例及原生轨迹')
  }
}

export const optimizationAssistantEvidence = 'assistant-attribution.json'

export function optimizationAssistantTarget(source: OptimizationSource) {
  const { configuration } = source.source.source.source.source
  return { workspaceId: source.workspaceId, programRoot: configuration.program, dataRoot: configuration.data,
    managerHome: configuration.manager, model: configuration.selection }
}

export type OptimizationAssistantReference = {
  sha256: string
  principlesSha256: string
  profileSha256: string
  skillSha256: Record<string, string>
  referenceSha256: Record<string, string>
  permissionSha256: string
}

export function verifyOptimizationAssistantEvidence(source: OptimizationSource, reference: OptimizationAssistantReference, bytes: Buffer) {
  if (reference.sha256 !== sha256(bytes) || !digest.test(reference.principlesSha256) || !digest.test(reference.profileSha256)) {
    throw new Error('旅程 07 管理助手复核证据或实际装载摘要不一致')
  }
  const report = JSON.parse(bytes.toString('utf8'))
  verifyAssistantAttribution(report, { ...optimizationAssistantTarget(source), principlesSha256: reference.principlesSha256 })
  if (report.identity.profileSha256 !== reference.profileSha256 || !isDeepStrictEqual(report.identity.skillSha256, reference.skillSha256)) {
    throw new Error('旅程 07 管理助手复核的 Profile 或 Skill 与同次实际装载不一致')
  }
  if (!isDeepStrictEqual(report.identity.referenceSha256, reference.referenceSha256)) {
    throw new Error('旅程 07 管理助手复核引用的术语与方法资料摘要不一致')
  }
  if (!digest.test(reference.permissionSha256) || report.identity.permissionSha256 !== reference.permissionSha256) {
    throw new Error('旅程 07 管理助手复核的工作范围或工具权限摘要不一致')
  }
}

export function regressionExecutionDigest(sourceDiagnosis: DiagnosisMode, program?: ExecutionProgram) {
  return sha256(JSON.stringify({ sourceDiagnosis, ...(program ? { implementation: program.implementation } : {}) }))
}

export function validToolReadinessPrograms(baseline?: ExecutionProgram, candidate?: ExecutionProgram) {
  if (!baseline || !candidate) return false
  return baseline.root === candidate.root ? isDeepStrictEqual(baseline, candidate)
    : !isDeepStrictEqual(baseline.implementation, candidate.implementation)
}

function versionIdentity(value: VersionIdentity | undefined, agentId: string): value is VersionIdentity {
  const revision = typeof value?.sourceRef === 'string' ? value.sourceRef.split(':')[1] : undefined
  const program = value?.executionProgram
  return Boolean(revision && commit.test(revision) && value?.sourceRef === `git:${revision}`
    && value.sourceId === `business:${agentId}@${revision}` && digest.test(value.candidateSha256)
    && commit.test(value.programCommit) && digest.test(value.executionSha256)
    && (program === undefined || program && text(program.root) && isAbsolute(program.root) && resolve(program.root) === program.root
      && program.commit === value.programCommit && program.implementation && !Array.isArray(program.implementation)
      && digest.test(program.implementation['dsh-eval.mts'] ?? program.implementation['dsh-eval'])
      && Object.values(program.implementation).every(sha => typeof sha === 'string' && digest.test(sha))))
}

/** 验证 07 冻结回执的固定版本、开发 Run 与隔离边界。 */
export function verifyOptimizationProofs(source: OptimizationSource, proofs: Proofs) {
  const { feedback, releaseId, archiveSha256, workspaceId, sha256: parentSha256 } = source
  const { baseline: previous } = source.source
  const scope = proofs['reproduction-and-scope']
  const generation = proofs['candidate-generation']
  const development = proofs['development-regression']
  const frozen = proofs['recover-and-freeze']
  if (!scope || !generation || !development || !frozen) throw new Error('旅程 07 缺少完整的同次优化证据')
  if (frozen.parentReportSha256 !== parentSha256 || frozen.releaseId !== releaseId
    || frozen.archiveSha256 !== archiveSha256 || frozen.workspaceId !== workspaceId
    || frozen.baselineRunId !== previous.runId || frozen.evaluationSha256 !== feedback.evaluationSha256
    || !sameCases(frozen.developmentCaseIds, feedback.developmentCaseIds) || !sameCases(frozen.holdoutCaseIds, feedback.holdoutCaseIds)
    || !digest.test(feedback.holdoutEvaluationSha256) || frozen.holdoutEvaluationSha256 !== feedback.holdoutEvaluationSha256) {
    throw new Error('旅程 07 冻结交接的 06 批次、原基线或开发和留出分集不一致')
  }
  if (scope.baselineRunId !== previous.runId || !runId.test(scope.reproductionRunId)
    || !text(scope.rootCause) || !text(scope.objective) || !text(scope.authorizedScope)
    || !validCases(scope.caseIds) || !scope.caseIds.every((id: string) => feedback.developmentCaseIds.includes(id))) {
    throw new Error('旅程 07 缺少绑定原基线和开发用例的实际复现及授权范围')
  }
  const diagnosis = scope.diagnosis
  if (diagnosis?.status !== 'completed' || !Number.isSafeInteger(diagnosis.requiredParts)
    || diagnosis.requiredParts <= 0 || diagnosis.readParts !== diagnosis.requiredParts) {
    throw new Error('旅程 07 复现缺少与必读范围一致的已完成源码诊断')
  }
  const agentId = source.source.source.source.instance.agentId
  const { baseline, candidate } = generation
  if (!versionIdentity(baseline, agentId) || !versionIdentity(candidate, agentId)
    || baseline.sourceId !== previous.run.source || baseline.sourceRef !== previous.run.sourceRef
    || baseline.candidateSha256 !== previous.run.candidateSha256
    || (baseline.candidateSha256 === candidate.candidateSha256 && baseline.programCommit === candidate.programCommit
      && baseline.executionSha256 === candidate.executionSha256)
    || !digest.test(generation.changeSha256) || !isDeepStrictEqual(frozen.baseline, baseline)
    || !isDeepStrictEqual(frozen.candidate, candidate) || frozen.changeSha256 !== generation.changeSha256
    || frozen.recovery?.tested !== true || !isDeepStrictEqual(frozen.recovery.restored, baseline)) {
    throw new Error('旅程 07 候选来源、实际改动、冻结版本或失败恢复回执不一致')
  }
  const { caseIds, budget, left, right } = development
  const issueCaseIds = [...new Set(feedback.issues.map(issue => issue.caseId))]
  const toolReadiness: ToolReadiness | undefined = scope.toolReadiness
  const inherited = baselineRegressionMcpTools(source)
  if (issueCaseIds.length || toolReadiness !== undefined) {
    if (inherited || !toolReadiness || toolReadiness.caseId !== mockAssetFollowup.id || !sameCases(issueCaseIds, [toolReadiness.caseId])
      || !scope.caseIds.includes(toolReadiness.caseId) || !Array.isArray(caseIds) || !caseIds.includes(toolReadiness.caseId)
      || scope.reproductionRunId !== left?.runId || left?.verdict !== 'failed'
      || left.requiredMcpTools !== undefined || !isDeepStrictEqual(right?.requiredMcpTools, [publishedAssetTool])
      || !runId.test(toolReadiness.fixedWithFullDiagnosisRunId)
      || [previous.runId, left?.runId, right?.runId].includes(toolReadiness.fixedWithFullDiagnosisRunId)
      || !validToolReadinessPrograms(baseline.executionProgram, candidate.executionProgram)) {
      throw new Error('旅程 07 缺少覆盖 06 待解决问题的首轮工具实际复现、修复对照及回归')
    }
  }
  if (!toolReadiness && ![left, right].every(run => isDeepStrictEqual(run?.requiredMcpTools, inherited))) {
    throw new Error('旅程 07 两侧封存输入的首轮工具与 05 基线不一致')
  }
  if ((baseline.executionProgram || candidate.executionProgram)
    && (!baseline.executionProgram || !candidate.executionProgram || baseline.sourceDiagnosis !== 'always'
      || candidate.sourceDiagnosis !== 'on-failure' || scope.reproductionRunId !== left?.runId
      || baseline.executionSha256 !== regressionExecutionDigest(baseline.sourceDiagnosis, baseline.executionProgram)
      || candidate.executionSha256 !== regressionExecutionDigest(candidate.sourceDiagnosis, candidate.executionProgram))) {
    throw new Error('旅程 07 冻结执行策略无法对应两侧程序摘要和原版复现 Run')
  }
  if (!sameCases(caseIds, feedback.developmentCaseIds)) throw new Error('旅程 07 开发用例范围与 06 不一致，验收仅含开发集')
  verifyOptimizationBudget(source, development)
  const withinBudget = (run: any, version: VersionIdentity) => runId.test(run?.runId) && run.state === 'completed'
    && run.sealed === true && run.cleanupComplete === true && run.source === version.sourceId && run.sourceRef === version.sourceRef
    && run.candidateSha256 === version.candidateSha256 && run.programCommit === version.programCommit
    && isDeepStrictEqual(run.executionProgram, version.executionProgram)
    && (!version.executionProgram || run.sourceDiagnosis === version.sourceDiagnosis)
    && run.executionSha256 === version.executionSha256 && digest.test(run.inputsSha256) && digest.test(run.trace?.sourceSha256)
    && count(run.trace.observedEvents) && run.trace.observedEvents > 0
    && digest.test(run.evaluationCasesSha256) && run.evaluationDocumentSha256 === feedback.evaluationSha256
    && run.image === previous.run.image && sameCases(run.caseIds, caseIds) && run.review === 'completed'
    && run.modelCallsComplete === true && run.tokenUsageComplete === true && count(run.resources?.calls)
    && run.resources.calls <= budget.max_model_calls && count(run.resources.tokens?.total)
    && count(run.resources.tokens.input) && count(run.resources.tokens.output)
    && run.resources.tokens.total === run.resources.tokens.input + run.resources.tokens.output
    && run.resources.tokens.total <= budget.max_tokens
  if (!validCases(caseIds) || !scope.caseIds.every((id: string) => caseIds.includes(id))
    || !caseIds.every(id => feedback.developmentCaseIds.includes(id) && !feedback.holdoutCaseIds.includes(id))
    || !isDeepStrictEqual(development.environment, previous.environment) || development.causalComparable !== true
    || !count(budget?.max_model_calls) || !count(budget.max_tokens)
    || !withinBudget(left, baseline) || !withinBudget(right, candidate) || left.runId === right.runId
    || left.evaluationCasesSha256 !== right.evaluationCasesSha256 || !['passed', 'failed'].includes(left.verdict) || right.verdict !== 'passed'
    || !isDeepStrictEqual(frozen.developmentRunIds, [left.runId, right.runId])) {
    throw new Error('旅程 07 未取得仅含开发集的可比回归、资源计量或同一候选业务复核')
  }
  return {
    baseline, candidate, evaluationSha256: feedback.evaluationSha256 as string,
    developmentCaseIds: frozen.developmentCaseIds as string[], holdoutCaseIds: frozen.holdoutCaseIds as string[],
    holdoutEvaluationSha256: feedback.holdoutEvaluationSha256 as string,
    developmentRunIds: frozen.developmentRunIds as string[],
    ...(toolReadiness ? { toolReadiness } : {}),
  }
}

function historicalBaselineProgram(source: OptimizationSource, root: string, revision: string) {
  const run = source.source.baseline, previous = run.run
  return withOriginRunFiles(source.source.source.source, source.workspaceId, [run.runId], directory => {
    const locked = JSON.parse(readFileSync(checkpointEvidence(directory, previous.inputsPath), 'utf8'))
    if (locked.run_id !== run.runId || locked.asset_origin?.workspace_id !== source.workspaceId || locked.independent_evaluation
      || locked.source_id !== previous.source || locked.source_ref !== previous.sourceRef || locked.candidate_sha256 !== previous.candidateSha256
      || locked.evaluation_sha256 !== previous.evaluationCasesSha256 || !sameCases(locked.evaluation_cases?.map((item: { case_id: string }) => item.case_id), previous.caseIds)
      || locked.review_mode !== 'ai' || locked.executor !== 'api' || (locked.source_diagnosis_mode ?? 'always') !== 'always') {
      throw new Error('历史 05 原始 Run 输入锁不属于本次工作区、冻结评测或全量诊断策略')
    }
    const selected = executionProgram(root, revision)
    checkProgramOrigin(selected, locked)
    return selected
  }, true)
}

/** 06 确认无需优化时，两个独立运行可使用同一个固定 Harness。 */
export function noOptimizationVersions(source: OptimizationSource) {
  if (source.feedback.issues.length !== 0) throw new Error('旅程 06 存在待优化问题，旅程 08 需要同批正式通过的 07')
  const previous = source.source.baseline.run
  const configured = source.source.source.source.source
  const install = configured.source.installation
  const root = configured.configuration.program
  const revision = install.release?.repositories?.platform?.commit
  const installed = install.install?.repositories?.filter((item: { path: string }) => item.path === root)
  const run = source.source.baseline
  if (!commit.test(revision) || installed?.length !== 1 || installed[0].declared !== revision || installed[0].actual !== revision
    || previous.inputsPath !== `evolution/runs/${run.runId}/inputs.lock.json`) {
    throw new Error('06 直接交接需要 05 原始 Run 输入锁和同批安装目录、提交')
  }
  let program: ExecutionProgram
  if (previous.executionProgram !== undefined || previous.inputsFileSha256 !== undefined) {
    program = previous.executionProgram
    if (!program || program.root !== root || program.commit !== revision || previous.sourceDiagnosis !== 'always' || !digest.test(previous.inputsFileSha256)) {
      throw new Error('06 直接交接需要 05 原始 Run 输入锁核验的程序目录、实际安装提交与源码诊断策略')
    }
  } else {
    program = historicalBaselineProgram(source, root, revision)
  }
  const baseline = { sourceId: previous.source as string, sourceRef: previous.sourceRef as string,
    candidateSha256: previous.candidateSha256 as string, programCommit: program.commit, executionProgram: program,
    sourceDiagnosis: 'always' as const, executionSha256: regressionExecutionDigest('always', program) }
  if (!versionIdentity(baseline, source.source.source.source.instance.agentId)) throw new Error('05 封存程序或业务来源的版本身份不完整')
  return {
    baseline, candidate: { ...baseline }, evaluationSha256: source.feedback.evaluationSha256 as string,
    developmentCaseIds: source.feedback.developmentCaseIds as string[], holdoutCaseIds: source.feedback.holdoutCaseIds as string[],
    holdoutEvaluationSha256: source.feedback.holdoutEvaluationSha256 as string,
    developmentRunIds: [] as string[],
  }
}

function verifyToolReadinessEvidence(proofs: Proofs, readiness: ToolReadiness, evidence: Map<string, Buffer>) {
  const load = (file: string) => {
    const bytes = evidence.get(`optimization/diagnosis-pair/${file}`)
    return bytes && JSON.parse(bytes.toString('utf8'))
  }
  const { left, right } = proofs['development-regression']
  const pair = load('result.json')
  if (pair?.state !== 'compared' || pair.always?.runId !== readiness.fixedWithFullDiagnosisRunId
    || !isDeepStrictEqual(pair.original?.sealed, left) || !isDeepStrictEqual(pair.onFailure?.sealed, right)
    || pair.always.sealed?.sourceDiagnosis !== 'always' || pair.always.sealed.verdict !== 'passed'
    || !isDeepStrictEqual(pair.always.sealed.executionProgram, right.executionProgram)
    || !isDeepStrictEqual(pair.always.sealed.requiredMcpTools, right.requiredMcpTools)
    || !sameCases(pair.always.sealed.caseIds, right.caseIds)) {
    throw new Error('旅程 07 首轮工具的三侧对照与同次封存 Run 不一致')
  }
  for (const [stage, run, passed] of [['original', left, false], ['always', pair.always.sealed, true], ['on-failure', right, true]] as const) {
    const review = load(`${stage}/independent-review.json`)
    const observation = load(`${stage}/tool-readiness.json`)
    const result = review?.cases?.find((item: any) => item.caseId === readiness.caseId)
    const verdict = passed ? 'passed' : 'failed'
    if (review?.runId !== run.runId || result?.independentVerdict !== verdict || result.platformVerdict !== verdict
      || observation?.caseId !== readiness.caseId || observation.firstToolVisible !== passed
      || !text(result.actual?.sessionId) || observation.sessionId !== result.actual.sessionId) {
      throw new Error(`旅程 07 ${stage} 首轮工具可见性与独立业务复核未对应同一会话`)
    }
  }
}

function readOptimizedHandoff(root: string, file: string) {
  const { path, runId, report, phase, directory, reportRoot, sha256: reportSha256 } = readPassedJourneyReport(root, file, '07')
  const parent = report.optimizationHandoff
  if (!text(parent?.report) || resolve(reportRoot, parent.report) === path) {
    throw new Error('旅程 07 报告缺少原 06 正式业务确认交接')
  }
  const source = readOptimizationHandoff(reportRoot, parent.report)
  const { releaseId, archiveSha256, workspaceId, environment } = source
  if (parent.sha256 !== source.sha256 || parent.runId !== source.runId || parent.releaseId !== releaseId
    || parent.archiveSha256 !== archiveSha256 || parent.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 07 引用的原 06 报告或同批工作区身份发生变化')
  }
  const driver = JSON.parse(readFileSync(checkpointEvidence(directory, 'optimization/result.json'), 'utf8'))
  if (driver.mode !== 'journey') throw new Error('旅程 08 需要 07 同批正式受控优化证据')
  const { checkpoints } = optimizationJourneyCheckpoints(directory, source, 'pass')
  const evidence = new Map<string, Buffer>()
  const proofs = {} as Proofs
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((row: CheckpointReceipt) => row.id === check.id)
    const main = `optimization/${check.id}.json`
    if (!recorded?.evidence?.includes(main) || !isDeepStrictEqual(recorded.evidence, check.evidence)) {
      throw new Error(`旅程 07 检查 ${check.id} 缺少同次优化证据`)
    }
    for (const name of recorded.evidence) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (sha256(bytes) !== report.evidenceSha256?.[name]) throw new Error(`旅程 07 优化证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
    proofs[check.id as keyof Proofs] = JSON.parse(evidence.get(main)!.toString('utf8'))
  }
  if (evidence.size !== Object.keys(report.evidenceSha256 ?? {}).length) throw new Error('旅程 07 优化摘要集合与实际检查证据不一致')
  const assistantEvidence = evidence.get(`optimization/${optimizationAssistantEvidence}`)
  const assistantAttribution = proofs['reproduction-and-scope'].assistantAttribution
  if (assistantAttribution !== undefined || assistantEvidence) {
    const scope = checkpoints.find(check => check.id === 'reproduction-and-scope')
    if (!assistantAttribution || !assistantEvidence || !scope?.evidence?.includes(`optimization/${optimizationAssistantEvidence}`)) {
      throw new Error('旅程 07 管理助手复核证据应与同次问题范围检查关联')
    }
    verifyOptimizationAssistantEvidence(source, assistantAttribution, assistantEvidence)
  }
  const optimization = verifyOptimizationProofs(source, proofs)
  if (optimization.toolReadiness) verifyToolReadinessEvidence(proofs, optimization.toolReadiness, evidence)
  const inherited = baselineRegressionMcpTools(source)
  if (inherited) {
    const { left, right } = proofs['development-regression']
    for (const [stage, sealed] of [['always', left], ['on-failure', right]] as const) {
      const bytes = evidence.get(`optimization/diagnosis-pair/${stage}/required-tools-first-request.json`)
      const proof = bytes && JSON.parse(bytes.toString('utf8'))
      verifyRegressionFirstRequests(sealed, proof, inherited)
      const review = JSON.parse(evidence.get(`optimization/diagnosis-pair/${stage}/independent-review.json`)?.toString('utf8') ?? 'null')
      if (review?.runId !== sealed.runId || !proof.cases.every((item: any) => review.cases?.some((row: any) =>
        row.caseId === item.caseId && row.actual?.sessionId === item.sessionId))) {
        throw new Error('旅程 07 首轮必需工具与独立复核的原生会话不一致')
      }
    }
  }
  return { path, runId, releaseId, archiveSha256, workspaceId, sha256: reportSha256, environment, source, optimization, route: 'optimized' as const }
}

/** 旅程 08 接续正式 07，或接续业务确认无需优化的正式 06。 */
export function readRegressionHandoff(root: string, file: string) {
  const path = resolve(root, file)
  if (/\.json$/i.test(path) && lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path
    && JSON.parse(readFileSync(path, 'utf8'))?.journeyScope === '06') {
    const source = readOptimizationHandoff(root, file)
    const { runId, releaseId, archiveSha256, workspaceId, environment, sha256 } = source
    return { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment, source,
      optimization: noOptimizationVersions(source), route: 'no-optimization' as const }
  }
  return readOptimizedHandoff(root, file)
}

export function regressionJourneyCheckpoints(directory: string, expected: ReturnType<typeof readRegressionHandoff>, state: ResultState) {
  const result = scopedDriverCheckpoints(directory, expected, state, '08', 'regression')
  if (state === 'pass') {
    const driver = JSON.parse(readFileSync(checkpointEvidence(directory, 'regression/result.json'), 'utf8'))
    if (driver.mode !== 'journey' || result.checkpoints.some(check => !check.evidence?.includes(`regression/${check.id}.json`))) {
      throw new Error('旅程 08 缺少同次正式全量回归和版本复核证据')
    }
  }
  return result
}
