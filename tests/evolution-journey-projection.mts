import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { measureRunModelUsage } from '../harness-engineering-platform/packages/host/hep-evaluation/src/model-usage.ts'
import { nativeHarnessBundle } from '../harness-engineering-platform/packages/host/hep-assets/contracts/harness-runtime-config.ts'
import { reviewAssetSummary } from './evolution-journey-minimization.mts'
import { checkpointEvidence } from './journey-checks.mts'
import { mockAssetDetailPrompt, mockAssetFollowup } from './mock-asset-followup.mts'

const agent = journeyAgentId
const caseId = 'U-ASSET-004'
export const publicAssetIdentityCase = 'U-ASSET-003'
const moduleName = 'mock-asset-summary-delivery.mjs'
const tool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const localOutputEvent = 'plugin:hep-model-meter/local-output'
const read = (dir: string, path: string) => readFileSync(checkpointEvidence(dir, path))
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const json = (dir: string, path: string) => JSON.parse(read(dir, path).toString('utf8'))
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
type Model = { provider: string; model: string; reasoningEffort: string }

function fixtureReceipt(message: any) {
  const block = message?.content?.find((part: any) => part.type === 'tool-result')
  const text = (block?.content ?? message?.content)?.find((part: any) => part.type === 'text')?.text
  const receipt = JSON.parse(text ?? 'null')
  return message?.isError !== true && receipt?.code === 200 && receipt.simulated === true && receipt.sideEffect === false
    && receipt.data?.assetId === 9106 && receipt.data.hostname === 'mock-app' && receipt.data.ip
    && receipt.data.assetType && receipt.data.onlineBasis
}

/** 只读取这条开发用例的原生事件，验证同一输入、真实模型投递及只读来回执。 */
export function verifyProjectionNativeTrace(bytes: Buffer, inputSha256: string, model: Model, requireLocalMeter = false) {
  const events = bytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line).event)
  const requests = events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
  assert.ok(requests.length === 1 && requests[0].data.content.length === 1 && requests[0].data.content[0].type === 'text')
  assert.equal(hash(requests[0].data.content[0].text), inputSha256, '开发参考与候选必须执行相同的原生请求')
  const calls = events.filter(event => event.type === 'tool/call')
  const receipts = events.filter(event => event.type === 'tool/result')
  assert.ok(calls.length === 1 && receipts.length === 1 && calls[0].data.name === tool && calls[0].data.callId)
  assert.deepEqual(JSON.parse(calls[0].data.arguments), { assetId: 9106 })
  const message = receipts[0].data.message
  assert.equal(message.source?.callId ?? message.toolCallId, calls[0].data.callId)
  assert.ok(fixtureReceipt(message), '原始工具回执不能证明只读本机 Mock 的完整结果')
  const routeEvents = events.filter(event => event.type === 'request/header')
  const accepted = events.filter(event => event.type === 'session-log-deepseek/delivery-accepted')
  const meters = events.filter(event => event.type === 'plugin:hep-model-meter/delivery')
  assert.ok(routeEvents.length > 0 && accepted.length === meters.length && accepted.length > 0
    && routeEvents[0].seq < accepted[0].seq, 'Trace 缺少真实请求或紧随请求的模型计量')
  let tokens = 0
  for (const { data: { header: { config } } } of routeEvents) {
    assert.deepEqual({ provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort }, model)
  }
  for (const event of accepted) {
    const matching = meters.filter(meter => meter.data.delivery_seq === event.seq)
    assert.ok(matching.length === 1 && matching[0].data.provider === model.provider && matching[0].data.model === model.model)
    const { input, output, total } = matching[0].data.usage
    assert.ok(Number.isSafeInteger(input) && Number.isSafeInteger(output) && input > 0 && output >= 0 && total === input + output)
    tokens += total
  }
  const last = events.findLast(event => event.type === 'turn/end')
  assert.ok(last?.data?.reason?.kind === 'completed' && last.seq > receipts[0].seq)
  const assistants = events.filter(event => event.type === 'assistant/message' && event.seq > receipts[0].seq && event.seq < last.seq)
  const reply = assistants
    .flatMap(event => event.data?.message?.content ?? event.data?.content ?? [])
    .filter(part => part.type === 'text').map(part => part.text).join('\n')
  let localOutput
  if (requireLocalMeter) {
    const markers = events.filter(event => event.type === localOutputEvent)
    assert.ok(markers.length === 1 && assistants.length === 1 && accepted.length === 1, '须由一次真实模型请求和一次原生本地输出完成单轮回复')
    const [marker] = markers, [assistant] = assistants
    const { turn, step, reply_sha256: replySha256 } = marker.data
    const sameStep = (event: any) => event.data?.turn === turn && event.data?.step === step
    const start = events.find(event => event.type === 'step/start' && sameStep(event))
    const end = events.find(event => event.type === 'step/end' && sameStep(event))
    const source = assistant.data.message?.source
    assert.ok(Number.isSafeInteger(turn) && turn > 0 && Number.isSafeInteger(step) && step > 0
      && marker.ignorable === true && sameStep(assistant) && assistant.surfaceOp === 'append' && assistant.data.usage == null
      && source?.kind === 'model' && source.provider === model.provider && source.model === model.model
      && marker.data.provider === model.provider && marker.data.model === model.model
      && start && end && receipts[0].seq < start.seq && start.seq < marker.seq && marker.seq < assistant.seq && assistant.seq < end.seq
      && accepted[0].seq < start.seq && meters[0].seq < start.seq && replySha256 === hash(reply), '本地计量标记未与同一 Step 的原生回复和正文摘要绑定')
    localOutput = { turn, step, markerSeq: marker.seq, assistantSeq: assistant.seq, replySha256 }
  }
  return { reply, usage: { targetRequests: accepted.length, tokens }, receiptSha256: hash(JSON.stringify(message)),
    maxTokens: routeEvents[0].data.header.config.maxTokens, ...(localOutput ? { localOutput } : {}) }
}

export function verifyPublicAssetIdentityTrace(bytes: Buffer, model: Model) {
  const observed = verifyProjectionNativeTrace(bytes, hash(mockAssetDetailPrompt), model, true)
  assert.equal(observed.reply, '资产编号：9106\n主机名：mock-app', '身份摘要须只回复请求的两项字段')
  return observed
}

export function verifyPublicAssetIdentityMachineReadback(run: string, nativeTrace: Buffer, sessionId: string, exitCode: number) {
  const events = nativeTrace.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line).event)
  const sessions = events.filter(event => event.type === 'session')
  assert.ok(sessions.length === 1 && sessions[0] === events[0] && sessions[0].id === sessionId && sessions[0].isSeeded === false,
    '资产身份复测须由本次运行的原生记录证明使用新会话')
  const scope = `evidence/${publicAssetIdentityCase}`
  const identity = json(run, `${scope}/case-result.json`)
  const summary = json(run, 'summary.json')
  const addition = json(run, `evidence/${caseId}/case-result.json`)
  assert.ok(summary.review_status === 'not_requested' && summary.trial_count === 2
    && identity.case_id === publicAssetIdentityCase && identity.execution_status === 'completed'
    && addition.case_id === caseId && addition.execution_status === 'completed' && addition.verdict === 'passed')
  if (exitCode === 0) {
    assert.ok(identity.verdict === 'passed' && summary.effective_verdict === 'passed')
    return { exitCode, machineVerdict: identity.verdict, freshNativeSession: true }
  }
  assert.ok(exitCode === 1 && identity.verdict === 'inconclusive' && summary.effective_verdict === 'inconclusive',
    '原始评测退出码或机器判定缺少可核验的解释')
  const judge = json(run, `${scope}/judge.json`)
  const judgeTrace = read(run, `${scope}/judge-trace.jsonl`)
  const facts = judgeTrace.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line).event)
  const reported = facts.findLast(event => event.type === 'assistant/message')
  const response = JSON.parse(reported.data.message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join(''))
  const uncertain = '每次使用一个新会话'
  const missing = response.requirements.filter((requirement: any) => requirement.status === 'unknown')
  assert.ok(judge.response.verdict === 'inconclusive' && judge.response.model_verdict === 'passed' && response.verdict === 'passed'
    && missing.length === 1 && missing[0].requirement === uncertain && missing[0].evidence.length === 0
    && response.requirements.filter((item: any) => item !== missing[0]).every((item: any) => item.status === 'satisfied' && item.evidence.length > 0),
    'U003 的机器结论存在新会话前置条件之外的未决要求')
  return { exitCode, machineVerdict: identity.verdict, freshNativeSession: true, machinePreconditionGap: uncertain,
    judgeTraceSha256: hash(judgeTrace) }
}

/** 核对原 08、已封存参考与这次独立工作区的真实开发候选，返回编号与摘要。 */
export function readProjectionQualification({ evidence, liveDirectory, referenceDirectory, privateData, originData, workspaceId,
  model, modelPolicySha256, image, imageFingerprint, releaseSha256, original }:
  { evidence: string; liveDirectory: string; referenceDirectory: string; privateData: string; originData: string; workspaceId: string;
    model: Model; modelPolicySha256: string; image: string; imageFingerprint: string; releaseSha256: string; original: any }) {
  const projectionBytes = read(evidence, 'projection-candidate.json')
  const projection = JSON.parse(projectionBytes.toString('utf8'))
  const candidate = projection.candidate
  assert.ok(projection.caseId === caseId && projection.evaluationSha256 === original.evaluationSha256
    && realpathSync(candidate.checkout) === join(evidence, 'zz-test-12-projection') && /^[a-f0-9]{40}$/.test(candidate.sha))
  const withPublicIdentity = projection.developmentCaseIds !== undefined
  const caseIds = withPublicIdentity ? [publicAssetIdentityCase, caseId] : [caseId]
  if (withPublicIdentity) {
    assert.deepEqual(projection.developmentCaseIds, caseIds)
    assert.equal(projection.requiresNativeLocalMeter, true)
  }
  assert.equal(git(candidate.checkout, 'rev-parse', `${candidate.sha}^{tree}`).toString().trim(), candidate.tree)
  assert.equal(git(candidate.checkout, 'rev-parse', `${candidate.sha}^`).toString().trim(), projection.parent)
  git(candidate.checkout, 'merge-base', '--is-ancestor', original.originalCommit, candidate.sha)
  assert.equal(hash(git(candidate.checkout, 'show', `${candidate.sha}:agents/${agent}/evaluation.md`)), original.evaluationSha256)
  const bundle = nativeHarnessBundle('web', 'dsh-home')
  const moduleSha256 = hash(git(candidate.checkout, 'show', `${candidate.sha}:agents/${agent}/${bundle}/plugins/${moduleName}`))
  const preset = `${agent}/agent.cordis.yml`
  const presetSha256 = hash(git(candidate.checkout, 'show', `${candidate.sha}:agents/${agent}/${bundle}/presets/${preset}`))
  const source = `business:${agent}@${candidate.sha}`
  const result = json(liveDirectory, 'result.json'), preview = json(liveDirectory, 'cli-preview.json'), terminal = json(liveDirectory, 'cli-terminal.json')
  const actual = json(liveDirectory, 'actual-running-container.json')
  assert.ok(result.observed === true && result.formal === false && result.noHoldoutUsed === true
    && result.mode === (withPublicIdentity ? 'native-evaluation-public-development-cases' : 'native-evaluation-single-development-case')
    && result.workspace === workspaceId && result.source === source
    && result.loadedModuleSha === moduleSha256 && /^run-[a-f0-9-]{36}$/.test(result.runId)
    && actual.running === true && actual.workspace === workspaceId && actual.image === image &&
    read(liveDirectory, 'runtime-module.sha256').toString().split(/\s+/)[0] === moduleSha256)
  assert.deepEqual(result.model, model)
  assert.ok(preview.runId === result.runId && preview.source === source && preview.modelPolicySha256 === modelPolicySha256
    && preview.reviewMode === 'none' && preview.noHoldoutUsed === true && /^[a-f0-9]{64}$/.test(preview.inputsSha256))
  assert.deepEqual(preview.caseIds, caseIds)
  assert.deepEqual(preview.requiredMcpTools, [tool])
  assert.ok(terminal.runId === result.runId && terminal.status === 'completed' && terminal.cleanup === true
    && (terminal.exitCode === 0 || (withPublicIdentity && terminal.exitCode === 1)))
  const run = realpathSync(join(privateData, 'evolution/runs', result.runId))
  const execution = json(run, 'execution.json'), inputs = json(run, 'inputs.lock.json')
  const imageProof = json(run, 'evidence/dsh-image.json')
  assert.ok(execution.status === 'completed' && execution.instance_owned === true && execution.instance_stopped === true
    && execution.cleanup_complete === true && execution.workspace_id === workspaceId && execution.run_id === result.runId
    && actual.name === `/hep-${workspaceId}-${execution.instance_name}-dsh`)
  assert.deepEqual([imageProof.source_id, imageProof.local_image_id, imageProof.image_build_fingerprint], [source, image, imageFingerprint])
  assert.ok(inputs.source_id === source && inputs.source_ref === `git:${candidate.sha}` && inputs.review_mode === 'none'
    && inputs.harness_trees.managed.files.some((file: any) => file.path === moduleName && file.sha256 === moduleSha256)
    && inputs.harness_trees.presets.files.some((file: any) => file.path === preset && file.sha256 === presetSha256))
  assert.deepEqual(inputs.evaluation_cases.map((item: any) => item.case_id), caseIds)
  const casePath = `evidence/${caseId}`
  const raw = read(run, `${casePath}/trace.jsonl`)
  assert.equal(hash(raw), result.traceSha256)
  assert.ok(raw.equals(read(liveDirectory, 'native-trace.jsonl')), '候选 Run Trace 与封存副本不一致')
  const inputSha256 = hash(mockAssetFollowup.inputs[0]!)
  assert.equal(original.caseInputSha256, inputSha256)
  const current = verifyProjectionNativeTrace(raw, inputSha256, model, projection.requiresNativeLocalMeter === true)
  const traces = [{ path: `${casePath}/trace.jsonl`, rows: raw.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line)) }]
  let publicIdentity
  if (withPublicIdentity) {
    const identityPath = `evidence/${publicAssetIdentityCase}`
    const identityBytes = read(run, `${identityPath}/trace.jsonl`)
    assert.ok(identityBytes.equals(read(liveDirectory, `${publicAssetIdentityCase}.trace.jsonl`)), '资产身份用例 Trace 与封存副本不一致')
    const identity = verifyPublicAssetIdentityTrace(identityBytes, model)
    const response = json(run, `${identityPath}/response.json`)
    assert.deepEqual(response.assistant_texts, [identity.reply])
    assert.notEqual(response.session_id, result.sessionId, '两条开发用例须各自使用原生新会话')
    publicIdentity = { caseId: publicAssetIdentityCase, sessionId: response.session_id, traceSha256: hash(identityBytes),
      replySha256: hash(identity.reply), localOutput: identity.localOutput, usage: identity.usage,
      machine: verifyPublicAssetIdentityMachineReadback(run, identityBytes, response.session_id, terminal.exitCode) }
    assert.deepEqual(result.publicIdentity, publicIdentity)
    traces.push({ path: `${identityPath}/trace.jsonl`, rows: identityBytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line)) })
  }
  if (projection.requiresNativeLocalMeter === true) {
    assert.equal(projection.moduleSha256, moduleSha256)
    assert.deepEqual(current.localOutput, result.localOutput)
    assert.deepEqual(current.usage, result.usage)
    const meter = measureRunModelUsage(run, inputs, traces)
    const bothCalls = current.usage.targetRequests + (publicIdentity?.usage.targetRequests ?? 0)
    const bothTokens = current.usage.tokens + (publicIdentity?.usage.tokens ?? 0)
    assert.ok(meter.model_calls_complete && meter.token_usage_complete && meter.actual_model_calls === bothCalls
      && meter.token_usage?.total_tokens === bothTokens, '候选原生计量尚未完整闭合到产品汇总')
  }
  const response = json(run, `${casePath}/response.json`)
  assert.equal(response.session_id, result.sessionId)
  assert.deepEqual(response.assistant_texts, [current.reply])
  assert.ok(current.reply === result.reply && current.usage.targetRequests === result.acceptedModelRequests
    && current.receiptSha256 === result.toolCall.rawReceiptSha256 && reviewAssetSummary(current.reply).passed)
  const sealed = json(referenceDirectory, 'baseline-sealed.json')
  const sourceRef = `git:${original.referenceCommit}`
  assert.ok(sealed.sealed === true && sealed.state === 'completed' && sealed.cleanupComplete === true
    && sealed.source === `business:${agent}@${original.referenceCommit}` && sealed.sourceRef === sourceRef
    && sealed.evaluationDocumentSha256 === original.evaluationSha256 && sealed.image === image
    && sealed.imageFingerprint === imageFingerprint && /^run-[a-f0-9-]{36}$/.test(sealed.runId))
  assert.deepEqual(sealed.caseIds, [caseId])
  const referenceEvidence = sealed.cases[0].sources.trace
  assert.ok(sealed.cases[0].caseId === caseId && referenceEvidence.complete === true && /^[a-f0-9]{64}$/.test(referenceEvidence.sha256))
  const reference = read(join(originData, '.hep/state/artifacts/evaluation', original.workspaceId), referenceEvidence.sha256)
  assert.equal(reference.length, referenceEvidence.bytes)
  assert.equal(hash(reference), referenceEvidence.sha256)
  const originalReadback = verifyProjectionNativeTrace(reference, inputSha256, model)
  assert.ok(!reviewAssetSummary(originalReadback.reply).passed && current.maxTokens === originalReadback.maxTokens)
  const proof = { source, caseId, reference: { runId: sealed.runId, traceSha256: referenceEvidence.sha256, usage: originalReadback.usage },
    candidate: { runId: result.runId, traceSha256: result.traceSha256, usage: current.usage,
      ...(current.localOutput ? { localOutput: current.localOutput } : {}) },
    ...(publicIdentity ? { publicIdentity } : {}),
    sameInputSha256: inputSha256, model, moduleSha256, presetSha256, qualification: 'real-development-case' }
  return { candidate: { ...original, checkout: candidate.checkout, candidateCommit: candidate.sha },
    proof, handoffSha256: hash(JSON.stringify({ ...proof, projectionSha256: hash(projectionBytes), releaseSha256 })) }
}
