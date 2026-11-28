import assert from 'node:assert/strict'
import test from 'node:test'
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
