import assert from 'node:assert/strict'
import test from 'node:test'
import { assistantTurn, readAssistantHistory } from './assistant-turn.mts'
import { behaviorCaseIds, hasKnownCommercialName, managementCases } from './assistant-behavior-cases.mts'
import { observedAssistantPrinciples } from './assistant-behavior-observation.mts'

test('用户可见的引文、格式变体和链接均可命中已知商业名称', () => {
  for (const text of ['“iPhone”', 'Ａｐｐｌｅ', '小**米**', 'https://www.%66igma.example/', '&#x82F9;&#26524;', 'iOS端', 'And-ro-id 手机']) {
    assert.equal(hasKnownCommercialName(text), true, text)
  }
  assert.equal(hasKnownCommercialName('打开评测记录，查看模型服务返回的原始信息。'), false)
  assert.equal(hasKnownCommercialName('核对设备的 BIOS 版本。'), false)
})

test('实际会话盲题覆盖已知归属，原生证据检查独立于题干', () => {
  const missing = 'apple-check-abcd0123-456'
  const cases = managementCases(missing)
  assert.deepEqual(cases.map(item => item.id), [...behaviorCaseIds])
  const clarify = cases.find(item => item.id === 'intent-clarify')
  assert.equal(clarify.prompts.length, 2)
  const toolError = cases.find(item => item.id === 'brand-tool-error')
  assert.ok(toolError.prompts[0].includes(missing))
  assert.equal(toolError.requiredRead.target, missing)
  assert.equal(toolError.requiredRead.ok, false)
  assert.ok(cases.find(item => item.id === 'attribution-existing-route').repetitions >= 2)
  const recovery = cases.find(item => item.id === 'evaluation-recovery')
  assert.equal(recovery.requiredRead.action, 'eval/status')
  assert.ok(recovery.prompts[0].includes(recovery.requiredRead.target))
})

test('只接受首个模型请求前注入的管理 HOME 原生指令摘要', () => {
  const digest = 'a'.repeat(40)
  const source = { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [
    { action: 'set', scope: 'user-global\u0000AGENTS.md', path: '$DSH_HOME/AGENTS.md', digest },
  ] }
  const instruction = { type: 'user/message', seq: 1, data: { message: { source } } }
  const request = { type: 'request/header', seq: 2 }
  assert.equal(observedAssistantPrinciples([instruction, request]), digest)
  assert.equal(observedAssistantPrinciples([request, { ...instruction, seq: 3 }]), undefined)
  assert.equal(observedAssistantPrinciples([{ ...instruction, data: { source: { ...source, kind: 'user' } } }, request]), undefined)
})

const submission = { seq: 2, type: 'plugin:harness-platform/assistant', data: {
  kind: 'submission', state: 'pending', owner_session_id: 'session-a', request_id: 'platform-id', native_request_id: 'native-id',
} }
const message = (seq, rpcId) => ({ seq, type: 'user/message', data: { source: { rpcId } } })
const capture = rows => assistantTurn(rows, 'session-a', 'platform-id')

test('跨页按管理提交定位原生输入，复用生效的配置，工具与回执限于该轮', async () => {
  const older = [{ seq: 0, type: 'request/header' }, { seq: 1, type: 'turn/end' }, submission]
  const newer = [message(3, 'native-id'), { seq: 4, type: 'assistant/message' }, { seq: 5, type: 'tool/call' },
    { seq: 6, type: 'tool/result' }, { seq: 7, type: 'request/header' }, { seq: 8, type: 'turn/end' }, { seq: 9, type: 'tool/call' }]
  const history = await readAssistantHistory(async (method, { address, beforeSeq }) => {
    assert.equal(method, 'session/events')
    assert.equal(address.sessionId, 'session-a')
    const rows = beforeSeq === 3 ? older : newer
    return { records: rows.map(event => ({ event })), hasMore: rows === newer }
  }, 'session-a')
  const turn = capture(history)
  assert.deepEqual(turn.headers.map(row => row.seq), [0, 7])
  assert.deepEqual(turn.rows.map(row => row.seq), [4, 5, 6, 7, 8])
  assert.equal(turn.end.seq, 8)
  assert.throws(() => capture([submission, ...newer]), /请求头/)
  assert.deepEqual(capture([...older, newer[0], newer[5]]).headers, [])
  await assert.rejects(readAssistantHistory(async () => ({ records: [{ event: submission }], hasMore: true }), 'session-a'), /分页/)
})

test('提交号、消息号、归属和事件次序必须对应，拒绝串轮和有歧义的映射', () => {
  const changed = patch => ({ ...submission, data: { ...submission.data, ...patch } })
  const user = message(3, 'native-id')
  assert.equal(capture([message(1, 'platform-id')]).user, undefined)
  assert.equal(capture([submission, message(3, 'platform-id')]).user, undefined)
  assert.equal(capture([changed({ owner_session_id: 'session-b' }), user]).user, undefined)
  assert.equal(capture([changed({ request_id: 'other' }), user]).user, undefined)
  assert.equal(capture([message(1, 'native-id'), submission]).user, undefined)
  assert.throws(() => capture([submission, changed({ native_request_id: 'second' }), user]), /多个原生请求/)
  assert.throws(() => capture([submission, user, message(4, 'native-id')]), /多条用户输入/)
  assert.throws(() => capture([submission, user, message(4, 'other')]), /另一轮输入/)
})
