import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { composeProcessEnvironment } from '../harness-engineering-platform/packages/host/hep-context/contracts/docker-process-environment.ts'
import { inspectStorageOccupancy } from '../harness-engineering-platform/packages/host/hep-context/contracts/temporary-gc.ts'
import { standaloneInstallRoot } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/install-location.mts'
import { managedState } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { retireWorkspaceRuntimeImageReferences } from '../harness-engineering-platform/packages/tooling/hep-deploy/runtime-image-references.mts'
import { persistentOutput } from '../tools/storage.mts'
import { repositoryPaths, repositoryPathsFor, repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { recoverOperationForReport } from '../tools/operation-registry.mts'
import { journeyAgentId, journeyContractVersion } from './journey-contract.mts'
import { readConfigurationHandoff } from './journey-checks.mts'
import { hashMcpConfiguration, readJourneyMcpSnapshot, switchJourneyMcpAddresses } from './journey-mcp-addresses.mts'
import { openJourneyProgress } from './journey-progress.mts'
import { persist } from './journey-stage.mts'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const engineId = /^[a-f0-9]{64}$/
const workspaceLabel = 'io.hep.workspace'
const standaloneLabel = 'io.hep.standalone'
const projectLabel = 'com.docker.compose.project'
export const journeyCleanupReceipt = 'runtime-cleanup.json'

type Labels = Record<string, string>
type Kind = 'container' | 'network' | 'volume'
type Item = { kind: Kind; id: string; labels: Labels; binds?: { Type: string; Source: string }[]; endpoints?: Record<string, unknown>; created?: string; running?: boolean }
type Owner = { key: string; value: string; root: string; prefix: string }
type Options = { root: string; directory: string; apply?: boolean; onlyFailedInstall?: boolean; onlyFailedStandalone?: boolean; onProgress?: (message: string) => void }
type Host = { docker(args: string[]): string; occupied(path: string): boolean; stop(target: Install): void }
type Install = { home: string; installation: string; data: string; program: string; workspaceId?: string; evidence: string; record?: any }

const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false })
const inside = (parent: string, path: string) => path === parent || path.startsWith(parent + sep)
const lines = (s: string) => s.trim().split('\n').filter(Boolean)
const jsonLines = <T,>(s: string) => lines(s).map(line => JSON.parse(line) as T)

function ownedPath(path: string, file = false, sharedModeInPrivateHome = false) {
  const info = stat(path)
  assert.ok(info && (file ? info.isFile() && info.nlink === 1 : info.isDirectory()) && info.uid === process.getuid?.()
    && (info.mode & (sharedModeInPrivateHome ? 0o002 : 0o022)) === 0 && realpathSync(path) === path, `清理路径身份不符 ${path}`)
  return info
}

function read(path: string, sharedModeInPrivateHome = false) {
  if (!stat(path)) return undefined
  ownedPath(path, true, sharedModeInPrivateHome)
  return JSON.parse(readFileSync(path, 'utf8'))
}

const formats: Record<Kind, string> = {
  container: '{"id":{{json .Id}},"labels":{{json .Config.Labels}},"binds":{{json .Mounts}},"running":{{json .State.Running}}}',
  network: '{"id":{{json .Id}},"labels":{{json .Labels}},"endpoints":{{json .Containers}}}',
  volume: '{"id":{{json .Name}},"labels":{{json .Labels}},"created":{{json .CreatedAt}}}',
}

function inspect(host: Host, kind: Kind, ids: string[]): Item[] {
  if (!ids.length) return []
  const rows = jsonLines<Omit<Item, 'kind'>>(host.docker([kind, 'inspect', '--format', formats[kind], ...ids]))
  assert.deepEqual(rows.map(row => row.id).sort(), [...ids].sort(), 'Docker 查询结果与资源身份不一致')
  return rows.map(row => ({ ...row, kind }))
}

function discover(host: Host, owner: Owner) {
  const resources = (['container', 'network', 'volume'] as const).flatMap(kind => {
    const ids = lines(host.docker([kind, 'ls', '--quiet', ...(kind === 'container' ? ['--all', '--no-trunc']
      : kind === 'network' ? ['--no-trunc'] : []), '--filter', `label=${owner.key}=${owner.value}`]))
    assert.ok(ids.every(id => kind === 'volume' ? /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(id) : engineId.test(id)), 'Docker 资源编号无效')
    return inspect(host, kind, ids)
  })
  const containers = new Set(resources.filter(row => row.kind === 'container').map(row => row.id))
  for (const resource of resources) {
    const project = resource.labels?.[projectLabel] ?? ''
    const validProject = owner.key === workspaceLabel ? project.startsWith(owner.prefix) : project === owner.prefix
    assert.ok(resource.labels?.[owner.key] === owner.value && validProject, `Docker 资源项目归属不符 ${resource.id}`)
    if (resource.kind === 'container') {
      const bind = resource.binds?.some(mount => mount.Type === 'bind' && inside(owner.root, mount.Source))
      const workdir = resource.labels['com.docker.compose.project.working_dir'] ?? ''
      assert.ok(bind || inside(owner.root, workdir), `容器未绑定本次隔离安装 ${resource.id}`)
    }
    if (resource.kind === 'network') {
      assert.ok(Object.keys(resource.endpoints ?? {}).every(id => containers.has(id)), `网络仍连接外部容器 ${resource.id}`)
    }
    if (resource.kind === 'volume') {
      const users = lines(host.docker(['container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', 'volume=' + resource.id]))
      assert.ok(users.every(id => containers.has(id)), `数据卷仍被外部容器使用 ${resource.id}`)
    }
  }
  return resources
}

function stop(target: Install) {
  if (!stat(join(target.data, '.hep/state/platform-service/state.json'))) return
  ownedPath(join(target.data, '.hep/state/platform-service/state.json'), true)
  const state = managedState(target.data, target.program)
  if (!state) return
  const environment = readFileSync(`/proc/${state.pid}/environ`, 'utf8').split('\0')
  assert.ok(stat(`/proc/${state.pid}`)?.uid === process.getuid?.() && state.detached
    && environment.includes(`HOME=${target.home}`) && environment.includes(`HARNESS_ASSET_ROOT=${target.data}`)
    && environment.includes(`HARNESS_PROGRAM_ROOT=${target.program}`), '无法确认待停止的进程属于本次私有安装')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(HEP_|HARNESS_|DSH_|PYTHONHOME$|PYTHONPATH$|NODE_PATH$)/.test(key)))
  execFileSync('/bin/bash', ['-c', 'source ./tools/hep-env.sh --inherit && exec ./harness-engineering-platform/packages/tooling/hep-deploy/platform-support/hep platform stop',
  ], { cwd: target.installation, timeout: 45_000, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...env, HOME: target.home, XDG_CONFIG_HOME: join(target.home, '.config'), XDG_DATA_HOME: join(target.home, '.local/share'),
    XDG_CACHE_HOME: join(target.home, '.cache'), XDG_RUNTIME_DIR: join(target.home, '.runtime'), DBUS_SESSION_BUS_ADDRESS: undefined,
  } })
  assert.ok(!managedState(target.data, target.program), '本次私有平台仍在运行')
}

const host: Host = {
  docker(args) {
    const endpoint = process.env.DOCKER_HOST
    assert.ok(!endpoint || endpoint.startsWith('unix:///'), '清理仅支持本地 Docker 套接字')
    const env = { ...composeProcessEnvironment(), DOCKER_CONTEXT: undefined }
    return execFileSync('docker', ['--host', endpoint ?? 'unix:///var/run/docker.sock', ...args], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45_000, maxBuffer: 8 * 1024 * 1024,
    })
  },
  occupied(path) { return inspectStorageOccupancy(path, 'workspace', { docker: host.docker })(path) },
  stop,
}

function children(path: string, allowed: RegExp) {
  if (!stat(path)) return []
  ownedPath(path)
  return readdirSync(path).filter(name => allowed.test(name)).map(name => {
    const file = join(path, name)
    ownedPath(file)
    return file
  })
}

function findInstall(evidence: string, sharedWorkspaceId?: string): Install {
  ownedPath(evidence)
  const home = join(evidence, 'home')
  const installation = join(home, 'hep-lab')
  const program = join(installation, repositoryPaths.platform)
  const record = read(join(evidence, 'result.json'))
  const data = join(installation, repositoryPathsForLayout(record?.release?.directoryLayoutVersion).data)
  if (stat(home)) ownedPath(home)
  for (const path of [installation, program, data]) if (stat(path)) ownedPath(path, false, true)
  if (record?.paths) {
    const paths = record.paths
    assert.ok(paths.evidence === evidence && paths.home === home && paths.installation === installation
      && paths.program === program && paths.data === data, '01 安装回执指向其它安装')
  }
  const descriptor = read(join(data, 'workspace.json'), true)
  const recordedId = record?.journey01Details?.database?.workspaceId ?? record?.install?.database?.workspace_id
  if (recordedId && descriptor) assert.equal(recordedId, descriptor.id, '私有数据库与工作区记录不同')
  // 部分完成时，安装器先在私有路径写入新工作区 ID，再创建该 ID 对应数据库。
  const copiedDescriptor = !recordedId && descriptor?.id === sharedWorkspaceId
  const workspaceId = copiedDescriptor ? undefined : descriptor?.id ?? recordedId
  if (workspaceId) {
    assert.ok(workspaceId.startsWith('workspace-') && uuid.test(workspaceId.slice(10)) && workspaceId !== sharedWorkspaceId,
      '清理不能使用正式工作区或无效的工作区 ID')
  }
  return { home, installation, data, program, workspaceId, evidence, record }
}

async function restoreIfNeeded(root: string, directory: string, installation: Install, apply: boolean) {
  if (!installation.workspaceId || !stat(installation.installation)) return undefined
  const scope = { installation: installation.installation, workspaceId: installation.workspaceId }
  const snapshot = readJourneyMcpSnapshot(scope)
  if (!snapshot) return undefined
  const originalSha256 = hashMcpConfiguration(snapshot.original.value)
  const mockSha256 = hashMcpConfiguration(snapshot.mock)
  const proof = join(directory, 'mcp-address-restoration.json')
  const receipt = read(proof)
  const receiptSha = receipt && createHash('sha256').update(readFileSync(proof)).digest('hex')
  const finalized = read(join(directory, 'runtime-finalization.json'))
  const cleanup = read(join(directory, journeyCleanupReceipt))
  const verifiedInThisCleanup = receiptSha &&
    (finalized?.restoreSha256 === receiptSha || cleanup?.restoreSha256 === receiptSha)
  if (verifiedInThisCleanup && receipt?.state === 'pass' && receipt.workspaceId === scope.workspaceId && receipt.originalSha256 === originalSha256
    && receipt.readbackSha256 === originalSha256 && receipt.mockSha256 === mockSha256) return undefined
  const action = { kind: 'restore-mcp', path: proof }
  if (!apply) return action
  const handoff = readConfigurationHandoff(root, join(directory, 'stages/01.json'), journeyContractVersion)
  assert.equal(dirname(handoff.installationEvidence), installation.evidence, 'MCP 快照属于另一轮安装')
  const { activateHandoff, openPrivatePlatform } = await import('./configuration.mts')
  const { verifyRuntimeProjection } = await import('./instance-journey-native.mts')
  const target = await activateHandoff(handoff)
  const client = await openPrivatePlatform(target.base, target.data, scope.workspaceId)
  const result = await switchJourneyMcpAddresses(client.platform, scope, 'restore')
  const runtimeProjectionRevision = verifyRuntimeProjection(target.data, result.readback)
  await target.assertReady()
  persist(proof, { state: 'pass', ...result.evidence, runtimeProjectionRevision }, root)
  return action
}

function removeDirectory(path: string, runtime: Host) {
  const before = ownedPath(path)
  assert.ok(!runtime.occupied(path), `路径仍被进程或挂载使用，保留现场 ${path}`)
  const after = ownedPath(path)
  assert.ok(after.dev === before.dev && after.ino === before.ino, `待清理目录身份已变化 ${path}`)
  // rm 不跟随树内链接，根目录自身必须通过上面的实体路径检查。
  rmSync(path, { recursive: true })
}

/** 调用方持有 chain.lock。仅处置这轮运行的私有安装、Docker 资源和临时文件。 */
export async function cleanupJourneyRuntime(options: Options, runtime = host) {
  const { root, directory, onlyFailedInstall, onlyFailedStandalone, onProgress } = options
  assert.ok(!(onlyFailedInstall && onlyFailedStandalone), '一次只能回收一个失败阶段')
  const partial = onlyFailedInstall || onlyFailedStandalone
  assert.ok(uuid.test(basename(directory)) && basename(dirname(directory)).endsWith('.logs'), '旅程运行目录身份无效')
  persistentOutput(root, directory)
  ownedPath(directory)
  const stages = join(directory, 'stages')
  const current = read(join(stages, '01.json'))
  const descriptor = join(root, repositoryPathsFor(root).data, 'workspace.json')
  let sharedWorkspaceId: string | undefined
  if (stat(descriptor)) {
    assert.ok(stat(descriptor)?.isFile() && realpathSync(descriptor) === descriptor, '无法确认正式工作区归属')
    sharedWorkspaceId = JSON.parse(readFileSync(descriptor, 'utf8')).id
  }
  const installs = onlyFailedStandalone ? [] : children(join(stages, '01.logs'), uuid).flatMap(path => {
    const evidence = join(path, 'offline-install')
    if (!stat(evidence) || onlyFailedInstall && current?.state === 'pass' && current.runId === basename(path)) return []
    return [findInstall(evidence, sharedWorkspaceId)]
  })
  const standaloneReport = read(join(stages, '10.json'))
  const standaloneStages = onlyFailedInstall ? [] : children(join(stages, '10.logs'), uuid)
    .filter(stage => !(onlyFailedStandalone && standaloneReport?.state === 'pass' && standaloneReport.runId === basename(stage)))
  const standalone = standaloneStages.flatMap(stage => children(stage, /^hep-journey-10-[a-zA-Z0-9]+$/))
  const registered = standaloneStages.flatMap(stage => {
    const report = join(stage, 'standalone-operation.json')
    const record = read(report)
    if (!record) return []
    const { operationId } = record
    const { scratch } = recoverOperationForReport(root, operationId, report, 'standalone-install')
    return [{ operationId, report, scratch }]
  })
  const registeredInstallations = registered.flatMap(batch => batch.scratch.filter(row => row.name === 'installation').map(row => row.path))
  const owners: Owner[] = [
    ...installs.flatMap(item => item.workspaceId ? [{ key: workspaceLabel, value: item.workspaceId, root: item.installation, prefix: 'hep-' + item.workspaceId + '-' }] : []),
    ...[...standalone, ...registeredInstallations].map(scratch => {
      const target = standaloneInstallRoot(journeyAgentId, join(scratch, 'home'))
      const owner = createHash('sha256').update(target).digest('hex')
      return { key: standaloneLabel, value: owner, root: scratch, prefix: `hep-agent-${journeyAgentId}-${owner.slice(0, 12)}` }
    }),
  ]
  assert.equal(new Set(owners.map(owner => owner.value)).size, owners.length, '不同私有安装共用了工作区身份')
  const docker = owners.map(owner => ({ owner, resources: discover(runtime, owner) }))
  const privateInstalls = installs.filter(item => item.workspaceId)
  const imageDocker = (args: string[]) => runtime.docker(['image', ...args])
  const scratchRoots = [...new Set(installs.flatMap(item => {
    const path = item.record?.paths?.temporary
    if (typeof path !== 'string' || !isAbsolute(path) || !stat(path)) return []
    if (dirname(path) === join(root, '.tmp/work') && /^test-[\w-]+$/.test(basename(path))) return [path]
    if (/^hep-offline-install-[a-zA-Z0-9]+$/.test(basename(path))) {
      ownedPath(path)
      const marker = read(join(path, 'journey-scratch-owner.json'))
      if (marker && marker.id === item.record.id && marker.evidence === item.evidence && marker.temporary === path) return [path]
    }
    return []
  }))]
  const directories = [...scratchRoots, ...installs.map(item => item.home), ...standalone,
    ...(partial ? [] : [join(directory, 'operations')])]
    .filter(path => stat(path))
  for (const path of directories) ownedPath(path)
  const restore = []
  for (const item of installs) {
    const action = await restoreIfNeeded(root, directory, item, false)
    if (action) restore.push({ item, action })
  }
  const references = (await Promise.all(privateInstalls.map(item => retireWorkspaceRuntimeImageReferences(item.data, false, imageDocker))))
    .flat().map(({ tag }) => ({ kind: 'image-reference', id: tag }))
  const candidates = [...restore.map(({ action }) => action),
    ...docker.flatMap(group => group.resources.map(({ kind, id }) => ({ kind, id }))),
    ...references,
    ...directories.map(path => ({ kind: 'directory', path })),
    ...registered.flatMap(batch => batch.scratch.flatMap(row => row.actual ? [{ kind: 'directory', path: row.actual }] : []))]
  const removed: typeof candidates = []
  const result = { mode: options.apply ? 'apply' : 'dry-run', candidates, removed }
  if (!options.apply) return result

  for (const { item, action } of restore) {
    await restoreIfNeeded(root, directory, item, true)
    removed.push(action)
  }
  if (!partial) {
    const proof = join(directory, 'mcp-address-restoration.json')
    const restoreSha256 = read(proof)?.state === 'pass'
      ? createHash('sha256').update(readFileSync(proof)).digest('hex') : undefined
    persist(join(directory, journeyCleanupReceipt), { state: 'running', candidates, restoreSha256 }, root)
  }
  for (const item of installs) runtime.stop(item)
  for (const { owner } of docker) {
    const resources = discover(runtime, owner)
    for (const item of resources) {
      onProgress?.(`清理本轮 ${item.kind} ${item.id}`)
      const current = inspect(runtime, item.kind, [item.id])[0]
      assert.deepEqual(current.labels, item.labels, '清理前 Docker 资源归属已变化')
      if (item.kind === 'volume') assert.equal(current.created, item.created, '待清理数据卷已经变化')
      if (item.kind === 'container' && current.running) runtime.docker(['container', 'stop', item.id])
      // Docker 只随容器移除其匿名卷。具名卷仍由标签和外部挂载检查管控。
      runtime.docker([item.kind, 'rm', ...(item.kind === 'container' ? ['--volumes'] : []), item.id])
      removed.push({ kind: item.kind, id: item.id })
    }
    assert.equal(discover(runtime, owner).length, 0, '本轮仍有容器、卷或网络，保留安装目录')
  }
  for (const item of privateInstalls) {
    if (stat(item.home)) assert.ok(!runtime.occupied(item.home), `路径仍被进程或挂载使用，保留现场 ${item.home}`)
    const refs = await retireWorkspaceRuntimeImageReferences(item.data, true, imageDocker)
    removed.push(...refs.map(({ tag }) => ({ kind: 'image-reference', id: tag })))
  }
  for (const path of directories) {
    removeDirectory(path, runtime)
    removed.push({ kind: 'directory', path })
  }
  for (const batch of registered) {
    const result = recoverOperationForReport(root, batch.operationId, batch.report, 'standalone-install', true)
    const leftovers = [...result.retained, ...result.failed]
    assert.ok(!leftovers.length, `独立验收暂存暂不能回收：${leftovers.map(row => row.reason).join('、')}`)
    for (const entry of result.deleted) {
      removed.push({ kind: 'directory', path: batch.scratch.find(row => row.path === entry.path)?.actual ?? entry.path })
    }
  }
  if (!partial) persist(join(directory, journeyCleanupReceipt), { state: 'pass', at: new Date().toISOString(), ...result }, root)
  return result
}

/** 入口可指定报告或其 .logs 目录下的某次运行，适用于自动中断后尚无总报告。 */
export async function gcJourney(root: string, source: string, apply: boolean, onProgress?: Options['onProgress']) {
  const path = resolve(root, source)
  persistentOutput(root, path)
  const input = stat(path)
  if (input) ownedPath(path, input.isFile())
  const archived = input?.isDirectory() || basename(path) === 'report.json' && uuid.test(basename(dirname(path)))
  const directory = archived ? (input?.isDirectory() ? path : dirname(path)) : undefined
  if (!archived) assert.match(path, /\.json$/i, '--journey 须提供旅程 JSON 报告或其运行目录')
  const logs = directory ? dirname(directory) : path.replace(/\.json$/i, '.logs')
  const cursor = read(join(logs, 'chain-progress.json'))
  assert.ok(cursor?.batch?.version === journeyContractVersion && cursor.agentId === journeyAgentId && uuid.test(cursor.runId),
    '找不到当前合同的旅程续跑记录')
  const lock = openJourneyProgress(root, logs, false)
  try {
    const report = directory ? read(join(directory, 'report.json')) : read(path)
    if (report) {
      assert.ok(report.journeyContractVersion === journeyContractVersion && report.suite === 'journeys'
        && !report.journeyScope && uuid.test(report.runId) && report.evidence, '不是当前合同的同批旅程报告')
    }
    const target = directory ?? join(logs, report?.runId ?? lock.runId)
    assert.ok(logs === dirname(target) && (report ? resolve(root, report.evidence) === target : basename(target) === lock.runId),
      '旅程目录与报告或续跑记录不符')
    return await cleanupJourneyRuntime({ root, directory: target, apply, onProgress })
  } finally { lock.release() }
}
