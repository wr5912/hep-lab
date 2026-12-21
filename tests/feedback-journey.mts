import { readJourneyAccount } from './journey-account.mts'
import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, globSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { publicOutput } from '../tools/package.mts'
import { activateHandoff, openPrivatePlatform } from './configuration.mts'
import { verifyExistingDevelopmentBaseline } from './feedback-confirmed-case-replay.mts'
import { startFeedbackTrial } from './feedback-journey-instance.mts'
import { launchJourneyBrowser, lockedBrowser } from './journey-browser.mts'
import { baselineBusinessIssues, checkpointEvidence, hasSealedBusinessReview, readBaselineHandoff, readFeedbackHandoff, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { mockAssetFollowup as reviewedCase, mockAssetFollowupConditions as conditions, mockAssetFollowupExpectation as expectation } from './mock-asset-followup.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const browserDriver = fileURLToPath(new URL('./feedback-journey-browser.mjs', import.meta.url))
const replayDriver = fileURLToPath(new URL('./feedback-confirmed-case-replay.mts', import.meta.url))
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const sha256 = (body: string | Buffer) => createHash('sha256').update(body).digest('hex')
const digest = /^[a-f0-9]{64}$/
const mockAgent = journeyAgentId
const { id: followupCaseId, inputs: fixedInputs, title, scene, expected_behavior: expectedBehavior } = reviewedCase
type PlatformCall = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']
type BaselineHandoff = ReturnType<typeof readFeedbackHandoff>
type NativeFeedbackProof = { feedbackId: string; traceSha256: string; selectedTurnIds: string[] }

function diagnosticBrowser() {
  const executable = ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync)
  assert.ok(executable && process.env.HARNESS_DSH_ENTRY, '缺少宿主 Chrome 或已锁定 DSH 工具环境')
  const dsh = resolve(dirname(realpathSync(process.env.HARNESS_DSH_ENTRY)), '../../..')
  const [module, duplicate] = globSync('node_modules/.pnpm/playwright@*/node_modules/playwright/index.mjs', { cwd: dsh })
  assert.ok(module && !duplicate, 'DSH 工具环境必须提供唯一 Playwright 版本')
  return { executable, module: join(dsh, module) }
}

async function readFastFeedbackCase(platform: PlatformCall, prior: BaselineHandoff, feedback: NativeFeedbackProof) {
  const { candidate, evaluation } = prior.source.development
  const { run, runId, coverage } = prior.baseline
  const source = `business:${mockAgent}`
  assert.ok(evaluation.selection === 'fast' && candidate.sourceId === `${source}@${candidate.commit}`
    && run.runId === runId && run.sealed === true && run.state === 'completed' && run.cleanupComplete === true
    && run.source === candidate.sourceId && run.evaluationDocumentSha256 === evaluation.sha256,
  '快评反馈须接续同一 05 已封存候选')
  const eligible: string[] = run.caseIds
  assert.ok(Array.isArray(eligible) && eligible.length && new Set(eligible).size === eligible.length
    && eligible.every(id => evaluation.fastCaseIds.includes(id) && coverage.applicableCaseIds.includes(id)),
  '快评反馈关联范围只接受 05 已封存快评用例')
  const { feedbackId, traceSha256, selectedTurnIds } = feedback
  assert.ok(/^sha256:[a-f0-9]{64}$/.test(traceSha256) && Array.isArray(selectedTurnIds)
    && selectedTurnIds.length && new Set(selectedTurnIds).size === selectedTurnIds.length, '缺少原生反馈轨迹身份')
  const [listed, archived] = await Promise.all([
    platform('agents/feedback/list', { agent_id: mockAgent, feedback_id: feedbackId }),
    platform('agents/feedback/selected-trace', { feedback_id: feedbackId }),
  ])
  const [record] = listed.items
  assert.ok(listed.items.length === 1 && record.id === feedbackId && record.agent_id === mockAgent
    && record.source_id === candidate.sourceId && /^sha256:[a-f0-9]{64}$/.test(record.source_digest)
    && record.rating === 'negative' && ['received', 'pending-review', 'accepted'].includes(record.state),
  '原生反馈来源或状态与当前已封存候选不同')
  assert.deepEqual(record.selected_turn_ids, selectedTurnIds, '原生反馈选择的轮次不同')
  assert.ok(archived.feedback_id === feedbackId && archived.status === 'archived' && archived.trace_sha256 === traceSha256,
    '原生反馈轨迹摘要不同')
  assert.deepEqual(archived.trace.turns.map((turn: any) => turn.id), selectedTurnIds)
  const anchor = archived.trace.turns.at(-1).events.at(-1)
  assert.ok(anchor?.type === 'assistant/message' && anchor.id === record.message_id, '反馈轨迹未止于被评回复')
  const inputs = archived.trace.turns.map((turn: any) => {
    const users = turn.events.filter((event: any) => event.type === 'user/message')
    assert.ok(users.length === 1 && typeof users[0].text === 'string' && users[0].text.trim()
      && !users[0].other_blocks?.length, '快评关联只接受完整的原生文本输入')
    return users[0].text
  })
  const readbacks = await Promise.all(eligible.map(caseId => platform('agents/cases/read', { experiment_id: source, case_id: caseId })))
  for (const [index, row] of readbacks.entries()) {
    assert.ok(row.path === evaluation.path && row.sha256 === evaluation.sha256 && row.case?.id === eligible[index]
      && row.case.tier === 'fast', '当前快评用例与已封存目录不同')
  }
  const matches = readbacks.map(row => row.case).filter(row => isDeepStrictEqual(row.inputs, inputs))
  assert.equal(matches.length, 1, '反馈轨迹未唯一匹配同批正式用例')
  return { selected: matches[0], record, inputs, source, evaluation }
}

function fastEvidenceBody(current: Awaited<ReturnType<typeof readFastFeedbackCase>>, feedbackId: string) {
  const { selected, record, evaluation } = current
  return { feedback_id: feedbackId, source_digest: record.source_digest as string, case_link_kind: 'evidence' as const,
    draft: { case_id: selected.id as string, title: selected.title as string, scene: selected.scene as string,
      inputs: selected.inputs as string[], conditions: '', expected_behavior: selected.expected_behavior as string,
      expected_sha256: evaluation.sha256 as string, fast: true } }
}

export async function previewFollowupCase(platform: PlatformCall,
  prior: ReturnType<typeof readBaselineHandoff>, feedbackId: string,
  fast?: { baseline: BaselineHandoff; feedback: NativeFeedbackProof }) {
  if (prior.development.evaluation.selection === 'fast') {
    assert.ok(fast && feedbackId === fast.feedback.feedbackId, '当前快评需要同批 05 已封存基线及原生反馈')
    assert.deepEqual(fast.baseline.source.development, prior.development)
    const current = await readFastFeedbackCase(platform, fast.baseline, fast.feedback)
    const { selected, record, inputs, evaluation } = current
    const context = await platform('agents/feedback/candidate-context', { feedback_id: feedbackId })
    assert.ok(context.feedback_id === feedbackId && context.feedback_state === 'pending-review'
      && context.sha256 === evaluation.sha256 && context.candidate?.source === 'native-feedback'
      && context.candidate.source_id === record.source_id && context.candidate.source_digest === record.source_digest
      && context.requires_input_review === false, '原生反馈复核上下文与冻结来源不同或输入不完整')
    assert.deepEqual(context.draft.inputs, inputs, '原生反馈输入与可信轨迹不同')
    const body = fastEvidenceBody(current, feedbackId)
    const preview = await platform('agents/feedback/candidate-preview', body)
    assert.ok(preview.written === false && preview.case_link_kind === 'evidence' && preview.path === evaluation.path
      && preview.sha256 === evaluation.sha256, '快评预览须保留原正式用例及文件摘要')
    assert.deepEqual(preview.case, selected)
    return { feedbackId, caseId: body.draft.case_id, conditions: '', expectation: body.draft.expected_behavior,
      turns: body.draft.inputs.length, documentSha256: evaluation.sha256 as string, previewSha256: preview.sha256 as string,
      written: false, body, diff: preview.diff as string, action: 'evidence' as const }
  }
  const existing = prior.development.evaluation.caseIds.includes(followupCaseId)
  const experimentId = `business:${prior.source.instance.agentId}`
  const lookup = { experiment_id: experimentId, case_id: existing ? followupCaseId : prior.development.evaluation.authoredCase.id }
  const [context, original] = await Promise.all([
    platform('agents/feedback/candidate-context', { feedback_id: feedbackId, ...(existing ? { case_id: followupCaseId } : {}) }),
    platform('agents/cases/read', lookup),
  ])
  assert.equal(context.feedback_state, 'pending-review')
  assert.equal(context.sha256, prior.development.evaluation.sha256, '试用期间待更新的 evaluation.md 与固定基线不一致')
  assert.equal(original.sha256, context.sha256)
  assert.ok(context.requires_input_review === false && context.draft.inputs.length === 2 && typeof original.case?.scene === 'string',
    '准备正式用例前需要复核完整的两轮输入和业务场景')
  const caseId = existing ? followupCaseId : context.case_id_suggestions?.[original.case.scene]
  assert.equal(caseId, followupCaseId, '平台必须保留已确认的开发用例编号 U-ASSET-002')
  assert.equal(original.case.scene, scene)
  const draft = { case_id: caseId, title, scene: original.case.scene, inputs: context.draft.inputs as string[],
    conditions, expected_behavior: expectation, expected_sha256: context.sha256, fast: false }
  assert.deepEqual(draft.inputs, fixedInputs, '用例预览只接受所选的固定只读 Mock 输入')
  if (existing) assert.deepEqual(original.case, reviewedCase, '已有 U-ASSET-002 的条件、输入或预期与已确认版本不同')
  let body = { feedback_id: feedbackId, source_digest: context.candidate.source_digest as string, draft,
    ...(existing ? { case_link_kind: 'evidence' as const } : {}) }
  let preview = await platform('agents/feedback/candidate-preview', body)
  if (!existing && typeof preview.diff === 'string' && !preview.diff.includes(conditions)) {
    body = { ...body, draft: { ...draft, expected_behavior: expectedBehavior } }
    preview = await platform('agents/feedback/candidate-preview', body)
  }
  assert.equal(preview.written, false)
  if (existing) {
    assert.equal(preview.case_link_kind, 'evidence')
    assert.equal(preview.sha256, context.sha256)
    assert.deepEqual(preview.case, original.case)
  } else {
    assert.ok(preview.diff?.includes(conditions) && preview.diff.includes(expectation), '正式用例预览须包含可复测条件与业务预期')
    assert.equal(preview.before_sha256, context.sha256)
  }
  assert.equal(preview.case?.id, caseId)
  assert.equal(preview.case?.scene, original.case.scene)
  assert.deepEqual(preview.case?.inputs, draft.inputs)
  const after = await platform('agents/cases/read', lookup)
  assert.equal(after.sha256, context.sha256, '预览改变了正式用例文件')
  return { feedbackId, caseId: draft.case_id, conditions, expectation, turns: draft.inputs.length,
    documentSha256: context.sha256 as string, previewSha256: preview.sha256 as string, written: false, body, diff: preview.diff as string,
    action: existing ? 'evidence' as const : 'create' as const }
}

type Proposal = Awaited<ReturnType<typeof previewFollowupCase>>
const trialEvidence = ['trial.json', 'browser/result.json', 'browser-runtime.json'] as const

export function reviewInputs(file: string, strict: BaselineHandoff) {
  const review = read(file)
  assert.ok(review.verdict === 'accepted' && typeof review.confirmedBy === 'string' && review.confirmedBy.trim()
    && typeof review.trialDirectory === 'string' && review.trialDirectory.trim() && digest.test(review.proposalSha256),
  '业务复核文件须确认具体预览摘要并记录复核人')
  const directory = resolve(root, review.trialDirectory)
  const receipt = read(checkpointEvidence(directory, 'result.json'))
  assert.equal(receipt.journey, '06')
  assert.equal(receipt.mode, 'journey', '正式业务确认须接续同批正式试用')
  assert.equal(receipt.state, 'blocked')
  assert.ok(receipt.checkpoints?.some((check: CheckpointReceipt) => check.id === 'confirm-and-persist' && check.state === 'blocked'))
  const approved = readFileSync(checkpointEvidence(directory, 'feedback-for-review.json'))
  assert.equal(sha256(approved), review.proposalSha256, '业务确认使用的预览摘要与试用输出不同')
  const proposal = JSON.parse(approved.toString('utf8'))
  assert.deepEqual(proposal.handoff, { runId: strict.runId, releaseId: strict.releaseId, archiveSha256: strict.archiveSha256,
    workspaceId: strict.workspaceId, sha256: strict.sha256 }, '业务复核与当前 05 同批回执不同')
  assert.deepEqual(receipt.handoff, proposal.handoff)
  assert.deepEqual(proposal.candidate, strict.source.development.candidate)
  assert.equal(proposal.baselineRunId, strict.baseline.runId)
  assert.equal(proposal.sourceEvaluationSha256, strict.source.development.evaluation.sha256)
  const artifacts = trialEvidence.map(name => {
    const body = readFileSync(checkpointEvidence(directory, name))
    assert.equal(sha256(body), proposal.trialEvidenceSha256[name], `业务确认后试用证据发生变化：${name}`)
    return body
  })
  const [instance, browser, runtime] = artifacts.map(body => JSON.parse(body.toString('utf8')))
  assert.match(runtime.image ?? '', /^sha256:[a-f0-9]{64}$/, '正式业务试用须使用批次锁定的浏览器工具')
  return { proposal, approved, artifacts, instance, browser, proposalSha256: review.proposalSha256 as string,
    confirmedBy: review.confirmedBy.trim() as string }
}

export async function persistFollowupCase(platform: PlatformCall, prior: BaselineHandoff, proposal: Proposal,
  feedback: { feedbackId: string; traceSha256: string; selectedTurnIds?: string[] }, confirmedBy: string, proposalSha256: string) {
  const { candidate, evaluation } = prior.source.development
  const { body, previewSha256, caseId } = proposal
  if (evaluation.selection === 'fast') {
    assert.ok(feedback.selectedTurnIds && confirmedBy.trim() && digest.test(proposalSha256))
    const current = await readFastFeedbackCase(platform, prior, { ...feedback, selectedTurnIds: feedback.selectedTurnIds })
    const { record, selected, source } = current
    assert.ok(proposal.action === 'evidence' && proposal.written === false && caseId === selected.id
      && proposal.feedbackId === feedback.feedbackId && previewSha256 === evaluation.sha256
      && proposal.documentSha256 === evaluation.sha256, '快评关联须使用原 05 已封存用例及确认过的只读预览')
    assert.deepEqual(body, fastEvidenceBody(current, feedback.feedbackId))
    if (record.state !== 'accepted') {
      const receipt = await platform('agents/feedback/candidate-apply', { ...body, confirm: true, expected_preview_sha256: previewSha256 })
      assert.ok(receipt.written === false && receipt.case_link_kind === 'evidence' && receipt.path === evaluation.path
        && receipt.sha256 === evaluation.sha256, '快评反馈只能持久化原用例的证据关联')
      assert.deepEqual(receipt.case, selected)
    }
    const [detail, listed] = await Promise.all([
      platform('agents/detail', { agent_id: mockAgent }),
      platform('agents/feedback/list', { agent_id: mockAgent, feedback_id: feedback.feedbackId }),
    ])
    assert.ok(detail.source_id === source && detail.evaluation.path === evaluation.path && detail.evaluation.sha256 === evaluation.sha256
      && sha256(detail.evaluation.content) === evaluation.sha256, '关联反馈后评测原文发生变化')
    assert.deepEqual(detail.evaluation.parsed.case_ids, evaluation.caseIds)
    const [accepted] = listed.items
    assert.ok(listed.items.length === 1 && accepted.id === feedback.feedbackId && accepted.state === 'accepted'
      && accepted.source_id === candidate.sourceId && accepted.source_digest === body.source_digest
      && accepted.applied_case_id === caseId && accepted.case_link_kind === 'evidence', '反馈关联与持久化回读不一致')
    return { beforeSha256: evaluation.sha256 as string, written: false, action: 'evidence' as const,
      readback: { path: evaluation.path as string, sha256: previewSha256, caseIds: evaluation.caseIds as string[] },
      proposalSha256, cases: [{ caseId, feedbackId: feedback.feedbackId, traceSha256: feedback.traceSha256, state: 'accepted' as const,
        confirmedBy, conditions: '', expectedBehavior: body.draft.expected_behavior, caseLinkKind: 'evidence' as const }] }
  }
  const { draft } = body
  const existing = evaluation.caseIds.includes(caseId)
  const source = `business:${mockAgent}`
  assert.equal(prior.source.source.instance.agentId, mockAgent)
  assert.equal(candidate.sourceId, `${source}@${candidate.commit}`)
  assert.equal(body.feedback_id, feedback.feedbackId)
  assert.equal(proposal.feedbackId, feedback.feedbackId)
  assert.equal(proposal.documentSha256, evaluation.sha256)
  assert.equal(draft.expected_sha256, evaluation.sha256)
  assert.equal(caseId, followupCaseId, `此次补充基线仅执行已确认的开发用例 ${followupCaseId}`)
  assert.equal(draft.case_id, caseId)
  assert.equal(proposal.action, existing ? 'evidence' : 'create')
  assert.equal(body.case_link_kind, existing ? 'evidence' : undefined)
  assert.equal(previewSha256 === evaluation.sha256, existing)
  assert.match(previewSha256, digest)
  assert.deepEqual(draft.inputs, fixedInputs)
  assert.equal(draft.title, title)
  assert.equal(draft.scene, scene)
  assert.equal(draft.fast, false)
  assert.equal(draft.conditions, conditions)
  assert.ok([expectation, expectedBehavior].includes(draft.expected_behavior))
  assert.equal(proposal.written, false)
  if (!existing) assert.ok(proposal.diff.includes(conditions) && proposal.diff.includes(expectation))
  assert.ok(typeof confirmedBy === 'string' && confirmedBy.trim() && digest.test(proposalSha256))
  const caseQuery = { experiment_id: source, case_id: caseId }
  if (existing) {
    const current = await platform('agents/cases/read', caseQuery)
    assert.equal(current.sha256, evaluation.sha256)
    assert.deepEqual(current.case, reviewedCase, '当前已有用例内容偏离已确认预览')
  }
  const receipt = await platform('agents/feedback/candidate-apply', { ...body, confirm: true, expected_preview_sha256: previewSha256 })
  if (existing) assert.ok(receipt.written === false && receipt.case_link_kind === 'evidence', '正式关联回执的类型不同')
  else assert.ok(receipt.written === true || receipt.recovered === true, '正式写入回执须指向此次保存或同一用例的恢复')
  assert.equal(receipt.sha256, previewSha256)
  assert.equal(receipt.case?.id, caseId)
  const [detail, selected, listed] = await Promise.all([
    platform('agents/detail', { agent_id: mockAgent }),
    platform('agents/cases/read', caseQuery),
    platform('agents/feedback/list', { agent_id: mockAgent, feedback_id: feedback.feedbackId }),
  ])
  const path = `agents/${mockAgent}/evaluation.md`
  assert.equal(detail.source_id, source)
  assert.equal(detail.evaluation.path, path)
  assert.equal(selected.path, path)
  assert.equal(detail.evaluation.sha256, previewSha256)
  assert.equal(sha256(detail.evaluation.content), previewSha256)
  assert.equal(selected.sha256, previewSha256)
  assert.deepEqual(detail.evaluation.parsed.cases[caseId], { case_id: caseId, title, inputs: fixedInputs, expected_behavior: expectedBehavior })
  const expectedCaseIds = existing ? evaluation.caseIds : [...evaluation.caseIds, caseId]
  assert.deepEqual(detail.evaluation.parsed.case_ids.toSorted(), expectedCaseIds.toSorted(), '正式用例范围与批准方式不一致')
  if (!existing) {
    const block = detail.evaluation.content.split(/^#### /m).find((entry: string) => entry.startsWith(`${caseId} `))
    assert.ok(block?.split(/\r?\n/).includes(`<!-- source_feedback_id: ${feedback.feedbackId} -->`), '正式用例须回查同一条反馈')
  }
  assert.deepEqual(selected.case, reviewedCase)
  const [accepted] = listed.items
  assert.equal(listed.items.length, 1)
  assert.ok(accepted.id === feedback.feedbackId && accepted.state === 'accepted' && accepted.applied_case_id === caseId
    && accepted.source_id === candidate.sourceId && accepted.source_digest === body.source_digest)
  if (existing) assert.equal(accepted.case_link_kind, 'evidence', '正式关联须与数据库回读一致')
  return { beforeSha256: evaluation.sha256, written: !existing, action: proposal.action,
    readback: { path, sha256: previewSha256, caseIds: detail.evaluation.parsed.case_ids as string[] },
    proposalSha256, cases: [{ caseId, feedbackId: feedback.feedbackId, traceSha256: feedback.traceSha256, state: 'accepted' as const,
      confirmedBy, conditions, expectedBehavior: expectation, ...(existing ? { caseLinkKind: accepted.case_link_kind as 'evidence' } : {}) }] }
}

type Confirmed = Awaited<ReturnType<typeof persistFollowupCase>>

export async function confirmFrozenMockFeedback(platform: PlatformCall, prior: BaselineHandoff, packet: Buffer,
  feedback: { feedbackId: string; traceSha256: string; state: string; selectedTurnIds: string[] }, holdout: string) {
  const review = JSON.parse(packet.toString('utf8'))
  const { runId, releaseId, archiveSha256, workspaceId, sha256: reportSha256, baseline } = prior
  const { candidate, evaluation } = prior.source.development
  assert.ok(evaluation.selection !== 'fast', '当前快评须从匹配的原生试用和同一 05 复核，不能采用历史固定用例')
  assert.deepEqual(review.handoff, { runId, releaseId, archiveSha256, workspaceId, sha256: reportSha256 }, '自动复核须绑定同批 05')
  assert.equal(review.baselineRunId, baseline.runId, '自动复核须引用同批原基线')
  assert.deepEqual(review.candidate, candidate)
  assert.equal(review.sourceEvaluationSha256, evaluation.sha256)
  // 原始反馈在打开预览前封存，可能尚未从 received 转入 pending-review。
  assert.ok(['received', 'pending-review'].includes(feedback.state) && /^sha256:[a-f0-9]{64}$/.test(feedback.traceSha256)
    && feedback.selectedTurnIds.length === 2 && new Set(feedback.selectedTurnIds).size === 2, '自动复核须使用同批未处理的两轮原生反馈')
  assert.deepEqual(review.feedback[1], feedback, '预览与原生反馈不一致')
  const proposal: Proposal = review.proposal
  const existing = evaluation.caseIds.includes(followupCaseId)
  assert.ok(!existing || baseline.run.caseIds.includes(followupCaseId), '原 05 未评测已存在的固定反馈用例')
  reviewDevelopmentCoverage(holdout, prior, { action: proposal.action, cases: [{ caseId: followupCaseId }],
    readback: { path: `agents/${mockAgent}/evaluation.md`, sha256: proposal.previewSha256,
      caseIds: existing ? evaluation.caseIds : [...evaluation.caseIds, followupCaseId] } })
  return persistFollowupCase(platform, prior, proposal, feedback, 'journey-06:fixed-mock-contract', sha256(packet))
}

export function reviewDevelopmentCoverage(directory: string, prior: BaselineHandoff,
  confirmed: Pick<Confirmed, 'action' | 'readback'> & { cases: { caseId: string }[] }) {
  const holdoutDirectory = realpathSync(directory)
  assert.equal(holdoutDirectory, directory, '独立留出须使用真实目录')
  const relativeToDevelopment = relative(dirname(prior.source.source.instance.data), holdoutDirectory)
  assert.ok(relativeToDevelopment === '..' || relativeToDevelopment.startsWith(`..${sep}`), '独立留出须放在开发工作区之外')
  const rawManifest = readFileSync(checkpointEvidence(holdoutDirectory, 'manifest.json'))
  const manifest = JSON.parse(rawManifest.toString('utf8'))
  const holdoutCaseIds: string[] = manifest.case_ids
  const holdoutEvaluationSha256: string = manifest.evaluation_sha256
  assert.ok(Array.isArray(holdoutCaseIds) && holdoutCaseIds.length > 0 && new Set(holdoutCaseIds).size === holdoutCaseIds.length
    && holdoutCaseIds.every(id => typeof id === 'string' && /^U-[A-Z0-9-]+$/.test(id)), '独立留出须有唯一的正式用例编号')
  assert.ok(manifest.evaluation_file === 'evaluation.md' && digest.test(holdoutEvaluationSha256)
    && typeof manifest.independence === 'string' && manifest.independence.trim()
    && Number.isFinite(Date.parse(manifest.frozen_at_utc)), '留出清单缺少独立编制声明、冻结时间或正文摘要')
  const parentCases: string[] = prior.baseline.run.caseIds
  assert.deepEqual(parentCases.toSorted(), prior.baseline.coverage.applicableCaseIds.toSorted(), '开发集须接续 05 的全部适用用例')
  assert.ok(holdoutCaseIds.every(id => !confirmed.readback.caseIds.includes(id) && !parentCases.includes(id)), '独立留出与开发用例重叠')
  const changedDevelopmentCaseIds = confirmed.action === 'evidence' ? [] : confirmed.cases.map(row => row.caseId)
  const developmentCaseIds = [...new Set([...parentCases, ...confirmed.cases.map(row => row.caseId)])]
  assert.ok(developmentCaseIds.every(id => confirmed.readback.caseIds.includes(id)), '开发用例缺少正式文档回读')
  const previousCoverage: { id: string; [key: string]: unknown }[] = prior.baseline.coverage.capabilityCoverage
  assert.ok(Array.isArray(previousCoverage) && previousCoverage.some(item => item.id === 'asset-detail-read'), '原 05 缺少只读资产能力覆盖分析')
  const coverage = previousCoverage.map(item => item.id === 'asset-detail-read'
    ? { ...item, newlyConfirmedCaseIds: confirmed.cases.map(row => row.caseId) } : item)
  return { evaluationSha256: confirmed.readback.sha256, developmentCaseIds, holdoutCaseIds, changedDevelopmentCaseIds,
    holdoutEvaluationSha256, holdoutManifestSha256: sha256(rawManifest), coverage }
}

export function validateSupplementaryReplay(result: any, prior: BaselineHandoff, confirmed: Confirmed) {
  assert.equal(result.state, 'pass')
  assert.equal(result.mode, 'confirmed-case-replay')
  assert.equal(result.workspaceId, prior.workspaceId)
  assert.equal(result.baselineRunId, prior.baseline.runId)
  assert.equal(result.baselineReportSha256, prior.sha256)
  assert.equal(result.baselineReportState, 'pass')
  assert.equal(result.exactCurrentDocumentReadback, 'before-and-after')
  const { readback, cases: [followup] } = confirmed
  const { run, outcome, feedback } = result
  assert.deepEqual([feedback.feedbackId, feedback.traceSha256], [followup.feedbackId, followup.traceSha256])
  assert.equal(result.document?.sha256, readback.sha256)
  assert.ok(run.state === 'completed' && run.cleanupComplete === true && run.sealed === true)
  assert.match(run.runId, /^run-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
  assert.notEqual(run.runId, prior.baseline.runId)
  assert.equal(run.source, prior.baseline.run.source)
  assert.equal(run.sourceRef, prior.baseline.run.sourceRef)
  assert.equal(run.candidateSha256, prior.baseline.run.candidateSha256)
  assert.equal(run.image, prior.baseline.run.image)
  assert.equal(run.imageFingerprint, prior.baseline.run.imageFingerprint)
  assert.equal(run.evaluationSource, 'current')
  assert.equal(run.evaluationDocumentSha256, readback.sha256)
  assert.match(run.inputsSha256, digest)
  assert.match(run.evaluationCasesSha256, digest)
  assert.deepEqual(run.caseIds, [followup.caseId])
  assert.ok(hasSealedBusinessReview(outcome, followup.caseId, run, prior.baseline.run.requiredMcpTools),
    '补跑须继承原版的首轮工具绑定并回读完整证据，取得一致的业务复核结论')
  return { evaluationSha256: readback.sha256, runs: [run], outcomes: [outcome] }
}

async function executeSupplementaryReplay(output: string, prior: BaselineHandoff, confirmed: Confirmed) {
  const folder = 'confirmed-case-replay'
  await new Promise<void>((done, fail) => {
    const child = execFile(process.execPath, [replayDriver, '--formal-baseline', prior.path,
      '--trial', output, '--document-sha256', confirmed.readback.sha256, '--output', join(output, folder), '--execute'],
    { timeout: 900_000, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error) fail(new Error(publicOutput(stderr.trim().split('\n').at(-1) || error.message)))
      else done()
    })
    child.stderr?.pipe(process.stderr, { end: false })
  })
  const path = `${folder}/result.json`
  return { path, proof: validateSupplementaryReplay(read(checkpointEvidence(output, path)), prior, confirmed) }
}

async function checkTrialFeedback(platform: Awaited<ReturnType<typeof openPrivatePlatform>>['platform'], prior: ReturnType<typeof readBaselineHandoff>,
  instance: Awaited<ReturnType<typeof startFeedbackTrial>>['instance'], result: any) {
  assert.ok(result.state === 'pass' && result.stage === 'complete' && result.agent === mockAgent)
  assert.equal(result.workspaceId, prior.workspaceId)
  assert.equal(result.sourceId, prior.development.candidate.sourceId)
  assert.match(instance.name, /^zz-test-06-[a-z0-9-]+$/)
  assert.equal(instance.workspaceId, prior.workspaceId)
  assert.equal(instance.source_id, result.sourceId)
  assert.equal(instance.imageId, prior.development.instance.imageId)
  assert.equal(result.sourceDigest, instance.sourceDigest)
  assert.equal(result.loadedDigest, instance.loadedDigest)
  assert.equal(result.runtimeGeneration, instance.runtimeGeneration)
  assert.equal(result.instance, instance.name)
  assert.deepEqual(result.feedback.map((row: any) => [row.rating, row.selectedTurnIds.length, row.nativeWrites, row.platformWrites]),
    [['positive', 1, 1, 1], ['negative', 2, 1, 1]])
  const { items } = await platform('agents/feedback/list', { agent_id: instance.agentId, instance_id: instance.name })
  assert.deepEqual(items.map((row: any) => row.id).toSorted(), result.feedback.map((row: any) => row.id).toSorted())
  return Promise.all(result.feedback.map(async (row: any) => {
    const saved = items.find((item: any) => item.id === row.id)
    assert.ok(saved.source_id === result.sourceId && saved.source_digest === instance.sourceDigest
      && saved.instance_id === instance.name && saved.runtime_generation === instance.runtimeGeneration
      && saved.session_id === row.sessionId && saved.message_id === row.messageId && saved.native_version === row.nativeVersion
      && saved.rating === row.rating, '浏览器回执与已归档的原生反馈身份不同')
    assert.deepEqual(saved.selected_turn_ids, row.selectedTurnIds)
    const archive = await platform('agents/feedback/selected-trace', { feedback_id: row.id })
    assert.ok(archive.status === 'archived' && archive.trace_sha256 === row.traceSha256
      && archive.trace.selection_sha256 === row.selectionSha256, '浏览器回执与已归档轨迹摘要不同')
    assert.deepEqual(archive.trace.turns.map((turn: any) => turn.id), row.selectedTurnIds)
    assert.equal(archive.trace.turns.at(-1).events.at(-1).id, row.messageId)
    if (row.rating === 'negative') assert.deepEqual(archive.trace.turns.map((turn: any) => turn.events
      .filter((event: any) => event.type === 'user/message').map((event: any) => event.text)), fixedInputs.map(input => [input]),
    '开发用例只接受实际封存的固定只读 Mock 输入')
    return { feedbackId: row.id, state: saved.state, selectedTurnIds: row.selectedTurnIds, traceSha256: row.traceSha256 }
  }))
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, 'probe-from-04': { type: 'string' },
    'existing-trial': { type: 'string' }, 'feedback-review': { type: 'string' }, holdout: { type: 'string' }, output: { type: 'string' } } })
  assert.ok(values.output && Boolean(values.handoff) !== Boolean(values['probe-from-04']), '请提供 --output，并选择 --handoff 或 --probe-from-04')
  assert.ok(!values['existing-trial'] || values['probe-from-04'], '重查原试用仅用于独立诊断')
  assert.ok(!values['feedback-review'] || values.handoff, '业务复核只能接续旅程 05 正式通过回执')
  assert.ok(!values.holdout || values.handoff, '独立留出须绑定正式 05 基线')
  const strict = values.handoff ? readFeedbackHandoff(root, values.handoff) : undefined
  const prior = strict?.source ?? readBaselineHandoff(root, values['probe-from-04']!)
  const handoff = strict ?? prior
  const { runId, releaseId, archiveSha256, workspaceId } = handoff
  const handoffIdentity = { runId, releaseId, archiveSha256, workspaceId, sha256: handoff.sha256 }
  const review = strict && values['feedback-review'] ? reviewInputs(resolve(root, values['feedback-review']), strict) : undefined
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const checkpoints: CheckpointReceipt[] = []
  const report: { journey: '06'; mode: 'journey' | 'probe'; state: ResultState; handoff: object; checkpoints: CheckpointReceipt[]; failure?: { message: string } } = {
    journey: '06', mode: strict ? 'journey' : 'probe', state: 'inconclusive', handoff: handoffIdentity, checkpoints,
  }
  const save = (name: string, value: unknown) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  const record = (id: string, state: ResultState, evidence: string[], reason?: string) => checkpoints.push({ id, state, evidence, ...(reason ? { reason } : {}) })
  let trial: Awaited<ReturnType<typeof startFeedbackTrial>> | undefined
  let phase = 'native-feedback'
  try {
    console.error(`阶段：${phase}`)
    if (prior.development.evaluation.selection === 'fast') {
      throw Object.assign(new Error('当前快评缺少同批原生试用和复核接线，已停止历史固定用例驱动'), { blocked: true })
    }
    const active = await activateHandoff(prior.source.source.source)
    const { platform, downloadRunEvidence } = await openPrivatePlatform(active.base, active.data, workspaceId)
    await platform('agents/feedback/list', { agent_id: mockAgent, limit: 1 })
    const browser = join(output, 'browser')
    mkdirSync(browser, { mode: 0o700 })
    let instance, result
    if (review) {
      instance = review.instance
      result = review.browser
      for (const [index, name] of trialEvidence.entries()) writeFileSync(join(output, name), review.artifacts[index], { mode: 0o600 })
      writeFileSync(join(output, 'feedback-for-review.json'), review.approved, { mode: 0o600 })
    } else if (values['existing-trial']) {
      const existing = resolve(root, values['existing-trial'])
      instance = read(checkpointEvidence(existing, 'trial.json'))
      result = read(checkpointEvidence(existing, 'browser/result.json'))
      save('trial.json', instance)
      save('browser/result.json', result)
      save('browser-runtime.json', read(checkpointEvidence(existing, 'browser-runtime.json')))
    } else {
      const runtime = strict ? await lockedBrowser(active.program, active.arch) : diagnosticBrowser()
      save('browser-runtime.json', runtime)
      const priorDirectory = join(prior.path.replace(/\.json$/i, '') + '.logs', prior.runId)
      const toolProbe = read(checkpointEvidence(priorDirectory, 'harness/managed-build.json')).probePath
      assert.match(toolProbe, /^api\/hep-uat\/j04-[a-f0-9]{12}$/)
      let previousProgress = ''
      trial = await startFeedbackTrial(platform, prior, active, {
        onOperation: command => save(`${command.operation}-operation.json`, command),
        onProgress: message => {
          if (message !== previousProgress) console.error(`旅程 06 ${message}`)
          previousProgress = message
        },
      })
      instance = trial.instance
      save('trial.json', instance)
      result = await launchJourneyBrowser(browserDriver, browser, { base: active.base.href, workspaceId,
        account: readJourneyAccount(active.data), instance: instance.name,
        entry: trial.entry, toolProbe, sourceId: instance.source_id,
        sourceDigest: instance.sourceDigest, loadedDigest: instance.loadedDigest, runtimeGeneration: instance.runtimeGeneration }, runtime)
    }
    const byFeedback = await checkTrialFeedback(platform, prior, instance, result)
    record(phase, 'pass', [...trialEvidence])

    phase = 'confirm-and-persist'
    console.error(`阶段：${phase}`)
    let confirmed
    if (review && strict) {
      confirmed = await persistFollowupCase(platform, strict, review.proposal.proposal, byFeedback[1], review.confirmedBy, review.proposalSha256)
      save('confirm-and-persist.json', confirmed)
      record(phase, 'pass', ['confirm-and-persist.json', 'feedback-for-review.json'])
    } else {
      const proposal = await previewFollowupCase(platform, prior, result.feedback[1].id)
      const trialEvidenceSha256 = Object.fromEntries(trialEvidence.map(name => [name, sha256(readFileSync(checkpointEvidence(output, name)))]))
      save('feedback-for-review.json', { handoff: handoffIdentity, candidate: prior.development.candidate,
        sourceEvaluationSha256: prior.development.evaluation.sha256, baselineRunId: strict?.baseline.runId ?? null,
        feedback: byFeedback, trialEvidenceSha256, proposal })
      if (strict && values.holdout) {
        const packet = readFileSync(checkpointEvidence(output, 'feedback-for-review.json'))
        confirmed = await confirmFrozenMockFeedback(platform, strict, packet, byFeedback[1], resolve(root, values.holdout))
        save('confirm-and-persist.json', confirmed)
        record(phase, 'pass', ['confirm-and-persist.json', 'feedback-for-review.json'])
      } else {
        record(phase, 'blocked', ['feedback-for-review.json'], strict ? '自动复核需要同批独立冻结的留出清单' : '独立试用不采用正式用例')
      }
    }
    phase = 'coverage-and-split'
    const split = confirmed && strict && values.holdout ? reviewDevelopmentCoverage(resolve(root, values.holdout), strict, confirmed) : undefined
    if (split) {
      save('coverage-and-split.json', split)
      record(phase, 'pass', ['coverage-and-split.json'])
    } else record(phase, 'blocked', [], '需提供经确认的开发用例及单独冻结的独立留出清单')
    phase = 'baseline-replay'
    let supplementaryOutcomes: Parameters<typeof baselineBusinessIssues>[0] = []
    if (confirmed?.action === 'evidence' && strict) {
      if (strict.baseline.run.caseIds.includes(followupCaseId)) {
        console.error(`阶段：${phase}，核对原基线中的 ${followupCaseId}`)
        const reusedBaseline = await verifyExistingDevelopmentBaseline(strict, platform, downloadRunEvidence)
        assert.equal(reusedBaseline.evaluationSha256, confirmed.readback.sha256)
        save('baseline-replay.json', { evaluationSha256: confirmed.readback.sha256, runs: [], reusedBaseline })
        record(phase, 'pass', ['baseline-replay.json'])
      } else record(phase, 'blocked', [], `原 05 的适用集未包含 ${followupCaseId}，须先完成该用例的正式基线`)
    } else if (confirmed && strict) {
      console.error(`阶段：${phase}`)
      const { path, proof } = await executeSupplementaryReplay(output, strict, confirmed)
      save('baseline-replay.json', proof)
      supplementaryOutcomes = proof.outcomes
      record(phase, 'pass', ['baseline-replay.json', path])
    } else record(phase, 'blocked', [], '需先冻结已确认的新增或修改开发用例')
    phase = 'feedback-handoff'
    if (strict && confirmed && split && checkpoints.every(checkpoint => checkpoint.state === 'pass')) {
      const { coverage: _coverage, holdoutManifestSha256: _manifest, ...sets } = split
      save('feedback-handoff.json', { parentReportSha256: strict.sha256, baselineRunId: strict.baseline.runId,
        releaseId, archiveSha256, workspaceId, candidate: prior.development.candidate, environment: strict.baseline.environment, ...sets,
        issues: baselineBusinessIssues([...strict.baseline.outcomes, ...supplementaryOutcomes]) })
      record(phase, 'pass', ['feedback-handoff.json'])
      report.state = 'pass'
    } else {
      record(phase, 'blocked', [], strict ? '待完成正式用例、用例分集和补充基线' : '独立试用探测仍需 05 正式通过回执')
      report.state = 'blocked'
    }
  } catch (error) {
    const message = publicOutput(String((error as Error).message).split('\n', 1)[0])
    const code = (error as { rpcCode?: string }).rpcCode
    report.state = code === 'feedback_store_unavailable' || (error as { blocked?: boolean }).blocked ? 'blocked' : 'fail'
    report.failure = { message }
    save('failure.json', { phase, message })
    record(phase, report.state, ['failure.json', ...(existsSync(join(output, 'browser/result.json')) ? ['browser/result.json'] : [])], message)
  } finally {
    try { if (trial) { await trial.cleanup(); save('cleanup.json', { instance: trial.instance.name, complete: true }) } }
    catch (error) { report.state = 'fail'; report.failure = { message: publicOutput(String((error as Error).message).split('\n', 1)[0]) } }
    save('result.json', report)
  }
  console.log(JSON.stringify({ state: report.state, evidence: output, failure: report.failure }))
  process.exitCode = { pass: 0, fail: 1, blocked: 2, inconclusive: 3 }[report.state]
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(publicOutput(String(error.message).split('\n', 1)[0])); process.exitCode = 1 })
}
