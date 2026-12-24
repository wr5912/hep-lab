import { installedRepositoryLayout } from './journey-layout.mts'
import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { businessIdentity, businessSelector } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { isBusinessAncestor } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-git-history.ts'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { instanceContainerName } from '../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { verifyBaselineMockService } from './baseline-journey-mock.mts'
import { openPrivatePlatform } from './configuration.mts'
import type { readDeliveryHandoff } from './delivery-journey-handoff.mts'
import { codeOnlyVariantModel, probeInstanceSession } from './instance-journey-native.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

const yaml = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const imageIdentity = /^sha256:[a-f0-9]{64}$/
type Save = (file: string, value: unknown) => void
type Restart = { name: string; source: string; port: number; containerId: string }
type BusinessProbe = { prompt: string; verifyReply: (reply: string) => void }

export async function runHostedDelivery(handoff: ReturnType<typeof readDeliveryHandoff>, save: Save, progress: (message: string) => void,
  options: { qualifyPredecessor?: boolean; revision?: string; source?: string; restart?: Restart; probe?: BusinessProbe } = {}) {
  const { selection, workspaceId } = handoff
  const harness = handoff.source.source.source.source.source
  const { data, program } = harness.source.instance
  const { environment } = harness.development
  const base = new URL(environment.base)
  const bridge = dockerBridgeAddress()
  assert.ok(base.protocol === 'http:' && base.hostname === bridge && base.port !== '18120'
    && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash)
  const access = JSON.parse(readFileSync(join(data, 'config/business-access.json'), 'utf8'))
  const businessOrigin = new URL(access.gateway.publicOrigin)
  assert.ok(businessOrigin.protocol === 'http:' && businessOrigin.hostname === bridge && businessOrigin.port
    && businessOrigin.origin !== base.origin && businessOrigin.pathname === '/' && !businessOrigin.username
    && !businessOrigin.password && !businessOrigin.search && !businessOrigin.hash, '缺少同批私有业务网关')
  const evaluated = selection.version
  const selected = fixedDeliverySource(evaluated.sourceId)
  assert.equal(evaluated.sourceRef, `git:${selected.tag}`)
  const parent = options.qualifyPredecessor && selected.variantId ? selection.rollbackVersion?.sourceId : undefined
  const source = options.source ?? parent ?? businessSelector({ ...selected,
    tag: options.qualifyPredecessor ? execFileSync('git', ['rev-parse', '--verify', `${selected.tag}^`],
      { cwd: installedRepositoryLayout(dirname(program)).business, encoding: 'utf8', timeout: 8000 }).trim() : options.revision ?? selected.tag })
  const { tag: revision } = fixedDeliverySource(source)
  const codeOnly = selection.computeRoute === 'code-only' && source === evaluated.sourceId
  const sourceRef = `git:${revision}`
  const parentModel = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
  assert.deepEqual(environment.model, parentModel, '08 交接未使用冻结的 DeepSeek Flash 1017/off')
  const deployment = yaml.load(readFileSync(join(data, 'config/deployment.yaml'), 'utf8'))
  assert.equal(deployment?.runtimeEnvironment?.SECURITY_NOTIFICATIONS_NATS_URL, 'nats://127.0.0.1:14222', '通知来源超出本机范围')
  const { platform } = await openPrivatePlatform(base, data, workspaceId)
  const verifyEnvironment = async () => {
    const [mcp, mock] = await Promise.all([platform('mcp/configuration'), verifyBaselineMockService()])
    return { mock, mcpRevision: mcp.revision, projection: verifyMcpAssetPublication(mcp, data, bridge!, environment.mcpRevision) }
  }
  const name = options.restart?.name ?? `zz-test-10-${randomUUID().slice(0, 12)}`
  assert.match(name, /^zz-test-10-[a-z0-9-]+$/)
  const operationType = options.restart ? 'restart' : 'create'
  if (options.restart) {
    const { instance } = await platform('instances/detail', { name })
    assert.ok(instance.state === 'running' && instance.source_id === options.restart.source
      && instance.port === options.restart.port && instance.image_id === selection.image
      && instance.asset_status?.loaded?.container_id === options.restart.containerId, '托管切换前的实例代次发生变化')
  }
  const [plannedEnvironment, detail] = await Promise.all([verifyEnvironment(), platform('agents/business/detail', { source })])
  assert.equal(detail.source_id, source)
  assert.equal(detail.commit, revision)
  assert.equal(detail.dirty, false, '托管来源必须固定 Git 版本')
  assert.match(detail.digest, imageIdentity)
  if (source === evaluated.sourceId) assert.equal(detail.digest, `sha256:${evaluated.candidateSha256}`, '托管来源资产与封存评测不同')
  if (source === selection.rollbackVersion?.sourceId) assert.equal(detail.digest, `sha256:${selection.rollbackVersion.candidateSha256}`, '托管回退资产与已验收父版不同')
  const model = codeOnly ? codeOnlyVariantModel(detail.harness) : parentModel
  const request = { name, source, model_selection: model, ...(options.restart ? { port: options.restart.port, expected_source_id: options.restart.source }
    : { identity_mode: 'development', access_mode: 'anonymous', business_control: true }) }
  const preview = await platform('instances/preview', { ...request, operation: operationType })
  const { plan } = preview
  save('hosted-preview.json', { name, source: plan.source_id, sourceRef: plan.source_ref, image: plan.image_id,
    imageFingerprint: plan.image_build_fingerprint, missing: plan.missing_env_names, launchDigest: plan.launch_digest,
    runtimeSourceDigest: plan.business_control?.source_digest, evaluatedSourceDigest: evaluated.candidateSha256,
    sourceDigest: detail.digest, qualifyPredecessor: options.qualifyPredecessor === true })
  assert.equal(plan.name, name)
  assert.equal(plan.source_id, source, '托管预览与已评测的固定 Git 来源不同')
  if (options.restart) assert.ok(plan.port === options.restart.port && preview.retention?.home === '保留'
    && preview.retention.sessions === '保留在实例 HOME', '重启切换须保持原端口、HOME 和会话')
  assert.equal(plan.image_id, selection.image, '托管预览与评测使用的实际镜像不同')
  assert.equal(plan.image_build_fingerprint, selection.imageFingerprint, '托管预览与评测使用的实际镜像指纹不同')
  assert.deepEqual(plan.missing_env_names, [], '托管实例缺少已声明的运行环境')
  assert.match(plan.business_control?.source_digest, imageIdentity, '托管计划缺少业务运行资产摘要')
  assert.match(plan.launch_digest, imageIdentity, '托管计划缺少完整启动配置摘要')
  assert.deepEqual(preview.model_selection, model)
  const operation = { operation: operationType, name, operation_id: randomUUID() }
  save('hosted-operation.json', { ...operation, source, port: plan.port, model, image: plan.image_id, workspaceId })
  assert.deepEqual(await verifyEnvironment(), plannedEnvironment)
  const call = <T,>(method: string, payload: unknown): Promise<T> => platform(`instances/${method}`, payload)
  let lastProgress = ''
  const receipt = await instanceOperation(call, operation, {
    submit: { ...request, ...operation, port: plan.port, expected_source_id: options.restart?.source ?? source, expected_source_digest: plan.business_control.source_digest,
      expected_launch_digest: plan.launch_digest, expected_model_policy_hash: preview.model_policy_hash,
      expected_provider_config_sha256: preview.provider_config_sha256 },
    onProgress(message) {
      if (message !== lastProgress) progress(message)
      lastProgress = message
    },
  })
  save('hosted-start.json', { ...operation, ok: receipt.ok, status: receipt.status, ...(receipt.error ? { error: receipt.error } : {}) })
  assert.ok(receipt.ok, receipt.error?.message ?? '托管实例未返回成功回执')
  const { instance } = await platform('instances/detail', { name })
  const container = JSON.parse(execFileSync('docker', ['container', 'inspect', '--format',
    '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"workspace":{{json (index .Config.Labels "io.hep.workspace")}}}',
    instanceContainerName(instance, name)], { encoding: 'utf8', timeout: 15_000 }))
  const loaded = instance.asset_status?.loaded
  assert.ok(container.workspace === workspaceId && container.running === true && container.image === selection.image
    && instance.source_id === source && instance.source_ref === sourceRef
    && loaded?.source_id === source && loaded.container_id === container.id && loaded.digest === instance.asset_status.current_digest,
  '托管实际容器、来源或运行代次与创建回执不符')
  save('hosted-runtime.json', { name, source, workspaceId, port: plan.port, image: container.image, containerId: container.id, loadedDigest: loaded.digest,
    model, entry: new URL(`/agents/security-operations-expert/instances/${name}/`, businessOrigin).href })
  const snapshots = new Map<string, unknown>()
  const business = await probeInstanceSession({ platform, target: { base, data, workspaceId, businessOrigin, imageId: selection.image },
    instance: { name, source_id: source }, modelSelection: model, progress,
    codeOnly,
    ...options.probe,
    save: (file, payload) => snapshots.set(file, payload) }).finally(() => {
    for (const [file, payload] of snapshots) save(file, payload)
  })
  assert.deepEqual(await verifyEnvironment(), plannedEnvironment)
  const result = { source, workspaceId, port: plan.port, image: container.image, containerId: container.id, loadedDigest: loaded.digest,
    sourceDigest: detail.digest, qualifyPredecessor: options.qualifyPredecessor === true, business }
  save('hosted-business.json', result)
  return result
}

/** 10 的普通固定版本和嵌套变体共享同一来源解析器。 */
export function fixedDeliverySource(source: string) {
  const selected = businessIdentity(source)
  assert.ok(source.startsWith('business:') && selected.id === journeyAgentId
    && /^[a-f0-9]{40}$/.test(selected.tag ?? '') && source === businessSelector(selected), '交付只接受本机 Mock 的规范固定业务源码')
  return { ...selected, tag: selected.tag! }
}

/** 从本轮正式交付版本试用已冻结后继，再回退并重复部署正式版本。 */
export async function switchHostedDeliveryVersions(handoff: ReturnType<typeof readDeliveryHandoff>,
  initial: { source: string; workspaceId: string; containerId: string; business: { instance: string; gatewayUrl: string; replyVerified: boolean } },
  trialRevision: string, save: (stage: string, file: string, value: unknown) => void, progress: (message: string) => void,
  options: { deliverTrial?: boolean; probe?: BusinessProbe } = {}) {
  assert.ok(initial.source === handoff.selection.version.sourceId && initial.business.replyVerified && initial.workspaceId === handoff.workspaceId)
  const { selection, workspaceId } = handoff
  const harness = handoff.source.source.source.source.source
  const { data, program } = harness.source.instance
  const releasedRevision = selection.version.sourceRef.slice(4)
  const selected = fixedDeliverySource(selection.version.sourceId)
  assert.ok(/^[0-9a-f]{40}$/.test(trialRevision) && trialRevision !== releasedRevision, '试用版本须为不同的固定 Git 提交')
  const trial = selected.variantId ? selection.rollbackVersion?.sourceId : businessSelector({ ...selected, tag: trialRevision })
  assert.ok(trial, '变体交付缺少 08 已验收父版')
  const trialIdentity = fixedDeliverySource(trial)
  assert.equal(trialIdentity.tag, trialRevision, '变体回退目标须是 08 已评测的固定父版')
  const [ancestor, descendant] = selected.variantId ? [trialRevision, releasedRevision] : [releasedRevision, trialRevision]
  assert.ok(isBusinessAncestor(installedRepositoryLayout(dirname(program)).business, ancestor, descendant), '托管回退版本关系不符')
  const base = new URL(harness.development.environment.base)
  assert.ok(base.hostname === dockerBridgeAddress() && base.port !== '18120')
  const { platform } = await openPrivatePlatform(base, data, workspaceId)
  const name = initial.business.instance
  assert.match(name, /^zz-test-10-[a-z0-9-]+$/)
  const home = join(data, '.hep/state/instances', name, 'dsh-home')
  assert.equal(realpathSync(home), home)
  const homeIdentity = () => {
    const { dev, ino } = statSync(home, { bigint: true })
    return `${dev}:${ino}`
  }
  const homeAtStart = homeIdentity()
  let active = initial
  const results = []
  const finalSource = options.deliverTrial ? trial : selection.version.sourceId
  const stages = selected.variantId ? [['rollback', trial], ['redeploy', selection.version.sourceId]] as const
    : [['trial', trial], ['rollback', selection.version.sourceId], ['redeploy', finalSource]] as const
  for (const [stage, source] of stages) {
    progress(`在同一托管地址切换固定版本 (${stage})`)
    const { instance } = await platform('instances/detail', { name })
    const previous = active
    const observation = await runHostedDelivery(handoff, (file, value) => save(stage, file, value), progress,
      { source, restart: { name, source: active.source, port: instance.port, containerId: active.containerId },
        qualifyPredecessor: Boolean(selected.variantId && stage === 'rollback'),
        ...(source === trial && options.probe ? { probe: options.probe } : {}) })
    active = observation
    assert.equal(active.business.gatewayUrl, initial.business.gatewayUrl, '切换改变了业务入口')
    assert.notEqual(active.containerId, previous.containerId, '切换未启动新的实例代次')
    assert.equal(homeIdentity(), homeAtStart)
    results.push({ stage, ...observation, previousRuntimeId: previous.containerId })
  }
  return { homeIdentity: homeAtStart, entry: initial.business.gatewayUrl, results }
}
