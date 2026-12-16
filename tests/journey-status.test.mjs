import assert from 'node:assert/strict'
import test from 'node:test'
import { idleWatch, readStatus } from './journey-status.mts'
import { operate } from './journey-operations.mts'
import { temporaryDirectory } from '../harness-engineering-platform/platform/testkit/index.mts'
import { join } from 'node:path'

test('认证与参数错误只查询一次，临时错误最多额外重试三次', async () => {
  for (const status of [401, 403, 422, 503]) {
    let count = 0
    await assert.rejects(readStatus(async () => {
      count++
      throw Object.assign(Error('查询失败'), { httpStatus: status })
    }, undefined, 1), /查询失败/)
    assert.equal(count, status === 503 ? 4 : 1)
  }
})

test('相同状态不刷新无进展时钟，状态变化延长等待', () => {
  let time = 0
  const watch = idleWatch(10, () => time)
  assert.equal(watch(['queued']), 'changed')
  time = 8
  assert.equal(watch(['queued']), 'waiting')
  assert.equal(watch(['running']), 'changed')
  time = 15
  assert.equal(watch(['running']), 'waiting')
  time = 18
  assert.equal(watch(['running']), 'stalled')
})

test('实例操作丢失回执后续跑查询同一 ID，不再次提交', async t => {
  const dir = temporaryDirectory(t, 'hep-journey-operation-'), path = join(dir, 'operation.json')
  const imageId = 'image', source = 'business:security-operations-expert@fixed', name = 'zz-test-original'
  const selection = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
  const request = { name, source, operation: 'create' }
  let target, forbidSubmission = false, submits = 0
  const platform = async (method, args) => {
    if (method === 'instances/preview') {
      assert.equal(forbidSubmission, false)
      return { model_selection: selection, plan: { name, source_id: source, image_id: imageId, port: 18299,
        missing_env_names: [], business_control: { source_digest: 'digest' } } }
    }
    if (method === 'instances/start-operation') {
      assert.equal(forbidSubmission, false)
      submits++
      target = { name, operation: 'create', operation_id: args.operation_id }
      throw new TypeError('fetch failed')
    }
    if (method === 'instances/operation') {
      assert.deepEqual(args, target)
      if (!forbidSubmission) throw Object.assign(Error('权限已失效'), { httpStatus: 401 })
      return { ...target, state: 'responded', result: { name, operation: 'create', ok: true } }
    }
    assert.equal(method, 'instances/detail')
    return { instance: { name, source_id: source, state: 'running', image_id: imageId, port: 18299, asset_status: {
      current_digest: 'digest', loaded: { verification: 'runtime-observer', source_id: source, digest: 'digest', container_id: 'container' },
    } } }
  }
  await assert.rejects(operate(platform, request, imageId, path, () => {}), /权限已失效/)
  forbidSubmission = true
  const result = await operate(platform, request, imageId, path, () => {})
  assert.equal(result.operationId, target.operation_id)
  assert.equal(result.containerId, 'container')
  assert.equal(submits, 1)
})
