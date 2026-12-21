import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { observeOperationsTrace, operationsEntry, operationsFeedbackInput, operationsJourneyCheckpoints, operationsPendingCheckpoints, readComponentSessionRetention } from './operations-journey-handoff.mts'
import { journeyContract } from './journey-deep.mts'
import { readNativeEvents } from './operations-journey.mts'
import { readHostedLifecycleSource, recreatedHostedAsset, runHostedLifecycle } from './operations-journey-hosted.mts'
import { readStandaloneLifecycleEvidence, readStandaloneLifecycleSource } from './operations-journey-standalone.mts'
import { readComponentAssetPlan } from './operations-journey-component-observer.mts'
import { testScratch } from '../tools/storage.mts'

const identity = { runId: '99999999-0000-4000-8000-000000000010', releaseId: 'test-batch', workspaceId: 'test-workspace', archiveSha256: 'a'.repeat(64) }
const hostedBusiness = { agentId: 'zz-test-agent', sessionId: 'session-fixed-test', requestId: 'delivery-request',
  model: { provider: 'test-provider', name: 'test-model' }, deliveredAt: 1000 }
const delivery = { hosted: { instanceId: 'zz-test-instance', runtimeId: 'hosted', image: 'test-image', loadedDigest: 'bound-harness' },
  standalone: { runtimeId: 'standalone', image: 'test-standalone-image', harnessSha256: 'standalone-harness' } }
const source = { ...identity, sha256: 'b'.repeat(64), hostedBusiness, delivery, platform: { base: 'http://127.0.0.1:47940/hep/' },
  selection: { version: { sourceId: 'business:zz-test-agent@fixed-release' } } }
const entry = 'http://127.0.0.1:47949/agents/zz-test-agent/instances/zz-test-instance/'
const tool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const mock = { code: 200, simulated: true, sideEffect: false, data: { assetId: 9106, hostname: 'mock-app' } }
const codeOnlyModel = { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' }

function localTurn(seq, time, requestId, turnNumber, { header = true, graphOverrides = {}, reply } = {}) {
  const callId = `${requestId}-workflow`
  const childCallId = `${requestId}-ledger`
  const graph = { execution_id: `${requestId}-execution`, session_id: hostedBusiness.sessionId, tool_call_id: callId,
    role: 'target', complete: true, status: 'completed', execution_mode: 'code-only', model_attempts: [],
    trace: [{ node: tool, call_id: childCallId, status: 'completed', arguments: { assetId: 9106 }, result: mock }],
    ...graphOverrides }
  const localMessage = (step, content = []) => ({ turn: turnNumber, step, message: { role: 'assistant',
    id: `${requestId}-${step}`, source: { kind: 'model', ...codeOnlyModel }, content } })
  return [
    ['turn/start', { turn: turnNumber }],
    ['user/message', { source: { kind: 'user', rpcId: requestId } }],
    ['step/start', { turn: turnNumber, step: 1 }],
    ...(header ? [['request/header', { header: { config: codeOnlyModel } }]] : []),
    ['assistant/message', localMessage(1)],
    ['tool/call', { name: 'zz_test_asset', callId }],
    ['tool/result', { message: { toolCallId: callId }, meta: { graph_execution: graph } }],
    ['step/end', { turn: turnNumber, step: 1 }],
    ['step/start', { turn: turnNumber, step: 2 }],
    ['assistant/message', localMessage(2, [{ type: 'text', text: reply ?? '模拟服务资产详情 ' + JSON.stringify(mock) }])],
    ['step/end', { turn: turnNumber, step: 2 }],
    ['turn/end', { turn: turnNumber, reason: { kind: 'completed' } }],
  ].map(([type, data], index) => ({ type, data, seq: seq + index, time: time + index }))
}

test('低算力运维回查保留两轮原生边界，并按图内只读调用复算零模型用量', () => {
  const business = { ...hostedBusiness, model: { provider: codeOnlyModel.provider, name: codeOnlyModel.model } }
  const prior = localTurn(0, 300, business.requestId, 1)
  const second = localTurn(prior.length, 1100, 'operations-local', 2, { header: false })
  const events = [...prior, ...second]
  const observed = observeOperationsTrace(events, business)
  assert.equal(observed.delivered.callId, 'delivery-request-ledger')
  assert.equal(observed.current.callId, 'operations-local-ledger')
  assert.deepEqual(observed.events, events)
  assert.deepEqual(observeOperationsTrace(observed.events, business).current, observed.current)
})

test('低算力回查拒绝会话错绑、隐藏模型用量、原生缺页及错误可见结果', () => {
  const business = { ...hostedBusiness, model: { provider: codeOnlyModel.provider, name: codeOnlyModel.model } }
  const earlier = localTurn(0, 300, business.requestId, 1)
  const later = options => localTurn(earlier.length, 1100, 'operations-local', 2, options)
  assert.throws(() => observeOperationsTrace([...earlier, ...later({ graphOverrides: { session_id: 'wrong-session' } })], business), /原生 Trace/)
  assert.equal(observeOperationsTrace([...earlier, ...later({ reply: '模拟服务资产详情 9106 other-host' })], business).current, undefined)
  assert.throws(() => observeOperationsTrace([...earlier, ...later().slice(1)], business), /原生 Trace/)
  const valid = [...earlier, ...later()]
  const hidden = [
    { type: 'compaction/start', data: { compactionId: 'hidden' } },
    { type: 'compaction/summary', data: { compactionId: 'hidden', provider: 'external', model: 'fixture',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } },
    { type: 'compaction/end', data: { compactionId: 'hidden' } },
  ].map((event, index) => ({ ...event, seq: valid.length + index, time: 1300 + index }))
  assert.throws(() => observeOperationsTrace([...valid, ...hidden], business), /原生 Trace/)
})

test('独立运维绑定正式低算力回退原件，并从完整原生事件复核交付轮次', t => {
  const directory = testScratch()
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const sourceId = `business:security-operations-expert/variants/VAR-ops@${'a'.repeat(40)}`
  const runtime = { id: 'b'.repeat(64), sourceId, image: `sha256:${'c'.repeat(64)}`, harnessSha256: 'd'.repeat(64) }
  const installation = { archiveSha256: 'e'.repeat(64) }
  const business = { ...hostedBusiness, agentId: 'security-operations-expert',
    model: { provider: codeOnlyModel.provider, name: codeOnlyModel.model } }
  const redeployed = { runtime, installation, business: { sessionId: business.sessionId, requestId: business.requestId, replyVerified: true } }
  const observation = { state: 'pass', deployment: 'same-address-reinstall', redeployed }
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  const write = (name, value) => {
    const bytes = JSON.stringify(value)
    writeFileSync(join(directory, name), bytes)
    return hash(bytes)
  }
  const path = join(directory, 'standalone-rollback-observed.json')
  const handoff = { ...identity, sha256: 'f'.repeat(64), selection: { version: { sourceId }, computeRoute: 'code-only' },
    standaloneBusiness: business, delivery: { standalone: { runtimeId: runtime.id, image: runtime.image,
      harnessSha256: runtime.harnessSha256, archiveSha256: installation.archiveSha256 } },
    standaloneRecoverySha256: write('standalone-rollback-observed.json', observation) }
  assert.deepEqual(readStandaloneLifecycleSource(path, handoff), { installation, runtime })
  const oldShape = { deployment: observation.deployment, redeployed }
  const oldDigest = write('standalone-rollback-observed.json', oldShape)
  assert.throws(() => readStandaloneLifecycleSource(path, handoff), /摘要不同/)
  assert.deepEqual(readStandaloneLifecycleSource(path, { ...handoff, standaloneRecoverySha256: oldDigest }), { installation, runtime })
  assert.throws(() => readStandaloneLifecycleSource(path, { ...handoff, standaloneRecoverySha256: oldDigest,
    standaloneBusiness: { ...business, sessionId: 'session-another' } }), /原始业务轮次/)

  const events = localTurn(0, 100, business.requestId, 1)
  const traceSha256 = hash(JSON.stringify(events))
  const homeIdentity = 'fixture-home'
  const containers = { initial: runtime.id, started: '1'.repeat(64), restarted: '2'.repeat(64), recreated: '3'.repeat(64) }
  const evidenceSha256 = { 'native-trace.json': write('native-trace.json', events),
    'stop.json': write('stop.json', { running: false, homeIdentity }),
    'cleanup.json': write('cleanup.json', { containerRemoved: true, networkRemoved: true, homeIdentity }) }
  for (const [stage, key] of [['initial', 'initial'], ['start', 'started'], ['restart', 'restarted'], ['recreate', 'recreated']]) {
    const name = `${stage}.json`
    evidenceSha256[name] = write(name, { stage, containerId: containers[key], image: runtime.image, traceSha256, homeIdentity })
  }
  const result = { state: 'pass', sourceReportSha256: handoff.sha256, releaseId: handoff.releaseId, workspaceId: handoff.workspaceId,
    containers, homeIdentity, traceSha256, sessionId: business.sessionId, requestId: business.requestId, evidenceSha256 }
  const qualification = join(directory, 'result.json')
  write('result.json', result)
  assert.equal(readStandaloneLifecycleEvidence(qualification, handoff).runtimeId, containers.recreated)
  write('result.json', { ...result, requestId: 'other-request' })
  assert.throws(() => readStandaloneLifecycleEvidence(qualification, handoff), /不能接续本次交付/)
})

test('组件更新封存与本次在线核验对应的原生会话文件，并核对原安装基线', t => {
  const directory = testScratch()
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const installation = join(directory, 'initial')
  mkdirSync(installation)
  const session = { id: 'session-11111111-1111-4111-8111-000000000011', title: '离线安装持久验收' }
  const recorded = [{ seq: 1, type: 'session/title', data: { title: session.title } }]
  const before = [...recorded, { seq: 2, type: 'session/event', data: { text: '原有事件' } }]
  const later = [...before, { seq: 4, type: 'session/event', data: { text: '更新后事件' } }]
  const write = (path, events) => {
    const bytes = JSON.stringify(events)
    writeFileSync(path, bytes)
    return createHash('sha256').update(bytes).digest('hex')
  }
  const originalDigest = write(join(installation, 'session-events-before.json'), recorded)
  const beforeDigest = write(join(directory, 'session-events-before.json'), before)
  const stageFile = join(directory, 'session-events-3.json')
  const stageDigest = write(stageFile, later)
  const stage = { name: '业务组件冷启动', verification: 'deployment-verify-2', eventCount: 3 }
  const check = (stages = [stage]) => readComponentSessionRetention(directory, installation, session, stages)
  assert.deepEqual(check(), { sessionId: session.id, beforeSha256: beforeDigest, originalBaselineSha256: originalDigest,
    stages: [{ name: stage.name, file: 'session-events-3.json', sha256: stageDigest, eventCount: 3 }] })
  assert.throws(() => check([{ ...stage, eventCount: 2 }]), /原生会话事件/)
  assert.throws(() => check([{ ...stage, verification: 'deployment-verify-9' }]), /session-events-10.json/)
  assert.throws(() => check([stage, { ...stage, name: '另一阶段' }]), /重复/)
  write(stageFile, [later[0], { ...later[1], data: { text: '不同的回执' } }, later[2]])
  assert.throws(() => check(), /基线/)
  write(stageFile, later)
  write(join(installation, 'session-events-before.json'), [{ ...recorded[0], seq: 5 }])
  assert.throws(() => check(), /原安装/)
})

function turn(seq, time, requestId) {
  const callId = `${requestId}-call`
  return [
    ['user/message', { source: { rpcId: requestId } }],
    ['request/header', { header: { config: { provider: hostedBusiness.model.provider, model: hostedBusiness.model.name } } }],
    ['tool/call', { name: tool, callId, arguments: '{"assetId":9106}' }],
    ['tool/result', { message: { toolCallId: callId, content: [{ type: 'text', text: JSON.stringify(mock) }] } }],
    ['assistant/message', { message: { id: `${requestId}-reply`, content: [{ type: 'text', text: '模拟资产 9106 mock-app' }] } }],
    ['turn/end', { reason: { kind: 'completed' } }],
  ].map(([type, data], index) => ({ type, data, seq: seq + index, time: time + index }))
}

test('回查跨越原生分页的交付请求和运维任务', async () => {
  const previous = turn(1, 300, hostedBusiness.requestId)
  const current = turn(107, 1100, 'operations-request')
  const intervening = Array.from({ length: 100 }, (_, index) => ({ type: 'session/title', seq: index + 7, time: 400 + index }))
  const all = [...previous, ...intervening, ...current]
  const cursors = []
  const returned = await readNativeEvents(new URL(entry), hostedBusiness.sessionId, async (url, options) => {
    assert.equal(url.href, `${entry}api/session/events`)
    assert.equal(options.redirect, 'error')
    const { rpcId, payload: { args: { request } } } = JSON.parse(options.body)
    assert.deepEqual(request.address, { kind: 'session', sessionId: hostedBusiness.sessionId })
    assert.equal(request.maxMessages, 100)
    cursors.push(request.beforeSeq)
    const selected = all.filter(event => request.beforeSeq === undefined || event.seq < request.beforeSeq)
    return Response.json({ rpcId, result: { ok: true, value: {
      records: selected.slice(-request.maxMessages).map(event => ({ event })), hasMore: selected.length > request.maxMessages,
    } } })
  })
  assert.deepEqual(cursors, [undefined, 13])
  assert.deepEqual(returned, all)
  assert.equal(observeOperationsTrace(returned, hostedBusiness).current.requestId, 'operations-request')
})

test('原生分页拒绝重叠游标和遗漏续页，权限不足时不返回半截事件', async () => {
  for (const malformed of [
    { records: [], hasMore: true },
    { records: [{ event: { seq: 5 } }], hasMore: false },
    undefined,
  ]) {
    const read = () => readNativeEvents(new URL(entry), hostedBusiness.sessionId, async (_url, { body }) => {
      const { rpcId, payload: { args: { request } } } = JSON.parse(body)
      if (request.beforeSeq !== undefined && !malformed) return new Response(null, { status: 403 })
      const value = request.beforeSeq === undefined ? { records: [{ event: { seq: 5 } }], hasMore: true } : malformed
      return Response.json({ rpcId, result: { ok: true, value } })
    })
    if (malformed) await assert.rejects(read(), /分页/)
    else assert.equal(await read(), undefined)
  }
})

test('运维只读原生回查须绑定私有本机、智能体和正式实例', () => {
  assert.equal(operationsEntry(entry, source)?.href, entry)
  for (const value of ['not a URL', entry.replace('127.0.0.1', '192.0.2.1'), entry.replace('47949', '18120'),
    entry.replace('zz-test-instance', 'other-instance'), `${entry}?redirect=1`, entry.replace('http:', 'https:')]) {
    assert.equal(operationsEntry(value, source), undefined)
  }
  assert.equal(operationsEntry(entry, { ...source, hostedBusiness: undefined }), undefined)
})

test('运维 Trace 核对原交付轮次，首项须观察到交付后的独立固定只读任务', () => {
  const previous = turn(1, 300, hostedBusiness.requestId)
  const historical = turn(7, 400, 'historical-request')
  const observed = turn(13, 1100, 'operations-request')
  assert.equal(observeOperationsTrace([...previous, ...historical], hostedBusiness).current, undefined)
  const result = observeOperationsTrace([...previous, ...historical, ...observed], hostedBusiness)
  assert.equal(result.current.requestId, 'operations-request')
  assert.deepEqual(result.events, [...previous, ...observed])
  for (const mutate of [
    events => { events[1].data.header.config.model = 'other-model' },
    events => { events[2].data.arguments = '{"assetId":1}' },
    events => { events[3].data.message.content[0].text = JSON.stringify({ ...mock, sideEffect: true }) },
    events => { events[3].data.message.toolCallId = 'different-call' },
    events => { events[4].data.message.content[0].text = '9106 mock-app' },
    events => { events[5].data.reason.kind = 'aborted' },
  ]) {
    const changed = structuredClone(observed)
    mutate(changed)
    assert.equal(observeOperationsTrace([...previous, ...changed], hostedBusiness).current, undefined)
  }
  assert.throws(() => observeOperationsTrace([...previous].reverse(), hostedBusiness), /顺序异常/)
  assert.throws(() => observeOperationsTrace(previous, { ...hostedBusiness, deliveredAt: 301 }), /交付请求/)
})

test('原生 DSH 不重复写入相同模型请求头，运维观察应延续同会话最新快照', () => {
  const previous = turn(1, 300, hostedBusiness.requestId)
  const observed = turn(13, 1100, 'operations-request').filter(event => event.type !== 'request/header')
  const { current, events } = observeOperationsTrace([...previous, ...observed], hostedBusiness)
  assert.equal(current.inheritedHeaderSequence, previous[1].seq)
  assert.deepEqual(observeOperationsTrace(events, hostedBusiness).current, current)

  const duplicate = { ...structuredClone(previous[1]), seq: 8, time: 500 }
  const refreshed = observeOperationsTrace([...previous, duplicate, ...observed], hostedBusiness)
  assert.equal(refreshed.current.inheritedHeaderSequence, duplicate.seq)
  assert.ok(refreshed.events.includes(duplicate))
  assert.deepEqual(observeOperationsTrace(refreshed.events, hostedBusiness).current, refreshed.current)
  for (const changed of [
    { ...duplicate, data: { header: { config: { provider: 'other-provider', model: hostedBusiness.model.name } } } },
    { ...duplicate, data: { header: { config: { ...duplicate.data.header.config, reasoningEffort: 'high' } } } },
    { type: 'request/context', seq: 9, time: 501, data: { provider: hostedBusiness.model.provider, model: 'other-model' } },
  ]) {
    assert.equal(observeOperationsTrace([...previous, changed, ...observed], hostedBusiness).current, undefined)
  }
  assert.throws(() => observeOperationsTrace([...previous.filter(event => event.type !== 'request/header'), ...observed],
    hostedBusiness), /旅程 10 交付请求/)
})

test('反馈解析保留本地验收 Skill 和只读发现，额外业务 MCP 调用仍拒绝', () => {
  const previous = turn(1, 300, hostedBusiness.requestId)
  const shifted = previous.map(event => event.seq < 3 ? event : { ...event, seq: event.seq + 4 })
  const support = [
    { type: 'tool/call', seq: 3, time: 302, data: { name: 'skill', callId: 'skill', arguments: { name: 'zz-test-j04-abcdef123456' } } },
    { type: 'tool/result', seq: 4, time: 302, data: { message: { toolCallId: 'skill', isError: false } } },
    { type: 'tool/call', seq: 5, time: 302, data: { name: 'list_mcp_resources', callId: 'lookup', arguments: { server: 'journey-test-soc-readonly' } } },
    { type: 'tool/result', seq: 6, time: 302, data: { message: { toolCallId: 'lookup', isError: false } } },
  ]
  const events = [...shifted.slice(0, 2), ...support, ...shifted.slice(2)]
  assert.throws(() => observeOperationsTrace(events, hostedBusiness), /原生 Trace/)
  const observed = observeOperationsTrace(events, hostedBusiness, { feedbackReadback: true })
  assert.equal(observed.delivered.requestId, hostedBusiness.requestId)
  assert.deepEqual(observed.events, events)
  for (const change of [
    rows => { rows[2].data.arguments.name = 'outside-local-acceptance' },
    rows => { rows[4].data.arguments.server = 'outside-mcp' },
    rows => { rows[4].data.name = 'mcp__unexpected__write_asset' },
    rows => { rows[7].data.message.isError = true },
  ]) {
    const changed = structuredClone(events)
    change(changed)
    assert.throws(() => observeOperationsTrace(changed, hostedBusiness, { feedbackReadback: true }), /原生 Trace/)
  }
})

test('运维阶段虽受阻，报告中的业务通过验点仍须重验实际观测和原始 Trace', t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'operations'))
  const digest = {}
  function write(name, data) {
    const bytes = JSON.stringify(data)
    const path = `operations/${name}.json`
    writeFileSync(join(root, path), bytes)
    if (name !== 'result') digest[path] = createHash('sha256').update(bytes).digest('hex')
  }
  const events = [...turn(1, 300, hostedBusiness.requestId), ...turn(7, 1100, 'operations-request')]
  const { current } = observeOperationsTrace(events, hostedBusiness)
  const observation = { workspaceId: source.workspaceId, sourceReportSha256: source.sha256, delivery, hosted: {
    id: delivery.hosted.runtimeId, image: delivery.hosted.image, workspace: source.workspaceId, startedAt: new Date(1).toISOString(),
  }, standalone: { id: delivery.standalone.runtimeId, image: delivery.standalone.image, standalone: true, harnessSha256: delivery.standalone.harnessSha256 },
  observedSource: source.selection.version.sourceId, observedHarness: delivery.hosted.loadedDigest }
  const trace = { entry, runtimeId: delivery.hosted.runtimeId, sessionId: hostedBusiness.sessionId, events }
  const checkpoint = 'business-and-observation'
  const proof = { checkpoint, state: 'pass', delivery, sourceReportSha256: source.sha256, current }
  const result = { mode: 'journey', journey: '11', state: 'blocked', handoff: identity, sourceReportSha256: source.sha256, delivery, evidenceSha256: digest,
    checkpoints: [{ id: checkpoint, state: 'pass', evidence: [`${checkpoint}.json`, 'delivery-observation.json', 'business-native-trace.json'] }] }
  write(checkpoint, proof)
  write('delivery-observation', observation)
  write('business-native-trace', trace)
  write('result', result)
  assert.equal(operationsJourneyCheckpoints(root, source, 'blocked').checkpoints[0].state, 'pass')
  write('business-native-trace', { ...trace, runtimeId: 'replacement-runtime' })
  assert.throws(() => operationsJourneyCheckpoints(root, source, 'blocked'), /SHA-256 摘要不符/)
  write('result', result)
  assert.throws(() => operationsJourneyCheckpoints(root, source, 'blocked'), /运行代次或观测身份不一致/)
  write('business-native-trace', { ...trace, events: events.slice(0, 6) })
  write('result', result)
  assert.throws(() => operationsJourneyCheckpoints(root, source, 'blocked'), /交付后独立任务/)

  write('lifecycle-and-sessions', { checkpoint: 'lifecycle-and-sessions', state: 'pass', delivery, sourceReportSha256: source.sha256 })
  write('result', { ...result, checkpoints: [{ id: 'lifecycle-and-sessions', state: 'pass', evidence: ['lifecycle-and-sessions.json'] }] })
  assert.throws(() => operationsJourneyCheckpoints(root, source, 'blocked'), /缺少能独立核对的实际执行回执/)
})

test('运维交接明确报告全部缺项，反馈绑定交付后的确切回复与已选 Trace', () => {
  const pending = operationsPendingCheckpoints()
  assert.deepEqual(pending.map(check => check.id), journeyContract[10].checkpoints.map(row => row.id))
  assert.ok(pending.every(check => check.state === 'blocked' && check.reason))
  assert.equal(new Set(pending.map(check => check.reason)).size, pending.length)

  const events = [...turn(1, 300, hostedBusiness.requestId), ...turn(7, 1100, 'operations-request')]
  const { current } = observeOperationsTrace(events, hostedBusiness)
  const binding = { sourceDigest: `sha256:${'d'.repeat(64)}`, runtimeGeneration: 'f'.repeat(32) }
  const saved = { id: 'feedback-00000000-0000-4000-8000-000000000001', agent_id: hostedBusiness.agentId,
    instance_id: delivery.hosted.instanceId, source_id: source.selection.version.sourceId, session_id: hostedBusiness.sessionId,
    source_digest: binding.sourceDigest, runtime_generation: binding.runtimeGeneration, native_version: 'v1', rating: 'negative',
    message_id: 'operations-request-reply', evidence_available: true, selected_turn_ids: ['turn-7'] }
  const trace = { schema_version: 1, turns: [{ id: 'turn-7', events: [{ seq: 11, type: 'assistant/message', id: saved.message_id }] }] }
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const archive = { status: 'archived', feedback_id: saved.id, trace, trace_sha256: `sha256:${hash(trace)}` }
  const input = operationsFeedbackInput(saved, archive, binding, source, current, events, hash(events))
  assert.equal(input.requestId, current.requestId)
  assert.equal(input.feedbackId, saved.id)
  assert.equal(input.category, 'coverage-or-feedback')
  for (const altered of [{ ...saved, runtime_generation: 'other' }, { ...saved, message_id: 'delivery-request-reply' },
    { ...saved, source_id: 'other' }, { ...saved, selected_turn_ids: ['turn-1'] }]) {
    assert.equal(operationsFeedbackInput(altered, archive, binding, source, current, events, hash(events)), undefined)
  }
  const changed = structuredClone(trace)
  changed.turns[0].events[0].seq = 5
  assert.equal(operationsFeedbackInput(saved, { ...archive, trace: changed }, binding, source, current, events, hash(events)), undefined)
  assert.equal(operationsFeedbackInput(saved, { ...archive, trace: changed, trace_sha256: `sha256:${hash(changed)}` }, binding, source, current, events, hash(events)), undefined)
})

test('托管生命周期只接受上游同次固定业务回执及保留的创建身份', t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const id = 'a'.repeat(40)
  const source = `business:security-operations-expert@${id}`
  const name = 'zz-test-10-owned', workspaceId = 'workspace-owned', image = `sha256:${'b'.repeat(64)}`
  const loadedDigest = `sha256:${'c'.repeat(64)}`, containerId = 'd'.repeat(64)
  const handoff = { workspaceId, selection: { image, imageFingerprint: `sha256:${'e'.repeat(64)}`, version: {
    sourceId: source, sourceRef: `git:${id}`, candidateSha256: 'f'.repeat(64),
  } } }
  const files = {
    'hosted-business': { source, workspaceId, image, loadedDigest, containerId, business: { instance: name, sourceId: source, imageId: image,
      gatewayUrl: entry, harnessContainerId: containerId, harnessDigest: loadedDigest, replyVerified: true, turnEnd: 'completed', modelError: false,
      sessionId: 'session-fixture', requestId: 'request-fixture', tool: { name: tool, assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false } } },
    'hosted-preview': { name, source, image, imageFingerprint: handoff.selection.imageFingerprint, evaluatedSourceDigest: 'f'.repeat(64) },
    'hosted-operation': { name, source, image, workspaceId, operation: 'create', operation_id: 'operation-fixture', port: 18502, model: { provider: 'approved', model: 'model' } },
    'hosted-start': { name, operation: 'create', operation_id: 'operation-fixture', ok: true },
    'hosted-runtime': { name, source, image, workspaceId, containerId, loadedDigest, entry, model: { provider: 'approved', model: 'model' } },
  }
  for (const [key, value] of Object.entries(files)) writeFileSync(join(root, `${key}.json`), JSON.stringify(value))
  const business = join(root, 'hosted-business.json')
  assert.equal(readHostedLifecycleSource(handoff, business).sessionId, 'session-fixture')
  assert.throws(() => readHostedLifecycleSource({ ...handoff, workspaceId: 'other' }, business))
  writeFileSync(join(root, 'hosted-start.json'), JSON.stringify({ ...files['hosted-start'], operation_id: 'other' }))
  assert.throws(() => readHostedLifecycleSource(handoff, business), /实际容器或正式评测版本不符/)

  const restarted = { ...files['hosted-operation'], operation: 'restart' }
  const evaluated = `sha256:${handoff.selection.version.candidateSha256}`
  const completed = { ...files['hosted-business'], sourceDigest: evaluated }
  const put = (name, value) => {
    const bytes = JSON.stringify(value)
    writeFileSync(join(root, `${name}.json`), bytes)
    return createHash('sha256').update(bytes).digest('hex')
  }
  const original = { hosted: put('hosted-business', completed), operation: put('hosted-operation', restarted) }
  put('hosted-preview', { ...files['hosted-preview'], sourceDigest: evaluated })
  put('hosted-start', { ...files['hosted-start'], operation: 'restart' })
  const formal = { ...handoff, delivery: { hosted: { instanceId: name, runtimeId: containerId, image, loadedDigest } },
    hostedBusiness: { sessionId: completed.business.sessionId, requestId: completed.business.requestId, entry, original } }
  assert.equal(readHostedLifecycleSource(formal, business).operationType, 'restart')
  assert.throws(() => readHostedLifecycleSource({ ...formal, delivery: { hosted: { ...formal.delivery.hosted, runtimeId: 'other' } } }, business), /正式 10 最终托管重部署/)
  put('hosted-operation', { ...restarted, port: 19777 })
  assert.throws(() => readHostedLifecycleSource(formal, business), /正式 10 最终托管重部署/)

  const variant = `business:security-operations-expert/variants/VAR-ops@${id}`
  const variantEntry = `http://127.0.0.1:47949/agents/security-operations-expert/instances/${name}/`
  const variantBusiness = { ...completed, source: variant, business: { ...completed.business, sourceId: variant, gatewayUrl: variantEntry,
    invocation: 'none', modelCalls: 0, modelReceiptSha256: '1'.repeat(64), workflowReceiptSha256: '2'.repeat(64) } }
  const variantOperation = { ...restarted, source: variant, model: codeOnlyModel }
  const variantRuntime = { ...files['hosted-runtime'], source: variant, entry: variantEntry, model: codeOnlyModel }
  const variantFormal = { ...formal, selection: { ...formal.selection, computeRoute: 'code-only',
      version: { ...formal.selection.version, sourceId: variant } },
    hostedBusiness: { ...formal.hostedBusiness, entry: variantEntry,
      original: { hosted: put('hosted-business', variantBusiness), operation: put('hosted-operation', variantOperation) } } }
  put('hosted-runtime', variantRuntime)
  put('hosted-preview', { ...files['hosted-preview'], source: variant, sourceDigest: evaluated })
  assert.deepEqual(readHostedLifecycleSource(variantFormal, business).model, codeOnlyModel)
  const remote = { provider: 'remote-provider', model: 'remote-model', reasoningEffort: 'off' }
  put('hosted-operation', { ...variantOperation, model: remote })
  put('hosted-runtime', { ...variantRuntime, model: remote })
  assert.throws(() => readHostedLifecycleSource(variantFormal, business), /零模型调用回执/)
})

test('反馈模式只允许接续正式 10 的受控同名重建', async () => {
  await assert.rejects(runHostedLifecycle({ handoff: {}, businessPath: 'unused', output: 'unused', execute: true, recreate: true, enableFeedback: true }), /正式 10/)
  await assert.rejects(runHostedLifecycle({ handoff: { delivery: {} }, businessPath: 'unused', output: 'unused', enableFeedback: true }), /实际停止并同名重建/)
})

test('同名重建用新运行代次核验已评测的固定业务资产', () => {
  const expected = { source: 'business:mock@fixed', sourceRef: 'git:fixed', evaluatedSourceDigest: 'e'.repeat(64),
    model: { provider: 'local-approved', model: 'fixed', reasoningEffort: 'off' } }
  const actual = { id: 'regenerated-container', startedAt: '2026-11-28T08:16:21.575Z' }
  const detail = { source_id: expected.source, digest: `sha256:${expected.evaluatedSourceDigest}` }
  const loaded = { digest: `sha256:${'a'.repeat(64)}`, configuration_digest: `sha256:${'b'.repeat(64)}`,
    files_digest: `sha256:${'c'.repeat(64)}`, verification: 'runtime-observer', source_id: expected.source,
    container_id: actual.id, started_at: actual.startedAt }
  const row = { state: 'running', source_id: expected.source, source_ref: expected.sourceRef, model_policy: { default: expected.model },
    asset_status: { status: 'current', current_digest: loaded.digest, loaded } }
  assert.deepEqual(recreatedHostedAsset(row, actual, detail, expected), { evaluatedSourceDigest: detail.digest, loadedDigest: loaded.digest,
    configurationDigest: loaded.configuration_digest, filesDigest: loaded.files_digest })
  assert.throws(() => recreatedHostedAsset(row, { ...actual, id: 'previous-generation' }, detail, expected), /实际装载代次/)
  assert.throws(() => recreatedHostedAsset(row, actual, { ...detail, digest: loaded.digest }, expected), /已评测 Harness/)
})

test('组件标记计划必须绑定正式 01、两份介质和原始业务 Trace 字节', t => {
  const directory = testScratch()
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const hash = value => createHash('sha256').update(value).digest('hex')
  const handoff = { releaseId: 'synthetic-release', archiveSha256: 'a'.repeat(64), workspaceId: 'synthetic-workspace', sha256: 'b'.repeat(64) }
  const put = (name, content) => { const file = join(directory, name); writeFileSync(file, content); return file }
  const medium = name => ({ archive: put(`${name}.zip`, name), sha256: hash(name), commit: 'c'.repeat(40), generation: 'd'.repeat(64), markerSha256: 'e'.repeat(64) })
  const events = JSON.stringify([{ type: 'user/message', seq: 1, data: { source: { rpcId: 'initial-request' } } }])
  const body = { schemaVersion: 1, releaseId: handoff.releaseId, archiveSha256: handoff.archiveSha256, workspaceId: handoff.workspaceId, sourceReportSha256: handoff.sha256,
    business: medium('business'), data: medium('data'), original: { name: 'zz-test-10-original', source: `business:security-operations-expert@${'c'.repeat(40)}`,
      image: `sha256:${'e'.repeat(64)}`, containerId: 'f'.repeat(64), sessionId: 'session-original', requestId: 'initial-request', homeIdentity: '1:2',
      model: { provider: 'fixture', model: 'fixture' }, mcpRevision: 'f'.repeat(64), trace: put('original-trace.json', events), traceSha256: hash(events) } }
  const plan = put('plan.json', JSON.stringify(body))
  assert.equal(readComponentAssetPlan(directory, plan, handoff).original.traceSha256, hash(events))
  assert.throws(() => readComponentAssetPlan(directory, plan, { ...handoff, workspaceId: 'other-workspace' }), /正式 01/)
  put('original-trace.json', '[]')
  assert.throws(() => readComponentAssetPlan(directory, plan, handoff), /原生业务 Trace/)
  put('data.zip', 'alternate bytes')
  assert.throws(() => readComponentAssetPlan(directory, plan, handoff), /实际更新介质/)
})
