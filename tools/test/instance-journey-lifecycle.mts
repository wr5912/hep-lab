import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { instanceOperation } from '../../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { businessIdentity } from '../../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { instanceContainerName } from '../../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

type PlatformCall = (method: string, payload?: unknown) => Promise<any>
type ModelSelection = { provider: string; model: string; reasoningEffort?: string }
type Target = { program: string; data: string; base: URL; imageId: string; workspaceId: string; businessOrigin: string | URL }
type Operation = 'create' | 'stop' | 'start' | 'restart'
type OperationTarget = { operation: Operation; name: string; operation_id: string }
const execute = promisify(execFile)
const sha256 = /^sha256:[a-f0-9]{64}$/

function gatewayOrigin(value: string | URL) {
  const url = new URL(value)
  assert.ok((url.hostname === '127.0.0.1' || url.hostname === dockerBridgeAddress()) && url.protocol === 'http:' && url.port
    && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash, '03 需要专用本机业务网关来源')
  return url.origin
}

async function native(entry: URL, method: 'session/create' | 'session/list') {
  const rpcId = randomUUID()
  const response = await fetch(new URL(`api/${method}`, entry), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { origin: entry.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { [method === 'session/list' ? '_request' : 'request']: {} } } }),
  })
  assert.equal(response.status, 200, `原生 ${method} HTTP ${response.status}`)
  const envelope = await response.json()
  assert.equal(envelope.rpcId, rpcId, '原生会话回执编号与请求不一致')
  assert.ok(envelope.result?.ok, envelope.result?.error?.message || `原生 ${method} 调用失败`)
  return envelope.result.value
}

function identity(row: any) {
  return {
    name: row.name, agent_id: row.agent_id, source_id: row.source_id, port: row.port,
    home_directory: row.home_directory, image_id: row.image_id, profile: row.profile,
    model_policy_sha256: createHash('sha256').update(JSON.stringify(row.model_policy ?? null)).digest('hex'),
  }
}

const dockerFormat = '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"started_at":{{json .State.StartedAt}},"finished_at":{{json .State.FinishedAt}},"workspace":{{json (index .Config.Labels "io.hep.workspace")}},"instance":{{json (index .Config.Labels "io.hep.instance")}}}'

export async function runInstanceLifecycle({
  platform, target, agentId, name, modelSelection, onPreview, onOperation, onProgress,
}: {
  platform: PlatformCall
  target: Target
  agentId: string
  name: string
  modelSelection: ModelSelection
  onPreview: (evidence: unknown) => Promise<void>
  onOperation?: (operation: OperationTarget) => Promise<void>
  onProgress?: (message: string) => void
}) {
  assert.match(name, /^zz-test-[a-z0-9-]+$/, '03 仅允许专用验收实例名称')
  assert.match(agentId, /^[a-z0-9][a-z0-9-]*$/)
  assert.match(target.imageId, sha256, '02 交接缺少固定镜像')
  assert.ok(modelSelection.provider && modelSelection.model, '02 交接缺少已验证模型')
  const origin = gatewayOrigin(target.businessOrigin)
  assert.ok(target.base.protocol === 'http:' && target.base.port
    && ['127.0.0.1', new URL(origin).hostname].includes(target.base.hostname)
    && !target.base.username && !target.base.password && !target.base.search && !target.base.hash,
  '03 仅操作隔离的本机平台')
  const configuredAccess = JSON.parse(await readFile(join(target.data, 'config/business-access.json'), 'utf8'))
  assert.equal(new URL(configuredAccess.gateway.publicOrigin).origin, origin, '业务网关来源与隔离工作区配置不一致')
  const repositoryConfig = JSON.parse(await readFile(join(target.data, 'config/repositories.json'), 'utf8'))
  const businessRepository = repositoryConfig.repositories.find((item: any) => item.id === 'business-agents')
  assert.ok(businessRepository?.path, '03 隔离数据仓缺少业务仓登记')
  const source = `business:${agentId}`
  onProgress?.('读取所选 Harness 来源与版本')
  const [catalog, agent] = await Promise.all([
    platform('instances/sources'), platform('agents/business/detail', { source }),
  ])
  assert.equal(catalog.business_gateway_available, true, '业务网关配置不可用')
  const listed = catalog.sources.find((entry: any) => entry.source_id === source)
  assert.ok(listed?.selectable && listed.agent_id === agentId && listed.profile === 'web', '所选业务仓工作树无法创建 Web 开发实例')
  assert.equal(listed.source_ref, undefined, '当前工作树不能用标签的固定提交冒充')
  assert.equal(agent.id, agentId)
  assert.equal(agent.source_id, source)
  assert.equal(agent.repository, resolve(target.data, businessRepository.path), '平台实际读取来源与隔离发布包的业务仓不一致')
  assert.equal(agent.tag, null, '03 选择当前工作树')
  assert.match(agent.commit, /^[a-f0-9]{40}$/)
  assert.match(agent.asset_commit, /^[a-f0-9]{40}$/)
  assert.equal(typeof agent.dirty, 'boolean', '未核实工作树状态')
  assert.match(agent.digest, sha256)
  assert.ok(agent.files.includes('harness.yaml'), '来源缺少 Harness 资产')
  const taggedSources = catalog.sources.filter((entry: any) => entry.agent_id === agentId && entry.source_id.startsWith(source + '@'))
  const verifiedTags = await Promise.all(taggedSources.slice(0, 2).map(async (entry: { source_id: string; source_ref?: string }) => {
    const { tag } = businessIdentity(entry.source_id)
    const { stdout } = await execute('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { cwd: agent.repository, timeout: 15_000 })
    const commit = stdout.trim()
    assert.match(commit, /^[a-f0-9]{40}$/)
    assert.equal(entry.source_ref, `git:${commit}`, '固定来源未绑定到私有业务仓中的实际提交')
    return { source_id: entry.source_id, commit }
  }))
  const capabilities = Object.fromEntries(Object.entries(agent.harness?.capabilities ?? {}).filter(
    ([, values]) => Array.isArray(values) && values.every(value => typeof value === 'string'),
  ))
  const sourceEvidence = {
    id: agent.id, name: agent.name, source_id: source, repository: agent.repository, profile: agent.profile,
    branch: agent.branch, commit: agent.commit, asset_commit: agent.asset_commit, dirty: agent.dirty,
    digest: agent.digest, harness_files: agent.files.length, capabilities,
    tagged_sources: { count: taggedSources.length, verified: verifiedTags },
  }

  const createRequest = { business_control: true, access_mode: 'anonymous', identity_mode: 'development', source, model_selection: modelSelection }
  const instanceCall = (endpoint: string, payload: unknown) => platform(`instances/${endpoint}`, payload)
  const lifecycle: Array<{ operation: Operation; operation_id: string; ok: boolean; status?: string }> = []

  async function previewUp(operation: 'create' | 'start' | 'restart', options: Record<string, unknown> = {}) {
    const result = await instanceCall('preview', { operation, name, ...options })
    const plan = result.plan
    assert.equal(result.name, name)
    assert.equal(result.operation, operation)
    assert.equal(result.identity_mode, 'development')
    assert.equal(result.access_mode, 'anonymous')
    assert.equal(plan.source_id, source, '启动预览选择了不同 Harness 来源')
    assert.equal(plan.source_ref, undefined, '工作树预览意外选择了固定版本')
    assert.equal(plan.agent_id, agentId)
    assert.equal(plan.profile, 'web')
    assert.equal(result.workspace_capability?.workspace_mode, 'workspace-write', '开发实例预览缺少持久工作区')
    assert.equal(plan.image_id, target.imageId, '启动预览镜像与 02 固定镜像不同')
    assert.ok(Number.isInteger(plan.port) && plan.port > 0 && plan.port <= 65535, '启动预览缺少业务实例端口')
    assert.equal(plan.web_base_path, `/agents/${agentId}/instances/${name}/`)
    assert.match(plan.business_control?.source_digest, sha256)
    assert.match(result.model_policy_hash, /^[a-f0-9]{64}$/)
    assert.equal(result.model_selection?.provider, modelSelection.provider)
    assert.equal(result.model_selection?.model, modelSelection.model)
    if (modelSelection.reasoningEffort !== undefined) assert.equal(result.model_selection.reasoningEffort, modelSelection.reasoningEffort)
    return {
      source_id: plan.source_id, source_digest: plan.business_control.source_digest,
      image_id: plan.image_id, port: plan.port, web_base_path: plan.web_base_path,
      session_preset: plan.session_preset,
      access_mode: result.access_mode, identity_mode: result.identity_mode, model_selection: result.model_selection,
      model_policy_hash: result.model_policy_hash, workspace_capability: result.workspace_capability,
      launch_digest: plan.launch_digest, provider_config_sha256: result.provider_config_sha256,
    }
  }

  async function submit(operation: Operation, request: Record<string, unknown>) {
    const operationTarget = { operation, name, operation_id: randomUUID() }
    await onOperation?.(operationTarget)
    let previous = ''
    const receipt = await instanceOperation(instanceCall, operationTarget, {
      submit: { ...request, ...operationTarget },
      timeoutMs: 300_000,
      onProgress(message) {
        if (message !== previous) onProgress?.(`${operation} · ${message}`)
        previous = message
      },
    })
    lifecycle.push({ ...operationTarget, ok: receipt.ok, status: receipt.status })
    assert.ok(receipt.ok, `${operation} · ${receipt.status ?? '失败'} · ${receipt.error?.message ?? '无操作回执'}`)
  }

  const readInstance = async () => (await instanceCall('detail', { name })).instance
  async function observe(row: any, state: 'running' | 'stopped') {
    assert.equal(row.state, state, '平台回读状态与操作回执不一致')
    const { stdout } = await execute('docker', ['container', 'inspect', '--format', dockerFormat, instanceContainerName(row, name)], {
      cwd: target.program, timeout: 15_000,
    })
    const container = JSON.parse(stdout)
    assert.equal(container.workspace, target.workspaceId, '容器不属于 03 隔离工作区')
    assert.equal(container.instance, name, '容器实例标签与操作对象不同')
    assert.equal(container.image, target.imageId, '实际运行镜像与预览不同')
    assert.equal(container.running, state === 'running', 'Docker 状态与平台观察不一致')
    const asset = row.asset_status
    if (state === 'stopped') return { state, container, asset: null }
    assert.equal(asset?.status, 'current', asset?.reason ?? '实际装载状态尚未核验')
    assert.match(asset.current_digest, sha256)
    const loaded = asset.loaded
    assert.equal(loaded?.verification, 'runtime-observer', '缺少原生运行观察器回执')
    assert.equal(loaded.source_id, source)
    assert.equal(row.source_ref, undefined, '实际实例登记意外使用固定版本')
    assert.equal(loaded.preset_id, row.session_preset)
    assert.equal(loaded.digest, asset.current_digest, '实际装载摘要与当前来源闭包不同')
    assert.equal(loaded.container_id, container.id, '装载回执属于其他容器')
    assert.equal(loaded.started_at, container.started_at, '装载回执属于先前运行代次')
    assert.ok(Number.isFinite(Date.parse(loaded.loaded_at)), '实际装载回执缺少时间')
    return {
      state, container,
      asset: { status: asset.status, current_digest: asset.current_digest, loaded: {
        source_id: loaded.source_id, preset_id: loaded.preset_id, digest: loaded.digest,
        verification: loaded.verification, container_id: loaded.container_id, started_at: loaded.started_at,
        loaded_at: loaded.loaded_at,
      } },
    }
  }

  onProgress?.('预览开发实例及运行配置')
  const create = await previewUp('create', createRequest)
  const preview = { ...create, name, source: sourceEvidence }
  await onPreview(preview)
  await submit('create', {
    ...createRequest, port: create.port, expected_source_id: source, expected_source_digest: create.source_digest,
    expected_model_policy_hash: create.model_policy_hash, expected_launch_digest: create.launch_digest,
    expected_provider_config_sha256: create.provider_config_sha256,
  })
  const initial = await readInstance()
  const baseline = identity(initial)
  assert.equal(baseline.name, name)
  assert.equal(baseline.source_id, source)
  assert.equal(baseline.agent_id, agentId)
  assert.equal(baseline.profile, 'web')
  assert.equal(baseline.image_id, create.image_id)
  assert.equal(baseline.port, create.port)
  assert.equal(initial.session_preset, create.session_preset)
  assert.ok(baseline.home_directory, '实例缺少独立 HOME')
  assert.equal(initial.home_preserved, true, '实例 HOME 尚未核验')
  assert.equal(initial.workspace_mode, create.workspace_capability?.workspace_mode)
  assert.equal(initial.project_workspace_persistent, true, '开发实例未保留可写工作区')
  assert.equal(initial.business_gateway, true)
  assert.equal(initial.access_mode, create.access_mode)
  assert.equal(initial.identity_mode, create.identity_mode)
  const created = await observe(initial, 'running')

  async function readEntry() {
    const result = await instanceCall('url', { name })
    const entry = new URL(result.url)
    assert.equal(entry.href, new URL(create.web_base_path, origin).href, '业务入口与所选实例或私有网关不一致')
    const response = await fetch(entry, {
      headers: { accept: 'text/html' }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    })
    await response.body?.cancel()
    assert.equal(response.status, 200, `原生业务页面 HTTP ${response.status}`)
    assert.match(response.headers.get('content-type') ?? '', /^text\/html(?:;|$)/i)
    return entry
  }

  onProgress?.('核验实际加载，创建原生会话验证 HOME 持久化')
  const entry = await readEntry()
  const { sessionId } = await native(entry, 'session/create')
  assert.ok(typeof sessionId === 'string' && sessionId, '原生会话创建没有返回 ID')
  async function assertSession() {
    const { items } = await native(entry, 'session/list')
    assert.ok(items.some((item: any) => item.sessionId === sessionId), '新建的原生会话未从当前实例 HOME 读取')
  }
  await assertSession()

  const stop = await instanceCall('preview', { operation: 'stop', name })
  assert.equal(stop.source_id, source)
  assert.equal(stop.observed_state, 'running')
  await submit('stop', { expected_source_id: source, expected_state: stop.observed_state })
  const stoppedRow = await readInstance()
  const stopped = await observe(stoppedRow, 'stopped')
  assert.deepEqual(identity(stoppedRow), baseline, '停止改变了实例登记身份')
  assert.equal(stoppedRow.home_preserved, true, '停止未保留独立 HOME')
  assert.equal(stopped.container.id, created.container.id, '停止观察对象与创建容器不同')

  async function resume(operation: 'start' | 'restart', previous: typeof created) {
    const next = await previewUp(operation)
    assert.equal(next.source_digest, create.source_digest, `${operation} 预览的来源闭包变化`)
    assert.equal(next.port, create.port, `${operation} 预览的端口变化`)
    await submit(operation, {
      model_selection: next.model_selection, expected_source_id: source, expected_source_digest: next.source_digest,
      expected_model_policy_hash: next.model_policy_hash, expected_launch_digest: next.launch_digest,
    })
    const row = await readInstance()
    const result = await observe(row, 'running')
    assert.deepEqual(identity(row), baseline, `${operation} 改变了实例登记身份`)
    assert.equal(result.asset?.loaded.digest, created.asset?.loaded.digest, `${operation} 实际装载摘要变化`)
    assert.notDeepEqual([result.container.id, result.container.started_at], [previous.container.id, previous.container.started_at], `${operation} 后运行代次没有更新`)
    await readEntry()
    await assertSession()
    return result
  }
  const started = await resume('start', created)
  const restarted = await resume('restart', started)
  onProgress?.('已核验停止、启动和重启后同一 HOME 的原生会话与实际 Harness 装载')
  return {
    instance: {
      ...baseline, state: restarted.state, workspace_mode: initial.workspace_mode,
      identity_mode: initial.identity_mode, access_mode: initial.access_mode,
      asset_status: restarted.asset,
    },
    entry, preview, sessionId, lifecycle, observations: { created, stopped, started, restarted },
  }
}
