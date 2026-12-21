import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { readGatewayProjection } from '../harness-engineering-platform/packages/host/hep-instances/contracts/route-projection.ts'
import { instanceContainerName } from '../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { isCodeOnlyModelBinding, isCodeOnlyModelRoute } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/workflow-model-route.ts'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { openPrivatePlatform } from './configuration.mts'
import { readDeliveryHandoff } from './delivery-journey-handoff.mts'
import { fixedDeliverySource } from './delivery-journey-hosted.mts'
import { checkpointEvidence } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { observeOperationsTrace, readOperationsHandoff } from './operations-journey-handoff.mts'
import { readNativeEvents } from './operations-journey-native.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const digest = /^sha256:[a-f0-9]{64}$/
const mockTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const containerFormat = '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"startedAt":{{json .State.StartedAt}},"workspace":{{json (index .Config.Labels "io.hep.workspace")}},"instance":{{json (index .Config.Labels "io.hep.instance")}}}'
type Handoff = ReturnType<typeof readDeliveryHandoff> | ReturnType<typeof readOperationsHandoff>
type Operation = 'stop' | 'start' | 'restart' | 'reload' | 'delete' | 'create'
type FormalHandoff = ReturnType<typeof readOperationsHandoff>

function readHostedUpstream(root: string, path: string): Handoff {
  const file = resolve(root, path)
  const report = JSON.parse(readFileSync(checkpointEvidence(dirname(file), basename(file)), 'utf8'))
  return report.journeyScope === '10' ? readOperationsHandoff(root, file) : readDeliveryHandoff(root, file)
}

/** 新建代次的闭包包含新运行代次和端口，需要单独回查固定业务资产。 */
export function recreatedHostedAsset(row: any, container: { id: string, startedAt: string }, detail: any,
  expected: { source: string, sourceRef: string, evaluatedSourceDigest: string, model: { provider: string, model: string, reasoningEffort?: string } }) {
  const { asset_status: asset } = row
  const loaded = asset?.loaded
  const model = row.model_policy?.default
  assert.ok(row.source_id === expected.source && row.source_ref === expected.sourceRef && row.state === 'running'
    && detail?.source_id === expected.source && detail.digest === `sha256:${expected.evaluatedSourceDigest}`
    && asset?.status === 'current' && digest.test(asset.current_digest) && loaded?.verification === 'runtime-observer'
    && loaded.source_id === expected.source && loaded.digest === asset.current_digest && digest.test(loaded.files_digest)
    && digest.test(loaded.configuration_digest) && loaded.container_id === container.id && loaded.started_at === container.startedAt
    && model?.provider === expected.model.provider && model?.model === expected.model.model && model?.reasoningEffort === expected.model.reasoningEffort,
  '重建后未确认固定业务源码、已评测 Harness、模型配置或实际装载代次')
  return { loadedDigest: loaded.digest as string, configurationDigest: loaded.configuration_digest as string,
    filesDigest: loaded.files_digest as string, evaluatedSourceDigest: detail.digest as string }
}

/** 正式 10 接收其最终托管重部署原件。08/09 仅用于隔离诊断。 */
export function readHostedLifecycleSource(handoff: Handoff, path: string) {
  const directory = dirname(path)
  assert.equal(checkpointEvidence(directory, 'hosted-business.json'), path)
  const evidenceSha256: Record<string, string> = {}
  const read = (file: string) => {
    const bytes = readFileSync(checkpointEvidence(directory, file))
    evidenceSha256[file] = sha256(bytes)
    return JSON.parse(bytes.toString('utf8'))
  }
  const delivered = read('hosted-business.json')
  const planned = read('hosted-preview.json')
  const requested = read('hosted-operation.json')
  const operation = read('hosted-start.json')
  const runtime = read('hosted-runtime.json')
  const { business, source, image, workspaceId, loadedDigest, containerId } = delivered
  const name = business?.instance
  const operationType = requested.operation as 'create' | 'restart'
  assert.match(name, /^zz-test-10-[a-z0-9-]+$/, '运维演练只允许本轮创建的 zz-test-10- 实例')
  assert.equal(source, handoff.selection.version.sourceId)
  const { variantId, tag } = fixedDeliverySource(source)
  const codeOnly = handoff.selection.computeRoute === 'code-only'
  assert.equal(Boolean(variantId), codeOnly, '固定变体与正式运维模型类型不一致')
  if (codeOnly) {
    assert.ok(isCodeOnlyModelBinding(runtime.model) && business?.invocation === 'none' && business.modelCalls === 0
      && /^[a-f0-9]{64}$/.test(business.modelReceiptSha256) && /^[a-f0-9]{64}$/.test(business.workflowReceiptSha256),
    '低算力托管重部署缺少本机主模型或零模型调用回执')
  } else assert.ok(!isCodeOnlyModelRoute(runtime.model), '普通托管交付的模型与运维范围不一致')
  assert.equal(image, handoff.selection.image)
  assert.equal(workspaceId, handoff.workspaceId)
  assert.match(containerId, /^[a-f0-9]{64}$/)
  assert.match(loadedDigest, digest)
  assert.ok(runtime.name === name && runtime.source === source && runtime.workspaceId === workspaceId && runtime.image === image
    && runtime.containerId === containerId && runtime.loadedDigest === loadedDigest && runtime.entry === business.gatewayUrl
    && requested.name === name && ['create', 'restart'].includes(operationType) && requested.source === source && requested.workspaceId === workspaceId
    && requested.image === image && isDeepStrictEqual(requested.model, runtime.model)
    && Number.isSafeInteger(requested.port) && requested.port >= 1024 && requested.port <= 65535
    && (runtime.port === undefined || runtime.port === requested.port) && operation.name === name
    && operation.operation_id === requested.operation_id && operation.operation === operationType && operation.ok === true
    && planned.name === name && planned.source === source && (planned.sourceRef ?? `git:${tag}`) === handoff.selection.version.sourceRef
    && planned.image === image && planned.imageFingerprint === handoff.selection.imageFingerprint
    && planned.evaluatedSourceDigest === handoff.selection.version.candidateSha256,
  '托管业务回执与同次创建或重启、实际容器或正式评测版本不符')
  assert.ok(business.sourceId === source && business.imageId === image && business.harnessContainerId === containerId
    && business.harnessDigest === loadedDigest && business.replyVerified === true && business.turnEnd === 'completed'
    && business.modelError === false && /^session-[a-z0-9-]+$/i.test(business.sessionId) && typeof business.requestId === 'string'
    && business.tool?.name === mockTool && business.tool.assetId === 9106 && business.tool.hostname === 'mock-app'
    && business.tool.simulated === true && business.tool.sideEffect === false,
  '托管原始会话必须成功读取一次固定模拟资产 9106')
  if ('delivery' in handoff) {
    const finalized = handoff.delivery.hosted, archived = handoff.hostedBusiness
    assert.ok(finalized.instanceId === name && finalized.runtimeId === containerId && finalized.image === image && finalized.loadedDigest === loadedDigest
      && archived?.sessionId === business.sessionId && archived.requestId === business.requestId && archived.entry === runtime.entry
      && archived.original?.hosted === evidenceSha256['hosted-business.json'] && archived.original?.operation === evidenceSha256['hosted-operation.json']
      && delivered.sourceDigest === `sha256:${handoff.selection.version.candidateSha256}` && planned.sourceDigest === delivered.sourceDigest,
    '仅可使用正式 10 最终托管重部署的原始回执')
  }
  return { name: name as string, source: source as string, image: image as string, workspaceId: workspaceId as string,
    loadedDigest: loadedDigest as string, containerId: containerId as string, entry: runtime.entry as string,
    model: runtime.model as { provider: string, model: string, reasoningEffort?: string }, sessionId: business.sessionId as string,
    requestId: business.requestId as string, operationId: requested.operation_id as string, operationType, port: requested.port as number, evidenceSha256 }
}

export async function runHostedLifecycle(options: { handoff: Handoff, businessPath: string, output: string,
  execute?: boolean, recreate?: boolean, enableFeedback?: boolean, resumeRecreate?: string, afterPortConflict?: string, progress?: (message: string) => void }) {
  const { handoff, businessPath, output, execute, recreate, enableFeedback, resumeRecreate, afterPortConflict, progress } = options
  assert.ok(!recreate || execute, '删除重建须显式选择 --execute --recreate')
  assert.ok(!resumeRecreate || execute && recreate, '只允许显式继续本轮已删除的同名实例重建')
  assert.ok(!afterPortConflict || resumeRecreate, '只有已确认原端口冲突的同名恢复允许另选内部端口')
  assert.ok(!enableFeedback || execute && recreate && 'delivery' in handoff && !resumeRecreate, '反馈模式须在正式 10 后实际停止并同名重建')
  const binding = readHostedLifecycleSource(handoff, businessPath)
  const { name, source, image, workspaceId, model, sessionId, requestId, loadedDigest, port } = binding
  const traceBusiness = { agentId: journeyAgentId, sessionId, requestId,
    deliveredAt: ('delivery' in handoff ? handoff.hostedBusiness?.deliveredAt : undefined) ?? Date.now(),
    model: { provider: model.provider, name: model.model } }
  function platformBinding() {
    if ('delivery' in handoff) return handoff.platform
    const harness = handoff.source.source.source.source.source
    return { ...harness.source.instance, base: harness.development.environment.base, mcpRevision: harness.development.environment.mcpRevision }
  }
  const { data, program, mcpRevision, base: address } = platformBinding()
  const base = new URL(address)
  const entry = new URL(binding.entry)
  const bridge = dockerBridgeAddress()
  const live = managedState(data, program)
  assert.ok(base.protocol === 'http:' && base.hostname === bridge && Number(base.port) >= 1024 && base.port !== '18120'
    && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash
    && live?.phase === 'running' && live.host === base.hostname && live.port === Number(base.port)
    && new URL(live.publicUrl ?? live.url).href === base.href && ownsPort(live.pid, live.host, live.port), '需使用同批本机隔离平台')
  assert.ok(entry.protocol === 'http:' && entry.hostname === bridge && Number(entry.port) >= 1024 && entry.port !== '18120'
    && entry.origin !== base.origin && !entry.username && !entry.password && !entry.search && !entry.hash
    && entry.pathname === `/agents/security-operations-expert/instances/${name}/` && ownsPort(live.pid, entry.hostname, Number(entry.port)),
  '原生会话入口须属于同批隔离平台进程')
  const installed = await exec('git', ['rev-parse', '--verify', 'HEAD'], { cwd: program, timeout: 8000 })
  assert.equal(installed.stdout.trim(), handoff.selection.version.programCommit, '实际程序提交与正式评测版本不同')
  const home = join(data, '.hep/state/instances', name, 'dsh-home')
  assert.equal(realpathSync(home), home, '仅允许操作本轮未链接的实例 HOME')
  const homeIdentity = () => {
    const { dev, ino } = statSync(home, { bigint: true })
    return `${dev}:${ino}`
  }
  const initialHome = homeIdentity()
  mkdirSync(output, { mode: 0o700 })
  const evidenceSha256: Record<string, string> = {}
  const save = (file: string, value: unknown) => {
    const bytes = JSON.stringify(value, null, 2) + '\n'
    writeFileSync(join(output, file), bytes, { mode: 0o600, flag: 'wx' })
    if (file !== 'result.json') evidenceSha256[file] = sha256(bytes)
  }
  const { platform } = await openPrivatePlatform(base, data, workspaceId)
  const verifyLocalMock = async () => verifyMcpAssetPublication(await platform('mcp/configuration'), data, bridge!, mcpRevision)
  const call = <T,>(method: string, body: unknown): Promise<T> => platform(`instances/${method}`, body)
  const creation = { source, business_control: true, access_mode: 'anonymous', identity_mode: 'development', model_selection: model,
    ...(enableFeedback ? { feedback_mode: true } : {}) }
  const result = { kind: 'same-batch-hosted-operations-probe', status: 'fail', sourceJourney: 'delivery' in handoff ? '10' : handoff.journey,
    sourceReportSha256: handoff.sha256, releaseId: handoff.releaseId, archiveSha256: handoff.archiveSha256, workspaceId,
    binding, evidenceSha256, observations: [] as unknown[], operations: [] as unknown[], previousAttemptSha256: undefined as string | undefined,
    portConflictAttemptSha256: undefined as string | undefined, internalPortChange: undefined as { from: number, to: number } | undefined,
    finishedAt: '', error: '', retained: true }
  let originalEvents: any[] | undefined
  let ownedContainer = binding.containerId
  let runtimePort = port
  function feedbackBinding(expected: boolean) {
    const route = readGatewayProjection(data).find(item => item.name === name && item.workspace_id === workspaceId
      && item.agent_id === journeyAgentId && item.source_id === source)
    const control = route?.business_control as { feedback_mode?: boolean, runtime_generation?: string, source_digest?: string } | undefined
    assert.ok(control && (control.feedback_mode === true) === expected && /^[a-f0-9]{32}$/.test(control.runtime_generation ?? '')
      && digest.test(control.source_digest ?? ''), '实例实际网关反馈模式或运行绑定与本次运维计划不一致')
    return { enabled: expected, runtimeGeneration: control.runtime_generation!, sourceDigest: control.source_digest! }
  }
  async function observe(label: string, expectedState: 'running' | 'stopped') {
    const { instance: row } = await call<any>('detail', { name })
    assert.ok(row?.name === name && row.source_id === source && row.source_ref === handoff.selection.version.sourceRef
      && row.home_directory === home && row.home_preserved === true && row.image_id === image && row.state === expectedState
      && row.business_gateway === true && row.access_mode === 'anonymous' && row.identity_mode === 'development' && row.port === runtimePort && homeIdentity() === initialHome,
    `${label} 实例登记、来源、运行状态或 HOME 与正式托管回执不同`)
    const { stdout } = await exec('docker', ['container', 'inspect', '--format', containerFormat, instanceContainerName(row, name)], { timeout: 15_000 })
    const container = JSON.parse(stdout)
    assert.ok(container.workspace === workspaceId && container.instance === name && container.image === image
      && container.running === (expectedState === 'running'), `${label} 实际容器越过本次范围`)
    let trace, assets
    if (expectedState === 'running') {
      const asset = row.asset_status, loaded = asset?.loaded
      assert.ok(asset?.status === 'current' && loaded?.verification === 'runtime-observer' && loaded.source_id === source
        && loaded.digest === asset.current_digest && loaded.container_id === container.id
        && loaded.started_at === container.startedAt, `${label} 实际装载版本或容器代次不一致`)
      if (label === 'recreate') {
        assets = recreatedHostedAsset(row, container, await platform('agents/business/detail', { source }), { source,
          sourceRef: handoff.selection.version.sourceRef, evaluatedSourceDigest: handoff.selection.version.candidateSha256, model })
      } else {
        assert.equal(loaded.digest, loadedDigest, `${label} 改变了原托管运行闭包`)
        assets = { loadedDigest, configurationDigest: loaded.configuration_digest, filesDigest: loaded.files_digest }
      }
      assert.equal((await call<any>('url', { name })).url, entry.href)
      const rows = await readNativeEvents(entry, sessionId)
      assert.ok(rows, `${label} 未取得原生会话事件`)
      if (!originalEvents) {
        originalEvents = observeOperationsTrace(rows, traceBusiness).events
        save('hosted-original-trace.json', originalEvents)
      }
      const retained = new Map(rows.map(event => [event.seq, event]))
      assert.ok(originalEvents.every(event => isDeepStrictEqual(retained.get(event.seq), event)), `${label} 原始业务轮次变化`)
      trace = { sessionId, requestId, eventCount: originalEvents.length, sha256: sha256(JSON.stringify(originalEvents)) }
    }
    const feedback = enableFeedback && (label === 'original' || label === 'recreate') ? feedbackBinding(label === 'recreate') : undefined
    const observation = { label, state: expectedState, container, assets, trace, homeIdentity: initialHome, port: row.port,
      ...(feedback ? { feedback } : {}) }
    result.observations.push(observation)
    save(`hosted-${label}.json`, observation)
    ownedContainer = container.id
    return observation
  }

  async function operation(kind: Operation, choosePort = false, label: string = kind) {
    await verifyLocalMock()
    const preview = await call<any>('preview', { operation: kind, name,
      ...(kind === 'create' ? { ...creation, ...(choosePort ? {} : { port: runtimePort }) }
        : kind === 'start' || kind === 'restart' ? { source, model_selection: model } : {}) })
    const { plan } = preview
    assert.equal(preview.name, name)
    assert.equal(preview.operation, kind)
    assert.equal(plan?.source_id ?? preview.source_id, source)
    if (choosePort) {
      assert.ok(kind === 'create' && Number.isSafeInteger(plan?.port) && plan.port >= 1024 && plan.port <= 65535 && plan.port !== port,
        '未获得可用于同名恢复的另一内部端口')
      runtimePort = plan.port
      result.internalPortChange = { from: port, to: runtimePort }
    }
    assert.equal(plan?.port ?? preview.port, runtimePort, '运维预览改变了正式实例端口')
    if (kind === 'reload') {
      assert.ok(plan?.image_id === image && plan.current_asset_digest === loadedDigest && digest.test(plan.generation_digest)
        && digest.test(plan.launch_digest), '重载预览与原实际装载或运行镜像不符')
    } else if (kind === 'start' || kind === 'restart' || kind === 'create') {
      assert.ok(plan?.image_id === image && (plan.source_ref ?? `git:${source.split('@')[1]}`) === handoff.selection.version.sourceRef
        && plan.image_build_fingerprint === handoff.selection.imageFingerprint && isDeepStrictEqual(preview.model_selection, model)
        && digest.test(plan.launch_digest) && digest.test(plan.business_control?.source_digest), '启动或重建预览与交付来源不符')
    }
    if (kind === 'create' && enableFeedback) assert.ok(plan.business_control?.feedback_mode === true
      && preview.identity_mode === 'development' && preview.access_mode === 'anonymous', '同名重建预览未开启开发实例反馈模式')
    const expected = { expected_source_id: source }
    const body = kind === 'delete' ? { ...expected, expected_instance_id: preview.instance_id }
      : kind === 'stop' ? { ...expected, expected_state: preview.observed_state }
      : kind === 'reload' ? { ...expected, expected_asset_digest: plan.current_asset_digest, expected_generation_digest: plan.generation_digest,
        expected_launch_digest: plan.launch_digest, expected_model_policy_hash: preview.model_policy_hash }
      : { ...expected, source, model_selection: model,
        ...(kind === 'create' ? { ...creation, port: runtimePort, expected_provider_config_sha256: preview.provider_config_sha256 } : {}),
        expected_launch_digest: plan.launch_digest, expected_source_digest: plan.business_control.source_digest, expected_model_policy_hash: preview.model_policy_hash }
    if (kind === 'delete') {
      assert.match(preview.instance_id, /^(?:[a-f0-9]{32}|legacy:[a-f0-9]{64})$/, '删除须绑定本轮真实实例 ID')
      assert.ok(preview.retention?.home === '保留' && preview.retention.sessions === '保留在实例 HOME', '删除预览未保证保留原 HOME 和会话')
      if (enableFeedback) {
        const { instance } = await call<any>('detail', { name })
        assert.ok(instance.name === name && instance.state === 'stopped' && instance.source_id === source
          && instance.home_directory === home && homeIdentity() === initialHome, '启用反馈前只能删除已确认停止且仍持有原 HOME 的同源实例')
      }
    }
    if (kind === 'stop') assert.equal(preview.observed_state, 'running')
    const target = { operation: kind, name, operation_id: randomUUID() }
    save(`hosted-${label}-submitted.json`, { ...target, body })
    progress?.(`${name} ${kind} ${target.operation_id}`)
    const submittedAt = Date.now()
    let lastMessage = '', lastNotice = 0
    const receipt = await instanceOperation(call, target, { submit: { ...target, ...body },
      onProgress(message) {
        const now = Date.now()
        if (message === lastMessage && now - lastNotice < 15_000) return
        progress?.(`${name} ${kind} · ${message} · ${Math.floor((now - submittedAt) / 1000)} 秒`)
        lastMessage = message
        lastNotice = now
      } })
    const durable = await call<any>('operation', target)
    save(`hosted-${label}-receipt.json`, { ...target, state: durable.state, ok: durable.result?.ok, status: durable.result?.status,
      ...(receipt.status === 'unknown' ? { clientState: 'unknown' } : {}) })
    assert.ok(durable.state === 'responded' && durable.operation_id === target.operation_id && durable.name === name
      && durable.operation === kind && durable.result?.ok === true && (receipt.ok === true || receipt.status === 'unknown'),
    receipt.error?.message ?? `${kind} 缺少持久成功回执`)
    result.operations.push(target)
  }

  async function verifyDeleted() {
    const { instances } = await call<any>('registrations', {})
    const { stdout } = await exec('docker', ['container', 'ls', '-a', '--filter', `label=io.hep.workspace=${workspaceId}`,
      '--filter', `label=io.hep.instance=${name}`, '--format', '{{.ID}}'], { timeout: 15_000 })
    assert.ok(Array.isArray(instances) && !instances.some((item: any) => item.name === name) && !stdout.trim()
      && lstatSync(home).isDirectory() && homeIdentity() === initialHome, '删除须清除本实例注册和容器且保留原 HOME')
    save('hosted-delete.json', { registrationAbsent: true, containerAbsent: true, homeIdentity: initialHome })
  }

  async function restoreDeleted(path: string) {
    const dir = dirname(path)
    assert.equal(checkpointEvidence(dir, 'result.json'), path)
    const bytes = readFileSync(path), previous = JSON.parse(bytes.toString('utf8'))
    const recorded = (file: string) => JSON.parse(readFileSync(checkpointEvidence(dir, file), 'utf8'))
    const { port: _port, operationType, ...original } = binding
    assert.ok(previous.kind === result.kind && previous.status === 'fail' && previous.sourceReportSha256 === handoff.sha256
      && previous.releaseId === handoff.releaseId && previous.archiveSha256 === handoff.archiveSha256 && previous.workspaceId === workspaceId
      && (previous.binding?.operationType ?? 'create') === operationType
      && Object.entries(original).every(([key, value]) => isDeepStrictEqual(previous.binding?.[key], value))
      && /业务模型设置正在保存或实例正在启动/.test(previous.error)
      && isDeepStrictEqual(previous.operations?.map((entry: any) => entry.operation), ['stop', 'start', 'restart', 'reload', 'delete']),
    '仅可继续同次已完成运维步骤、明确因模型锁失败的隔离重建')
    const initial = previous.observations?.find((entry: any) => entry.label === 'original')
    const removed = recorded('hosted-delete.json')
    assert.ok(initial?.homeIdentity === initialHome && initial.port === port && recorded('hosted-reload.json').homeIdentity === initialHome
      && removed.registrationAbsent === true && removed.containerAbsent === true && removed.homeIdentity === initialHome,
    '保留的 HOME 或原实例端口与删除前不同')
    const events = recorded('hosted-original-trace.json')
    assert.ok(initial.trace?.sessionId === sessionId && initial.trace.requestId === requestId
      && initial.trace.sha256 === sha256(JSON.stringify(events)), '删除前的原生业务 Trace 摘要与交接不一致')
    observeOperationsTrace(events, traceBusiness)
    originalEvents = events
    save('hosted-original-trace.json', events)
    for (const target of previous.operations) {
      assert.equal(target.name, name)
      const durable = await call<any>('operation', target)
      assert.ok(durable.state === 'responded' && durable.operation_id === target.operation_id && durable.name === name
        && durable.operation === target.operation && durable.result?.ok === true, '上一轮生命周期回执已失效')
    }
    const failed = recorded('hosted-create-receipt.json')
    assert.ok(failed.name === name && failed.operation === 'create' && failed.state === 'responded' && failed.ok === false)
    const target = { name, operation: 'create', operation_id: failed.operation_id }
    const failure = await call<any>('operation', target)
    assert.ok(failure.state === 'responded' && failure.name === name && failure.operation_id === failed.operation_id
      && failure.operation === 'create' && failure.result?.ok === false
      && /业务模型设置正在保存或实例正在启动/.test(failure.result.error?.message), '上一次 create 未得到明确终止的模型锁失败回执')
    if (afterPortConflict) {
      const retryDir = dirname(afterPortConflict)
      assert.equal(checkpointEvidence(retryDir, 'result.json'), afterPortConflict)
      const retryBytes = readFileSync(afterPortConflict), retry = JSON.parse(retryBytes.toString('utf8'))
      const conflict = JSON.parse(readFileSync(checkpointEvidence(retryDir, 'hosted-create-receipt.json'), 'utf8'))
      assert.ok(retry.kind === result.kind && retry.status === 'fail' && retry.sourceReportSha256 === handoff.sha256
        && retry.previousAttemptSha256 === sha256(bytes) && retry.binding?.name === name && conflict.name === name
        && conflict.state === 'responded' && conflict.ok === false, '端口冲突回执不能接续此前的同名恢复')
      const occupied = await call<any>('operation', { name, operation: 'create', operation_id: conflict.operation_id })
      assert.ok(occupied.state === 'responded' && occupied.result?.ok === false
        && String(occupied.result.error?.message).includes(`端口 ${port} 已由其它 DSH 实例保留`), '未从实例管理读取原端口冲突的最终回执')
      result.portConflictAttemptSha256 = sha256(retryBytes)
    }
    await verifyDeleted()
    result.previousAttemptSha256 = sha256(bytes)
    await operation('create', Boolean(afterPortConflict))
    assert.notEqual((await observe('recreate', 'running')).container.id, recorded('hosted-reload.json').container.id)
    result.status = 'restored'
    return result
  }

  let lock: number | undefined
  const lockPath = join(dirname(businessPath), '.hosted-lifecycle.lock')
  try {
    if (execute) lock = openSync(lockPath, 'wx', 0o600)
    const mockRevision = await verifyLocalMock()
    save('hosted-mcp-scope.json', { mockRevision, source: 'ai-soc-master', tool: mockTool, assetId: 9106, readOnly: true })
    const prior = await call<any>('operation', { operation: binding.operationType, name, operation_id: binding.operationId })
    assert.ok(prior.state === 'responded' && prior.name === name && prior.operation_id === binding.operationId
      && prior.operation === binding.operationType && prior.result?.ok === true && prior.result.requested_source_id === source,
    '原托管创建或重启缺少对本次固定来源的持久操作回执')
    if (resumeRecreate) return await restoreDeleted(resumeRecreate)
    const original = await observe('original', 'running')
    assert.equal(original.container.id, binding.containerId, '本次运维演练不能复用其他代次的托管交付快照')
    if (!execute) { result.status = 'ready'; return result }
    await operation('stop')
    assert.equal((await observe('stop', 'stopped')).container.id, original.container.id, '停止了不同的容器对象')
    await operation('start')
    const started = await observe('start', 'running')
    assert.notEqual(started.container.startedAt, original.container.startedAt)
    await operation('restart')
    const restarted = await observe('restart', 'running')
    assert.notEqual(restarted.container.startedAt, started.container.startedAt)
    await operation('reload')
    const reloaded = await observe('reload', 'running')
    if (recreate) {
      if (enableFeedback) {
        await operation('stop', false, 'stop-before-recreate')
        assert.equal((await observe('stop-before-recreate', 'stopped')).container.id, reloaded.container.id, '反馈重建前停止了不同的运行代次')
      }
      await operation('delete')
      await verifyDeleted()
      const removedContainer = ownedContainer
      await operation('create')
      assert.notEqual((await observe('recreate', 'running')).container.id, removedContainer)
    }
    result.status = recreate ? 'pass' : 'partial'
    return result
  } catch (error) {
    result.error = publicOutput((error as Error).message).split('\n', 1)[0]
    throw error
  } finally {
    if (lock !== undefined) { closeSync(lock); unlinkSync(lockPath) }
    result.finishedAt = new Date().toISOString()
    save('result.json', result)
  }
}

/** 只接受正式 10 同实例从起始代次到反馈重建的完整原件。 */
export function readHostedLifecycleEvidence(file: string, handoff: FormalHandoff) {
  const directory = dirname(file)
  assert.equal(checkpointEvidence(directory, 'result.json'), file)
  const bytes = readFileSync(file)
  const receipt = JSON.parse(bytes.toString('utf8'))
  const archived = handoff.hostedBusiness
  const { hosted } = handoff.delivery
  assert.ok(receipt.kind === 'same-batch-hosted-operations-probe' && receipt.status === 'pass' && receipt.sourceJourney === '10'
    && typeof receipt.finishedAt === 'string' && Number.isFinite(Date.parse(receipt.finishedAt))
    && receipt.sourceReportSha256 === handoff.sha256 && receipt.releaseId === handoff.releaseId && receipt.archiveSha256 === handoff.archiveSha256
    && receipt.workspaceId === handoff.workspaceId && receipt.binding?.name === hosted.instanceId && receipt.binding.containerId === hosted.runtimeId
    && receipt.binding.image === hosted.image && receipt.binding.loadedDigest === hosted.loadedDigest && receipt.binding.source === handoff.selection.version.sourceId
    && archived?.sessionId === receipt.binding.sessionId && archived.requestId === receipt.binding.requestId
    && archived.original?.hosted === receipt.binding.evidenceSha256?.['hosted-business.json']
    && archived.original?.operation === receipt.binding.evidenceSha256?.['hosted-operation.json'], '托管生命周期不属于正式 10 的最终交付及原始业务')
  const read = (name: string) => {
    const raw = readFileSync(checkpointEvidence(directory, name))
    assert.equal(sha256(raw), receipt.evidenceSha256?.[name], '托管生命周期原件摘要变化')
    return JSON.parse(raw.toString('utf8'))
  }
  const stages = ['original', 'stop', 'start', 'restart', 'reload', 'stop-before-recreate', 'recreate']
  const actions = ['stop', 'start', 'restart', 'reload', 'stop-before-recreate', 'delete', 'create']
  assert.deepEqual(receipt.operations?.map((item: any) => item.operation), ['stop', 'start', 'restart', 'reload', 'stop', 'delete', 'create'])
  assert.equal(new Set(receipt.operations.map((item: any) => item.operation_id)).size, actions.length)
  for (const [index, label] of actions.entries()) {
    const submitted = read(`hosted-${label}-submitted.json`), result = read(`hosted-${label}-receipt.json`), target = receipt.operations[index]
    assert.ok(submitted.name === hosted.instanceId && submitted.operation === target.operation && submitted.operation_id === target.operation_id
      && submitted.body?.expected_source_id === handoff.selection.version.sourceId && result.operation_id === target.operation_id
      && result.name === submitted.name && result.operation === target.operation && result.state === 'responded' && result.ok === true,
    '托管生命周期缺少同一操作的提交和持久回执')
    if (label === 'create') assert.ok(submitted.body.feedback_mode === true && submitted.body.identity_mode === 'development')
  }
  const observations = stages.map(stage => read(`hosted-${stage}.json`))
  assert.deepEqual(receipt.observations, observations)
  const [original, stopped, started, restarted, reloaded, safeStop, recreated] = observations
  const removed = read('hosted-delete.json')
  const trace = read('hosted-original-trace.json')
  const scoped = observeOperationsTrace(trace, { ...archived!, deliveredAt: Date.parse(receipt.finishedAt) })
  assert.ok(scoped.delivered.requestId === archived!.requestId && original.trace.sha256 === sha256(JSON.stringify(trace))
    && original.trace.eventCount === trace.length && original.trace.sessionId === archived!.sessionId
    && observations.every((item, index) => item.label === stages[index] && item.homeIdentity === original.homeIdentity && item.port === original.port
      && item.container.workspace === handoff.workspaceId && item.container.instance === hosted.instanceId && item.container.image === hosted.image
      && (index === 1 || index === 5 ? item.state === 'stopped' && item.container.running === false && item.trace === undefined
        : item.state === 'running' && item.container.running === true && isDeepStrictEqual(item.trace, original.trace)))
    && stopped.container.id === original.container.id && safeStop.container.id === reloaded.container.id && original.container.id === hosted.runtimeId
    && started.container.startedAt !== original.container.startedAt && restarted.container.startedAt !== started.container.startedAt
    && removed.homeIdentity === original.homeIdentity && removed.registrationAbsent === true && removed.containerAbsent === true
    && recreated.container.id !== reloaded.container.id && original.feedback?.enabled === false && recreated.feedback?.enabled === true
    && /^[a-f0-9]{32}$/.test(recreated.feedback.runtimeGeneration) && digest.test(recreated.feedback.sourceDigest)
    && recreated.assets?.evaluatedSourceDigest === `sha256:${handoff.selection.version.candidateSha256}`, '托管生命周期缺少真实代次、原 Trace、HOME 或反馈保留证据')
  return { path: file, sha256: sha256(bytes), original, recreated, trace: checkpointEvidence(directory, 'hosted-original-trace.json'),
    evidenceSha256: receipt.evidenceSha256, binding: receipt.binding }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { handoff: { type: 'string' }, 'hosted-business': { type: 'string' },
      output: { type: 'string' }, execute: { type: 'boolean' }, recreate: { type: 'boolean' }, 'enable-feedback': { type: 'boolean' },
      'resume-recreate': { type: 'string' }, 'after-port-conflict': { type: 'string' } } })
    assert.ok(values.handoff && values['hosted-business'] && values.output, '须提供 --handoff、--hosted-business 和 --output')
    const result = await runHostedLifecycle({ handoff: readHostedUpstream(root, values.handoff), businessPath: resolve(root, values['hosted-business']),
      output: resolve(root, values.output), execute: values.execute, recreate: values.recreate, enableFeedback: values['enable-feedback'],
      ...(values['resume-recreate'] ? { resumeRecreate: resolve(root, values['resume-recreate']) } : {}),
      ...(values['after-port-conflict'] ? { afterPortConflict: resolve(root, values['after-port-conflict']) } : {}), progress: console.error })
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(publicOutput((error as Error).message).split('\n', 1)[0])
    process.exitCode = 1
  }
}
