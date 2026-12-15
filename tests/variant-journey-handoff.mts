import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checkpointEvidence, readPassedJourneyReport, scopedDriverCheckpoints, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { baselineRegressionMcpTools, readRegressionHandoff, regressionJourneyCheckpoints, verifyRegressionFirstRequests } from './regression-journey-handoff.mts'

const digest = /^[a-f0-9]{64}$/
const commit = /^[a-f0-9]{40}$/
const runId = /^run-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const workspace = /^workspace-[A-Za-z0-9-]+$/
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

const validCaseIds = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0
  && new Set(value).size === value.length && value.every(id => typeof id === 'string' && /^U-[A-Z0-9-]+$/.test(id))
const sameCaseIds = (actual: unknown, expected: string[]) => validCaseIds(actual) && isDeepStrictEqual(actual.toSorted(), expected.toSorted())

type RegressionSource = ReturnType<typeof readRegressionHandoff>
type Version = { sourceId: string; sourceRef: string; candidateSha256: string; programCommit: string; executionSha256: string
  executionProgram?: { root: string; commit: string; implementation: Record<string, string> }; sourceDiagnosis?: 'always' | 'on-failure' }
type Proofs = Record<'full-paired-regression' | 'key-scenario-repeat' | 'independent-holdout' | 'quality-and-attribution' | 'final-version', any>
type PrivateExecution = { workspaceId: string; originWorkspaceId: string; setupSha256: string; modelPolicySha256: string;
  runtimeMcpRevision: string; effectiveMockSha256: string; verifiedStable: true }

function matchesVersion(value: Version | undefined, expected: Partial<Version>) {
  return value && commit.test(value.programCommit) && digest.test(value.executionSha256)
    && Object.entries(expected).every(([key, field]) => isDeepStrictEqual(value[key as keyof Version], field))
}

function checkedPrivateExecution(value: any, originWorkspaceId: string): PrivateExecution | undefined {
  if (value === undefined) return
  if (!value || !workspace.test(value.workspaceId ?? '') || value.workspaceId === originWorkspaceId
    || value.originWorkspaceId !== originWorkspaceId || value.verifiedStable !== true
    || ![value.setupSha256, value.modelPolicySha256, value.runtimeMcpRevision, value.effectiveMockSha256]
      .every(field => typeof field === 'string' && digest.test(field))) {
    throw new Error('旅程 08 私有评测工作区、来源或运行环境证据不一致')
  }
  return { workspaceId: value.workspaceId, originWorkspaceId, setupSha256: value.setupSha256, modelPolicySha256: value.modelPolicySha256,
    runtimeMcpRevision: value.runtimeMcpRevision, effectiveMockSha256: value.effectiveMockSha256, verifiedStable: true }
}

function privateRunMatches(run: any, version: Version, execution: PrivateExecution, documentSha256: string) {
  const program = run?.executionProgram
  return run?.workspaceId === execution.workspaceId && run.originWorkspaceId === execution.originWorkspaceId
    && isDeepStrictEqual(run.privateExecution, execution)
    && (run.modelPolicySha256 === undefined || run.modelPolicySha256 === execution.modelPolicySha256)
    && digest.test(run.reviewPolicySha256 ?? '') && version.executionProgram && version.sourceDiagnosis === run.sourceDiagnosis
    && typeof program?.root === 'string' && isAbsolute(program.root) && program.commit === version.executionProgram.commit
    && isDeepStrictEqual(program.implementation, version.executionProgram.implementation)
    && digest.test(run.independentEvaluation?.manifestSha256 ?? '') && run.independentEvaluation.evaluationSha256 === documentSha256
    && run.inputsPath === `evolution/runs/${run.runId}/inputs.lock.json` && digest.test(run.inputsFileSha256 ?? '') && digest.test(run.manifestSha256 ?? '')
    && isCount(run.fileIndex?.count) && run.fileIndex.count > 0 && digest.test(run.fileIndex.sha256 ?? '')
    && ['results.jsonl', 'summary.json', 'report.md', 'analysis.json'].every(file => digest.test(run.sealFiles?.[file] ?? ''))
}

const originRun = (run: any, workspaceId: string) => (run.workspaceId === undefined || run.workspaceId === workspaceId)
  && run.originWorkspaceId === undefined && run.privateExecution === undefined && run.independentEvaluation === undefined

/** 核对最终父版和实际评测、复验、留出、资源及独立复核的绑定。 */
export function verifyRegressionProofs(source: RegressionSource, proofs: Proofs) {
  const { releaseId, archiveSha256, workspaceId, sha256: parentReportSha256, optimization } = source
  const expected = source.source.source.baseline
  const full = proofs['full-paired-regression']
  const repeat = proofs['key-scenario-repeat']
  const holdout = proofs['independent-holdout']
  const quality = proofs['quality-and-attribution']
  const frozen = proofs['final-version']
  if (!full || !repeat || !holdout || !quality || !frozen) throw new Error('旅程 08 缺少同次全量回归和最终版本证据')

  const { left, right } = full
  const image = (run: any) => run.image === expected.run.image && run.imageFingerprint === expected.run.imageFingerprint
  const completed = (run: any, version: Version, caseIds: string[], documentSha256: string) => runId.test(run?.runId) && run.state === 'completed'
    && run.sealed === true && run.cleanupComplete === true && run.source === version.sourceId && run.sourceRef === version.sourceRef
    && run.candidateSha256 === version.candidateSha256 && run.programCommit === version.programCommit
    && run.executionSha256 === version.executionSha256 && image(run) && sameCaseIds(run.caseIds, caseIds)
    && digest.test(run.inputsSha256) && digest.test(run.trace?.sourceSha256) && isCount(run.trace.observedEvents) && run.trace.observedEvents > 0
    && digest.test(run.evaluationCasesSha256) && run.evaluationDocumentSha256 === documentSha256 && run.review === 'completed'
    && run.modelCallsComplete === true && run.tokenUsageComplete === true && isCount(run.resources?.calls)
    && isCount(run.resources.tokens?.input) && isCount(run.resources.tokens?.output)
    && isCount(run.resources.tokens?.total) && run.resources.tokens.total === run.resources.tokens.input + run.resources.tokens.output

  const allCases = [...optimization.developmentCaseIds, ...optimization.holdoutCaseIds]
  const { version, baseline } = frozen
  const pairedDocument = full.evaluationDocumentSha256
  const privateExecution = checkedPrivateExecution(full.privateExecution, workspaceId)
  const holdoutDocument = privateExecution ? optimization.holdoutEvaluationSha256 : pairedDocument
  if (!matchesVersion(version, optimization.candidate) || !matchesVersion(baseline, optimization.baseline)
    || source.route === 'no-optimization' && !isDeepStrictEqual(version, baseline)
    || frozen.parentReportSha256 !== parentReportSha256 || frozen.releaseId !== releaseId
    || frozen.archiveSha256 !== archiveSha256 || frozen.workspaceId !== workspaceId
    || frozen.evaluationSha256 !== pairedDocument || !sameCaseIds(frozen.caseIds, allCases)) {
    throw new Error('旅程 08 冻结父版、评测用例或前序批次与交接不一致')
  }
  if (!sameCaseIds(full.caseIds, allCases) || !expected.coverage.applicableCaseIds.every((id: string) => allCases.includes(id))
    || !isDeepStrictEqual(full.environment, expected.environment)
    || !digest.test(pairedDocument) || pairedDocument === optimization.evaluationSha256
    || privateExecution && pairedDocument === holdoutDocument
    || full.developmentEvaluationSha256 !== optimization.evaluationSha256
    || !digest.test(optimization.holdoutEvaluationSha256) || full.holdoutEvaluationSha256 !== optimization.holdoutEvaluationSha256
    || full.causalComparable !== true || !completed(left, baseline, allCases, pairedDocument)
    || !completed(right, version, allCases, pairedDocument)
    || left.runId === right.runId || left.evaluationCasesSha256 !== right.evaluationCasesSha256
    || !['passed', 'failed'].includes(left.verdict) || right.verdict !== 'passed') {
    throw new Error('旅程 08 未完成全量可比配对、业务复核或完整资源计量')
  }
  if (privateExecution ? !privateRunMatches(left, baseline, privateExecution, pairedDocument)
    || !privateRunMatches(right, version, privateExecution, pairedDocument)
    || left.reviewPolicySha256 !== right.reviewPolicySha256
    || left.independentEvaluation.manifestSha256 !== right.independentEvaluation.manifestSha256
    : !originRun(left, workspaceId) || !originRun(right, workspaceId)) {
    throw new Error('旅程 08 全量配对的工作区、实际评测环境或私有封存资产不一致')
  }
  if (!validCaseIds(repeat.caseIds) || !repeat.caseIds.every(id => optimization.developmentCaseIds.includes(id))
    || !Array.isArray(repeat.runs) || repeat.runs.length < 2
    || !repeat.runs.every(run => completed(run, version, repeat.caseIds, optimization.evaluationSha256) && originRun(run, workspaceId) && run.verdict === 'passed'
      && run.evaluationCasesSha256 === repeat.runs[0].evaluationCasesSha256)
    || !sameCaseIds(holdout.caseIds, optimization.holdoutCaseIds) || holdout.holdoutEvaluationSha256 !== optimization.holdoutEvaluationSha256
    || !Array.isArray(holdout.runs) || !holdout.runs.length
    || !holdout.runs.every(run => completed(run, version, holdout.caseIds, holdoutDocument) && run.verdict === 'passed'
      && run.evaluationCasesSha256 === holdout.runs[0].evaluationCasesSha256)) {
    throw new Error('旅程 08 缺少关键场景独立复验或冻结留出集的通过 Run')
  }
  if (!holdout.runs.every(run => privateExecution ? privateRunMatches(run, version, privateExecution, holdoutDocument)
    && run.reviewPolicySha256 === right.reviewPolicySha256 && run.executionProgram.root === right.executionProgram.root
    && run.independentEvaluation.manifestSha256 !== right.independentEvaluation.manifestSha256
    && run.independentEvaluation.manifestSha256 === holdout.runs[0].independentEvaluation.manifestSha256 : originRun(run, workspaceId))) {
    throw new Error('旅程 08 独立留出评测环境或私有封存资产不一致')
  }
  const required = baselineRegressionMcpTools(source.source)
  if (required) {
    if (left.verdict !== 'passed') throw new Error('继承首轮工具的原版回归须通过业务复核')
    for (const run of [left, right, ...repeat.runs, ...holdout.runs]) {
      if (!isDeepStrictEqual(run.requiredMcpTools, required)) throw new Error('旅程 08 封存的首轮工具与 05 基线不一致')
      verifyRegressionFirstRequests(run, run.requiredToolsFirstRequest, required)
    }
  }
  const repeatRunIds = repeat.runs.map(run => run.runId as string)
  const holdoutRunIds = holdout.runs.map(run => run.runId as string)
  const runIds = [left.runId, right.runId, ...repeatRunIds, ...holdoutRunIds]
  const distinctRuns = [expected.runId, ...optimization.developmentRunIds, ...runIds]
  if (new Set(distinctRuns).size !== distinctRuns.length || frozen.baselineRunId !== left.runId || frozen.runId !== right.runId
    || frozen.evaluationCasesSha256 !== right.evaluationCasesSha256 || !isDeepStrictEqual(frozen.trace, right.trace)
    || !isDeepStrictEqual(frozen.resources, right.resources) || !Array.isArray(quality.runIds)
    || !isDeepStrictEqual(quality.runIds.toSorted(), runIds.toSorted())
    || !text(quality.reviewedBy) || !text(quality.attribution) || quality.independentReview !== true
    || quality.noCriticalRegression !== true || quality.coverageComplete !== true || quality.verdict !== 'passed') {
    throw new Error('旅程 08 最终父版未绑定独立业务复核、实际轨迹及资源基线')
  }
  return { version, runId: right.runId as string, baselineRunId: left.runId as string, repeatRunIds, holdoutRunIds,
    caseIds: allCases, holdoutCaseIds: optimization.holdoutCaseIds, evaluationSha256: pairedDocument as string,
    evaluationCasesSha256: right.evaluationCasesSha256 as string, trace: right.trace, resources: right.resources,
    environment: full.environment, image: right.image as string, imageFingerprint: right.imageFingerprint as string,
    ...(privateExecution ? { privateExecution } : {}) }
}

/** 09 的正式父版只来自同批 08 通过报告。无算力优化需求时可由 08 直接交付。 */
export function readVariantHandoff(root: string, file: string) {
  const { path, runId, report, phase, directory, reportRoot, sha256: reportSha256 } = readPassedJourneyReport(root, file, '08')
  const input = report.regressionHandoff
  if (!text(input?.report) || resolve(reportRoot, input.report) === path) throw new Error('旅程 08 报告缺少正式前序版本交接')
  const source = readRegressionHandoff(reportRoot, input.report)
  const { releaseId, archiveSha256, workspaceId, environment } = source
  if (input.sha256 !== source.sha256 || input.runId !== source.runId || input.releaseId !== releaseId
    || input.archiveSha256 !== archiveSha256 || input.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 08 引用的前序报告或同批工作区身份发生变化')
  }
  const { checkpoints } = regressionJourneyCheckpoints(directory, source, 'pass')
  const evidence = new Map<string, Buffer>()
  const proofs = {} as Proofs
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((row: CheckpointReceipt) => row.id === check.id)
    const filename = `regression/${check.id}.json`
    if (!recorded?.evidence?.includes(filename) || !isDeepStrictEqual(recorded.evidence, check.evidence)) {
      throw new Error(`旅程 08 检查 ${check.id} 缺少同次回归证据`)
    }
    for (const name of recorded.evidence) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (sha256(bytes) !== report.evidenceSha256?.[name]) throw new Error(`旅程 08 回归证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
    proofs[check.id as keyof Proofs] = JSON.parse(evidence.get(filename)!.toString('utf8'))
  }
  if (evidence.size !== Object.keys(report.evidenceSha256 ?? {}).length) throw new Error('旅程 08 回归摘要集合与实际检查证据不一致')
  const parent = verifyRegressionProofs(source, proofs)
  const { workspaceId: archivedWorkspaceId, runId: archivedRunId, inputsPath, inputsFileSha256, manifestSha256, fileIndex } = proofs['full-paired-regression'].right
  const parentArchive = parent.privateExecution ? {
    workspaceId: archivedWorkspaceId, runId: archivedRunId, inputsPath, inputsFileSha256, manifestSha256, fileIndex,
  } : undefined
  return { path, runId, releaseId, archiveSha256, workspaceId, sha256: reportSha256, environment, source, parent, parentArchive }
}

export function variantJourneyCheckpoints(directory: string, expected: ReturnType<typeof readVariantHandoff>, state: ResultState) {
  const result = scopedDriverCheckpoints(directory, expected, state, '09', 'variant')
  if (state === 'pass') {
    const driver = JSON.parse(readFileSync(checkpointEvidence(directory, 'variant/result.json'), 'utf8'))
    if (driver.mode !== 'journey' || result.checkpoints.some(check => !check.evidence?.includes(`variant/${check.id}.json`))) {
      throw new Error('旅程 09 缺少同次正式生成、等效性评测与版本冻结证据')
    }
  }
  return result
}
