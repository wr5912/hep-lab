import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { qualifyGeneratedVariant } from './variant-journey-load.mts'
import { journeyAgentId } from './journey-contract.mts'

const sourceId = `business:${journeyAgentId}/variants/VAR-0123456789abcdef0123@${'b'.repeat(40)}`
const image = `sha256:${'a'.repeat(64)}`
const imageFingerprint = `sha256:${'2'.repeat(64)}`
const build = `sha256:${'c'.repeat(64)}`
const loadedDigest = `sha256:${'e'.repeat(64)}`
const instanceId = 'f'.repeat(32)
const model = { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' }
const base = new URL('http://172.17.0.1:18440/hep/')
const businessOrigin = 'http://172.17.0.1:18441/'

function fixture(t, { previewSource = sourceId, probeFails = false, cleanupSource = sourceId, main = model } = {}) {
  const data = mkdtempSync(join(tmpdir(), 'hep-09-qualify-'))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  mkdirSync(join(data, 'config'))
  writeFileSync(join(data, 'config/business-access.json'), JSON.stringify({ gateway: { publicOrigin: businessOrigin } }))
  const evidence = new Map()
  const changes = []
  let registered
  const platform = async (method, request) => {
    if (method === 'agents/business/detail') return { source_id: sourceId, commit: 'b'.repeat(40), digest: build, dirty: false,
      harness: { model_bindings: { main } } }
    if (method === 'instances/preview' && request.operation === 'create') return { name: request.name, plan: {
      source_id: previewSource, image_id: image, image_build_fingerprint: imageFingerprint, port: 19400, missing_env_names: [],
      business_control: { source_digest: build }, launch_digest: loadedDigest,
    }, model_selection: model, model_policy_hash: 'd'.repeat(64), provider_config_sha256: '0'.repeat(64) }
    if (method === 'instances/preview' && request.operation === 'delete') {
      return { name: request.name, source_id: cleanupSource, instance_id: instanceId }
    }
    if (method === 'instances/start-operation') {
      changes.push(request)
      if (request.operation === 'create') registered = request.name
      else if (request.operation === 'delete') registered = undefined
      const { name, operation, operation_id } = request
      return { state: 'responded', operation_id, name, operation, result: { ok: true, name, operation } }
    }
    if (method === 'instances/registrations') return { instances: registered ? [{ name: registered }] : [] }
    if (method === 'instances/detail') return { instance: { name: registered, source_id: sourceId, source_ref: `git:${'b'.repeat(40)}`,
      state: 'running', image_id: image, asset_status: { status: 'current', current_digest: loadedDigest,
        loaded: { source_id: sourceId, container_id: '1'.repeat(64), digest: loadedDigest, verification: 'runtime-observer' } } } }
    assert.fail(`未预期的请求 ${method}`)
  }
  const probe = async ({ target, instance, modelSelection, codeOnly, save }) => {
    assert.equal(instance.name, registered)
    assert.equal(instance.source_id, sourceId)
    assert.equal(String(target.businessOrigin), businessOrigin)
    assert.deepEqual(modelSelection, model)
    assert.equal(codeOnly, true)
    if (probeFails) throw new Error('回执缺少零模型证据')
    save('native-turn.json', { replyVerified: true })
    return { tool: { name: 'asset-read', callId: 'current', assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false },
      modelCalls: 0, modelReceiptSha256: '3'.repeat(64), workflowReceiptSha256: '4'.repeat(64), replyVerified: true }
  }
  const run = () => qualifyGeneratedVariant(platform, { data, base, workspaceId: 'workspace-fixture', image, imageFingerprint },
    { sourceId, assetSha256: build.slice(7) }, (file, proof) => evidence.set(file, proof), probe)
  return { run, evidence, changes }
}

test('09 自动加载经过源身份核对的固定低算力变体，验证原生只读回执并清理', async t => {
  const { run, evidence, changes } = fixture(t)
  const proof = await run()
  assert.equal(proof.sourceId, sourceId)
  assert.equal(proof.loadedDigest, loadedDigest)
  assert.deepEqual(proof.targetResources, { calls: 0, tokens: { input: 0, output: 0, total: 0 } })
  assert.deepEqual(changes.map(row => row.operation), ['create', 'delete'])
  assert.match(changes[0].name, /^zz-test-09-[0-9a-f]+$/)
  assert.equal(changes[0].expected_source_digest, build)
  assert.deepEqual(changes[0].model_selection, model)
  assert.equal(changes[1].expected_instance_id, instanceId)
  assert.ok(evidence.has('variant-load-cleanup.json'))
})

test('09 源变化时不创建实例，探针失败时仍清理本次实例', async t => {
  const refused = fixture(t, { previewSource: 'business:different' })
  await assert.rejects(refused.run(), /托管预览/)
  assert.deepEqual(refused.changes, [])
  for (const main of [null, { ...model, reasoningEffort: 'high' }, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }]) {
    const wrong = fixture(t, { main })
    await assert.rejects(wrong.run(), /关闭推理的本机 main 路由/)
    assert.deepEqual(wrong.changes, [])
  }
  const failed = fixture(t, { probeFails: true })
  await assert.rejects(failed.run(), /回执缺少零模型证据/)
  assert.deepEqual(failed.changes.map(row => row.operation), ['create', 'delete'])
  assert.ok(failed.evidence.has('variant-load-cleanup.json'))
})

test('09 清理预览指向别的资产时保留现场并报告阻塞', async t => {
  const { run, evidence, changes } = fixture(t, { cleanupSource: 'business:different' })
  await assert.rejects(run(), /清理对象发生变化/)
  assert.deepEqual(changes.map(row => row.operation), ['create'])
  assert.equal(evidence.has('variant-load-cleanup.json'), false)
})
