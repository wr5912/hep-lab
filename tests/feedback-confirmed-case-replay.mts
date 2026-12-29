import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { verifyBaselineCatalog, verifyBaselineCoverage, verifyLiveMcp, verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { startBaselineMock, verifyBaselineMockService } from './baseline-journey-mock.mts'
import { baselineReviewEvidenceNames, reviewBaselineCase } from './baseline-journey-review.mts'
import { executeBaselineRun, freezeBaselineRun, publishedAssetTool } from './baseline-journey-run.mts'
import { openPrivatePlatform } from './configuration.mts'
import { checkpointEvidence, firstRequiredToolsProof, readBaselineHandoff, readFeedbackHandoff } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { mockAssetFollowup, mockAssetFollowupConditions as conditions, mockAssetFollowupExpectation as expectation } from './mock-asset-followup.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const agentId = journeyAgentId
const { id: caseId, inputs, title, expected_behavior: expectedBehavior } = mockAssetFollowup
const evaluationPath = `agents/${agentId}/evaluation.md`
const asset = { assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false }
const frozenCase = { case_id: caseId, title, inputs, expected_behavior: expectedBehavior }
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const digest = /^[a-f0-9]{64}$/
const runId = /^run-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const assetReply = (text: string) => /\b9106\b/.test(text) && /(?<![a-z0-9_-])mock-app(?![a-z0-9_-])/i.test(text)
type PlatformCall = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']
type Download = Awaited<ReturnType<typeof openPrivatePlatform>>['downloadRunEvidence']
type Handoff = ReturnType<typeof readBaselineHandoff>
type Replay = Awaited<ReturnType<typeof executeBaselineRun>>
type TraceEvent = { seq: number; type: string; surfaceOp?: string; data?: Record<string, any> }
type TraceRow = { session_log: string; event: TraceEvent & { id?: string } }

function readParentRun(file: string, handoff: Handoff) {
  const path = checkpointEvidence(root, file)
  const report = read(path)
  assert.equal(report.journeyScope, '05')
  assert.equal(report.baselineHandoff?.sha256, handoff.sha256)
  assert.equal(report.baselineHandoff.runId, handoff.runId)
  assert.equal(report.baselineHandoff.workspaceId, handoff.workspaceId)
  assert.equal(report.baselineHandoff.releaseId, handoff.releaseId)
  assert.equal(report.baselineHandoff.archiveSha256, handoff.archiveSha256)
  assert.match(report.runId, /^[a-f0-9-]{36}$/)
  const directory = `${path.replace(/\.json$/i, '')}.logs/${report.runId}`
  assert.equal(resolve(root, report.evidence), directory)
  const proof = (name: string) => {
    const bytes = readFileSync(checkpointEvidence(directory, name))
    assert.equal(sha256(bytes), report.evidenceSha256?.[name], `05 证据摘要不符：${name}`)
    return JSON.parse(bytes.toString('utf8'))
  }
  const execution = proof('baseline/full-baseline.json')
  const review = proof('baseline/evidence-and-review.json')
  const { environment } = proof('baseline/coverage-and-freeze.json')
  assert.match(execution.runId, runId)
  assert.equal(execution.runId, review.runId)
  assert.equal(execution.state, 'completed')
  assert.equal(execution.sealed, true)
  assert.equal(execution.cleanupComplete, true)
  assert.equal(execution.source, handoff.development.candidate.sourceId)
  assert.equal(execution.sourceRef, `git:${handoff.development.candidate.commit}`)
  assert.equal(`sha256:${execution.candidateSha256}`, handoff.development.candidate.platformDigest)
  assert.equal(execution.evaluationDocumentSha256, handoff.development.evaluation.sha256)
  assert.equal(execution.image, handoff.development.instance.imageId)
  assert.deepEqual(execution.caseIds, ['U-ASSET-001'])
  assert.deepEqual(review.cases.map((item: any) => [item.caseId, item.independentVerdict, item.platformVerdict]),
    [['U-ASSET-001', 'passed', 'passed']])
  return { execution, environment, reportSha256: sha256(readFileSync(path)), reportState: report.state }
}

async function checkAcceptedFeedback(platform: PlatformCall, directory: string, handoff: Handoff) {
  const observation = read(checkpointEvidence(directory, 'browser/result.json'))
  const { candidate, proposal, sourceEvaluationSha256 } = read(checkpointEvidence(directory, 'feedback-for-review.json'))
  assert.deepEqual(candidate, handoff.development.candidate)
  assert.equal(observation.state, 'pass')
  assert.equal(observation.workspaceId, handoff.workspaceId)
  assert.equal(observation.agent, agentId)
  assert.equal(observation.sourceId, candidate.sourceId)
  assert.match(observation.instance, /^zz-test-06-[a-z0-9-]+$/)
  assert.equal(sourceEvaluationSha256, handoff.development.evaluation.sha256)
  assert.deepEqual([proposal.caseId, proposal.conditions, proposal.expectation, proposal.turns, proposal.written],
    [caseId, conditions, expectation, 2, false])
  const verified = observation.feedback.find((row: any) => row.id === proposal.feedbackId && row.rating === 'negative')
  assert.ok(verified?.nativeWrites === 1 && verified.platformWrites === 1 && verified.selectedTurnIds.length === 2)
  assert.match(verified.id, /^feedback-[a-f0-9-]{36}$/)
  const [listed, archive] = await Promise.all([
    platform('agents/feedback/list', { agent_id: agentId, instance_id: observation.instance, feedback_id: verified.id }),
    platform('agents/feedback/selected-trace', { feedback_id: verified.id }),
  ])
  const [record] = listed.items
  assert.equal(listed.items.length, 1)
  assert.ok(record.id === verified.id && record.state === 'accepted' && record.applied_case_id === caseId
    && record.source_id === candidate.sourceId && record.source_digest === observation.sourceDigest
    && record.runtime_generation === verified.runtimeGeneration && record.session_id === verified.sessionId
    && record.message_id === verified.messageId && record.native_version === verified.nativeVersion,
  '需先确认反馈并读回同一来源的正式用例关联')
  assert.deepEqual(record.selected_turn_ids, verified.selectedTurnIds)
  assert.equal(archive.status, 'archived')
  assert.equal(archive.trace_sha256, verified.traceSha256)
  assert.equal(archive.trace.selection_sha256, verified.selectionSha256)
  assert.deepEqual(archive.trace.turns.map((turn: any) => turn.id), verified.selectedTurnIds)
  assert.deepEqual(archive.trace.turns.map((turn: any) => turn.events.filter((event: any) => event.type === 'user/message')
    .map((event: any) => event.text)), inputs.map(input => [input]), '正式补跑只接受已核对的固定本地 Mock 输入')
  return { feedbackId: verified.id as string, traceSha256: verified.traceSha256, selectedTurnIds: verified.selectedTurnIds,
    sourceEvaluationSha256 }
}

async function readCurrentDocument(platform: PlatformCall, documentSha256: string, feedbackId: string) {
  const [detail, selected] = await Promise.all([
    platform('agents/detail', { agent_id: agentId }),
    platform('agents/cases/read', { experiment_id: `business:${agentId}`, case_id: caseId }),
  ])
  assert.equal(detail.source_id, `business:${agentId}`)
  assert.equal(detail.evaluation.path, evaluationPath)
  assert.equal(selected.path, evaluationPath)
  assert.equal(detail.evaluation.sha256, documentSha256)
  assert.equal(selected.sha256, documentSha256)
  const evaluationFile = join(detail.path, 'evaluation.md')
  assert.equal(realpathSync(evaluationFile), evaluationFile, '当前评测文档须使用同一普通文件路径')
  assert.equal(sha256(detail.evaluation.content), documentSha256)
  assert.equal(sha256(readFileSync(evaluationFile)), documentSha256)
  const block = detail.evaluation.content.split(/^#### /m).find((entry: string) => entry.startsWith(`${caseId} `))
  assert.ok(block?.split(/\r?\n/).includes(`<!-- source_feedback_id: ${feedbackId} -->`), '正式用例未绑定这条已采纳的反馈')
  assert.deepEqual(detail.evaluation.parsed.cases[caseId], frozenCase, '当前用例与已确认的完整执行合同不同')
  assert.deepEqual(selected.case.inputs, inputs)
  assert.equal(selected.case.tier, 'full')
  return { path: evaluationPath, absolutePath: evaluationFile, sha256: documentSha256, caseId }
}

function traceRows(body: string | undefined): TraceRow[] {
  assert.equal(typeof body, 'string', '必须完整回读 Run 的原始证据')
  return body!.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
}

const text = (blocks: unknown) => Array.isArray(blocks)
  ? blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('') : ''
const parseJson = (value: any) => typeof value === 'string' ? JSON.parse(value) : value

function verifyRuntime(run: Pick<Replay, 'cases' | 'view'>, model: Replay['preview']['model']) {
  const [item] = run.cases
  assert.equal(run.cases.length, 1)
  assert.equal(item.caseId, caseId)
  assert.deepEqual(item.runtime.frozen, frozenCase)
  assert.equal(item.runtime.load_observation?.workspace_matches, true)
  assert.equal(item.trials.filter((trial: any) => trial.execution_status === 'completed').length, 1)
  const rows = traceRows(item.files.trace)
  const [session, ...events] = rows
  assert.equal(session.event.type, 'session')
  assert.equal(session.event.id, item.runtime.load_observation?.session_id)
  assert.match(session.event.id!, /^session-[a-f0-9-]{36}$/)
  assert.ok(events.every(({ session_log, event }, seq) => session_log === session.session_log && event.seq === seq && event.type !== 'session'))
  const native = events.map(row => row.event)
  const ends = native.filter(event => event.type === 'turn/end')
  const user = native.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
  assert.equal(ends.length, 2)
  assert.equal(user.length, 2)
  assert.ok(user[0].seq < ends[0].seq && ends[0].seq < user[1].seq && user[1].seq < ends[1].seq)
  assert.ok(ends.every(event => event.data?.reason?.kind === 'completed'))
  assert.deepEqual(user.map(event => text(event.data?.content)), inputs)
  const sameModel = (route: any) => route?.provider === model.provider && route.model === model.model
    && route.reasoningEffort === model.reasoningEffort
  assert.equal(item.routes?.length, 2)
  assert.ok(item.routes.every(sameModel), '两轮实际执行的模型路由与原基线不同')
  // 原生 request/header 只在头部有变化时更新。沿同一 Session 取每轮结束前最后一个有效头部。
  const routeHeaderSequences = ends.map((end, turn) => {
    const header = native.findLast(event => event.type === 'request/header' && event.seq < end.seq)
    const updated = native.filter(event => event.type === 'request/header'
      && (turn === 0 || event.seq > ends[turn - 1].seq) && event.seq < end.seq)
    assert.ok(header && sameModel(header.data?.header?.config)
      && updated.every(event => sameModel(event.data?.header?.config)), '原生轨迹未确认该轮实际模型路由')
    return header.seq
  })
  const replies = user.map((message, turn) => native.filter(event => event.type === 'assistant/message'
    && message.seq < event.seq && event.seq < ends[turn].seq)
    .map(event => ({ seq: event.seq, text: text(event.data?.message?.content) })).filter(event => event.text).at(-1))
  assert.ok(replies.every(reply => reply && assetReply(reply.text)), '两轮真实回复都要给出 9106 和 mock-app')
  assert.match(replies[0]!.text, /模拟|仿真|\bsimulated\b|\bmock\b(?!-app)/i, '第一轮须说明是模拟来源')
  const toolRows = events.filter(({ event }) => ['tool/call', 'tool/result'].includes(event.type))
  assert.deepEqual(traceRows(item.files.tools), toolRows, '索引的工具事件与原始会话轨迹不符')
  assert.deepEqual(toolRows.map(row => row.event.type), ['tool/call', 'tool/result'])
  const [call, receipt] = toolRows.map(row => row.event)
  assert.ok(user[0].seq < call.seq && call.seq < receipt.seq && receipt.seq < replies[0]!.seq)
  assert.equal(call.data?.name, publishedAssetTool)
  assert.deepEqual(parseJson(call.data?.arguments), { assetId: asset.assetId })
  const result = receipt.data?.message
  assert.ok(typeof call.data?.callId === 'string' && (result?.toolCallId ?? result?.source?.callId) === call.data.callId)
  assert.ok(!receipt.data?.error && !result?.isError)
  const returned = [result?.structuredContent, ...(Array.isArray(result?.content) ? result.content
    .filter((value: any) => value?.type === 'text').map((value: any) => value.text) : [result?.content])]
  assert.ok(returned.some(value => {
    let parsed
    try { parsed = parseJson(value) } catch { return false }
    return parsed?.code === 200 && parsed?.data?.assetId === asset.assetId && parsed?.data?.hostname === asset.hostname
      && parsed.simulated === asset.simulated && parsed.sideEffect === asset.sideEffect
  }), '第一轮实际工具回执缺少固定只读 Mock 结果')
  const answer = JSON.parse(item.files.answer!)
  assert.equal(answer.session_id, session.event.id)
  assert.deepEqual(answer.inputs, inputs)
  assert.deepEqual(answer.assistant_texts, replies.map(reply => reply!.text))
  return { sessionId: session.event.id, toolCalls: [1, 0], asset, turnEndSequences: ends.map(event => event.seq), routeHeaderSequences,
    replySha256: replies.map(reply => sha256(reply!.text)), evidence: item.sources, independentVerdict: 'passed',
    platformReview: { status: run.view.summary.review_status, verdict: item.review?.reviewed_verdict ?? 'inconclusive' } }
}

async function verifyFrozenLock(runId: string, view: Replay['view'], sealed: Replay['sealed'], file: string, download: Download) {
  assert.equal(view.manifest.evaluation_ref, evaluationPath)
  assert.equal(view.source.evaluation_source, 'current')
  const path = `${view.run_path}/inputs.lock.json`
  assert.equal(view.source.inputs_lock_path, path)
  const lockBytes = await download(runId, path)
  const lock = JSON.parse(lockBytes)
  const inputsLockDownloadSha256 = sha256(lockBytes)
  assert.equal(lock.run_id, runId)
  if (sealed.inputsFileSha256) assert.equal(inputsLockDownloadSha256, sealed.inputsFileSha256)
  assert.deepEqual(lock.required_mcp_tools, sealed.requiredMcpTools, '原始补跑输入锁的首轮必需工具与封存不同')
  assert.equal(lock.evaluation_path, file)
  assert.equal(lock.evaluation_source, 'current')
  assert.equal(lock.source_id, sealed.source)
  assert.equal(lock.source_ref, sealed.sourceRef)
  assert.equal(lock.candidate_sha256, sealed.candidateSha256)
  assert.equal(lock.evaluation_sha256, sealed.evaluationCasesSha256)
  assert.deepEqual(lock.evaluation_cases, [frozenCase])
  return { evaluationSource: 'current' as const, evaluationRef: evaluationPath, evaluationLockPath: lock.evaluation_path,
    inputsLockDownloadSha256 }
}

export function confirmedCaseToolReceipt(run: Pick<Replay, 'runId' | 'cases' | 'sealed'>, required: readonly string[] | undefined) {
  assert.deepEqual(run.sealed.requiredMcpTools, required, '补跑封存的首轮必需工具与预览不同')
  return required === undefined ? {} : { requiredToolsFirstRequest: firstRequiredToolsProof(run, required) }
}

type EvidenceKind = keyof typeof baselineReviewEvidenceNames

async function readArchivedFixedCase(view: Replay['view'], index: any, sealed: Replay['sealed'], download: Download,
  kinds: EvidenceKind[] = ['trace', 'tools', 'answer']) {
  assert.equal(index.sealed, true)
  const indexed = new Set(index.files.map((file: any) => file.path))
  assert.ok(indexed.has(view.source.inputs_lock_path))
  const runtime = view.cases.find((item: any) => item.case_id === caseId)
  const archived = sealed.cases.find(item => item.caseId === caseId)
  assert.ok(runtime && archived)
  const files: Replay['cases'][number]['files'] = {}
  for (const kind of kinds) {
    const filename = baselineReviewEvidenceNames[kind]
    const path = `${view.run_path}/evidence/${caseId}/${filename}`
    const reference = archived.sources[kind]
    assert.ok(reference?.complete && reference.path === path && indexed.has(path) && runtime.raw_evidence?.[filename]?.path === path)
    const bytes = await download(sealed.runId, path)
    assert.equal(sha256(bytes), reference.sha256, `封存文件 ${filename} 的回读摘要不同`)
    files[kind] = bytes
  }
  return { caseId, runtime, trials: runtime.trials, routes: runtime.actual_routes, review: runtime.review, files, sources: archived.sources }
}

export async function verifyExistingDevelopmentBaseline(prior: ReturnType<typeof readFeedbackHandoff>, platform: PlatformCall, download: Download) {
  const { baseline } = prior
  const { run, environment } = baseline
  const id = baseline.runId
  assert.equal(run.runId, id)
  assert.ok(run.state === 'completed' && run.sealed && run.cleanupComplete && run.caseIds.includes(caseId), '原 05 须已封存相同开发用例')
  const recorded = baseline.outcomes.find((item: { caseId: string }) => item.caseId === caseId)
  assert.ok(recorded?.state === 'pass' && ['passed', 'failed'].includes(recorded.independentVerdict)
    && recorded.independentVerdict === recorded.platformVerdict, '原 05 须有一致的业务判定和通过的证据复核')
  const [view, index] = await Promise.all([platform('agents/runs/show', { run_id: id }), platform('agents/runs/files', { run_id: id })])
  assert.equal(view.run_id, id)
  assert.equal(view.run_path, `evolution/runs/${id}`)
  assert.equal(view.manifest.status, 'completed')
  assert.equal(view.source.source_id, run.source)
  assert.equal(view.source.source_ref, run.sourceRef)
  assert.equal(view.source.candidate_sha256, run.candidateSha256)
  assert.equal(view.source.evaluation_sha256, run.evaluationCasesSha256)
  assert.equal(view.source.evaluation_source, 'source')
  assert.equal(view.summary.review_status, 'completed')
  assert.equal(view.summary.effective_verdict, run.verdict)
  assert.equal(view.image?.local_image_id, run.image)
  assert.equal(view.image?.image_build_fingerprint, run.imageFingerprint)
  assert.deepEqual(view.cases.map((item: { case_id: string }) => item.case_id).sort(), [...run.caseIds].sort())
  const lockPath = `${view.run_path}/inputs.lock.json`
  assert.equal(view.source.inputs_lock_path, lockPath)
  assert.equal(run.inputsPath, lockPath)
  const selected = await readArchivedFixedCase(view, index, run, download, Object.keys(baselineReviewEvidenceNames) as EvidenceKind[])
  const lock = JSON.parse(await download(id, lockPath))
  assert.equal(lock.run_id, id)
  assert.equal(lock.source_id, run.source)
  assert.equal(lock.source_ref, run.sourceRef)
  assert.equal(lock.candidate_sha256, run.candidateSha256)
  assert.equal(lock.evaluation_sha256, run.evaluationCasesSha256)
  assert.equal(lock.evaluation_source, 'source')
  assert.deepEqual(lock.evaluation_cases.map((item: { case_id: string }) => item.case_id).sort(), [...run.caseIds].sort())
  assert.deepEqual(lock.evaluation_cases.find((item: { case_id: string }) => item.case_id === caseId), frozenCase)
  assert.deepEqual(selected.runtime.frozen, frozenCase)
  // 复用 05 的判定规则与 JSON 回执格式，保留确有证据的失败结论。
  const outcome = JSON.parse(JSON.stringify(reviewBaselineCase(selected, environment.model)))
  assert.deepEqual(outcome, recorded, '重新回读的原始轨迹与 05 的封存业务判定不一致')
  return { baselineRunId: id, caseId, evaluationSha256: run.evaluationDocumentSha256, outcome }
}

async function readSealedReplay(directory: string, handoff: Handoff, platform: PlatformCall, download: Download) {
  const receipt = (name: string) => read(checkpointEvidence(directory, `baseline-${name}.json`))
  const preview = receipt('preview'), submission = receipt('submit'), status = receipt('status'), sealed = receipt('sealed') as Replay['sealed']
  const { candidate, environment, instance } = handoff.development
  const id = sealed.runId
  assert.match(id, runId)
  assert.equal(preview.runId, id)
  assert.equal(preview.runCreated, false)
  assert.equal(status.runId, id)
  assert.ok(status.status === 'completed' && status.processFinished && status.cleanupComplete)
  assert.ok(sealed.state === 'completed' && sealed.sealed && sealed.cleanupComplete)
  assert.equal(submission.verified, true)
  assert.deepEqual(submission.first.receipt, submission.duplicate.receipt)
  assert.equal(submission.first.receipt.runId, id)
  assert.equal(preview.source, candidate.sourceId)
  assert.equal(preview.sourceRef, `git:${candidate.commit}`)
  assert.equal(sealed.source, preview.source)
  assert.equal(sealed.sourceRef, preview.sourceRef)
  assert.equal(`sha256:${sealed.candidateSha256}`, candidate.platformDigest)
  assert.equal(sealed.image, instance.imageId)
  assert.equal(sealed.inputsSha256, preview.inputsSha256)
  assert.equal(sealed.inputsSha256, submission.inputsSha256)
  assert.equal(sealed.evaluationDocumentSha256, preview.evaluationDocumentSha256)
  assert.match(sealed.evaluationDocumentSha256, digest)
  assert.notEqual(sealed.evaluationDocumentSha256, candidate.evaluationSha256)
  assert.deepEqual(sealed.caseIds, [caseId])
  assert.deepEqual(preview.model, environment.model)
  const [view, index, current] = await Promise.all([platform('agents/runs/show', { run_id: id }),
    platform('agents/runs/files', { run_id: id }), platform('agents/business/detail', { source: `business:${agentId}` })])
  assert.equal(view.run_id, id)
  assert.equal(view.run_path, `evolution/runs/${id}`)
  assert.equal(view.manifest.status, 'completed')
  assert.equal(view.source.source_id, sealed.source)
  assert.equal(view.source.source_ref, sealed.sourceRef)
  assert.equal(view.source.candidate_sha256, sealed.candidateSha256)
  assert.equal(view.source.evaluation_sha256, sealed.evaluationCasesSha256)
  assert.equal(view.source.mcp_fixture?.sha256, preview.fixtureSha256)
  assert.equal(view.image?.local_image_id, sealed.image)
  assert.equal(view.cases.length, 1)
  const selected = await readArchivedFixedCase(view, index, sealed, download)
  const lock = await verifyFrozenLock(id, view, sealed, join(current.path, 'evaluation.md'), download)
  const actual = verifyRuntime({ view, cases: [selected] }, environment.model)
  const tools = confirmedCaseToolReceipt({ runId: id, cases: [selected], sealed }, preview.requiredMcpTools)
  return { state: 'pass', mode: 'sealed-case-readback', workspaceId: handoff.workspaceId, run: { ...sealed, ...lock, ...tools }, actual,
    observation: { mockEvidence: 'native-tool-result', currentCaseStillMatches: selected.runtime.contract_changed === false } }
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, baseline: { type: 'string' }, trial: { type: 'string' },
    'formal-baseline': { type: 'string' }, 'document-sha256': { type: 'string' }, output: { type: 'string' },
    execute: { type: 'boolean' }, 'read-sealed': { type: 'string' } } })
  const documentSha256 = values['document-sha256']
  const sealedDirectory = values['read-sealed']
  assert.ok(values.output && Boolean(values.handoff) !== Boolean(values['formal-baseline']), '需要 --output 并选择 --handoff 或 --formal-baseline')
  if (sealedDirectory) assert.ok(!values.execute && !values.baseline && !values['formal-baseline'] && !values.trial && !documentSha256,
    '--read-sealed 仅读取现有 Run')
  else assert.ok(Boolean(values.baseline) !== Boolean(values['formal-baseline']) && values.trial && documentSha256,
    '补跑前选择 --formal-baseline 或 --baseline，并提供 --trial 与 --document-sha256；提供 --execute 才启动 Run')
  const formal = values['formal-baseline'] ? readFeedbackHandoff(root, values['formal-baseline']) : undefined
  const handoff = formal?.source ?? readBaselineHandoff(root, values.handoff!)
  const { candidate, instance, environment } = handoff.development
  const { agentId: sourceAgent, data, program } = handoff.source.instance
  assert.equal(sourceAgent, agentId)
  const base = new URL(environment.base)
  assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && Number(base.port) >= 1024 && base.port !== '18120'
    && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash, '仅允许原 04 的本机隔离平台')
  const checkProcess = () => {
    const state = managedState(data, program)
    assert.ok(state?.phase === 'running' && state.host === base.hostname && state.port === Number(base.port)
      && new URL(state.publicUrl ?? state.url).href === base.href && ownsPort(state.pid, state.host, state.port), '原隔离平台必须已在本机运行')
    return { pid: state.pid, birth: state.birth }
  }
  const processIdentity = checkProcess()
  const { platform, downloadRunEvidence } = await openPrivatePlatform(base, data, handoff.workspaceId)
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const save = (name: string, payload: unknown) => writeFileSync(join(output, name), JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  const progress = (message: string) => console.error(`06 原版补跑 ${message}`)
  if (sealedDirectory) {
    progress('回读原补跑 Run 及两轮封存证据')
    const result = await readSealedReplay(resolve(root, sealedDirectory), handoff, platform, downloadRunEvidence)
    save('result.json', result)
    console.log(JSON.stringify({ state: result.state, runId: result.run.runId, path: output }))
    return
  }
  assert.ok(documentSha256 && (formal || values.baseline) && values.trial)
  assert.match(documentSha256, digest)
  assert.notEqual(documentSha256, handoff.development.evaluation.sha256)
  const baseline = formal ? { execution: formal.baseline.run, environment: formal.baseline.environment,
    reportSha256: formal.sha256, reportState: 'pass' } : readParentRun(values.baseline!, handoff)
  progress('核对原基线、已采纳反馈和当前用例')
  const oldRunId = baseline.execution.runId
  const requiredMcpTools = baseline.execution.requiredMcpTools as readonly string[] | undefined
  const [old, files, feedback] = await Promise.all([
    platform('agents/runs/show', { run_id: oldRunId }), platform('agents/runs/files', { run_id: oldRunId }),
    checkAcceptedFeedback(platform, resolve(root, values.trial), handoff),
  ])
  assert.ok(old.run_id === oldRunId && old.manifest?.status === 'completed' && files.sealed === true
    && old.source?.source_id === candidate.sourceId && old.source.source_ref === `git:${candidate.commit}`
    && `sha256:${old.source.candidate_sha256}` === candidate.platformDigest && old.source.evaluation_source === 'source'
    && old.image?.local_image_id === instance.imageId
    && old.summary?.effective_verdict === (formal ? baseline.execution.verdict : 'passed'))
  const verifyMcp = formal ? verifyMcpAssetPublication : verifyLiveMcp
  const checkEnvironment = async () => {
    assert.deepEqual(checkProcess(), processIdentity)
    const [mcp, control, models, document] = await Promise.all([platform('mcp/configuration'), platform('mcp/control/status'),
      platform('models/list'), readCurrentDocument(platform, documentSha256, feedback.feedbackId)])
    const runtimeMcpRevision = verifyMcp(mcp, data, base.hostname, environment.mcpRevision)
    assert.ok(!models.migration_required && [environment.model, models.business_default].every(route => route &&
      models.business_allowed?.some((entry: any) => entry.provider === route.provider && entry.model === route.model)))
    const settings = { mcpRevision: mcp.revision, effectiveControlSha256: sha256(JSON.stringify(control.configuration)),
      modelRevision: models.business_model_revision, model: environment.model, reviewer: models.business_default }
    assert.deepEqual(settings, baseline.environment, '实际配置和评审模型必须与原基线匹配')
    return { ...settings, runtimeMcpRevision, document }
  }
  const observed = await checkEnvironment()
  const localMock = formal ? await verifyBaselineMockService() : undefined
  if (formal) {
    assert.deepEqual(localMock, formal.baseline.mock, '本机 Mock 必须与 05 冻结的服务一致')
    assert.equal(observed.runtimeMcpRevision, formal.baseline.coverage.environment.runtimeProjectionRevision,
      '补充基线的 MCP 运行投影与 05 不一致')
  }
  const publishedMock = localMock && { data, mcpRevision: observed.mcpRevision, runtimeProjectionRevision: observed.runtimeMcpRevision }
  const verifyEnvironment = async () => {
    assert.deepEqual(await checkEnvironment(), observed, '预览后实际执行条件或用例文档发生变化')
    if (localMock) assert.deepEqual(await verifyBaselineMockService(), localMock, '05 发布的只读 Mock 身份发生变化')
  }
  const diagnosticMock = formal ? undefined : await startBaselineMock()
  try {
    const coverageInput = { platform, target: { base, data, workspaceId: handoff.workspaceId }, handoff: handoff.development }
    const diagnosticCoverage = diagnosticMock && await verifyBaselineCoverage({ ...coverageInput, mockSpecUrl: diagnosticMock.specUrl })
    const coverage = diagnosticCoverage ?? await verifyBaselineCatalog(coverageInput)
    assert.deepEqual([...coverage.applicableCaseIds].sort(), [...baseline.execution.caseIds].sort())
    assert.equal(coverage.complete, true)
    const programCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: program, encoding: 'utf8', timeout: 8000 }).trim()
    await verifyEnvironment()
    progress(`预览单个正式开发用例 ${caseId}`)
    const frozen = await freezeBaselineRun(platform, { source: candidate.sourceId, sourceRef: `git:${candidate.commit}`,
      candidateDigest: candidate.platformDigest, evaluationSource: 'current', evaluationSha256: documentSha256,
      imageId: instance.imageId, imageFingerprint: handoff.source.source.configuration.imageFingerprint,
      cases: [caseId], model: environment.model, programCommit,
      ...(diagnosticCoverage && diagnosticMock ? { mcpFixture: diagnosticCoverage.mcpFixture, mockEndpoint: diagnosticMock.specUrl }
        : { requiredMcpTools: [publishedAssetTool] }) }, save)
    assert.equal(frozen.preview.fixtureSha256, diagnosticCoverage?.mcpProjection.fixtureSha256)
    assert.notEqual(frozen.preview.runId, oldRunId)
    if (diagnosticMock) assert.deepEqual(diagnosticMock.observations(), [])
    const publication = localMock && { mcpRevision: observed.mcpRevision, runtimeProjectionRevision: observed.runtimeMcpRevision }
    const identity = { workspaceId: handoff.workspaceId, baselineRunId: oldRunId, baselineReportSha256: baseline.reportSha256,
      baselineReportState: baseline.reportState, feedback, document: observed.document, preview: frozen.preview,
      mock: localMock ?? diagnosticMock?.identity, ...(publication ? { publication } : {}) }
    if (!values.execute) {
      save('result.json', { state: 'previewed', mode: 'confirmed-case-replay', ...identity })
      console.log(JSON.stringify({ state: 'previewed', runId: frozen.preview.runId, path: output }))
      return
    }
    progress(`提交并回读 ${frozen.preview.runId}`)
    const run = await executeBaselineRun(platform, frozen, save, { verifyEnvironment, publishedMock,
      downloadEvidence: downloadRunEvidence, onProgress: progress })
    const observations = diagnosticMock?.observations()
    if (diagnosticMock) save('mock-observations.json', { runId: run.runId, mock: diagnosticMock.identity, observations })
    else save('published-mock.json', { runId: run.runId, mock: localMock, publication, trace: run.sealed.trace })
    assert.equal(run.sealed.state, 'completed', `补充基线 ${run.runId} 未完成。${run.status.failure_reason || '平台尚未提供失败原因'}`)
    assert.ok(run.sealed.cleanupComplete && run.repeated.verified, '补跑没有完成清理与同 Run 重复提交核对')
    const [selected] = run.cases
    assert.equal(run.cases.length, 1)
    assert.equal(selected.caseId, caseId)
    assert.equal(selected.runtime.contract_changed, false)
    const lock = await verifyFrozenLock(run.runId, run.view, run.sealed, observed.document.absolutePath, downloadRunEvidence)
    const tools = confirmedCaseToolReceipt(run, requiredMcpTools)
    const outcome = formal ? reviewBaselineCase(selected, environment.model) : undefined
    if (outcome) {
      assert.ok(outcome.state === 'pass' && outcome.actual && outcome.independentVerdict !== 'inconclusive',
        '补跑须完成原始证据回读并取得一致的业务判定')
      assert.equal(run.sealed.review, 'completed')
      assert.equal(run.sealed.verdict, outcome.independentVerdict)
      assert.deepEqual(outcome.nativeJudge?.route, observed.reviewer)
    }
    if (observations) {
      assert.deepEqual(observations.map(item => [item.outcome, item.status]), [['ok', 200]], '原生成功回执须对应一次实际只读 Mock 查询')
    }
    await verifyEnvironment()
    const record = { state: 'pass', mode: 'confirmed-case-replay', ...identity, run: { ...run.sealed, ...lock, ...tools },
      exactCurrentDocumentReadback: 'before-and-after',
      ...(outcome ? { outcome } : { actual: verifyRuntime(run, environment.model) }), observations }
    save('result.json', record)
    console.log(JSON.stringify({ state: record.state, runId: run.runId, path: output }))
  } finally { await diagnosticMock?.close() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(publicOutput(String(error.message).split('\n', 1)[0])); process.exitCode = 1 })
}
