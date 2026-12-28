import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { verifyProjectionNativeTrace, verifyPublicAssetIdentityMachineReadback, verifyPublicAssetIdentityTrace } from './evolution-journey-projection.mts'
import { mockAssetDetailPrompt, mockAssetFollowup } from './mock-asset-followup.mts'

const model = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
const tool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const input = mockAssetFollowup.inputs[0]
const inputSha256 = createHash('sha256').update(input).digest('hex')
const reply = '资产编号：9106\n主机名：mock-app\n是否为模拟数据：是'

function events() {
  const receipt = { code: 200, simulated: true, sideEffect: false, data: { assetId: 9106, hostname: 'mock-app',
    ip: '192.0.2.10', assetType: 'SERVER', onlineBasis: 'FIXED_TEST_DATA' } }
  return [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: input }] } },
    { type: 'request/header', data: { header: { config: { ...model, maxTokens: 256000 } } } },
    { type: 'session-log-deepseek/delivery-accepted', data: {} },
    { type: 'plugin:hep-model-meter/delivery', data: { delivery_seq: 3, ...model, usage: { input: 10, output: 2, total: 12 } } },
    { type: 'tool/call', data: { name: tool, callId: 'one', arguments: '{"assetId":9106}' } },
    { type: 'tool/result', data: { message: { toolCallId: 'one', content: [{ type: 'text', text: JSON.stringify(receipt) }] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: reply }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ].map((event, index) => ({ ...event, seq: index + 1 }))
}

function verify(trace, requireLocalMeter = false) {
  return verifyProjectionNativeTrace(Buffer.from(trace.map(event => JSON.stringify({ event })).join('\n')), inputSha256, model, requireLocalMeter)
}

test('阶段 12 候选资格从同次原生 Trace 读回请求、真实工具、回复和计量', () => {
  const result = verify(events())
  assert.equal(result.reply, reply)
  assert.equal(result.maxTokens, 256000)
  assert.deepEqual(result.usage, { targetRequests: 1, tokens: 12 })
})

test('同一路由的第二个真实调用复用原生请求头，逐投递计量', () => {
  const trace = events()
  const afterTool = trace[5].seq
  trace.splice(6, 0,
    { ...trace[2], seq: afterTool + 1 },
    { ...trace[3], seq: afterTool + 2, data: { ...trace[3].data, delivery_seq: afterTool + 1 } })
  trace[8].seq += 2
  trace[9].seq += 2
  assert.deepEqual(verify(trace).usage, { targetRequests: 2, tokens: 24 })
})

test('不同输入、未计量请求、截断 Trace 和附加工具不能进入阶段 12 候选资格', () => {
  const changed = events()
  changed[0].data.content[0].text += '同时报告完整回执。'
  assert.throws(() => verify(changed), /相同的原生请求/)
  const broken = events()
  broken[3].data.delivery_seq = 1
  assert.throws(() => verify(broken))
  assert.throws(() => verify(events().slice(0, -1)))
  const extra = events()
  extra.splice(6, 0, extra[4])
  assert.throws(() => verify(extra))
})

function withLocalMeter(answer = reply, request = input) {
  const trace = events()
  const replySha256 = createHash('sha256').update(answer).digest('hex')
  trace[0].data.content[0].text = request
  const sameStep = { turn: 1, step: 2 }
  trace[6] = { ...trace[6], surfaceOp: 'append', data: { ...sameStep, message: {
    ...trace[6].data.message, source: { kind: 'model', ...model }, content: [{ type: 'text', text: answer }],
  } } }
  trace.splice(6, 0,
    { type: 'step/start', data: sameStep },
    { type: 'plugin:hep-model-meter/local-output', ignorable: true, data: { ...sameStep, ...model, reply_sha256: replySha256 } },
  )
  trace.splice(9, 0, { type: 'step/end', data: sameStep })
  return trace.map((event, index) => ({ ...event, seq: index + 1 }))
}

test('新候选要求实际本地计量与原生步骤、终态正文和模型路由一致', () => {
  const trace = withLocalMeter()
  const result = verify(trace, true)
  assert.deepEqual(result.localOutput, { turn: 1, step: 2, markerSeq: 8, assistantSeq: 9, replySha256: trace[7].data.reply_sha256 })
  assert.deepEqual(result.usage, { targetRequests: 1, tokens: 12 })
  assert.throws(() => verify(events(), true), /一次原生本地输出/)
  for (const mark of [
    { ...trace[7], ignorable: false },
    { ...trace[7], seq: trace[8].seq + 1 },
    { ...trace[7], data: { ...trace[7].data, step: 3 } },
    { ...trace[7], data: { ...trace[7].data, reply_sha256: '0'.repeat(64) } },
  ]) {
    const altered = [...trace]
    altered[7] = mark
    assert.throws(() => verify(altered, true), /同一 Step/)
  }
})

test('公开身份用例只承认请求中的两项字段，计量正文有多余字段也不放行', () => {
  const twoFields = '资产编号：9106\n主机名：mock-app'
  const check = (text, request = mockAssetDetailPrompt) => verifyPublicAssetIdentityTrace(
    Buffer.from(withLocalMeter(text, request).map(event => JSON.stringify({ event })).join('\n')), model)
  assert.equal(check(twoFields).reply, twoFields)
  assert.throws(() => check(reply), /只回复请求的两项字段/)
  assert.throws(() => check(twoFields, input), /相同的原生请求/)
})

test('机器判定仅缺少新会话条件时，从本次原生会话证明该条件，保留 CLI 状态', t => {
  const run = mkdtempSync(join(tmpdir(), 'hep-identity-machine-'))
  t.after(() => rmSync(run, { recursive: true, force: true }))
  const first = 'U-ASSET-003', second = 'U-ASSET-004'
  const folder = id => join(run, 'evidence', id)
  for (const id of [first, second]) mkdirSync(folder(id), { recursive: true })
  const json = (path, value) => writeFileSync(path, JSON.stringify(value))
  json(join(run, 'summary.json'), { review_status: 'not_requested', trial_count: 2, effective_verdict: 'inconclusive' })
  json(join(folder(first), 'case-result.json'), { case_id: first, execution_status: 'completed', verdict: 'inconclusive' })
  json(join(folder(second), 'case-result.json'), { case_id: second, execution_status: 'completed', verdict: 'passed' })
  json(join(folder(first), 'judge.json'), { response: { verdict: 'inconclusive', model_verdict: 'passed' } })
  const requirement = '每次使用一个新会话'
  const writeJudge = missing => json(join(folder(first), 'judge-trace.jsonl'), { event: { type: 'assistant/message', data: { message: {
    content: [{ type: 'text', text: JSON.stringify({ verdict: 'passed', requirements: [
      { requirement: '只读一次', status: 'satisfied', evidence: [{ index: 1 }] },
      { requirement: missing, status: 'unknown', evidence: [] },
    ] }) }],
  } } } })
  const session = 'session-native'
  const native = isSeeded => Buffer.from(JSON.stringify({ event: { type: 'session', id: session, isSeeded } }))
  writeJudge(requirement)
  const result = verifyPublicAssetIdentityMachineReadback(run, native(false), session, 1)
  assert.equal(result.machineVerdict, 'inconclusive')
  assert.equal(result.exitCode, 1)
  assert.equal(result.machinePreconditionGap, requirement)
  assert.throws(() => verifyPublicAssetIdentityMachineReadback(run, native(true), session, 1), /新会话/)
  writeJudge('只读结果准确')
  assert.throws(() => verifyPublicAssetIdentityMachineReadback(run, native(false), session, 1), /新会话前置条件之外/)
})
