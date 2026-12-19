import { installedRepositoryLayout } from './journey-layout.mts'
import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual, promisify } from 'node:util'
import { sha256File } from '../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'
import { workspaceLocalPath } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { openPrivatePlatform } from './configuration.mts'
import { checkpointEvidence, type readConfigurationHandoff } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { readNativeEvents } from './operations-journey-native.mts'

const run = promisify(execFile)
const digest = /^[a-f0-9]{64}$/
const imageDigest = /^sha256:[a-f0-9]{64}$/
const revision = /^[a-f0-9]{40}$/
const mockAgent = journeyAgentId
const marker = 'HEP-J11-OFFLINE-ACCEPTANCE'
const extensionId = 'security-operations-compositions'
export function componentExtensionPlugin(data: string, generation: string) {
  return workspaceLocalPath(data, 'mcp', 'build-cache', 'component-updates', generation, extensionId, 'plugin.js')
}
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
export const componentAssetStages = ['before', 'business-cold', 'business-rollback', 'data-before-activation', 'data-activated', 'data-rollback'] as const
type Stage = (typeof componentAssetStages)[number]
type Handoff = ReturnType<typeof readConfigurationHandoff>
type Medium = { archive: string, sha256: string, commit: string, generation: string, markerSha256: string }
type Model = { provider: string, model: string, reasoningEffort?: string }
type Status = { status: string, pid: number, birth: string, programRoot: string, dataRoot: string, publicUrl?: string, url?: string, dataExtensionGeneration?: string }

const read = (file: string) => JSON.parse(readFileSync(checkpointEvidence(dirname(file), basename(file)), 'utf8'))

export function readComponentAssetPlan(root: string, planPath: string, handoff: Pick<Handoff, 'releaseId' | 'archiveSha256' | 'workspaceId' | 'sha256'>) {
  const plan = read(resolve(root, planPath))
  const { releaseId, archiveSha256, workspaceId, sha256: sourceReportSha256 } = handoff
  assert.ok(plan.schemaVersion === 1 && plan.releaseId === releaseId && plan.archiveSha256 === archiveSha256
    && plan.workspaceId === workspaceId && plan.sourceReportSha256 === sourceReportSha256, '组件资产计划与正式 01 交接不一致')
  for (const item of [plan.business, plan.data]) {
    assert.ok(typeof item?.archive === 'string' && resolve(item.archive) === item.archive && realpathSync(item.archive) === item.archive
      && statSync(item.archive).isFile() && digest.test(item.sha256) && digest.test(item.generation) && revision.test(item.commit)
      && digest.test(item.markerSha256) && sha256File(item.archive) === item.sha256, '组件标记计划未绑定本机两份实际更新介质')
  }
  const original = plan.original
  assert.ok(/^zz-test-10-[a-z0-9-]+$/.test(original?.name) && new RegExp(`^business:${mockAgent}@[a-f0-9]{40}$`).test(original.source)
    && imageDigest.test(original.image) && digest.test(original.containerId) && /^session-[a-z0-9-]+$/.test(original.sessionId)
    && typeof original.requestId === 'string' && original.requestId && /^\d+:\d+$/.test(original.homeIdentity)
    && typeof original.trace === 'string' && digest.test(original.traceSha256) && typeof original.model?.provider === 'string'
    && typeof original.model?.model === 'string' && digest.test(original.mcpRevision), '组件运维计划缺少已核对实例、模型、MCP 与原生会话身份')
  const events = read(resolve(root, original.trace))
  assert.ok(Array.isArray(events) && events.length && hash(JSON.stringify(events)) === original.traceSha256
    && events.some(event => event.type === 'user/message' && event.data?.source?.rpcId === original.requestId), '组件运维计划缺少原生业务 Trace 原件')
  return { original: original as { name: string, source: string, image: string, containerId: string, sessionId: string, requestId: string,
    homeIdentity: string, traceSha256: string, model: Model, mcpRevision: string }, events,
    business: plan.business as Medium, data: plan.data as Medium }
}

function liveExtensions(status: Status, data: string) {
  const selected = readFileSync(`/proc/${status.pid}/environ`, 'utf8').split('\0')
  const field = (name: string) => selected.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1)
  const extensions = JSON.parse(field('HARNESS_MANAGER_EXTENSIONS') ?? '[]')
  const plugin = extensions.find((item: { id: string }) => item.id === extensionId)
  const generation = field('HARNESS_DATA_EXTENSION_GENERATION')
  assert.ok(generation === status.dataExtensionGeneration && plugin?.disabled === false
    && typeof plugin.name === 'string' && plugin.name.startsWith(`${data}/`) && basename(plugin.name) === 'plugin.js'
    && realpathSync(plugin.name) === plugin.name && statSync(plugin.name).isFile(), '实际平台进程没有绑定有效数据扩展入口')
  const path = join(dirname(plugin.name), `${marker}.json`)
  return { generation: generation ?? null, plugin: plugin.name as string, markerSha256: statSync(path, { throwIfNoEntry: false })?.isFile()
    ? hash(readFileSync(checkpointEvidence(data, path.slice(data.length + 1)))) : null }
}

export async function createComponentAssetObserver({ root, handoff, planPath, output, archives }: {
  root: string, handoff: Handoff, planPath: string, output: string, archives?: { business?: string, data?: string },
}) {
  const plan = readComponentAssetPlan(root, planPath, handoff)
  const { original, business, data: dataMedium, events } = plan
  if (archives) {
    assert.ok(archives.business && archives.data && resolve(root, archives.business) === business.archive
      && resolve(root, archives.data) === dataMedium.archive, '组件观察计划的更新介质与本次命令不一致')
  }
  const { data, program } = handoff.installation.paths
  const binding = handoff.installation.journey01Details['installation-handoff']
  const base = new URL(binding.base), gateway = new URL(binding.businessOrigin), bridge = dockerBridgeAddress()
  assert.ok(base.protocol === 'http:' && base.hostname === bridge && Number(base.port) >= 1024 && base.port !== '18120'
    && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash
    && gateway.protocol === 'http:' && gateway.hostname === bridge && Number(gateway.port) >= 1024 && gateway.port !== '18120'
    && gateway.origin !== base.origin && gateway.pathname === '/' && !gateway.username && !gateway.password && !gateway.search && !gateway.hash,
  '只允许在原 01 本机隔离平台和业务网关观测组件')
  const originalEntry = new URL(`/agents/${mockAgent}/instances/${original.name}/`, gateway)
  const save = (name: string, payload: unknown) => writeFileSync(join(output, name), JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  const originalBusiness = installedRepositoryLayout(dirname(program)).business
  const actualGit = async (repository: string) => (await run('git', ['-C', repository, 'rev-parse', 'HEAD'], { timeout: 8000 })).stdout.trim()
  const { business_agents: baseBusiness, data: baseData } = handoff.installation.release.repositories
  const containerFormat = '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"startedAt":{{json .State.StartedAt}},"workspace":{{json (index .Config.Labels "io.hep.workspace")}},"instance":{{json (index .Config.Labels "io.hep.instance")}},"mounts":{{json .Mounts}}}'
  async function container(id: string) {
    assert.match(id, digest)
    return JSON.parse((await run('docker', ['container', 'inspect', '--format', containerFormat, id], { timeout: 15_000 })).stdout)
  }
  let baselineExtension: ReturnType<typeof liveExtensions> | undefined
  let stageIndex = 0

  async function proveBusinessMount(platform: Awaited<ReturnType<typeof openPrivatePlatform>>['platform']) {
    const source = `business:${mockAgent}@${business.commit}`
    const name = `zz-test-11-component-${randomUUID().slice(0, 8)}`
    const inspect = (payload: unknown) => platform('instances/detail', payload)
    const call = <T,>(method: string, payload: unknown): Promise<T> => platform(`instances/${method}`, payload)
    const request = { name, source, operation: 'create', model_selection: original.model, business_control: true,
      identity_mode: 'development', access_mode: 'anonymous', retention_class: 'ephemeral' }
    verifyMcpAssetPublication(await platform('mcp/configuration'), data, bridge!, original.mcpRevision)
    const preview = await call<any>('preview', request), { plan: launch } = preview
    assert.ok(await actualGit(originalBusiness) === business.commit && preview.name === name && launch?.source_id === source
      && launch.image_id === original.image && imageDigest.test(launch.business_control?.source_digest)
      && imageDigest.test(launch.launch_digest) && digest.test(preview.model_policy_hash) && isDeepStrictEqual(preview.model_selection, original.model),
    '组件业务标记实例的预览未绑定已应用 Git 来源、已核对镜像与模型')
    const creation = { operation: 'create', name, operation_id: randomUUID() }
    save('component-business-create-intent.json', { ...creation, source, image: original.image, workspaceId: handoff.workspaceId })
    const started = await instanceOperation(call, creation, { submit: { ...request, ...creation, port: launch.port,
      expected_source_id: source, expected_source_digest: launch.business_control.source_digest, expected_launch_digest: launch.launch_digest,
      expected_model_policy_hash: preview.model_policy_hash, expected_provider_config_sha256: preview.provider_config_sha256 } })
    assert.ok(started.ok, started.error?.message ?? '组件业务标记实例未取得创建回执')
    try {
      let row: any
      for (let attempt = 0; attempt < 12; attempt++) {
        row = (await inspect({ name })).instance
        if (row?.state === 'running' && row.asset_status?.status === 'current' && row.asset_status.loaded?.verification === 'runtime-observer') break
        await delay(750)
      }
      const loaded = row?.asset_status?.loaded
      assert.ok(row?.name === name && row.source_id === source && row.source_ref === `git:${business.commit}` && row.state === 'running'
        && row.asset_status?.status === 'current' && loaded?.verification === 'runtime-observer' && loaded.source_id === source
        && loaded.digest === row.asset_status.current_digest, '组件业务标记实例实际未装载更新后的 Git 版本')
      const observed = await container(loaded.container_id)
      const mount = observed.mounts.find((entry: any) => entry.Destination === '/work/harness/workspace')
      assert.ok(observed.workspace === handoff.workspaceId && observed.instance === name && observed.image === original.image && observed.running
        && loaded.started_at === observed.startedAt && mount?.Type === 'bind' && mount.RW === false, '标记资产未处于本轮容器的只读 Harness 挂载')
      const remotePath = `/work/harness/workspace/${marker}.md`
      const { stdout } = await run('docker', ['container', 'exec', observed.id, 'sha256sum', '--', remotePath], { timeout: 15_000 })
      const actual = stdout.split(/\s/, 1)[0]
      assert.equal(actual, business.markerSha256, '运行容器中的标记文件和同批更新介质字节不同')
      return { source, image: observed.image, runtimeId: observed.id, loadedDigest: loaded.digest, mount: '/work/harness/workspace',
        path: remotePath, sha256: actual, creation }
    } finally {
      const preview = await call<any>('preview', { name, operation: 'delete' })
      assert.ok(preview.name === name && preview.source_id === source && /^(?:[a-f0-9]{32}|legacy:[a-f0-9]{64})$/.test(preview.instance_id),
        '标记实例的清理对象发生变化，保留现场')
      const deletion = { operation: 'delete', name, operation_id: randomUUID() }
      const removed = await instanceOperation(call, deletion, { submit: { ...deletion, expected_source_id: source, expected_instance_id: preview.instance_id } })
      const { stdout } = await run('docker', ['container', 'ls', '-a', '--filter', `label=io.hep.workspace=${handoff.workspaceId}`,
        '--filter', `label=io.hep.instance=${name}`, '--format', '{{.ID}}'], { timeout: 15_000 })
      assert.ok(removed.ok && !(await call<any>('registrations', {})).instances.some((entry: any) => entry.name === name)
        && !stdout.trim(), '标记实例未完成受控清理')
      save('component-business-cleanup.json', { ...deletion, source, removed: true })
    }
  }

  return async (stage: Stage, status: Status) => {
    assert.equal(stage, componentAssetStages[stageIndex++], '组件标记观察阶段不能重排或跳过')
    console.error(`阶段：回读离线组件的实际装载与原生会话 ${stage}`)
    const live = managedState(data, program)
    assert.ok(status.status === 'running' && status.programRoot === program && status.dataRoot === data && live?.phase === 'running'
      && status.pid === live.pid && status.birth === live.birth && (status.publicUrl ?? status.url) === base.href
      && ownsPort(live.pid, base.hostname, Number(base.port)) && ownsPort(live.pid, gateway.hostname, Number(gateway.port)), '组件观测须来自当前原私有平台进程')
    const { platform } = await openPrivatePlatform(base, data, handoff.workspaceId)
    const [{ instance }, { url }, observedEvents, businessCommit, dataCommit] = await Promise.all([
      platform('instances/detail', { name: original.name }), platform('instances/url', { name: original.name }), readNativeEvents(originalEntry, original.sessionId),
      actualGit(originalBusiness), actualGit(data),
    ])
    const oldHome = join(data, '.hep/state/instances', original.name, 'dsh-home')
    assert.ok(instance.name === original.name && instance.state === 'running' && instance.source_id === original.source && instance.image_id === original.image
      && instance.asset_status?.loaded?.container_id === original.containerId && instance.home_directory === oldHome
      && realpathSync(oldHome) === oldHome && url === originalEntry.href && Array.isArray(observedEvents), '组件更新改变了原业务实例或运行代次')
    const { dev, ino } = statSync(oldHome, { bigint: true })
    const indexed = new Map(observedEvents.map((event: any) => [event.seq, event]))
    assert.ok(`${dev}:${ino}` === original.homeIdentity && events.every(event => isDeepStrictEqual(indexed.get(event.seq), event)), '组件更新未保留原业务 HOME 或原生 Trace')
    assert.equal(businessCommit, stage === 'business-cold' ? business.commit : baseBusiness.commit)
    assert.equal(dataCommit, stage === 'data-before-activation' || stage === 'data-activated' ? dataMedium.commit : baseData.commit)
    const extension = liveExtensions(status, data)
    if (stage === 'before') baselineExtension = extension
    if (stage === 'data-activated') {
      assert.deepEqual(extension, { generation: dataMedium.generation,
        plugin: componentExtensionPlugin(data, dataMedium.generation), markerSha256: dataMedium.markerSha256 },
      '数据标记未由当前运行平台的已激活扩展代次提供')
    } else {
      assert.deepEqual(extension, baselineExtension, '原扩展版本被提前启用、替换或未恢复')
      assert.equal(extension.markerSha256, null, '未激活或回滚阶段仍加载候选标记制品')
    }
    const mounted = stage === 'business-cold' ? await proveBusinessMount(platform) : undefined
    save(`component-asset-${stage}.json`, { stage, releaseId: handoff.releaseId, workspaceId: handoff.workspaceId,
      sourceReportSha256: handoff.sha256, platform: { pid: live.pid, birth: live.birth, base: base.href }, businessCommit, dataCommit,
      original: { name: original.name, source: original.source, runtimeId: original.containerId, gateway: originalEntry.href, homeIdentity: `${dev}:${ino}`,
        sessionId: original.sessionId, requestId: original.requestId, traceSha256: original.traceSha256, eventCount: events.length }, extension,
      ...(mounted ? { mounted } : {}) })
  }
}
