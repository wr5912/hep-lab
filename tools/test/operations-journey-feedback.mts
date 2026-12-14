import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { managedState, ownsPort } from '../../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { readGatewayProjection } from '../../harness-engineering-platform/packages/host/hep-instances/contracts/route-projection.ts'
import { publicOutput } from '../package.mts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { openPrivatePlatform } from './configuration.mts'
import { launchJourneyBrowser, lockedBrowser } from './journey-browser.mts'
import { checkpointEvidence } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { observeOperationsTrace, operationsEntry, operationsFeedbackInput, readOperationsHandoff } from './operations-journey-handoff.mts'
import { readHostedLifecycleEvidence } from './operations-journey-hosted.mts'
import { readNativeEvents } from './operations-journey-native.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const browserDriver = fileURLToPath(new URL('./feedback-journey-browser.mjs', import.meta.url))
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const files = ['browser/result.json', 'browser-runtime.json', 'feedback-business-native-trace.json', 'feedback-record.json',
  'feedback-native-readback.json', 'feedback-selected-trace.json'] as const
type Handoff = ReturnType<typeof readOperationsHandoff>
type Lifecycle = ReturnType<typeof readHostedLifecycleEvidence>

function readExistingProbe(directory: string, handoff: Handoff, lifecycle: Lifecycle) {
  const originalBrowser = readFileSync(checkpointEvidence(directory, 'browser/result.json'))
  const originalTrace = readFileSync(checkpointEvidence(directory, 'failed-attempt-native-trace.json'))
  const first = JSON.parse(originalBrowser.toString('utf8')), trace = JSON.parse(originalTrace.toString('utf8'))
  const released = handoff.hostedBusiness!
  const requests = trace.events.filter((event: any) => event.type === 'user/message' && event.data?.source?.kind === 'user'
    && typeof event.data.source.rpcId === 'string')
  const requestId = requests.length === 1 ? requests[0].data.source.rpcId : undefined
  const end = trace.events.find((event: any) => event.type === 'turn/end' && event.seq > requests[0]?.seq)
  const messageId = trace.events.filter((event: any) => event.type === 'assistant/message' && event.seq < end?.seq)
    .at(-1)?.data?.message?.id
  const title = trace.events.filter((event: any) => event.type === 'session/title').at(-1)?.data?.title
  assert.ok(first.state === 'fail' && first.feedback?.length === 0 && first.stage === '打开试用实例并新建会话'
    && trace.entry === released.entry && /^session-[a-f0-9-]{36}$/.test(trace.sessionId) && trace.sessionId !== released.sessionId
    && trace.runtimeId === lifecycle.recreated.container.id && first.requestId === trace.requestId
    && first.operations?.runtimeId === trace.runtimeId && first.operations?.lifecycleSha256 === lifecycle.sha256
    && first.operations?.deliveryRunId === handoff.runId && typeof requestId === 'string' && typeof messageId === 'string'
    && typeof title === 'string' && end?.data?.reason?.kind === 'completed', '已有反馈恢复必须绑定同一未评分的原生请求与运行代次')
  const business = { ...released, sessionId: trace.sessionId, requestId, deliveredAt: Date.now() }
  observeOperationsTrace(trace.events, business, { feedbackReadback: true })
  return { source: { path: directory, browserSha256: sha256(originalBrowser), traceSha256: sha256(originalTrace) },
    reopen: { sessionId: trace.sessionId as string, requestId, messageId, browserRpcId: first.requestId as string, title }, events: trace.events }
}

function readExistingReview(directory: string) {
  const browserBody = readFileSync(checkpointEvidence(directory, 'browser/result.json'))
  const runtimeBody = readFileSync(checkpointEvidence(directory, 'browser-runtime.json'))
  const browser = JSON.parse(browserBody.toString('utf8'))
  assert.ok(browser.state === 'fail' && browser.stage === '回查1轮反馈的授权轨迹'
    && browser.error === '恢复既有回复时不得创建会话或提交模型请求' && browser.reopen
    && browser.feedback?.length === 1 && browser.feedback[0].nativeWrites === 1 && browser.feedback[0].platformWrites === 1,
  '已有评分回读仅适用于完成提交、归档和回查后触发的浏览器导航拦截')
  return { source: { path: directory, browserSha256: sha256(browserBody), runtimeSha256: sha256(runtimeBody) },
    browser, browserBody, runtimeBody }
}

async function readNativeRating(entry: URL, sessionId: string, messageId: string) {
  const rpcId = randomUUID(), method = 'messageFeedback/list'
  const response = await fetch(new URL(`api/${method}`, entry), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { origin: entry.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request: { sessionId } } } }) })
  assert.equal(response.status, 200, '无法只读回查原生评分')
  const envelope = await response.json()
  const items = envelope.result?.value?.value?.items
  const matched = Array.isArray(items) ? items.filter(item => item.messageId === messageId) : []
  assert.ok(envelope.rpcId === rpcId && envelope.result?.ok === true && envelope.result?.value?.ok === true
    && matched.length === 1, '原生评分应只保存一条同回复记录')
  const { version, rating, note } = matched[0]
  return { sessionId, messageId, version, rating, note }
}

export function readOperationsFeedbackEvidence(directory: string, handoff: Handoff, lifecycle: Lifecycle) {
  const reportPath = checkpointEvidence(directory, 'result.json')
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  const released = handoff.hostedBusiness
  const { recreated } = lifecycle
  assert.ok(released && report.state === 'pass' && report.sourceReportSha256 === handoff.sha256
    && typeof report.finishedAt === 'string' && Number.isFinite(Date.parse(report.finishedAt))
    && report.lifecycleSha256 === lifecycle.sha256 && report.deliveryRunId === handoff.runId
    && report.workspaceId === handoff.workspaceId, '运维反馈回执未绑定同批正式交付和同一次重建')
  const artifacts = new Map(files.map(name => {
    const path = checkpointEvidence(directory, name)
    const bytes = readFileSync(path)
    assert.equal(sha256(bytes), report.evidenceSha256?.[name], '运维反馈证据的 SHA-256 摘要发生变化')
    return [name, { path, bytes, value: JSON.parse(bytes.toString('utf8')) }]
  }))
  const browser = artifacts.get('browser/result.json')!.value
  const browserRuntime = artifacts.get('browser-runtime.json')!.value
  const traceArtifact = artifacts.get('feedback-business-native-trace.json')!
  const trace = traceArtifact.value
  const saved = artifacts.get('feedback-record.json')!.value
  const native = artifacts.get('feedback-native-readback.json')!.value
  const archive = artifacts.get('feedback-selected-trace.json')!.value
  const expectedRuntime = { deliveryRunId: handoff.runId, lifecycleSha256: lifecycle.sha256, runtimeId: recreated.container.id }
  const binding = { sourceDigest: recreated.feedback.sourceDigest, runtimeGeneration: recreated.feedback.runtimeGeneration }
  const existingReview = report.existingReview ? readExistingReview(report.existingReview.path) : undefined
  const verifiedBrowser = existingReview ? isDeepStrictEqual(existingReview.source, report.existingReview)
    && sha256(artifacts.get('browser/result.json')!.bytes) === existingReview.source.browserSha256
    && sha256(artifacts.get('browser-runtime.json')!.bytes) === existingReview.source.runtimeSha256 : browser.state === 'pass'
  assert.ok(verifiedBrowser && isDeepStrictEqual(browser.operations, expectedRuntime)
    && /^sha256:[a-f0-9]{64}$/.test(browserRuntime.image) && /^[a-f0-9]{64}$/.test(browserRuntime.fingerprint)
    && browserRuntime.image === report.browserImage && browserRuntime.image === handoff.installBatch.browserImage
    && browser.workspaceId === handoff.workspaceId
    && browser.instance === handoff.delivery.hosted.instanceId && browser.agent === released.agentId
    && browser.sourceId === handoff.selection.version.sourceId && browser.sourceDigest === binding.sourceDigest
    && browser.loadedDigest === recreated.assets.loadedDigest && browser.runtimeGeneration === binding.runtimeGeneration
    && browser.sessionId === trace.sessionId && trace.sessionId !== released.sessionId && trace.runtimeId === recreated.container.id
    && operationsEntry(trace.entry, handoff) && trace.entry === released.entry
    && browser.feedback?.length === 1 && browser.feedback[0].nativeWrites === 1 && browser.feedback[0].platformWrites === 1
    && browser.feedback[0].id === saved.id && browser.feedback[0].messageId === saved.message_id
    && browser.feedback[0].traceSha256 === archive.trace_sha256 && browser.feedback[0].rating === saved.rating
    && browser.feedback[0].nativeVersion === saved.native_version && native.sessionId === trace.sessionId
    && native.messageId === saved.message_id && native.version === saved.native_version && native.rating === saved.rating && native.note === saved.note,
  '运维反馈缺少当前代次对应的一次原生 UI 保存和归档')
  if (report.priorAttempt) {
    const prior = readExistingProbe(report.priorAttempt.path, handoff, lifecycle)
    assert.ok(isDeepStrictEqual(report.priorAttempt, prior.source) && isDeepStrictEqual(browser.reopen, prior.reopen)
      && browser.browserRpcId === prior.reopen.browserRpcId && saved.message_id === prior.reopen.messageId
      && saved.session_id === prior.reopen.sessionId && browser.requestId === prior.reopen.requestId, '反馈恢复使用了其它回复或重新提交过模型请求')
  } else assert.equal(browser.reopen, undefined)
  const business = { ...released, sessionId: trace.sessionId, requestId: browser.requestId, deliveredAt: Date.parse(report.finishedAt) }
  const { delivered: observed } = observeOperationsTrace(trace.events, business, { feedbackReadback: true })
  assert.ok(observed.startedAt >= Date.parse(recreated.container.startedAt) && observed.startedAt > released.deliveredAt
    && observed.requestId !== released.requestId, '运维反馈使用了重建前的历史业务回复')
  const scoped = { ...handoff, hostedBusiness: business, delivery: { ...handoff.delivery, hosted: { ...handoff.delivery.hosted, runtimeId: trace.runtimeId } } }
  const input = operationsFeedbackInput(saved, archive, binding, scoped, observed, trace.events, sha256(traceArtifact.bytes))
  assert.ok(input, '运维反馈须关联新代次实际任务回复、原生评分和授权 Trace')
  const reply = trace.events.find((event: any) => event.type === 'assistant/message' && event.data?.message?.id === saved.message_id)
  const user = trace.events.find((event: any) => event.type === 'user/message' && event.data?.source?.rpcId === browser.requestId)
  const replyText = (reply?.data?.message?.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n')
  const prompt = (user?.data?.content ?? user?.data?.message?.content ?? []).filter((part: any) => part.type === 'text')
    .map((part: any) => part.text).join('\n')
  assert.ok(prompt && prompt === browser.prompt && isDeepStrictEqual(browser.requestedFields, ['资产编号', '主机名', '是否为模拟数据'])
    && Array.isArray(browser.extraFields) && browser.extraFields.every((item: any) => typeof item.field === 'string'
      && typeof item.quoted === 'string' && item.quoted && replyText.includes(item.quoted) && saved.note.includes(item.field))
    && saved.rating === (browser.extraFields.length ? 'negative' : 'positive'), '业务反馈判断须复核本轮实际回复的可核对字段')
  return { proof: { ...input, traceEvidence: 'operations/feedback-business-native-trace.json' }, reportPath,
    reportSha256: sha256(readFileSync(reportPath)), evidenceSha256: report.evidenceSha256, trace, archive, browser }
}

async function runFeedback(handoff: Handoff, lifecycle: Lifecycle, output: string, existingProbe?: string, existingReview?: string) {
  const { workspaceId, platform: { base: baseUrl, program, data, mcpRevision }, hostedBusiness, delivery, selection } = handoff
  const { recreated } = lifecycle
  const base = new URL(baseUrl), bridge = dockerBridgeAddress()
  const live = managedState(data, program)
  assert.ok(base.hostname === bridge && base.port !== '18120' && live?.phase === 'running'
    && ownsPort(live.pid, base.hostname, Number(base.port)), '运维反馈只能在仍运行的本机隔离平台执行')
  const entry = hostedBusiness?.entry && operationsEntry(hostedBusiness.entry, handoff)
  assert.ok(entry && entry.hostname === bridge && entry.origin !== base.origin && hostedBusiness
    && /^zz-test-10-[a-f0-9-]+$/.test(delivery.hosted.instanceId), '运维反馈须接续正式托管的同名本机 Mock')
  const { platform } = await openPrivatePlatform(base, data, workspaceId)
  async function verifyLiveBinding() {
    const route = readGatewayProjection(data).find(item => item.name === delivery.hosted.instanceId && item.workspace_id === workspaceId
      && item.source_id === selection.version.sourceId && item.agent_id === hostedBusiness!.agentId)
    const control = route?.business_control
    const { instance } = await platform('instances/detail', { name: delivery.hosted.instanceId })
    assert.ok(control?.feedback_mode === true && control.runtime_generation === recreated.feedback.runtimeGeneration
      && control.source_digest === recreated.feedback.sourceDigest && instance.state === 'running' && instance.image_id === recreated.container.image
      && instance.asset_status?.loaded?.container_id === recreated.container.id
      && instance.asset_status.loaded.digest === recreated.assets.loadedDigest, '运维反馈时实际运行代次或装载证据发生变化')
    verifyMcpAssetPublication(await platform('mcp/configuration'), data, bridge!, mcpRevision)
  }
  await verifyLiveBinding()
  const prior = existingProbe ? readExistingProbe(existingProbe, handoff, lifecycle) : undefined
  const recovered = existingReview ? readExistingReview(existingReview) : undefined
  assert.ok(!recovered || prior && isDeepStrictEqual(recovered.browser.reopen, prior.reopen), '只读回查必须绑定同一原生请求和已有评分')
  if (prior) {
    const current = await readNativeEvents(entry, prior.reopen.sessionId)
    assert.ok(current && prior.events.every((event: any) => isDeepStrictEqual(current.find(row => row.seq === event.seq), event)),
      '恢复评分前原生会话已变化')
  }
  const browserRuntime = await lockedBrowser(program, handoff.installBatch.arch)
  assert.equal(browserRuntime.image, handoff.installBatch.browserImage, '运维反馈浏览器镜像与正式 01 交接不一致')
  mkdirSync(output, { mode: 0o700 })
  const browserDirectory = join(output, 'browser')
  mkdirSync(browserDirectory, { mode: 0o700 })
  const save = (name: string, value: unknown) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  let browser
  if (recovered) {
    assert.deepEqual(JSON.parse(recovered.runtimeBody.toString('utf8')), browserRuntime, '实际评分使用的浏览器镜像不符')
    writeFileSync(join(output, 'browser-runtime.json'), recovered.runtimeBody, { mode: 0o600, flag: 'wx' })
    writeFileSync(join(browserDirectory, 'result.json'), recovered.browserBody, { mode: 0o600, flag: 'wx' })
    browser = recovered.browser
  } else {
    save('browser-runtime.json', browserRuntime)
    browser = await launchJourneyBrowser(browserDriver, browserDirectory, { base: base.href, workspaceId,
      account: JSON.parse(readFileSync(checkpointEvidence(data, '.hep/state/credentials/admin.json'), 'utf8')),
      instance: delivery.hosted.instanceId, entry: entry.href, sourceId: selection.version.sourceId,
      sourceDigest: recreated.feedback.sourceDigest, loadedDigest: recreated.assets.loadedDigest, runtimeGeneration: recreated.feedback.runtimeGeneration,
      operations: { deliveryRunId: handoff.runId, lifecycleSha256: lifecycle.sha256, runtimeId: recreated.container.id,
        ...(prior ? { reopen: prior.reopen } : {}) } }, browserRuntime, 300_000)
  }
  const feedback = browser.feedback[0]
  const [events, { items }, archive, native] = await Promise.all([
    readNativeEvents(entry, browser.sessionId),
    platform('agents/feedback/list', { agent_id: hostedBusiness.agentId, instance_id: delivery.hosted.instanceId, feedback_id: feedback.id }),
    platform('agents/feedback/selected-trace', { feedback_id: feedback.id }),
    readNativeRating(entry, browser.sessionId, feedback.messageId),
  ])
  await verifyLiveBinding()
  assert.ok(events && items.length === 1 && events.filter(event => event.type === 'user/message'
    && event.data?.source?.kind === 'user' && event.data.source.rpcId).length === 1, '运维反馈须保留一次真实请求和唯一平台回执')
  const finishedAt = new Date().toISOString()
  const business = { ...hostedBusiness, sessionId: browser.sessionId, requestId: browser.requestId, deliveredAt: Date.parse(finishedAt) }
  const { delivered: observed, events: scoped } = observeOperationsTrace(events, business, { feedbackReadback: true })
  const feedbackTrace = { entry: entry.href, runtimeId: recreated.container.id, sessionId: browser.sessionId, events: scoped }
  const feedbackScope = { ...handoff, hostedBusiness: business,
    delivery: { ...delivery, hosted: { ...delivery.hosted, runtimeId: recreated.container.id } } }
  assert.ok(operationsFeedbackInput(items[0], archive,
    { sourceDigest: recreated.feedback.sourceDigest, runtimeGeneration: recreated.feedback.runtimeGeneration },
    feedbackScope, observed, scoped, sha256(JSON.stringify(feedbackTrace, null, 2) + '\n')),
  '运维任务的归档反馈与重建后业务轨迹不一致')
  save('feedback-business-native-trace.json', feedbackTrace)
  save('feedback-record.json', items[0])
  save('feedback-native-readback.json', native)
  save('feedback-selected-trace.json', archive)
  const evidenceSha256 = Object.fromEntries(files.map(name => [name, sha256(readFileSync(checkpointEvidence(output, name)))]))
  save('result.json', { state: 'pass', sourceReportSha256: handoff.sha256, lifecycleSha256: lifecycle.sha256, deliveryRunId: handoff.runId,
    workspaceId, finishedAt, browserImage: browserRuntime.image, evidenceSha256, ...(prior ? { priorAttempt: prior.source } : {}),
    ...(recovered ? { existingReview: recovered.source } : {}) })
  return readOperationsFeedbackEvidence(output, handoff, lifecycle)
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { handoff: { type: 'string' }, lifecycle: { type: 'string' },
      output: { type: 'string' }, 'existing-probe': { type: 'string' }, 'existing-review': { type: 'string' } } })
    assert.ok(values.handoff && values.lifecycle && values.output, '运维反馈需要 --handoff、--lifecycle 和 --output')
    const handoff = readOperationsHandoff(root, values.handoff)
    const lifecycle = readHostedLifecycleEvidence(resolve(root, values.lifecycle), handoff)
    const { proof, reportPath, reportSha256 } = await runFeedback(handoff, lifecycle, resolve(root, values.output),
      values['existing-probe'] ? resolve(root, values['existing-probe']) : undefined,
      values['existing-review'] ? resolve(root, values['existing-review']) : undefined)
    console.log(JSON.stringify({ feedbackId: proof.feedbackId, requestId: proof.requestId, runtimeId: proof.runtimeId, reportPath, reportSha256 }))
  } catch (error) {
    console.error(publicOutput((error as Error).message).split('\n', 1)[0])
    process.exitCode = 1
  }
}
