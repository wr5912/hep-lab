import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checkpointEvidence, readPassedJourneyReport, scopedDriverCheckpoints, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { journeyContract } from './journey-contract.mts'
import { observeOperationsTrace, operationsEntry, operationsJourneyCheckpoints, readOperationsHandoff } from './operations-journey-handoff.mts'
import { evolutionContinuationFile, readEvolutionContinuation } from './evolution-journey-evidence.mts'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const digest = /^(?:sha256:)?[a-f0-9]{64}$/
const feedbackFile = 'operations/operations-feedback.json'
const feedbackId = /^feedback-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const caseId = /^U-[A-Z0-9-]+$/
const routes = {
  'new-capability': { returnTo: '04', required: '完善 Harness、业务验收标准与初始用例' },
  'coverage-or-feedback': { returnTo: '06', required: '确认业务预期、补齐正式用例与原版本基线' },
  'quality-issue': { returnTo: '07', required: '复现并分析问题，在授权范围内优化' },
  'compute-optimization': { returnTo: '09', requiresPass: '08', required: '先核对同一父版的全量回归和独立复核，再确定算力路线与预算' },
} as const

type Category = keyof typeof routes
type EvolutionInput = {
  id: string, category: Category, sourceId: string, runtimeId: string, sessionId: string, requestId: string,
  traceSha256: string, traceEvidence: string, evidence: string, evidenceSha256: string,
  turn: { beginSequence: number, endSequence: number, callId: string },
  feedbackId?: string, feedbackBinding?: { sourceDigest: string, runtimeGeneration: string, messageId: string },
}
type OperationsSource = ReturnType<typeof readOperationsHandoff>
type RestoredRuntime = { id: string; startedAt: string; finishedAt: string; sourceDigest: string; runtimeGeneration: string }
type OperationalScope = Pick<OperationsSource, 'selection' | 'delivery' | 'hostedBusiness' | 'platform'> & { restored?: RestoredRuntime }

function checkOperationalTurn(record: { runtimeId: string, sessionId: string, requestId: string }, raw: Buffer, source: OperationalScope) {
  const trace = JSON.parse(raw.toString('utf8'))
  if (!source.hostedBusiness || !operationsEntry(trace.entry, source) || trace.runtimeId !== record.runtimeId || trace.sessionId !== record.sessionId) {
    throw new Error('旅程 12 运维 Trace 的原生会话或托管运行代次与输入不一致')
  }
  if (source.restored?.id === record.runtimeId) {
    const { delivered } = observeOperationsTrace(trace.events, { ...source.hostedBusiness, sessionId: record.sessionId,
      requestId: record.requestId, deliveredAt: Date.parse(source.restored.finishedAt) }, { feedbackReadback: true })
    if (record.sessionId === source.hostedBusiness.sessionId || delivered.startedAt < Date.parse(source.restored.startedAt)
      || delivered.startedAt <= source.hostedBusiness.deliveredAt) throw new Error('旅程 12 运维反馈使用了重建前的会话或请求')
    return { beginSequence: delivered.beginSequence, endSequence: delivered.endSequence, callId: delivered.callId }
  }
  if (record.runtimeId !== source.delivery.hosted.runtimeId || trace.sessionId !== source.hostedBusiness.sessionId) {
    throw new Error('旅程 12 运维 Trace 的原生会话或托管运行代次与输入不一致')
  }
  const { current } = observeOperationsTrace(trace.events, source.hostedBusiness)
  if (!current || current.requestId !== record.requestId) throw new Error('旅程 12 缺少交付后同一请求的实际只读 Mock 回执')
  return { beginSequence: current.beginSequence, endSequence: current.endSequence, callId: current.callId }
}

/** 复用 06 的原生采纳和用例回读证据，避免根据运维备注自行确认用例。 */
function readCaseReview(record: EvolutionInput, value: any) {
  const { feedback, readback } = value
  const binding = record.feedbackBinding
  if (record.category !== 'coverage-or-feedback' || !binding || !feedbackId.test(record.feedbackId ?? '')
    || value.sourceId !== record.sourceId || value.runtimeId !== record.runtimeId || value.sessionId !== record.sessionId
    || value.requestId !== record.requestId || value.traceSha256 !== record.traceSha256 || value.inputId !== record.id
    || feedback?.id !== record.feedbackId || feedback.state !== 'accepted' || !caseId.test(feedback.applied_case_id ?? '')
    || feedback.source_id !== record.sourceId || feedback.session_id !== record.sessionId || feedback.message_id !== binding.messageId
    || feedback.source_digest !== binding.sourceDigest || feedback.runtime_generation !== binding.runtimeGeneration
    || !readback || readback.caseId !== feedback.applied_case_id || !digest.test(readback.evaluationSha256 ?? '')
    || !readback.case || readback.case.id !== readback.caseId || !Array.isArray(readback.case.inputs) || !readback.case.inputs.length
    || readback.case.inputs.some((entry: unknown) => typeof entry !== 'string' || !entry.trim())
    || typeof readback.case.expected_behavior !== 'string' || !readback.case.expected_behavior.trim()
    || !digest.test(readback.caseSha256 ?? '') || readback.caseSha256.replace(/^sha256:/, '') !== sha256(Buffer.from(JSON.stringify(readback.case)))) {
    throw new Error('旅程 12 原生采纳、原始会话与正式用例回读不符')
  }
  return { caseId: readback.caseId as string,
    evaluationSha256: readback.evaluationSha256 as string, caseSha256: readback.caseSha256 as string }
}

/** 只读取 11 同次运维反馈验点已引用并校验过摘要的业务输入。 */
export function readOperationsEvolutionInputs(
  evidence: ReadonlyMap<string, Buffer>, scope: readonly string[], source: OperationalScope,
): EvolutionInput[] {
  const bytes = evidence.get(feedbackFile)
  if (!bytes || !scope.includes(feedbackFile)) throw new Error('旅程 11 缺少正式运维反馈证据')
  const feedback = JSON.parse(bytes.toString('utf8'))
  const paths: unknown = feedback.evolutionInputs === undefined ? [] : feedback.evolutionInputs
  if (!Array.isArray(paths) || new Set(paths).size !== paths.length) throw new Error('旅程 11 演进输入引用必须为不重复的证据路径')
  const { sourceId } = source.selection.version
  const runtimeIds = [source.delivery.hosted.runtimeId, source.delivery.standalone.runtimeId, ...(source.restored ? [source.restored.id] : [])]
  const ids = new Set<string>()
  return paths.map(path => {
    const recordBytes = evidence.get(path)
    if (typeof path !== 'string' || !path.startsWith('operations/') || path === feedbackFile
      || !scope.includes(path) || !recordBytes) throw new Error('旅程 11 演进输入未引用同次运维反馈验点的证据')
    const record = JSON.parse(recordBytes.toString('utf8'))
    if (typeof record?.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(record.id) || ids.has(record.id)
      || typeof record.category !== 'string' || !Object.hasOwn(routes, record.category) || record.sourceId !== sourceId
      || !runtimeIds.includes(record.runtimeId) || typeof record.sessionId !== 'string' || !/^session-[a-z0-9-]+$/i.test(record.sessionId)
      || typeof record.requestId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(record.requestId)
      || (record.feedbackId !== undefined && (typeof record.feedbackId !== 'string' || !feedbackId.test(record.feedbackId)))
      || typeof record.traceSha256 !== 'string' || !digest.test(record.traceSha256)) {
      throw new Error('旅程 11 演进输入缺少唯一编号、有效分类或同一运行版本的会话轨迹身份')
    }
    const trace = evidence.get(record.traceEvidence)
    if (typeof record.traceEvidence !== 'string' || !record.traceEvidence.startsWith('operations/')
      || record.traceEvidence === feedbackFile || paths.includes(record.traceEvidence) || !scope.includes(record.traceEvidence)
      || !trace || sha256(trace) !== record.traceSha256.replace(/^sha256:/, '')) {
      throw new Error('旅程 11 演进输入的真实 Trace 未在同次运维反馈中封存或摘要不一致')
    }
    const turn = checkOperationalTurn(record, trace, source)
    const native = record.native
    const feedbackBinding = record.feedbackId && typeof record.archiveEvidence === 'string' && scope.includes(record.archiveEvidence)
      && evidence.has(record.archiveEvidence) && native?.id === record.feedbackId && native.source_id === sourceId
      && native.session_id === record.sessionId && /^sha256:[a-f0-9]{64}$/.test(native.source_digest ?? '')
      && /^[a-f0-9]{32}$/.test(native.runtime_generation ?? '') && typeof native.message_id === 'string' && native.message_id
      ? { sourceDigest: native.source_digest, runtimeGeneration: native.runtime_generation, messageId: native.message_id } : undefined
    if (source.restored?.id === record.runtimeId && (!feedbackBinding || feedbackBinding.sourceDigest !== source.restored.sourceDigest
      || feedbackBinding.runtimeGeneration !== source.restored.runtimeGeneration)) throw new Error('重建后的反馈代次与 11 运维回执不一致')
    ids.add(record.id)
    return { id: record.id, category: record.category, sourceId, runtimeId: record.runtimeId, sessionId: record.sessionId, requestId: record.requestId,
      traceSha256: record.traceSha256, traceEvidence: record.traceEvidence, evidence: path, evidenceSha256: sha256(recordBytes), turn,
      ...(record.feedbackId ? { feedbackId: record.feedbackId } : {}), ...(feedbackBinding ? { feedbackBinding } : {}) }
  })
}

export function readEvolutionHandoff(root: string, file: string) {
  const { path, runId, report, phase, directory, reportRoot, sha256: reportSha256 } = readPassedJourneyReport(root, file, '11')
  const parent = report.operationsHandoff
  if (typeof parent?.report !== 'string' || !parent.report || resolve(reportRoot, parent.report) === path) {
    throw new Error('旅程 11 报告缺少正式 10 交付交接')
  }
  const source = readOperationsHandoff(reportRoot, parent.report)
  const { releaseId, archiveSha256, workspaceId, environment, delivery, selection } = source
  if (parent.sha256 !== source.sha256 || parent.runId !== source.runId || parent.releaseId !== releaseId
    || parent.archiveSha256 !== archiveSha256 || parent.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 11 引用的 10 交付报告或同批工作区身份发生变化')
  }
  const { checkpoints } = operationsJourneyCheckpoints(directory, source, 'pass')
  const driver = JSON.parse(readFileSync(checkpointEvidence(directory, 'operations/result.json'), 'utf8'))
  if (!isDeepStrictEqual(driver.evidenceSha256, report.evidenceSha256)) {
    throw new Error('旅程 11 正式报告和运维驱动引用的证据摘要集合不同')
  }
  const evidence = new Map<string, Buffer>()
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((item: CheckpointReceipt) => item.id === check.id)
    if (!isDeepStrictEqual(recorded?.evidence, check.evidence)) throw new Error(`旅程 11 检查 ${check.id} 的证据与原始回执不同`)
    for (const name of check.evidence ?? []) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (sha256(bytes) !== report.evidenceSha256?.[name]) throw new Error(`旅程 11 运维证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
  }
  if (evidence.size !== Object.keys(report.evidenceSha256 ?? {}).length) throw new Error('旅程 11 摘要集合与同次运维证据不一致')
  const feedback = checkpoints.find(check => check.id === 'operations-feedback')
  const lifecycle = evidence.get('operations/lifecycle-and-sessions.json')
  const recreated = lifecycle && driver.continuation ? JSON.parse(lifecycle.toString('utf8')).hosted?.recreated : undefined
  const restored = recreated ? { id: recreated.container.id, startedAt: recreated.container.startedAt, finishedAt: report.finishedAt,
    sourceDigest: recreated.feedback.sourceDigest, runtimeGeneration: recreated.feedback.runtimeGeneration } : undefined
  if (restored && (!Number.isFinite(Date.parse(restored.startedAt)) || !Number.isFinite(Date.parse(restored.finishedAt)))) throw new Error('旅程 11 缺少重建后反馈代次的原始时间')
  const inputs = readOperationsEvolutionInputs(evidence, feedback?.evidence ?? [], { ...source, restored })
  return { path, runId, releaseId, archiveSha256, workspaceId, environment, sha256: reportSha256, delivery, selection, inputs,
    platform: source.platform, installBatch: source.installBatch }
}

type EvolutionHandoff = ReturnType<typeof readEvolutionHandoff>
type PlanningSource = Pick<EvolutionHandoff, 'sha256' | 'delivery' | 'selection' | 'inputs'>

export function evolutionPlan(source: PlanningSource) {
  const inputs = source.inputs.map(input => ({ ...input, ...routes[input.category] }))
  return {
    sourceReportSha256: source.sha256, deliveryVersion: source.delivery.version,
    version: source.selection.version, evaluationRunId: source.selection.runId, inputs,
  }
}

const planFile = 'classify-and-return.json'
export const evolutionEvaluationPreflightFile = 'evaluation-preflight.json'
export const evolutionEvaluationReadbacksFile = 'evaluation-readbacks.json'

type PlatformRead = (method: string, payload: object) => Promise<any>

/** 仅读取仍可回查的原生采纳状态和当前用例，保留原始反馈关联。 */
export async function observeEvolutionCaseReadbacks(source: EvolutionHandoff, platform: PlatformRead) {
  const readbacks = []
  const { sourceId } = source.selection.version
  const experimentId = sourceId.split('@')[0]
  const agentId = experimentId.slice('business:'.length)
  for (const row of source.inputs.filter(input => input.category === 'coverage-or-feedback' && input.feedbackId && input.feedbackBinding)) {
    const { items } = await platform('agents/feedback/list', { agent_id: agentId, instance_id: source.delivery.hosted.instanceId, feedback_id: row.feedbackId })
    const feedback = items.find((item: any) => item.id === row.feedbackId)
    if (!feedback || feedback.state !== 'accepted') continue
    if (!caseId.test(feedback.applied_case_id ?? '')) throw new Error('旅程 12 已采纳的原生反馈缺少正式用例编号')
    const chosen = await platform('agents/cases/read', { experiment_id: experimentId, case_id: feedback.applied_case_id })
    if (chosen.path !== `agents/${agentId}/evaluation.md`) throw new Error('旅程 12 正式用例回读位置与交付智能体不同')
    const { id: inputId, runtimeId, sessionId, requestId, traceSha256 } = row
    const observation = { inputId, sourceId, runtimeId, sessionId, requestId, traceSha256,
      feedback: Object.fromEntries(['id', 'state', 'applied_case_id', 'source_id', 'session_id', 'message_id', 'source_digest', 'runtime_generation']
        .map(key => [key, feedback[key]])), readback: { caseId: feedback.applied_case_id, evaluationSha256: chosen.sha256,
        caseSha256: sha256(Buffer.from(JSON.stringify(chosen.case))), case: chosen.case } }
    readCaseReview(row, observation)
    readbacks.push(observation)
  }
  return { sourceReportSha256: source.sha256, observations: readbacks }
}

type CaseReadbacks = Awaited<ReturnType<typeof observeEvolutionCaseReadbacks>> & { unavailableReason?: string }

export function evolutionEvaluationPreflight(plan: ReturnType<typeof evolutionPlan>, readbacks?: CaseReadbacks) {
  const scoped = plan.inputs.filter(input => input.category === 'coverage-or-feedback')
  if (!scoped.length) return undefined
  const reviewed = new Map()
  if (readbacks) {
    if (readbacks.sourceReportSha256 !== plan.sourceReportSha256 || !Array.isArray(readbacks.observations)) {
      throw new Error('旅程 12 用例回读证据与同次运维交接不一致')
    }
    for (const observation of readbacks.observations) {
      const input = scoped.find(row => row.id === observation?.inputId)
      if (!input || reviewed.has(input.id)) throw new Error('旅程 12 用例回读输入未知或重复')
      reviewed.set(input.id, readCaseReview(input, observation))
    }
  }
  return { sourceReportSha256: plan.sourceReportSha256, version: plan.version, baselineEvaluationRunId: plan.evaluationRunId,
    ...(readbacks?.unavailableReason ? { unavailableReason: readbacks.unavailableReason } : {}),
    inputs: scoped.map(({ id, traceSha256, requestId, sessionId, feedbackId }) => {
      const caseReview = reviewed.get(id)
      return { id, traceSha256, requestId, sessionId, ...(feedbackId ? { feedbackId } : {}),
        ...(caseReview ? { state: 'observed' as const, caseReview } : { state: 'blocked' as const, reason: '缺少同一原生反馈的采纳与正式用例回读' }) }
    }) }
}

export function evolutionPlanningCheckpoints(plan: ReturnType<typeof evolutionPlan>, readbacks?: CaseReadbacks): CheckpointReceipt[] {
  const complete = plan.inputs.length > 0
  const preflight = evolutionEvaluationPreflight(plan, readbacks)
  return journeyContract[11].checkpoints.map(({ id, description }) => {
    if (id === 'classify-and-return') return { id, state: complete ? 'pass' : 'blocked', evidence: [planFile],
      ...(!complete ? { reason: '同次运维反馈没有可回查的真实演进输入' } : {}) }
    if (id === 'iterate-assets-and-evals' && preflight) return { id, state: 'blocked',
      evidence: [evolutionEvaluationPreflightFile, ...(readbacks ? [evolutionEvaluationReadbacksFile] : [])],
      reason: preflight.inputs.some(input => input.state === 'blocked')
        ? preflight.unavailableReason ?? '需回查同一原生反馈的正式用例采纳，再核实实际 Harness、验收标准与候选装载'
        : '已核对同一原生反馈的正式用例读回，仍需实际 Harness、验收标准变化及候选装载' }
    return { id, state: 'blocked', reason: complete ? description : '需先完成运维输入分流' }
  })
}

export function evolutionCompletionCheckpoints(plan: ReturnType<typeof evolutionPlan>, readbacks: CaseReadbacks,
  continuation: ReturnType<typeof readEvolutionContinuation>): CheckpointReceipt[] {
  const preflight = evolutionEvaluationPreflight(plan, readbacks)
  if (!preflight?.inputs.some(item => item.state === 'observed' && item.caseReview.caseId === continuation.adoption.caseId
    && item.caseReview.evaluationSha256 === continuation.adoption.evaluationSha256 && item.feedbackId === continuation.adoption.feedbackId)) {
    throw new Error('旅程 12 已采纳用例未关联同一次正式运维输入')
  }
  return journeyContract[11].checkpoints.map(({ id }) => ({ id, state: 'pass',
    evidence: id === 'classify-and-return' ? [planFile]
      : id === 'iterate-assets-and-evals' ? [evolutionEvaluationPreflightFile, evolutionEvaluationReadbacksFile, evolutionContinuationFile]
        : [evolutionContinuationFile] }))
}

export function evolutionJourneyCheckpoints(directory: string, source: EvolutionHandoff, state: ResultState) {
  const result = scopedDriverCheckpoints(directory, source, state, '12', 'evolution')
  const receipt = JSON.parse(readFileSync(checkpointEvidence(directory, 'evolution/result.json'), 'utf8'))
  if (receipt.mode !== 'journey' || receipt.sourceReportSha256 !== source.sha256) {
    throw new Error('旅程 12 分流回执与正式 11 运维报告不一致')
  }
  const plan = evolutionPlan(source)
  const actual = JSON.parse(readFileSync(checkpointEvidence(directory, `evolution/${planFile}`), 'utf8'))
  const readbacksPath = `evolution/${evolutionEvaluationReadbacksFile}`
  const hasReadbacks = result.checkpoints.some(check => check.id === 'iterate-assets-and-evals' && check.evidence?.includes(readbacksPath))
  const readbacks = hasReadbacks ? JSON.parse(readFileSync(checkpointEvidence(directory, readbacksPath), 'utf8')) : undefined
  let checks = evolutionPlanningCheckpoints(plan, readbacks)
  if (state === 'pass') {
    const evidenceFile = `evolution/${evolutionContinuationFile}`
    if (!readbacks || !result.checkpoints.every(check => check.id === 'classify-and-return' || check.evidence?.includes(evidenceFile))) {
      throw new Error('旅程 12 仍需真实完成改动、回归、再交付、回退及运维交接')
    }
    const saved = JSON.parse(readFileSync(checkpointEvidence(directory, evidenceFile), 'utf8'))
    const current = readEvolutionContinuation(saved.index.path, source, readbacks)
    if (!isDeepStrictEqual(current, saved)) throw new Error('旅程 12 原始演进证据发生变化')
    checks = evolutionCompletionCheckpoints(plan, readbacks, current)
  } else if (state !== 'blocked') throw new Error('旅程 12 子回执未达到已验证或前置条件待补齐状态')
  const expected = checks.map(check => ({ ...check,
    ...(check.evidence ? { evidence: check.evidence.map(name => `evolution/${name}`) } : {}) }))
  if (!isDeepStrictEqual(actual, plan) || !isDeepStrictEqual(result.checkpoints, expected)) {
    throw new Error('旅程 12 实际分流、前置验收或验点状态与同次运维证据不一致')
  }
  const preflight = evolutionEvaluationPreflight(plan, readbacks)
  if (preflight) {
    const approved = JSON.parse(readFileSync(checkpointEvidence(directory, `evolution/${evolutionEvaluationPreflightFile}`), 'utf8'))
    if (!isDeepStrictEqual(approved, preflight)) throw new Error('旅程 12 用例预检与同次运维确认或缺失状态不一致')
  }
  return result
}
