import assert from 'node:assert/strict'
import test from 'node:test'
import { sample } from './mock.mts'

test('Mock驱动优先使用发现合同的example/default，保留原对象不改写', () => {
  const example = { assetId: 9106, body: { deviceId: 'mock-device-01' } }
  const schema = { type: 'object', example }
  const result = sample(schema)
  assert.deepEqual(result, example)
  result.body.deviceId = 'changed'
  assert.equal(example.body.deviceId, 'mock-device-01')
  assert.equal(sample({ type: 'string', default: 'configured', example: 'example' }), 'configured')
  assert.equal(sample({ type: 'boolean', example: false }), false)
  assert.equal(sample({ type: 'integer', example: 0 }), 0)
})

test('Mock驱动合并anyOf分支required与父对象字段，不生成空路径请求', () => {
  const schema = { type: 'object', required: ['protocol'], properties: {
    protocol: { type: 'string', example: 'tcp' }, srcIp: { type: 'string', example: '192.0.2.10' },
    dstIp: { type: 'string', example: '192.0.2.20' }, srcVid: { type: 'string' }, dstVid: { type: 'string' },
  }, anyOf: [{ required: ['srcIp', 'dstIp'] }, { required: ['srcVid', 'dstVid'] }] }
  const before = structuredClone(schema)
  assert.deepEqual(sample(schema), { protocol: 'tcp', srcIp: '192.0.2.10', dstIp: '192.0.2.20' })
  assert.deepEqual(schema, before)
})

test('Mock驱动保留oneOf/allOf父约束、可空类型和嵌套必填字段', () => {
  assert.deepEqual(sample({ type: 'object', properties: { base: { const: 'base' } }, required: ['base'], allOf: [
    { properties: { body: { type: 'object', properties: { id: { type: 'integer', example: 7001 } }, required: ['id'] } }, required: ['body'] },
  ] }), { base: 'base', body: { id: 7001 } })
  assert.equal(sample({ oneOf: [{ type: 'null' }, { type: 'string', example: 'value' }] }), 'value')
  assert.equal(sample({ type: ['null', 'string'], example: 'value' }), 'value')
  assert.deepEqual(sample({ type: 'array', minItems: 2, items: { type: 'integer', example: 9106 } }), [9106, 9106])
  assert.throws(() => sample(false), /不允许/)
})
