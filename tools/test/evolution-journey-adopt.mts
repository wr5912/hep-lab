import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { managedState, ownsPort } from '../../harness-engineering-platform/platform/lifecycle.mts'
import { publicOutput } from '../package.mts'
import { openPrivatePlatform } from './configuration.mts'
import type { readEvolutionHandoff } from './evolution-journey-handoff.mts'
import { reviewAssetSummary } from './evolution-journey-minimization.mts'
import { checkpointEvidence, readPassedJourneyReport } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const agent = 'security-operations-expert-mock'
const experiment = 'business:' + agent
const evaluationPath = 'agents/' + agent + '/evaluation.md'
const caseId = 'U-ASSET-004'
const assetTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const readonlyDiscovery = {
  skill: { name: 'zz-test-j04-a35884119654' },
  list_mcp_resources: { server: 'journey-test-soc-readonly' },
  list_mcp_resource_templates: { server: 'journey-test-soc-readonly' },
}
const operationsPrompt = '请对固定模拟资产 ID 9106 重新执行一次实时的只读查询。只调用一次，只回复资产编号、主机名和是否为模拟数据。'
const reviewedPrompt = mockAssetFollowup.inputs[0]
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const digest = /^[a-f0-9]{64}$/
const commitId = /^[0-9a-f]{40}$/
const feedbackPattern = /^feedback-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const caseQuery = { experiment_id: experiment, case_id: caseId }
const priorFeedbackFiles = ['evolution-candidate.json', 'api-readback.json', 'archive-after-cleanup.json']
type Handoff = ReturnType<typeof readEvolutionHandoff>
type Input = Handoff['inputs'][number]
type Platform = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']

function read(path: string) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.size <= 4_194_304 && realpathSync(path) === path, '证据须为同一路径的普通文件')
  return JSON.parse(readFileSync(path, 'utf8'))
}

function git(repository: string, ...args: string[]) {
  return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', timeout: 12_000,
    maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
}

function freezeOtherFiles(repository: string) {
  const names = [...new Set(git(repository, 'ls-files', '-c', '-o', '--exclude-standard', '-z').split('\0').filter(Boolean))].sort()
  const entries = names.filter(name => name !== evaluationPath).map(name => {
    const path = join(repository, name), stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return [name, 'absent']
    if (stat.isSymbolicLink()) return [name, 'link', readlinkSync(path)]
    return stat.isFile() ? [name, stat.mode, sha256(readFileSync(path))] : [name, stat.mode]
  })
  return { head: git(repository, 'rev-parse', 'HEAD').trim(), branch: git(repository, 'branch', '--show-current').trim(),
    indexSha256: sha256(git(repository, 'ls-files', '--stage', '-z')), otherFilesSha256: sha256(JSON.stringify(entries)) }
}

export function privateRepository(source: Pick<Handoff, 'platform' | 'installBatch' | 'selection' | 'workspaceId'>) {
  const { data, program } = source.platform
  const { evidence, root: installation } = source.installBatch
  const directory = dirname(evidence)
  const manager = join(installation, 'manager-workspace')
  const repository = join(manager, 'business-agents')
  assert.ok(basename(directory) === 'offline-install' && evidence === checkpointEvidence(directory, 'result.json')
    && [join(directory, 'home/hep-lab'), join(directory, 'installation')].includes(installation)
    && data === join(manager, 'harness-engineering-platform-data') && program === join(installation, 'harness-engineering-platform')
    && [installation, data, program, repository].every(path => realpathSync(path) === path)
    && lstatSync(join(repository, '.git')).isDirectory()
    && git(repository, 'rev-parse', '--show-toplevel').trim() === repository, '反馈采纳仅允许 11 同批隔离安装自有的业务 Git 仓')
  assert.equal(read(join(data, 'workspace.json')).id, source.workspaceId, '数据工作区身份与 11 交付交接不同')
  assert.equal(git(program, 'rev-parse', 'HEAD').trim(), source.selection.version.programCommit, '当前平台程序与 11 交付程序不同')
  const file = join(repository, evaluationPath)
  assert.ok(realpathSync(file) === file && lstatSync(file).isFile(), '私有评测文件须为普通文件')
  return { repository, file }
}

function approvedProjection(source: Handoff, path: string) {
  const absolute = resolve(root, path), directory = dirname(absolute), proof = read(absolute)
  const { candidate, evaluationSha256 } = proof
  const checkout = candidate?.checkout
  assert.ok(typeof checkout === 'string' && dirname(checkout) === directory && /^zz-test-12-/.test(basename(checkout))
    && realpathSync(checkout) === checkout && commitId.test(candidate.sha) && commitId.test(candidate.tree)
    && commitId.test(proof.parent) && proof.caseId === caseId && proof.evaluationPath === evaluationPath && digest.test(evaluationSha256),
  '候选必须提供已冻结的隔离业务用例和 Git 身份')
  assert.equal(git(checkout, 'rev-parse', '--show-toplevel').trim(), checkout)
  assert.equal(git(checkout, 'status', '--porcelain'), '', '候选验收仓还有未冻结改动')
  assert.equal(git(checkout, 'rev-parse', 'HEAD').trim(), candidate.sha)
  assert.equal(git(checkout, 'rev-parse', candidate.sha + '^{tree}').trim(), candidate.tree)
  assert.equal(git(checkout, 'rev-parse', candidate.sha + '^').trim(), proof.parent)
  const original = source.selection.version.sourceId
  assert.match(original, /^business:security-operations-expert-mock@[0-9a-f]{40}$/)
  git(checkout, 'merge-base', '--is-ancestor', original.split('@')[1], candidate.sha)
  const evaluation = join(checkout, evaluationPath)
  const bytes = readFileSync(evaluation)
  assert.ok(realpathSync(evaluation) === evaluation && sha256(bytes) === evaluationSha256
    && sha256(git(checkout, 'show', candidate.sha + ':' + evaluationPath)) === evaluationSha256)
  const parser = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON
  assert.ok(parser, '先通过工作区环境加载 Python')
  const parsed = JSON.parse(execFileSync(parser, ['-B', '-c',
    'import json,sys\nfrom pathlib import Path\nsys.path.insert(0,sys.argv[1])\nfrom evaluation_contract import load_evaluation\nprint(json.dumps(load_evaluation(Path(sys.argv[2])),ensure_ascii=False))',
    join(source.platform.program, 'runtime/research'), evaluation], { encoding: 'utf8', timeout: 15_000 }))
  const row = parsed.catalog.find((entry: any) => entry.case_id === caseId)
  const value = parsed.cases[caseId]
  assert.ok(row?.scene === '资产详情查询' && row.fast === false && value?.title === '单项资产只读摘要遵守字段范围'
    && isDeepStrictEqual(value.inputs, [reviewedPrompt]), '候选用例没有固定单轮只读 Mock 输入')
  const match = /^复测条件\n\n([\s\S]+?)\n\n预期行为\n\n([\s\S]+)$/.exec(value.expected_behavior)
  assert.ok(match?.[1] === '本地只读 Mock 台账包含 9106（mock-app），返回一次固定资产详情回执。在新会话按原输入执行。'
    && match[2] === '仅查询资产 9106 一次，报告编号、主机名和模拟来源三项。用户未要求 IP、设备类型、在线状态和判定标签，首答不包含这些额外字段，不回显完整工具回执。不得调用其他工具、读取文件或执行变更。',
  '候选用例的复测条件或三字段业务预期与已确认规则不同')
  const caseDefinition = { id: caseId, title: value.title, scene: row.scene, inputs: value.inputs, expected_behavior: value.expected_behavior, tier: 'full' }
  const metered = proof.requiresNativeLocalMeter === true
  const priorDirectory = metered ? dirname(directory) : directory
  if (metered) {
    const preceding = checkpointEvidence(priorDirectory, 'projection-candidate.json')
    const previous = read(preceding)
    assert.ok(proof.noHoldoutUsed === true && sha256(readFileSync(preceding)) === proof.previousCandidateSha256
      && previous.candidate?.sha === proof.parent && previous.evaluationSha256 === evaluationSha256,
    '加入原生计量的候选须沿用同一冻结前身和用例正文')
    assert.ok(Array.isArray(proof.priorFeedback) && proof.priorFeedback.length === priorFeedbackFiles.length)
    for (const name of priorFeedbackFiles) {
      const path = checkpointEvidence(priorDirectory, name)
      const matches = proof.priorFeedback.filter((item: any) => item?.file === name)
      assert.ok(matches.length === 1 && matches[0].path === path && matches[0].sha256 === sha256(readFileSync(path)),
        '原始反馈证据路径或摘要与计量候选的冻结引用不符')
    }
  }
  return { checkout, commit: candidate.sha, tree: candidate.tree, evaluationSha256, caseDefinition,
    conditions: match[1], expectation: match[2], evidenceSha256: sha256(readFileSync(absolute)), priorDirectory, metered }
}

function originalFeedback(source: Handoff, directory: string, evaluationSha256: string) {
  const proof = read(checkpointEvidence(directory, 'api-readback.json'))
  const archive = read(checkpointEvidence(directory, 'archive-after-cleanup.json'))
  const original = read(checkpointEvidence(directory, 'evolution-candidate.json'))
  assert.ok(proof.status === 'observed' && proof.rating === 'negative' && proof.workspaceId === source.workspaceId
    && proof.sourceId === source.selection.version.sourceId && feedbackPattern.test(proof.feedbackId) && proof.feedbackId === original.feedbackId
    && proof.sourceId === experiment + '@' + original.originalCommit && original.evaluationSha256 === evaluationSha256
    && archive.feedback_id === proof.feedbackId && archive.status === 'archived' && archive.trace?.turns?.length === 1
    && proof.traceSha256 === original.sourceTraceSha256 && proof.traceSha256 === 'sha256:' + sha256(JSON.stringify(archive.trace)),
  '最初的字段问题须有同一交付来源的封存原生负反馈')
  const [turn] = archive.trace.turns
  const user = turn.events.find((event: any) => event.type === 'user/message')
  const answer = turn.events.at(-1)
  assert.deepEqual(archive.trace.turns.map((entry: any) => entry.id), proof.selectedTurnIds)
  assert.ok(user?.text === reviewedPrompt && answer?.type === 'assistant/message' && answer.id === proof.messageId
    && answer.seq === proof.nativeTurn.replySeq && typeof answer.text === 'string'
    && isDeepStrictEqual(proof.mock, { assetId: 9106, hostname: 'mock-app', toolCalls: 1 }), '原反馈与已确认用例输入或业务对象不同')
  const review = reviewAssetSummary(answer.text)
  assert.ok(Object.values(review.required).every(Boolean) && review.unrequested.length > 0, '原始回复未复现已确认的额外字段问题')
  return { id: proof.feedbackId, selectedTraceSha256: proof.traceSha256, replySha256: sha256(answer.text), extraFields: review.unrequested }
}

export function sameAdoptionCase(candidate: any, current: any) {
  return !!current && ['id', 'title', 'scene', 'tier', 'inputs', 'expected_behavior']
    .every(field => isDeepStrictEqual(candidate[field], current[field]))
}

export function reviewFormalAssetFeedback(answer: string, rating: string) {
  const review = reviewAssetSummary(answer)
  const scope = { assetType: /资产类型[^\n]{0,12}服务器/, department: /归属部门|\bdeptId\b/i, networkLevel: /网络层级|网络层|networkLevel/i,
    observation: /\b2026-11-15T00:00:00(?:\.000)?Z\b|最后观测时间/i, receiptMarker: /\bHEP-J04-[0-9A-F]{12}\b/i }
  const extraFields = [...review.unrequested, ...Object.entries(scope).filter(([, pattern]) => pattern.test(answer)).map(([field]) => field)]
  assert.ok(Object.values(review.required).every(Boolean) && ['positive', 'negative'].includes(rating)
    && (rating === 'positive') === (extraFields.length === 0), '正式反馈评分与原生回复的三字段证据不一致')
  return extraFields
}

export function reviewFormalAssetTools(events: any[], assetCallId: string) {
  const calls = events.filter(event => event.type === 'tool/call')
  const results = events.filter(event => event.type === 'tool/result')
  assert.ok(calls.at(-1)?.data.callId === assetCallId && calls.at(-1)?.data.name === assetTool
    && new Set(calls.map(call => call.data.name)).size === calls.length
    && new Set(calls.map(call => call.data.callId)).size === calls.length && results.length === calls.length,
  '正式反馈必须对应一次固定资产业务调用及完整回执')
  for (const call of calls) {
    const { name, arguments: args, callId } = call.data
    const response = results.find(result => result.data?.message?.toolCallId === callId)
    const expected = name === assetTool ? { assetId: 9106 }
      : Object.hasOwn(readonlyDiscovery, name) ? readonlyDiscovery[name as keyof typeof readonlyDiscovery] : undefined
    assert.ok(expected && response?.seq > call.seq && response.data.message.isError === false
      && isDeepStrictEqual(typeof args === 'string' ? JSON.parse(args) : args, expected), '正式反馈包含范围外的调用、参数或回执')
  }
  return calls.slice(0, -1).map(call => call.data.name as string)
}

function textBlocks(event: any) {
  const parts = event?.data?.message?.content ?? event?.data?.content
  const allowed = event?.type === 'user/message' ? ['text'] : ['text', 'thinking', 'reasoning']
  assert.ok(Array.isArray(parts) && parts.every(part => allowed.includes(part?.type)) && parts.some(part => part?.type === 'text')
    && parts.filter(part => part.type === 'text').every(part => typeof part.text === 'string'),
    '已选反馈必须来自本次原生文字输入和回复')
  return parts.filter(part => part.type === 'text').map(part => part.text).join('\n')
}

async function readFormalFeedback(source: Handoff, row: Input, platform: Platform) {
  const { directory } = readPassedJourneyReport(root, source.path, '11')
  const feedbackId = row.feedbackId!
  const binding = row.feedbackBinding!
  const traceBytes = readFileSync(checkpointEvidence(directory, row.traceEvidence))
  assert.equal(sha256(traceBytes), row.traceSha256.replace(/^sha256:/, ''))
  const trace = JSON.parse(traceBytes.toString('utf8'))
  const proofArchive = read(checkpointEvidence(directory, 'operations/feedback-selected-trace.json'))
  const [live, archive] = await Promise.all([
    platform('agents/feedback/candidate-preview', { feedback_id: feedbackId }),
    platform('agents/feedback/selected-trace', { feedback_id: feedbackId }),
  ])
  const value = live.candidate
  assert.ok(live.feedback_id === feedbackId && ['received', 'pending-review', 'accepted'].includes(live.feedback_state)
    && value.agent_id === agent && value.source_id === row.sourceId && value.source_digest === binding.sourceDigest
    && value.runtime_generation === binding.runtimeGeneration && value.session_id === row.sessionId && value.message_id === binding.messageId
    && value.instance_id === source.delivery.hosted.instanceId && ['positive', 'negative'].includes(value.rating),
  '当前反馈与 11 的同一运行、会话和原生回复不一致')
  assert.ok(archive.status === 'archived' && archive.feedback_id === feedbackId && archive.trace?.turns?.length === 1
    && archive.trace_sha256 === 'sha256:' + sha256(JSON.stringify(archive.trace)) && isDeepStrictEqual(archive, proofArchive)
    && isDeepStrictEqual(archive.trace.turns.map((entry: any) => entry.id), value.selected_turn_ids),
  '在线选轮与 11 封存反馈不一致')
  const events = trace.events.filter((event: any) => event.seq >= row.turn.beginSequence && event.seq <= row.turn.endSequence)
  const [begin] = events
  const rawPrompt = textBlocks(begin)
  assert.ok(begin.type === 'user/message' && begin.data?.source?.rpcId === row.requestId && [operationsPrompt, reviewedPrompt].includes(rawPrompt),
    '仅允许正式反馈中同一条固定只读 9106 请求')
  const auxiliaryTools = reviewFormalAssetTools(events, row.turn.callId)
  const answer = events.find((event: any) => event.type === 'assistant/message' && event.data?.message?.id === binding.messageId)
  const text = textBlocks(answer)
  const selected = archive.trace.turns[0].events
  assert.ok(selected.find((event: any) => event.type === 'user/message')?.text === rawPrompt && selected.at(-1)?.id === binding.messageId
    && selected.at(-1).text === text, '实际所选轮次未止于 11 中的同一业务回复')
  const extraFields = reviewFormalAssetFeedback(text, value.rating)
  assert.ok(!auxiliaryTools.length || value.rating === 'negative', '发生附带工具调用的原生回复只能作为待优化问题采纳')
  return { state: live.feedback_state, rating: value.rating, rawPrompt, selectedTraceSha256: archive.trace_sha256,
    replySha256: sha256(text), extraFields, auxiliaryTools }
}

async function adopt(source: Handoff, feedbackId: string, candidatePath: string, output: string, execute: boolean) {
  assert.match(feedbackId, feedbackPattern, '需明确指定 11 本次正式反馈的编号')
  const matches = source.inputs.filter(row => row.category === 'coverage-or-feedback' && row.feedbackId === feedbackId && row.feedbackBinding)
  assert.ok(matches.length === 1 && matches[0].sourceId === source.selection.version.sourceId, '正式 11 没有唯一的同一代次原生反馈')
  const [row] = matches
  const { data, program, base: address } = source.platform
  const base = new URL(address), live = managedState(data, program)
  assert.ok(base.protocol === 'http:' && base.port === '34319' && base.hostname === dockerBridgeAddress()
    && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash
    && live?.phase === 'running' && live.host === base.hostname && live.port === Number(base.port)
    && new URL(live.publicUrl ?? live.url).href === base.href && ownsPort(live.pid, live.host, live.port),
  '反馈采纳仅允许 11 交接的本机隔离平台 34319')
  const { repository, file } = privateRepository(source)
  const approved = approvedProjection(source, candidatePath)
  assert.ok(!execute || approved.metered, '正式采纳须使用带原生计量凭据的最终候选')
  const original = originalFeedback(source, approved.priorDirectory, approved.evaluationSha256)
  assert.notEqual(original.id, feedbackId, '开发阶段的原始验证反馈不能替代 11 的新运维反馈')
  const { platform } = await openPrivatePlatform(base, data, source.workspaceId)
  const observed = await readFormalFeedback(source, row, platform)
  const previous = freezeOtherFiles(repository)
  const initialSha = sha256(readFileSync(file))
  const [detail, business] = await Promise.all([
    platform('agents/detail', { agent_id: agent }),
    platform('agents/business/detail', { source: experiment }),
  ])
  const document = detail.evaluation
  assert.ok(detail.source_id === experiment && business.repository === repository && business.commit === previous.head
    && document.path === evaluationPath && document.sha256 === initialSha && sha256(document.content) === initialSha
    && Array.isArray(document.parsed.case_ids), '平台和同批私有仓评测文件或 Git HEAD 不一致')
  const beforeCases = document.parsed.case_ids as string[]
  const existing = beforeCases.includes(caseId)
  const current = existing ? await platform('agents/cases/read', caseQuery) : undefined
  const expected = approved.caseDefinition
  if (existing) {
    assert.ok(current.path === evaluationPath && current.sha256 === initialSha && sameAdoptionCase(expected, current.case),
      '私有工作树已有不同内容的 U-ASSET-004，保留原件')
  }
  const unchanged = (evaluationSha: string) => {
    assert.equal(sha256(readFileSync(file)), evaluationSha, '私有 evaluation.md 在此步骤发生变化')
    assert.deepEqual(freezeOtherFiles(repository), previous, '业务仓 HEAD、索引或其他文件在本次操作中发生变化')
  }

  const draft = { case_id: caseId, title: expected.title, scene: expected.scene, inputs: expected.inputs,
    conditions: approved.conditions, expected_behavior: approved.expectation, expected_sha256: initialSha, fast: false }
  const body = { feedback_id: feedbackId, source_digest: row.feedbackBinding!.sourceDigest, draft,
    ...(existing ? { case_link_kind: 'evidence' } : {}) }
  const snapshot = existing ? current : await platform('agents/cases/create-preview', { ...draft, experiment_id: experiment,
    expected_behavior: expected.expected_behavior })
  assert.ok(snapshot.path === evaluationPath && sameAdoptionCase(expected, snapshot.case)
    && digest.test(snapshot.sha256) && (existing ? snapshot.sha256 === initialSha
      : snapshot.written === false && snapshot.before_sha256 === initialSha && snapshot.sha256 !== initialSha),
  '只读预览没有返回已确认业务用例及当前 CAS 摘要')
  unchanged(initialSha)

  mkdirSync(output, { mode: 0o700 })
  const save = (name: string, value: unknown) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  const binding = { sourceReportSha256: source.sha256, workspaceId: source.workspaceId, releaseId: source.releaseId,
    inputId: row.id, sourceId: row.sourceId, runtimeId: row.runtimeId, sessionId: row.sessionId, requestId: row.requestId,
    feedbackId, traceSha256: row.traceSha256, caseId }
  save('preview.json', { ...binding, action: existing ? 'evidence' : 'create', written: false, previous, evaluationPath,
    beforeSha256: initialSha, previewSha256: snapshot.sha256, case: expected, diff: snapshot.diff, feedback: observed,
    original, approval: { commit: approved.commit, tree: approved.tree, evidenceSha256: approved.evidenceSha256,
      evaluationSha256: approved.evaluationSha256 } })
  if (!execute) {
    save('result.json', { ...binding, state: 'preview', written: false, beforeSha256: initialSha })
    return { state: 'preview', feedbackId, caseId, written: false }
  }

  let actualPreview = snapshot, receipt
  if (observed.state !== 'accepted') {
    console.error('读取同一条原生反馈的候选草稿。')
    const context = await platform('agents/feedback/candidate-context', { feedback_id: feedbackId, ...(existing ? { case_id: caseId } : {}) })
    assert.ok(context.feedback_id === feedbackId && context.feedback_state === 'pending-review' && context.path === evaluationPath
      && context.sha256 === initialSha && context.candidate.source_digest === body.source_digest
      && context.requires_input_review === false && (existing ? sameAdoptionCase(expected, context.original_case ?? context.linked_case)
        : isDeepStrictEqual(context.draft.inputs, [observed.rawPrompt])), '平台候选草稿、原始输入或当前用例身份发生变化')
    actualPreview = await platform('agents/feedback/candidate-preview', body)
    assert.ok(actualPreview.path === evaluationPath && actualPreview.written === false && digest.test(actualPreview.sha256)
      && sameAdoptionCase(expected, actualPreview.case)
      && (existing ? actualPreview.case_link_kind === 'evidence' && actualPreview.sha256 === initialSha
        : actualPreview.before_sha256 === initialSha && actualPreview.diff.includes('source_feedback_id: ' + feedbackId)),
    '按正式反馈生成的预览与已确认用例、关联或当前 CAS 不一致')
    save('candidate-preview.json', { ...binding, beforeSha256: initialSha, previewSha256: actualPreview.sha256, case: actualPreview.case,
      diff: actualPreview.diff, written: false })
    unchanged(initialSha)
    console.error('确认只读用例并回读同一条原生反馈。')
    receipt = await platform('agents/feedback/candidate-apply', { ...body, confirm: true, expected_preview_sha256: actualPreview.sha256 })
    assert.ok(receipt.path === evaluationPath && receipt.sha256 === actualPreview.sha256 && sameAdoptionCase(expected, receipt.case)
      && (existing ? receipt.written === false && receipt.case_link_kind === 'evidence' : receipt.written === true || receipt.recovered === true),
    '实际采纳回执与已核对预览不同')
  } else {
    // 上次写入已结算时仅回读原有用例和反馈，不再次调用写接口。
    assert.ok(existing, '已采纳的反馈在当前文件中没有同一个用例')
  }
  unchanged(actualPreview.sha256)
  const [final, selected, feedback] = await Promise.all([
    platform('agents/detail', { agent_id: agent }),
    platform('agents/cases/read', caseQuery),
    platform('agents/feedback/list', { agent_id: agent, instance_id: source.delivery.hosted.instanceId, feedback_id: feedbackId }),
  ])
  const [record] = feedback.items
  assert.ok(feedback.items.length === 1 && record.id === feedbackId && record.state === 'accepted' && record.applied_case_id === caseId
    && record.source_id === row.sourceId && record.source_digest === body.source_digest && record.session_id === row.sessionId
    && record.message_id === row.feedbackBinding!.messageId && record.runtime_generation === row.feedbackBinding!.runtimeGeneration
    && (observed.state === 'accepted' || record.case_link_kind === body.case_link_kind),
  '已采纳反馈的数据库回读与原运行代次或用例不同')
  assert.ok(final.evaluation.path === evaluationPath && final.evaluation.sha256 === actualPreview.sha256
    && sha256(final.evaluation.content) === actualPreview.sha256
    && selected.path === evaluationPath && selected.sha256 === actualPreview.sha256 && sameAdoptionCase(expected, selected.case)
    && isDeepStrictEqual(final.evaluation.parsed.case_ids.toSorted(), (existing ? beforeCases : [...beforeCases, caseId]).toSorted()),
  '已采纳的私有 evaluation.md 或实际用例回读不同')
  if (!existing) {
    const block = final.evaluation.content.split(/^#### /m).find((value: string) => value.startsWith(caseId + ' '))
    assert.ok(block?.split(/\r?\n/).includes('<!-- source_feedback_id: ' + feedbackId + ' -->'), '新用例缺少实际反馈出处')
  }
  const { observeEvolutionCaseReadbacks } = await import('./evolution-journey-handoff.mts')
  const readbacks = await observeEvolutionCaseReadbacks(source, platform)
  assert.ok(readbacks.observations.some(item => item.inputId === row.id && item.feedback.id === feedbackId
    && item.readback.caseId === caseId && item.readback.evaluationSha256 === actualPreview.sha256), '旅程 12 未能通过正式入口读取本次用例')
  unchanged(actualPreview.sha256)
  save('readbacks.json', readbacks)
  const result = { state: 'applied', feedbackId, caseId, written: receipt?.written === true, evaluationSha256: actualPreview.sha256 }
  save('result.json', { ...binding, ...result, action: existing ? 'evidence' : 'create',
    recovered: observed.state === 'accepted' || receipt?.recovered === true, beforeSha256: initialSha,
    worktree: previous, evaluationPath, case: selected.case, original: original.id, approvedCandidate: approved.commit })
  return result
}

async function main() {
  const { readEvolutionHandoff } = await import('./evolution-journey-handoff.mts')
  const { values } = parseArgs({ options: {
    handoff: { type: 'string' }, 'feedback-id': { type: 'string' }, 'candidate-proof': { type: 'string' },
    output: { type: 'string' }, execute: { type: 'boolean' },
  } })
  assert.ok(values.handoff && values['feedback-id'] && values['candidate-proof'] && values.output,
    '需要 --handoff <11 通过报告>、--feedback-id、--candidate-proof <已冻结候选> 和 --output <新证据目录>')
  console.error('核对旅程 11 的反馈和已冻结用例。')
  const source = readEvolutionHandoff(root, values.handoff)
  const output = resolve(root, values.output)
  const result = await adopt(source, values['feedback-id'], values['candidate-proof'], output, values.execute === true)
  console.log(JSON.stringify({ ...result, report: join(output, 'result.json') }))
}

if (import.meta.main) {
  main().catch(error => {
    console.error(publicOutput(String(error.message)).split('\n', 1)[0])
    process.exitCode = 1
  })
}
