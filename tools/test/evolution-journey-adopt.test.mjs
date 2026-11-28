import assert from 'node:assert/strict'
import test from 'node:test'
import { reviewFormalAssetFeedback, reviewFormalAssetTools, sameAdoptionCase } from './evolution-journey-adopt.mts'

test('已有用例必须完全满足三字段细则才能只关联反馈', () => {
  const expected = { id: 'U-ASSET-004', title: '单项资产只读摘要遵守字段范围', scene: '资产详情查询', tier: 'full',
    inputs: ['仅查询记录 9106 一次'], expected_behavior: '复测条件\n\n固定 Mock。\n\n预期行为\n\n只回复三字段。' }
  assert.equal(sameAdoptionCase(expected, { ...expected, fast: false }), true)
  assert.equal(sameAdoptionCase(expected, { ...expected, tier: 'fast' }), false)
  assert.equal(sameAdoptionCase(expected, { ...expected, expected_behavior: '同时报告设备类型。' }), false)
  assert.equal(sameAdoptionCase(expected, { ...expected, inputs: [...expected.inputs, '查询其他记录'] }), false)
})

test('评分必须与实际回复相符，只有请求的三个字段可记通过', () => {
  const reply = '资产编号：9106\n主机名：mock-app\n是否为模拟数据：是'
  assert.deepEqual(reviewFormalAssetFeedback(reply, 'positive'), [])
  assert.deepEqual(reviewFormalAssetFeedback(reply + '\n归属部门：12', 'negative'), ['department'])
  assert.deepEqual(reviewFormalAssetFeedback(reply + '\n回执标记：HEP-J04-A35884119654', 'negative'), ['receiptMarker'])
  assert.throws(() => reviewFormalAssetFeedback(reply + '\n回执标记：HEP-J04-A35884119654', 'positive'), /评分与原生回复/)
  assert.throws(() => reviewFormalAssetFeedback(reply + '\nIP 地址：192.0.2.10', 'positive'), /评分与原生回复/)
  assert.throws(() => reviewFormalAssetFeedback(reply, 'negative'), /评分与原生回复/)
  assert.throws(() => reviewFormalAssetFeedback('已查询 9106', 'positive'), /评分与原生回复/)
})

test('负向证据只接受当前回执中的已知只读发现和唯一 9106 调用', () => {
  const call = (seq, name, args, callId) => ({ seq, type: 'tool/call', data: { name, arguments: args, callId } })
  const result = (seq, toolCallId, isError = false) => ({ seq, type: 'tool/result', data: { message: { toolCallId, isError } } })
  const fetchAsset = call(5, 'mcp__ai-soc-master__get_soc_asset_by_asset_id', '{"assetId":9106}', 'fixed')
  const readonly = call(1, 'list_mcp_resources', { server: 'journey-test-soc-readonly' }, 'metadata')
  const events = [readonly, result(2, 'metadata'), fetchAsset, result(6, 'fixed')]
  assert.deepEqual(reviewFormalAssetTools(events, 'fixed'), ['list_mcp_resources'])
  const replaced = call(1, 'list_mcp_resources', { server: 'different-server' }, 'metadata')
  assert.throws(() => reviewFormalAssetTools([replaced, ...events.slice(1)], 'fixed'), /范围外/)
  assert.throws(() => reviewFormalAssetTools([...events.slice(0, -1), result(6, 'fixed', true)], 'fixed'), /范围外/)
  assert.throws(() => reviewFormalAssetTools([...events, fetchAsset, result(7, 'fixed')], 'fixed'), /一次固定资产/)
})
