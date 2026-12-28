import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { installedRepositoryLayout } from './journey-layout.mts'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { readGatewayProjection } from '../harness-engineering-platform/packages/host/hep-instances/contracts/route-projection.ts'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { instanceContainerName } from '../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { verifyLiveMcp } from './baseline-journey-coverage.mts'
import type { activateHandoff, openPrivatePlatform } from './configuration.mts'
import type { readBaselineHandoff } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

type PlatformCall = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']
type Handoff = ReturnType<typeof readBaselineHandoff>
type Active = Awaited<ReturnType<typeof activateHandoff>>
type Operation = 'create' | 'delete'
type OperationTarget = { name: string; operation: Operation; operation_id: string }
type Options = { onOperation?: (target: OperationTarget) => void | Promise<void>; onProgress?: (message: string) => void }

const docker = promisify(execFile)
const yaml = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const agentId = journeyAgentId
const hash = /^[a-f0-9]{64}$/
const digest = /^sha256:[a-f0-9]{64}$/
const inspectedFields = '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"startedAt":{{json .State.StartedAt}},"workspace":{{json (index .Config.Labels "io.hep.workspace")}},"instance":{{json (index .Config.Labels "io.hep.instance")}}}'
const jsonDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** 在 01 交接的私有工作区创建固定 Mock 来源的反馈实例。 */
export async function startFeedbackTrial(platform: PlatformCall, handoff: Handoff, active: Active, options: Options = {}) {
  const { development, workspaceId } = handoff
  const { candidate, environment } = development
  const inherited = handoff.source.instance
  const bridge = dockerBridgeAddress()
  const gateway = new URL(development.instance.entry)
  assert.equal(inherited.agentId, agentId)
  assert.match(candidate.commit, /^[a-f0-9]{40}$/)
  assert.equal(candidate.sourceId, `business:${agentId}@${candidate.commit}`)
  assert.equal(candidate.retention, 'ephemeral')
  assert.match(candidate.platformDigest, digest)
  assert.ok(active.base.protocol === 'http:' && active.base.hostname === bridge && active.base.href === environment.base
    && active.data === inherited.data && active.program === inherited.program && active.imageId === development.instance.imageId,
  '06 的外部动作仅允许在同批本机私有安装执行')
  assert.ok(gateway.protocol === 'http:' && gateway.hostname === bridge && gateway.port && !gateway.username && !gateway.password
    && !gateway.search && !gateway.hash && gateway.origin !== active.base.origin, '06 缺少隔离业务网关')
  const inventory = await platform('inventory')
  assert.ok(inventory.root === active.data && inventory.workspace?.id === workspaceId, '06 在线工作区与交接不一致')
  const mockHealth = await fetch(`http://${bridge}:18087/health`, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert.ok(mockHealth.ok, '本机 Mock 资产服务尚未就绪')
  const health = await mockHealth.json()
  assert.ok(health.service === 'ai-soc-master' && health.status === 'ok' && health.simulated === true, '本机端口未提供预期的 Mock 资产服务')

  const source = candidate.sourceId
  const model = environment.model
  const name = `zz-test-06-${randomUUID().slice(0, 12)}`
  const webBasePath = `/agents/${agentId}/instances/${name}/`
  const entry = new URL(webBasePath, gateway)
  const verifyEnvironment = async () => {
    const [mcp, control] = await Promise.all([platform('mcp/configuration'), platform('mcp/control/status')])
    const runtimeMcpRevision = verifyLiveMcp(mcp, active.data, bridge, environment.mcpRevision)
    assert.equal(jsonDigest(control.configuration), environment.effectiveControlSha256, '06 运行权限已偏离 04 固定环境')
    const deployment = yaml.load(readFileSync(join(active.data, 'config/deployment.yaml'), 'utf8'))
    assert.ok(deployment?.runtimeEnvironment?.SECURITY_NOTIFICATIONS_NATS_URL === 'nats://127.0.0.1:14222', '06 通知连接须保持在本机隔离范围内')
    return { runtimeMcpRevision }
  }
  const [pinned, images, models, initial] = await Promise.all([
    platform('agents/business/detail', { source }),
    platform('instances/runtime-images/list', { environment: active.environment, arch: active.arch }),
    platform('models/list'), verifyEnvironment(),
  ])
  assert.ok(pinned.id === agentId && pinned.source_id === source && pinned.commit === candidate.commit && pinned.dirty === false
    && pinned.digest === candidate.platformDigest && pinned.repository === realpathSync(installedRepositoryLayout(dirname(active.program)).business),
  '06 实际解析的业务来源与 04 固定提交不同')
  assert.ok(images.selected?.id === active.imageId && images.selected?.fingerprint === handoff.source.source.configuration.imageFingerprint,
    '06 实例必须使用同批标准 Runtime 镜像')
  assert.ok(models.business_allowed?.some((item: any) => item.provider === model.provider && item.model === model.model)
    && ['ready', 'runtime_check'].includes(models.provider_readiness?.[model.provider]?.state), '06 固定模型路由目前不可用')

  const request = { name, source, identity_mode: 'development', access_mode: 'anonymous', business_control: true,
    workspace_mode: 'workspace-write', model_selection: model, feedback_mode: true }
  const instanceCall = <T,>(method: string, payload: unknown): Promise<T> => platform(`instances/${method}`, payload)
  const submit = async (operation: Operation, payload: Record<string, unknown>) => {
    const operationTarget = { operation, name, operation_id: randomUUID() }
    await options.onOperation?.(operationTarget)
    const receipt = await instanceOperation(instanceCall, operationTarget, { submit: { ...payload, ...operationTarget },
      onProgress(message) { options.onProgress?.(`${operation} · ${message}`) } })
    assert.ok(receipt.ok, `${operation} · ${name} · ${operationTarget.operation_id} · ${receipt.error?.message ?? receipt.status ?? '缺少操作回执'}`)
    return { operationTarget, receipt: receipt as typeof receipt & { requested_source_id?: string; value?: any } }
  }
  const preview = await platform('instances/preview', { ...request, operation: 'create' })
  const { plan } = preview
  assert.ok(preview.operation === 'create' && preview.name === name && preview.access_mode === 'anonymous'
    && preview.identity_mode === 'development' && preview.workspace_capability?.workspace_mode === 'workspace-write', '反馈实例预览的隔离条件不完整')
  assert.ok(plan.name === name && plan.profile === 'web' && plan.agent_id === agentId && plan.source_id === source
    && plan.web_base_path === webBasePath && plan.image_id === active.imageId && plan.image_build_fingerprint === images.selected.fingerprint
    && plan.business_control?.feedback_mode === true && plan.missing_env_names?.length === 0, '反馈实例预览偏离本次固定运行计划')
  assert.ok(Number.isInteger(plan.port) && plan.port >= 1024 && plan.port <= 65535 && hash.test(preview.model_policy_hash)
    && digest.test(plan.launch_digest) && digest.test(plan.business_control.source_digest), '反馈实例预览缺少可确认的端口或摘要')
  assert.deepEqual(preview.model_selection, model)
  const sourceDigest = plan.business_control.source_digest as string
  assert.equal((await verifyEnvironment()).runtimeMcpRevision, initial.runtimeMcpRevision, '创建预览后 MCP 运行投影发生变化')
  const { operationTarget, receipt } = await submit('create', { ...request, port: plan.port, expected_source_id: source,
    expected_source_digest: sourceDigest, expected_launch_digest: plan.launch_digest, expected_model_policy_hash: preview.model_policy_hash,
    expected_provider_config_sha256: preview.provider_config_sha256 })

  let deletionStarted = false
  const cleanup = async () => {
    assert.ok(!deletionStarted, `反馈实例 ${name} 的清理已发起，请查询原删除回执`)
    const current = await platform('instances/preview', { operation: 'delete', name })
    assert.ok(current.name === name && current.operation === 'delete' && current.source_id === source && current.port === plan.port
      && /^[a-f0-9]{32}$/.test(current.instance_id), '清理预览无法确认本次反馈实例身份')
    deletionStarted = true
    const result = await submit('delete', { expected_source_id: source, expected_instance_id: current.instance_id })
    const registrations = await platform('instances/registrations')
    assert.ok(Array.isArray(registrations.instances) && !registrations.instances.some((row: any) => row.name === name), '删除回执未移除反馈实例登记')
    return { name, operationId: result.operationTarget.operation_id, removed: true as const }
  }

  try {
    const run = receipt.value?.value
    const runtimeGeneration = run?.business_control?.runtime_generation
    assert.ok(receipt.requested_source_id === source && run?.name === name && run.listener_verified === true
      && run.business_control?.feedback_mode === true && run.business_control.source_digest === sourceDigest
      && /^[a-f0-9]{32}$/.test(runtimeGeneration), '启动回执缺少本次反馈模式、固定来源或运行代次')
    const [detail, address] = await Promise.all([platform('instances/detail', { name }), platform('instances/url', { name })])
    const row = detail.instance
    assert.ok(row?.name === name && row.agent_id === agentId && row.source_id === source && row.state === 'running'
      && row.business_gateway && row.access_mode === 'anonymous' && row.identity_mode === 'development'
      && row.workspace_mode === 'workspace-write' && row.image_id === active.imageId && row.port === plan.port
      && row.listen_host === '127.0.0.1' && address.lan_access === false, '反馈实例的实际状态与隔离预览不同')
    assert.equal(address.url, entry.href)
    assert.deepEqual(row.model_policy?.default, model)
    const { stdout } = await docker('docker', ['container', 'inspect', '--format', inspectedFields, instanceContainerName(row, name)],
      { cwd: active.program, timeout: 15_000 })
    const actual = JSON.parse(stdout), asset = row.asset_status, loaded = asset?.loaded
    assert.ok(actual.workspace === workspaceId && actual.instance === name && actual.image === active.imageId && actual.running === true,
      'Docker 实际容器与 06 工作区、实例或镜像不一致')
    assert.ok(asset?.status === 'current' && loaded?.verification === 'runtime-observer' && loaded.source_id === source
      && digest.test(loaded.digest) && loaded.digest === asset.current_digest && loaded.preset_id === row.session_preset
      && loaded.container_id === actual.id && loaded.started_at === actual.startedAt && Number.isFinite(Date.parse(loaded.loaded_at)),
    '反馈实例缺少同一容器运行代次的固定 Harness 装载回执')
    assert.equal((await verifyEnvironment()).runtimeMcpRevision, initial.runtimeMcpRevision, '反馈实例启动后 MCP 运行投影发生变化')
    const response = await fetch(entry, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    await response.body?.cancel()
    assert.equal(response.status, 200, '隔离业务网关未返回反馈实例入口')
    // 这里核对网关实际消费的运行投影。开发实例无需等待发布模式的短租约应用回执。
    const binding = readGatewayProjection(active.data).find(item => item.name === name)
    const registered = binding?.business_control as { runtime_generation?: string; source_digest?: string; feedback_mode?: boolean } | undefined
    assert.ok(binding?.agent_id === agentId && binding.workspace_id === workspaceId && binding.source_id === source
      && registered?.runtime_generation === runtimeGeneration && registered.source_digest === sourceDigest && registered.feedback_mode === true,
    '实际业务网关路由缺少匹配的反馈模式、固定来源及运行代次')
    return { instance: { name, agentId, source_id: source, sourceDigest, runtimeGeneration, loadedDigest: loaded.digest,
      containerId: actual.id as string, startedAt: actual.startedAt as string, imageId: active.imageId, workspaceId,
      operationId: operationTarget.operation_id, mcpRevision: environment.mcpRevision, runtimeMcpRevision: initial.runtimeMcpRevision },
      entry: entry.href, cleanup, verifyEnvironment }
  } catch (error) {
    await cleanup().catch(problem => { throw new AggregateError([error, problem], `反馈实例 ${name} 校验或清理未完成`) })
    throw error
  }
}
