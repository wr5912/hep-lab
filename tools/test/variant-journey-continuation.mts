import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { businessIdentity, businessIdentityPath } from '../../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { canonical } from '../../harness-engineering-platform/packages/host/hep-mcp/contracts/json-canonical.ts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { verifyBaselineMockService } from './baseline-journey-mock.mts'
import type { openPrivatePlatform } from './configuration.mts'
import { verifyVariantDeliveryProofs } from './delivery-journey-handoff.mts'
import { regressionExecutionDigest } from './regression-journey-handoff.mts'
import type { readVariantHandoff } from './variant-journey-handoff.mts'

type Handoff = ReturnType<typeof readVariantHandoff>
type Client = Awaited<ReturnType<typeof openPrivatePlatform>>
type EvidenceIndex = {
  schemaVersion: 1
  parentReportSha256: string
  sourceId: string
  evaluationSource: string
  generation: { sessionId: string; requestId: string; tuningCaseIds: string[] }
  instance: string
  runs: { parent: string; variant: string; holdout: string[]; exceptions: string[]; stability: string[] }
  review: { reviewedBy: string; runs: { runId: string; inputsSha256: string; traceSha256: string; verdict: 'passed' }[] }
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const digest = /^[a-f0-9]{64}$/
const runPattern = /^run-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const casePattern = /^U-[A-Z0-9-]+$/
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function distinct(values: unknown, pattern: RegExp, minimum = 1): values is string[] {
  return Array.isArray(values) && values.length >= minimum && new Set(values).size === values.length
    && values.every(value => typeof value === 'string' && pattern.test(value))
}

export function readVariantEvidenceIndex(path: string, input: Handoff): EvidenceIndex {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.size <= 1024 * 1024 && realpathSync(path) === path, '变体验收索引须为独立的普通 JSON 文件')
  const result: EvidenceIndex = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(result?.schemaVersion === 1 && result.parentReportSha256 === input.sha256
    && typeof result.sourceId === 'string' && result.sourceId.startsWith('business:')
    && typeof result.evaluationSource === 'string' && result.evaluationSource.startsWith('business:'),
  '变体、用例固定 Git 来源或 08 交接不一致')
  const parent = businessIdentity(input.parent.version.sourceId)
  const source = businessIdentity(result.sourceId)
  const evaluation = businessIdentity(result.evaluationSource)
  assert.ok(source.id === parent.id && source.variantId && source.tag && evaluation.id === parent.id && evaluation.tag
    && /^[a-f0-9]{40}$/.test(evaluation.tag), '变体、用例固定 Git 来源或 08 交接不一致')
  const generation = result.generation
  assert.ok(/^session-[0-9a-f-]{36}$/.test(generation?.sessionId ?? '')
    && /^[A-Za-z0-9_-]{1,120}$/.test(generation?.requestId ?? '')
    && distinct(generation?.tuningCaseIds, casePattern)
    && generation.tuningCaseIds.every(id => input.parent.caseIds.includes(id) && !input.parent.holdoutCaseIds.includes(id)),
  '变体生成须保留实际原生会话、请求和调优用例，留出集保持独立')
  assert.match(result.instance ?? '', /^zz-test-[a-z0-9-]+$/, '验收只读取同批临时业务实例')
  const runs = result.runs
  assert.ok(distinct(runs?.holdout, runPattern) && distinct(runs?.exceptions, runPattern) && distinct(runs?.stability, runPattern, 2),
    '需要独立留出、异常与至少两次稳定性 Run')
  const ids = [runs.parent, runs.variant, ...runs.holdout, ...runs.exceptions, ...runs.stability]
  assert.ok(distinct(ids, runPattern) && !ids.some(id => [input.parent.runId, input.parent.baselineRunId,
    ...input.parent.repeatRunIds, ...input.parent.holdoutRunIds].includes(id)), '09 须使用独立的新 Run')
  const review = result.review
  assert.ok(typeof review?.reviewedBy === 'string' && review.reviewedBy.trim() && review.reviewedBy.length <= 120
    && Array.isArray(review.runs) && distinct(review.runs.map(row => row?.runId), runPattern) && review.runs.length === ids.length
    && review.runs.every(row => ids.includes(row.runId) && digest.test(row.inputsSha256)
      && digest.test(row.traceSha256) && row.verdict === 'passed'), '缺少独立复核人员及与每次封存 Run 对应的结论')
  return result
}

function argumentsOf(row: any) {
  const value = row.data?.arguments
  return typeof value === 'string' ? JSON.parse(value) : value
}

/** 从原生会话事件核对自动登记，平台列表负责回读仍可用的固定来源。 */
export function observeVariantGeneration(events: any[], index: Pick<EvidenceIndex, 'generation' | 'sourceId'>, input: Handoff,
  sourcePath: string, candidateSha256: string) {
  const id = index.generation.requestId
  const start = events.findIndex(row => row.type === 'user/message' && row.data?.source?.rpcId === id)
  const end = events.findIndex((row, at) => at > start && row.type === 'turn/end')
  assert.ok(start >= 0 && end > start && events[end].data?.reason?.kind === 'completed', '变体生成没有已完成的原生管理会话')
  const turn = events.slice(start + 1, end)
  const matching = (action: string, predicate: (args: any) => boolean) => {
    const calls = turn.filter(row => row.type === 'tool/call' && row.data?.name === 'platform_agents'
      && argumentsOf(row)?.action === action && predicate(argumentsOf(row).input))
    return turn.filter(row => row.type === 'tool/result' && calls.some(call => call.data.callId === (row.data?.message?.toolCallId ?? row.data?.callId))
      && row.data.meta?.action === action && row.data.meta?.result?.ok === true)
  }
  const draft = index.sourceId.split('@', 1)[0]
  const edits = matching('edit/apply', args => (args?.experiment_id ?? args?.source_id) === draft)
  const final = matching('compute-variants/finalize', args => args?.request_id === id
    && args.expected_candidate_sha256 === candidateSha256).find(row => row.data.meta.result.value?.status === 'registered')
  const receipt = final?.data.meta.result.value
  assert.ok(edits.length > 0 && receipt?.request_id === id && receipt.fixed_source_id === index.sourceId && receipt.source_path === sourcePath
    && receipt.parent_source_id === input.parent.version.sourceId && receipt.parent_sha256 === input.parent.version.candidateSha256
    && receipt.built_sha256 === candidateSha256
    && receipt.compute_tier === 'low' && distinct(receipt.source_run_ids, runPattern)
    && receipt.source_run_ids.every((runId: string) => input.parent.repeatRunIds.includes(runId)),
  '缺少当前变体的真实编辑、构建核验或自动登记回执，或生成使用了非开发证据')
  const readTraceActions = new Set(['runs/trace', 'runs/evidence', 'runs/read-file', 'runs/report', 'runs/files', 'runs/show'])
  assert.ok(turn.filter(row => row.type === 'tool/call' && row.data?.name === 'platform_agents').every(row => {
    const args = argumentsOf(row)
    return !readTraceActions.has(args?.action) || receipt.source_run_ids.includes(args.input?.run_id)
  }), '生成时读取了本轮调优授权之外的 Run')
  const conversion = { sessionId: index.generation.sessionId, requestId: id, sourcePath, sourceId: index.sourceId,
    parentSourceId: receipt.parent_source_id, sourceRunIds: receipt.source_run_ids, assetSha256: candidateSha256,
    editSeq: edits.map(row => row.seq), finalizeSeq: final.seq,
    modelRequests: turn.filter(row => row.type === 'request/header').length }
  assert.ok(conversion.modelRequests > 0, '缺少原生管理模型生成证据')
  return { ...conversion, sha256: hash(JSON.stringify(conversion)) }
}

export async function generationEvents(native: Client['native'], sessionId: string, requestId: string, signal?: AbortSignal) {
  const events: any[] = []
  let beforeSeq: number | undefined
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const page = await native('session/events', { address: { kind: 'session', sessionId }, maxMessages: 100, beforeSeq }, signal)
    const rows = page.records.map((item: any) => item.event)
    events.unshift(...rows)
    if (rows.some((row: any) => row.type === 'user/message' && row.data?.source?.rpcId === requestId) || !page.hasMore) return events
    assert.ok(rows.length && (beforeSeq === undefined || rows[0].seq < beforeSeq), '原生会话分页没有前进')
    beforeSeq = rows[0].seq
  }
  throw new Error('变体生成的原生会话超出本次回查范围')
}

export async function readRegisteredLowVariant(platform: Client['platform'], source: ReturnType<typeof businessIdentity>,
  sourceId: string, parentSourceId: string, signal?: AbortSignal) {
  const sourcePath = businessIdentityPath(source)
  const [catalog, fixed] = await Promise.all([
    platform('agents/compute-variants/list', {}, signal), platform('agents/compute-variants/resolve', { source_id: sourceId }, signal),
  ])
  assert.ok(fixed.read_only === true && fixed.source_id === sourceId && fixed.commit === source.tag && fixed.source_path === sourcePath
    && digest.test(fixed.asset_sha256) && catalog.variants.some((row: any) => row.source_id === sourceId
      && row.parent_source_id === parentSourceId && row.source_path === sourcePath && row.compute_tier === 'low'),
  '变体尚无指向同一固定父版和目录的正式登记')
  return fixed
}

async function observeRun(client: Client, runId: string, evaluationSource: string, evaluationDocumentSha256: string, expected: Handoff['parent']) {
  const { platform, downloadRunEvidence } = client, request = { run_id: runId }
  console.error(`09 回查封存 Run ${runId}`)
  const [run, index, status, trace] = await Promise.all([
    platform('agents/runs/show', request), platform('agents/runs/files', request), platform('agents/eval/status', request),
    platform('agents/runs/trace', { ...request, limit: 50 }),
  ])
  const source = run.source, inputsPath = `evolution/runs/${runId}/inputs.lock.json`
  assert.ok(run.run_id === runId && run.manifest.status === 'completed' && status.run_id === runId && status.status === 'completed'
    && status.process_finished === true && status.cleanup_complete === true && index.sealed === true
    && source.inputs_lock_path === inputsPath && index.files.some((entry: any) => entry.path === inputsPath),
  '09 Run 缺少同次封存、清理或冻结输入')
  const body = await downloadRunEvidence(runId, inputsPath), locked = JSON.parse(body)
  assert.ok(locked.run_id === runId && locked.source_id === source.source_id && locked.source_ref === source.source_ref
    && source.evaluation_source === evaluationSource && locked.evaluation_source === evaluationSource
    && locked.candidate_sha256 === source.candidate_sha256 && locked.evaluation_sha256 === source.evaluation_sha256,
  '09 Run 的冻结来源、用例来源或摘要不一致')
  const caseIds = run.cases.map((item: any) => item.case_id)
  const lockedIds = locked.evaluation_cases.map((item: any) => item.case_id)
  assert.deepEqual(caseIds.toSorted(), lockedIds.toSorted(), '09 实际执行范围与冻结用例不一致')
  assert.ok(distinct(caseIds, casePattern) && run.cases.every((item: any) => item.load_observation?.preset_matches === true
    && item.load_observation.workspace_matches === true && item.trials?.some((trial: any) => trial.execution_status === 'completed')),
  '09 有用例缺少真实执行或运行资产装载回执')
  assert.ok(run.summary.review_status === 'completed' && run.summary.effective_verdict === 'passed'
    && run.summary.source_verification?.status === 'matched' && trace.run_id === runId
    && digest.test(trace.source_sha256) && trace.events?.length > 0 && status.model_calls_complete === true
    && status.token_usage_complete === true && count(status.actual_model_calls) && count(status.model_calls_by_role?.target),
  '09 缺少已完成业务复核、原始轨迹或按角色区分的真实资源计量')
  assert.ok(run.image?.local_image_id === expected.image && run.image.image_build_fingerprint === expected.imageFingerprint,
    '09 实际运行镜像与冻结父版不一致')
  const sourceDiagnosis = source.source_diagnosis_mode
  const programCommit = source.program_origin?.commit
  const observedImplementation = source.evaluation_implementation
  const keys = Object.keys(expected.version.executionProgram?.implementation ?? {})
  const implementation = keys.length && observedImplementation
    ? Object.fromEntries(keys.map(key => [key, observedImplementation[key]]))
    : observedImplementation
  assert.ok(/^[a-f0-9]{40}$/.test(programCommit ?? '') && ['always', 'on-failure'].includes(sourceDiagnosis)
    && typeof source.program_origin?.root === 'string' && implementation && Object.keys(implementation).length > 0
    && Object.values(implementation).every(value => typeof value === 'string' && digest.test(value)),
  '09 缺少实际评测程序及其执行文件摘要')
  const executionProgram = { root: source.program_origin.root, commit: programCommit, implementation }
  const tokens = status.token_usage
  const targetResources = status.model_calls_by_role.target === 0 ? { calls: 0, tokens: { input: 0, output: 0, total: 0 } } : undefined
  const runProof = {
    runId, state: 'completed', sealed: true, cleanupComplete: true,
    source: source.source_id, sourceRef: source.source_ref, candidateSha256: source.candidate_sha256, programCommit,
    executionSha256: regressionExecutionDigest(sourceDiagnosis, keys.length ? executionProgram : undefined), image: run.image.local_image_id,
    imageFingerprint: run.image.image_build_fingerprint, caseIds, evaluationDocumentSha256, evaluationCasesSha256: source.evaluation_sha256,
    inputsSha256: hash(body), trace: { sourceSha256: trace.source_sha256, observedEvents: trace.events.length },
    review: run.summary.review_status, verdict: run.summary.effective_verdict, modelCallsComplete: true, tokenUsageComplete: true,
    resources: { calls: status.actual_model_calls, tokens: { input: tokens.input_tokens, output: tokens.output_tokens, total: tokens.total_tokens } },
    targetResources, modelCallsByRole: status.model_calls_by_role,
  }
  return { runProof, executionProgram: keys.length ? executionProgram : undefined, sourceDiagnosis,
    cases: locked.evaluation_cases, sourcePath: source.source_path,
    reviewPolicySha256: locked.review_contract?.model_policy_sha256, mockSha256: locked.mcp_fixture?.sha256 }
}

export async function observeVariantEnvironment(platform: Client['platform'], target: { data: string; base: URL }, parent: Handoff['parent']) {
  const { modelRevision, reviewer, mcpRevision, effectiveControlSha256 } = parent.environment
  const [mcp, models, control, mock] = await Promise.all([
    platform('mcp/configuration'), platform('models/list'), platform('mcp/control/status'), verifyBaselineMockService(),
  ])
  const projection = verifyMcpAssetPublication(mcp, target.data, target.base.hostname, mcpRevision)
  assert.equal(models.business_model_revision, modelRevision, '09 的业务模型修订已偏离同批环境')
  assert.deepEqual(models.business_default, reviewer, '09 的独立评审模型已偏离同批环境')
  assert.equal(hash(JSON.stringify(control.configuration)), effectiveControlSha256, '09 的实际运行权限已变化')
  return { projection, mock }
}

export async function observeVariantContinuation(client: Client, target: { data: string; base: URL },
  input: Handoff, evidence: EvidenceIndex) {
  const { parent, releaseId, archiveSha256, workspaceId } = input
  const { platform, native } = client, source = businessIdentity(evidence.sourceId)
  const sourcePath = businessIdentityPath(source)
  const environment = await observeVariantEnvironment(platform, target, parent)
  const [fixed, instanceResult, document, events] = await Promise.all([
    readRegisteredLowVariant(platform, source, evidence.sourceId, parent.version.sourceId),
    platform('instances/detail', { name: evidence.instance }),
    platform('agents/detail', { agent_id: source.id, source_id: evidence.evaluationSource }),
    generationEvents(native, evidence.generation.sessionId, evidence.generation.requestId),
  ])
  const generation = observeVariantGeneration(events, evidence, input, sourcePath, fixed.asset_sha256)
  const developmentRuns = await Promise.all(generation.sourceRunIds.map((run_id: string) => platform('agents/runs/show', { run_id })))
  assert.ok(developmentRuns.every(run => run.manifest?.status === 'completed'
    && run.source?.source_id === parent.version.sourceId && run.source?.source_ref === parent.version.sourceRef
    && run.source?.candidate_sha256 === parent.version.candidateSha256 && run.cases?.length > 0
    && run.cases.every((item: any) => evidence.generation.tuningCaseIds.includes(item.case_id))),
  '同一请求使用的原生开发 Run 与固定父版或调优用例范围不同')
  const { instance } = instanceResult
  const loaded = instance?.asset_status?.loaded
  assert.ok(instance?.source_id === evidence.sourceId && instance.source_ref === `git:${source.tag}` && instance.state === 'running'
    && instance.image_id === parent.image && instance.asset_status.status === 'current' && loaded?.source_id === evidence.sourceId
    && loaded.container_id && typeof loaded.digest === 'string' && loaded.digest === instance.asset_status.current_digest,
  '变体登记未得到同一固定版本的真实托管装载回执')
  const doc = document.evaluation
  assert.ok(document.source_id === evidence.evaluationSource && typeof doc?.content === 'string' && hash(doc.content) === doc.sha256,
    '全量评测用例原文无法按固定版本回读')
  const read = async (id: string) => {
    const observed = await observeRun(client, id, evidence.evaluationSource, doc.sha256, parent)
    const approved = evidence.review.runs.find(row => row.runId === id)
    assert.ok(approved?.inputsSha256 === observed.runProof.inputsSha256 && approved.traceSha256 === observed.runProof.trace.sourceSha256,
      '独立业务复核与同次封存输入或原始轨迹不一致')
    return observed
  }
  const parentRun = await read(evidence.runs.parent), variant = await read(evidence.runs.variant)
  const version = { sourceId: evidence.sourceId, sourceRef: variant.runProof.sourceRef, candidateSha256: fixed.asset_sha256,
    programCommit: variant.runProof.programCommit, executionSha256: variant.runProof.executionSha256,
    executionProgram: variant.executionProgram, sourceDiagnosis: variant.sourceDiagnosis }
  assert.ok(parentRun.runProof.programCommit === parent.version.programCommit
    && variant.runProof.programCommit === parentRun.runProof.programCommit
    && parentRun.runProof.executionSha256 === variant.runProof.executionSha256
    && variant.sourcePath === sourcePath && variant.runProof.sourceRef === `git:${source.tag}`,
  '配对评测的实际程序或变体装载来源不一致')
  assert.deepEqual(variant.cases, parentRun.cases, '父版和变体使用了不同的冻结用例')
  const inherited = parentRun.cases.filter((item: any) => parent.caseIds.includes(item.case_id))
  assert.equal(hash(canonical(inherited)), parent.evaluationCasesSha256,
    '09 全量配对中继承的用例发生变化，须按 08 冻结的输入和预期执行')
  assert.deepEqual([variant.mockSha256, variant.reviewPolicySha256], [parentRun.mockSha256, parentRun.reviewPolicySha256],
    '父版和变体的 Mock 或独立评审条件不同')
  assert.match(variant.reviewPolicySha256 ?? '', digest, '缺少独立评审策略摘要')
  const group = async (ids: string[]) => {
    const runs = []
    for (const id of ids) {
      const item = await read(id)
      assert.deepEqual([item.mockSha256, item.reviewPolicySha256], [variant.mockSha256, variant.reviewPolicySha256],
        '变体复验的 Mock 或独立评审条件与全量配对不同')
      runs.push(item.runProof)
    }
    return { caseIds: runs[0].caseIds, runs }
  }
  const holdout = await group(evidence.runs.holdout), exceptions = await group(evidence.runs.exceptions), stability = await group(evidence.runs.stability)
  assert.deepEqual(await observeVariantEnvironment(platform, target, parent), environment, '09 回读时私有平台环境发生变化')
  const left = parentRun.runProof, right = variant.runProof
  const budget = { max_model_calls: 0, max_tokens: 0 }
  const addedCaseIds = right.caseIds.filter((id: string) => !parent.caseIds.includes(id))
  assert.ok(addedCaseIds.length && exceptions.caseIds.some((id: string) => addedCaseIds.includes(id)), '缺少执行机制变化对应的新增异常用例')
  const proofs = {
    'confirmed-parent-and-budget': { parentReportSha256: input.sha256, parentRunId: parent.runId, parentVersion: parent.version,
      computeRoute: 'code-only', budget, environment },
    'variant-generation': { parentRunId: parent.runId, parentTraceSha256: parent.trace.sourceSha256, version,
      conversionSha256: generation.sha256, generation, tuningCaseIds: evidence.generation.tuningCaseIds, localValidation: true,
      loaded: { name: evidence.instance, sourceId: evidence.sourceId, sourcePath, containerId: loaded.container_id, digest: loaded.digest } },
    'full-paired-equivalence': { caseIds: right.caseIds, addedCaseIds, environment: parent.environment, causalComparable: true, left, right },
    'independent-robustness': { holdout, exceptions, stability },
    'budget-and-freeze': { releaseId, archiveSha256, workspaceId, parentReportSha256: input.sha256, version, parentRunId: left.runId,
      runId: right.runId, caseIds: right.caseIds, evaluationSha256: doc.sha256, evaluationCasesSha256: right.evaluationCasesSha256,
      trace: right.trace, resources: right.resources, targetResources: right.targetResources, budget, reviewedBy: evidence.review.reviewedBy,
      equivalence: 'passed', noCriticalRegression: true },
  }
  verifyVariantDeliveryProofs(input, proofs)
  return proofs
}
