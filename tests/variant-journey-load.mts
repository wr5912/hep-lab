import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { businessIdentity } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { codeOnlyVariantModel, probeInstanceSession } from './instance-journey-native.mts'
import { journeyAgentId } from './journey-contract.mts'

type Probe = typeof probeInstanceSession
type Target = { data: string; base: URL; workspaceId: string; image: string; imageFingerprint: string }
type Platform = (method: string, payload?: unknown) => Promise<any>
type Save = (file: string, proof: unknown) => void
const hash = /^[a-f0-9]{64}$/
const imageDigest = /^sha256:[a-f0-9]{64}$/
const registration = /^(?:[a-f0-9]{32}|legacy:[a-f0-9]{64})$/

/** 固定装载及业务探针仅补充局部证据。独立留出和全量配对仍由正式 09 续跑核验。 */
export async function qualifyGeneratedVariant(platform: Platform, target: Target, generated: { sourceId: string; assetSha256: string },
  save: Save, probe = probeInstanceSession) {
  const { sourceId, assetSha256 } = generated
  const source = businessIdentity(sourceId)
  assert.ok(source.id === journeyAgentId && source.variantId && /^[a-f0-9]{40}$/.test(source.tag ?? '')
    && hash.test(assetSha256), '09 局部验证仅接收本轮登记的固定 Mock 低算力来源')
  const { data, base, workspaceId, image, imageFingerprint } = target
  const config = JSON.parse(readFileSync(join(data, 'config/business-access.json'), 'utf8'))
  const businessOrigin = new URL(config.gateway.publicOrigin)
  assert.ok(businessOrigin.protocol === 'http:' && businessOrigin.hostname === base.hostname && businessOrigin.port
    && businessOrigin.origin !== base.origin && businessOrigin.pathname === '/' && !businessOrigin.username
    && !businessOrigin.password && !businessOrigin.search && !businessOrigin.hash, '09 缺少同批私有业务网关')

  const name = `zz-test-09-${randomUUID().replaceAll('-', '').slice(0, 16)}`
  const detail = await platform('agents/business/detail', { source: sourceId })
  const sourceDigest = `sha256:${assetSha256}`
  assert.ok(detail.source_id === sourceId && detail.commit === source.tag && detail.dirty === false
    && detail.digest === sourceDigest, '09 托管来源与固定登记的构建摘要不一致')
  const modelSelection = codeOnlyVariantModel(detail.harness)
  const request = { name, operation: 'create', source: sourceId, model_selection: modelSelection,
    identity_mode: 'development', access_mode: 'anonymous', business_control: true }
  const call = <T,>(method: string, payload: unknown): Promise<T> => platform(`instances/${method}`, payload)
  const preview = await call<any>('preview', request)
  const { plan } = preview
  assert.ok(preview.name === name && plan?.source_id === sourceId && plan.image_id === image
    && plan.image_build_fingerprint === imageFingerprint && plan.business_control?.source_digest === sourceDigest
    && imageDigest.test(plan.launch_digest) && hash.test(preview.model_policy_hash)
    && Number.isSafeInteger(plan.port) && plan.port > 0 && plan.port <= 65535, '09 托管预览的身份、镜像或装载计划已变化')
  assert.deepEqual(plan.missing_env_names, [], '09 变体托管入口缺少必要环境')
  assert.deepEqual(preview.model_selection, modelSelection, '09 托管预览的业务模型策略已变化')
  const create = { name, operation: 'create', operation_id: randomUUID() }
  save('variant-load-intent.json', { ...create, sourceId, sourceDigest, workspaceId, image, port: plan.port, modelSelection })
  const receipt = await instanceOperation(call, create, { submit: { ...request, ...create, port: plan.port,
    expected_source_id: sourceId, expected_source_digest: sourceDigest, expected_launch_digest: plan.launch_digest,
    expected_model_policy_hash: preview.model_policy_hash, expected_provider_config_sha256: preview.provider_config_sha256 } })
  const started = { ...create, ok: receipt.ok, status: receipt.status }
  if (!receipt.ok) {
    save('variant-load-start.json', started)
    throw new Error(receipt.error?.message ?? '09 托管实例未返回成功回执')
  }

  let instanceId: string | undefined
  try {
    const owned = await call<any>('preview', { name, operation: 'delete' })
    assert.ok(owned.name === name && owned.source_id === sourceId && registration.test(owned.instance_id), '09 临时实例清理对象发生变化')
    instanceId = owned.instance_id
    save('variant-load-start.json', started)
    const inspect = () => call<any>('detail', { name })
    let instance = (await inspect()).instance
    for (let attempt = 0; attempt < 12 && instance?.asset_status?.loaded?.verification !== 'runtime-observer'; attempt++) {
      await delay(750)
      instance = (await inspect()).instance
    }
    const loaded = instance?.asset_status?.loaded
    assert.ok(instance?.name === name && instance.source_id === sourceId && instance.source_ref === `git:${source.tag}`
      && instance.state === 'running' && instance.image_id === image && instance.asset_status.status === 'current'
      && loaded?.source_id === sourceId && loaded.verification === 'runtime-observer' && hash.test(loaded.container_id)
      && imageDigest.test(loaded.digest) && loaded.digest === instance.asset_status.current_digest, '09 固定变体未取得真实托管装载回执')
    const mounted = { name, sourceId, instanceId, containerId: loaded.container_id, loadedDigest: loaded.digest,
      home: instance.home_directory, image, workspaceId }
    save('variant-load-mounted.json', mounted)
    const result = await probe({ platform, target: { base, data, workspaceId, businessOrigin, imageId: image },
      instance: { name, source_id: sourceId }, modelSelection, codeOnly: true,
      save: (file, proof) => save(`variant-load-${file}`, proof) })
    const usage = 'modelReceiptSha256' in result && result
    assert.ok(usage && usage.modelCalls === 0 && hash.test(usage.modelReceiptSha256) && hash.test(usage.workflowReceiptSha256)
      && usage.replyVerified === true, '09 本地资产探针缺少原生工作流、回复或计量证据')
    const qualified = { ...mounted, tool: usage.tool, modelReceiptSha256: usage.modelReceiptSha256,
      workflowReceiptSha256: usage.workflowReceiptSha256, targetResources: { calls: 0, tokens: { input: 0, output: 0, total: 0 } } }
    save('variant-load-local-probe.json', qualified)
    return qualified
  } finally {
    if (instanceId) {
      const remove = { name, operation: 'delete', operation_id: randomUUID() }
      const deleted = await instanceOperation(call, remove, { submit: { ...remove, expected_source_id: sourceId,
        expected_instance_id: instanceId } })
      assert.ok(deleted.ok && !(await call<any>('registrations', {})).instances.some((row: any) => row.name === name),
        deleted.error?.message ?? '09 临时实例未完成受控清理')
      save('variant-load-cleanup.json', { ...remove, instanceId, sourceId, registrationRemoved: true, homeRetention: 'preserved-by-instance-api' })
    }
  }
}
