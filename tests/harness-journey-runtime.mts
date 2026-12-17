import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { managedRuntimeFileRoot } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/instance-assets.ts'
import { probeInstanceSession } from './instance-journey-native.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { mockAssetDetailPrompt } from './mock-asset-followup.mts'

const mockAgent = journeyAgentId
const mockSource = `business:${mockAgent}`
const mockTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const sha256 = /^sha256:[a-f0-9]{64}$/
const execute = promisify(execFile)
const digest = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`

type ModelSelection = { provider: string; model: string; reasoningEffort?: string }
type Loaded = { digest: string; source_id: string; preset_id: string; verification: string; container_id: string; started_at: string; loaded_at: string }
type AssetState = { status: string; current_digest: string; loaded: Loaded; changed_files?: { path: string; change: string }[] }
type Instance = { name: string; source_id: string; agent_id: string; image_id: string; port: number; profile: string;
  home_directory: string; state: string; workspace_mode: string; identity_mode: string; access_mode: string; asset_status: AssetState }
type Handoff = { base: string; entry: string; program: string; data: string; workspaceId: string; agentId: string;
  sessionId: string; requestId: string; instance: Instance; preview: { model_selection: ModelSelection } }
type Target = { base: URL; gatewayOrigin: string; program: string; data: string; workspaceId: string; imageId: string }
type SourceFile = { path: string; sha256: string }
type Fixture = { toolName: string; probePath: string; marker: string; prompt: string; fixtureId?: string;
  skillPath?: string;
  originalHarness?: { schema_version?: string };
  mounts: { source: string; target: string }[];
  files?: (SourceFile & { before: { sha256: string | null } })[];
  rebuiltOutputs?: (SourceFile & { before: { sha256: string | null } })[];
  emittedPath?: string; manifest?: { sha256: string | null }; pendingBuild?: { receipt?: { esm_sha256: string } };
  read?(path: string): Promise<{ sha256: string | null }> }
type Context = { platform(method: string, payload?: unknown): Promise<any>; target: Target; handoff: Handoff; fixture: Fixture;
  progress?(message: string): void; save?(name: string, evidence: unknown): void }
type ReloadPreview = { current_asset_digest: string; generation_digest: string; image_id: string; launch_digest: string; asset_status: AssetState }
type RuntimeOperation = { operation: 'reload' | 'restart'; name: string; operation_id: string; expectedAssetDigest?: string; observedAssetDigest?: string }
type RuntimeResult = { name?: string; launch_digest?: string; asset_status?: AssetState; business_control?: { source_digest?: string } }

const projectionPath = '/opt/harness-business/business.patch.yml'
const fileHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const byPath = (left: { path: string }, right: { path: string }) => left.path.localeCompare(right.path)

// 观察器的完整装载闭包包含实例为当前来源生成的绑定，来源 CAS 和装载回执因此各有摘要。
async function loadedClosure({ handoff, fixture }: Context, expectedDigest: string) {
  const directory = dirname(handoff.instance.home_directory)
  const assets = managedRuntimeFileRoot(directory, fixture.originalHarness?.schema_version)
  const expected = JSON.parse(await readFile(join(assets, 'asset-load', 'expected.json'), 'utf8'))
  assert.ok(expected.digest === expectedDigest && expected.source_id === mockSource && expected.preset_id === mockAgent
    && sha256.test(expected.configuration_digest) && Array.isArray(expected.source_files), '原生观察器没有绑定所需的源文件闭包')
  const files = expected.source_files as SourceFile[]
  assert.ok(files.every(file => file.path.startsWith('/') && /^[a-f0-9]{64}$/.test(file.sha256))
    && new Set(files.map(file => file.path)).size === files.length, '观察器源文件闭包含无效条目')
  const projection = await readFile(join(directory, 'business.patch.yml'), 'utf8')
  assert.equal(fileHash(projection), files.find(file => file.path === projectionPath)?.sha256,
    '实际业务绑定投影与装载闭包不一致')
  const matches = [...projection.matchAll(/^([ \t]+sourceDigest:[ \t]*)(sha256:[a-f0-9]{64})([ \t]*\r?)$/gm)]
  assert.equal(matches.length, 1, '未找到唯一的实例业务来源绑定')
  return { files: files.filter(file => file.path !== projectionPath).toSorted(byPath),
    configurationDigest: expected.configuration_digest as string, businessSourceDigest: matches[0][2],
    projectionShapeSha256: fileHash(projection.replace(matches[0][0], `${matches[0][1]}SOURCE_DIGEST${matches[0][3]}`)) }
}

function mountedHarnessPath(path: string, mounts: Fixture['mounts']) {
  const mount = mounts.find(({ source }) => source.endsWith('/') ? path.startsWith(source) : path === source)
  return mount ? mount.target + path.slice(mount.source.length) : undefined
}

function expectedHarnessEdits(fixture: Fixture) {
  assert.ok(fixture.files?.length && fixture.emittedPath && fixture.pendingBuild?.receipt?.esm_sha256, '缺少本轮受控构建输入和制品摘要')
  return [...fixture.files, ...(fixture.rebuiltOutputs ?? []), { path: fixture.emittedPath, before: { sha256: null }, sha256: fixture.pendingBuild.receipt.esm_sha256 }]
    .flatMap(file => {
      assert.match(file.path, /^dsh(?:-home)?\/[.\w/-]+$/u)
      assert.ok(!file.path.split('/').includes('..') && /^[a-f0-9]{64}$/.test(file.sha256), '本轮改动未绑定受控文件')
      const path = mountedHarnessPath(file.path, fixture.mounts)
      // 独立于加载范围的知识输入由受控编译回执验证。
      return path ? [{ path, sha256: file.sha256, previous: file.before.sha256 }] : []
    })
}

function verifyCandidateClosure(fixture: Fixture, baseline: Awaited<ReturnType<typeof loadedClosure>>, actual: Awaited<ReturnType<typeof loadedClosure>>) {
  assert.equal(actual.configurationDigest, baseline.configurationDigest, '候选改变了实例原运行配置')
  assert.equal(actual.projectionShapeSha256, baseline.projectionShapeSha256, '实例业务绑定发生了超出来源摘要的变化')
  const expected = new Map(baseline.files.map(file => [file.path, file.sha256]))
  for (const { path, sha256: hash, previous } of expectedHarnessEdits(fixture)) {
    assert.equal(expected.get(path) ?? null, previous, `编辑前装载字节与工作树不一致 ${path}`)
    expected.set(path, hash)
  }
  assert.deepEqual(actual.files, [...expected].map(([path, sha256]) => ({ path, sha256 })).toSorted(byPath), '已装载候选含额外变动或缺少本轮制品')
}

function verifiedEntry({ handoff, target, fixture }: Context) {
  const { instance } = handoff
  assert.ok(/^zz-test-03-[a-z0-9-]+$/.test(instance.name) && instance.source_id === mockSource
    && handoff.agentId === mockAgent && /^session-[a-z0-9-]+$/.test(handoff.sessionId), '04 仅操作 03 交接的 Mock 开发实例')
  assert.deepEqual([target.base.href, target.program, target.data, target.workspaceId, target.imageId],
    [handoff.base, handoff.program, handoff.data, handoff.workspaceId, instance.image_id], '04 目标与 03 私有安装不符')
  const gateway = new URL(target.gatewayOrigin), entry = new URL(handoff.entry)
  assert.ok(gateway.protocol === 'http:' && ['127.0.0.1', dockerBridgeAddress()].includes(gateway.hostname)
    && Number(gateway.port) > 1024 && gateway.port !== '18120' && gateway.href === `${gateway.origin}/`
    && entry.href === new URL(`/agents/${mockAgent}/instances/${instance.name}/`, gateway).href, '04 仅允许本机私有业务网关')
  assert.ok(/^api\/hep-uat\/j04-[a-z0-9]{8,32}$/.test(fixture.probePath) && fixture.toolName === mockTool
    && /^HEP-J04-[A-Z0-9]{8,32}$/.test(fixture.marker) && !fixture.prompt.includes(fixture.marker), '04 需要固定的无副作用工作流夹具')
  return entry
}

async function native(entry: URL, method: string, request: unknown, timeout = 30_000) {
  const rpcId = randomUUID()
  const response = await fetch(new URL(`api/${method}`, entry), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { origin: entry.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }),
  })
  assert.equal(response.status, 200, `原生 ${method} HTTP ${response.status}`)
  const envelope = await response.json()
  assert.ok(envelope.rpcId === rpcId && envelope.result?.ok, `原生 ${method} 未取得对应成功回执`)
  return envelope.result.value
}

async function events(entry: URL, sessionId: string): Promise<any[]> {
  const page = await native(entry, 'session/events', { address: { kind: 'session', sessionId }, maxMessages: 100 })
  assert.ok(Array.isArray(page.records) && !page.hasMore, '原生会话事件超出本次可核验窗口')
  return page.records.map((row: any) => row.event)
}

async function originalTrace(entry: URL, handoff: Handoff) {
  const rows = await events(entry, handoff.sessionId)
  const initial = rows.find(row => row.type === 'user/message' && row.data?.source?.rpcId === handoff.requestId)
  const end = initial && rows.find(row => row.type === 'turn/end' && row.seq > initial.seq)
  assert.equal(end?.data?.reason?.kind, 'completed', '03 原始业务请求和结束事件必须同时可读')
  return { sessionId: handoff.sessionId, requestId: handoff.requestId, eventCount: rows.length,
    lastSequence: rows.at(-1)?.seq, traceDigest: digest(rows) }
}

async function inspectGeneration(loaded: Loaded, target: Target, name: string) {
  const format = '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"started_at":{{json .State.StartedAt}},"workspace":{{json (index .Config.Labels "io.hep.workspace")}},"instance":{{json (index .Config.Labels "io.hep.instance")}}}'
  assert.match(loaded.container_id, /^[a-f0-9]{64}$/, '实际装载回执未绑定容器')
  const output = await execute('docker', ['container', 'inspect', '--format', format, loaded.container_id], { cwd: target.program, timeout: 15_000 })
  const container = JSON.parse(output.stdout)
  assert.deepEqual(container, { id: loaded.container_id, image: target.imageId, running: true, started_at: loaded.started_at,
    workspace: target.workspaceId, instance: name }, '运行时观察回执与实际 Docker 代次不符')
  return container
}

async function observe(context: Context, assetStatus: 'current' | 'pending_reload', expectedDigest: string) {
  const { platform, target, handoff } = context
  const entry = verifiedEntry(context), baseline = handoff.instance, name = baseline.name
  const [detail, registered, trace] = await Promise.all([
    platform('instances/detail', { name }), platform('instances/url', { name }), originalTrace(entry, handoff),
  ])
  assert.equal(registered.url, entry.href, '实例业务网关地址发生变化')
  const row = detail.instance, asset = row?.asset_status
  assert.ok(row?.state === 'running' && row.home_preserved === true && row.business_gateway === true, '实例未保留运行状态或独立 HOME')
  const identity = (({ name, source_id, agent_id, port, home_directory, image_id, profile, workspace_mode, identity_mode, access_mode }) =>
    ({ name, source_id, agent_id, port, home_directory, image_id, profile, workspace_mode, identity_mode, access_mode }))(baseline)
  assert.deepEqual(Object.fromEntries(Object.keys(identity).map(key => [key, row[key]])), identity, '04 操作改变了实例登记身份')
  assert.deepEqual(row.model_policy?.default, handoff.preview.model_selection, '04 操作改变了业务模型路由')
  assert.equal(asset?.status, assetStatus, '实际装载状态与本步预期不符')
  const actual = asset?.loaded as Loaded
  assert.ok(actual?.verification === 'runtime-observer' && actual.source_id === mockSource && actual.preset_id === mockAgent
    && actual.digest === expectedDigest && Date.parse(actual.loaded_at) >= 0 && sha256.test(asset.current_digest), '实际加载缺少对应来源或摘要')
  const { digest, source_id, preset_id, verification, container_id, started_at, loaded_at } = actual
  const loaded = { digest, source_id, preset_id, verification, container_id, started_at, loaded_at }
  if (assetStatus === 'current') assert.equal(asset.current_digest, loaded.digest)
  const [container, home] = await Promise.all([inspectGeneration(loaded, target, name), stat(baseline.home_directory, { bigint: true })])
  assert.ok(home.isDirectory(), '原实例 HOME 目录不可读')
  return { identity, state: row.state, model: row.model_policy.default as ModelSelection, entry: entry.href, trace,
    home: { device: String(home.dev), inode: String(home.ino) }, container, loaded, currentDigest: asset.current_digest as string, assetStatus }
}

async function previewReload(context: Context) {
  const { platform, handoff, target } = context, name = handoff.instance.name
  const result = await platform('instances/preview', { operation: 'reload', name }), plan = result.plan
  assert.ok(result.operation === 'reload' && result.name === name && plan.source_id === mockSource && plan.desired_source_id === mockSource
    && plan.port === handoff.instance.port && plan.image_id === target.imageId && /^[a-f0-9]{64}$/.test(result.model_policy_hash)
    && [plan.current_asset_digest, plan.generation_digest, plan.launch_digest].every(value => sha256.test(value)), '重载预览与目标实例、镜像或版本不一致')
  assert.deepEqual(result.model_selection, handoff.preview.model_selection, '重载预览中的模型与已登记配置不一致')
  const { current_asset_digest, generation_digest, image_id, launch_digest, asset_status } = plan as ReloadPreview
  return { current_asset_digest, generation_digest, image_id, launch_digest, asset_status, modelPolicyHash: result.model_policy_hash as string }
}

function reloadRequest(plan: Awaited<ReturnType<typeof previewReload>>, digest = plan.current_asset_digest) {
  return { expected_source_id: mockSource, expected_asset_digest: digest, expected_generation_digest: plan.generation_digest,
    expected_launch_digest: plan.launch_digest, expected_model_policy_hash: plan.modelPolicyHash }
}

async function readSettledOperation(context: Context, intent: RuntimeOperation) {
  const { operation_id, name, operation } = intent
  assert.ok(name === context.handoff.instance.name && ['reload', 'restart'].includes(operation)
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operation_id), '运行操作意图与 03 交接实例不符')
  const requested = { operation_id, name, operation }
  const result = await context.platform('instances/operation', requested).catch(() => undefined)
  assert.ok(result?.state === 'responded' && result.operation_id === operation_id && result.name === name
    && result.operation === operation && typeof result.result?.ok === 'boolean', `实例操作 ${operation_id} 的结果尚未确认`)
  return { ...requested, ok: result.result.ok as boolean }
}

async function submitRuntimeOperation(context: Context, intent: RuntimeOperation, payload: Record<string, unknown>) {
  const { operation, name, operation_id } = intent
  const target = { operation, name, operation_id }
  const call = (endpoint: string, body: unknown) => context.platform(`instances/${endpoint}`, body)
  let previous = ''
  const receipt = await instanceOperation(call, target, { submit: { ...target, ...payload }, onProgress(message) {
    if (message !== previous) context.progress?.(`${operation} · ${message}`)
    previous = message
  } })
  const durable = await readSettledOperation(context, intent)
  assert.equal(receipt.ok, durable.ok, '执行结果与持久回执不一致')
  return receipt as typeof receipt & { value?: { value?: RuntimeResult } }
}

async function workflowProbe(entry: URL, fixture: Fixture) {
  const response = await fetch(new URL(fixture.probePath, entry), { redirect: 'error', signal: AbortSignal.timeout(15_000) })
  const json = response.headers.get('content-type')?.includes('application/json')
  const value = json ? await response.json() : (await response.body?.cancel(), undefined)
  return { httpStatus: response.status, active: response.status === 200 && value?.marker === fixture.marker && value?.label === '静态样例资产' }
}

function retained(before: Awaited<ReturnType<typeof observe>>, after: Awaited<ReturnType<typeof observe>>) {
  assert.deepEqual(after.trace, before.trace, '04 操作改变了 03 原生会话日志')
  assert.deepEqual(after.home, before.home, '04 操作替换了实例持久 HOME')
}

/** 编辑前只有读请求，用原生业务轨迹和实际容器固定可恢复状态。 */
export async function captureHarnessRuntime(context: Context) {
  const { handoff, fixture, save } = context, entry = verifiedEntry(context), digest = handoff.instance.asset_status.loaded.digest
  const [observed, preview, probe, idle, closure] = await Promise.all([
    observe(context, 'current', digest), previewReload(context), workflowProbe(entry, fixture),
    native(entry, 'session/wait', { sessionId: handoff.sessionId, timeoutMs: 3000, maxMessages: 1 }),
    loadedClosure(context, digest),
  ])
  assert.equal(idle.reason, 'idle', '交接实例的原生业务任务仍在执行')
  // 失败恢复后原来源可以在新的运行代次中生效。阶段 03 的来源/角色、HOME 和原请求仍须吻合。
  const { source_id, preset_id, verification } = handoff.instance.asset_status.loaded
  assert.deepEqual([observed.loaded.source_id, observed.loaded.preset_id, observed.loaded.verification],
    [source_id, preset_id, verification], '编辑前运行形态与 03 交接不符')
  assert.equal(preview.current_asset_digest, digest, '编辑前来源已经变化，请核对原交接')
  assert.equal(probe.active, false, '本次测试工作流在编辑前已存在')
  const baseline = { observed, preview, probe, closure, idle: true }
  save?.('runtime-baseline.json', baseline)
  return baseline
}

/** 用真实预览令牌执行重载，核对失败拒绝与运行代次，并在重启后再读取工作流。 */
export async function runHarnessReload(context: Context & { previous: Awaited<ReturnType<typeof captureHarnessRuntime>>;
  assetBuild?: { emittedPath: string; esmSha256: string } }) {
  const { handoff, previous, fixture, save, progress, platform, assetBuild } = context
  const name = handoff.instance.name, entry = verifiedEntry(context)
  if (assetBuild) assert.deepEqual([assetBuild.emittedPath, assetBuild.esmSha256], [fixture.emittedPath, fixture.pendingBuild?.receipt?.esm_sha256],
    '构建证据与本次工作流制品不符')
  const staleDigest = previous.preview.current_asset_digest
  const call = (endpoint: string, payload: unknown) => platform(`instances/${endpoint}`, payload)
  const receipts: (RuntimeOperation & { result?: { ok: boolean; status?: string; rejected?: boolean } })[] = []
  async function submit(operation: 'reload' | 'restart', request: Record<string, unknown>) {
    const expectedAssetDigest = typeof request.expected_asset_digest === 'string' ? request.expected_asset_digest : undefined
    const intent = { operation, name, operation_id: randomUUID(), ...(expectedAssetDigest ? { expectedAssetDigest } : {}) }
    const index = receipts.push(intent) - 1
    save?.('runtime-operations.json', receipts)
    const receipt = await submitRuntimeOperation(context, intent, request)
    const rejected = !receipt.ok && /资产来源或运行代次已变化/.test(receipt.error?.message ?? '')
    const load = receipt.value?.value?.asset_status
    if (receipt.ok && load?.status === 'current' && sha256.test(load.loaded?.digest)) receipts[index].observedAssetDigest = load.loaded.digest
    receipts[index].result = { ok: receipt.ok, status: receipt.status, rejected }
    save?.('runtime-operations.json', receipts)
    return { receipt, rejected }
  }
  progress?.('读取修改后的重载预览，并用编辑前真实摘要验证过期操作会被拒绝')
  const candidate = await previewReload(context)
  assert.notEqual(candidate.current_asset_digest, staleDigest, '本轮编辑与构建未改变当前 Harness 来源摘要')
  assert.equal(candidate.generation_digest, previous.preview.generation_digest, '构建期间实例运行代次意外变化')
  assert.equal(candidate.asset_status.status, 'pending_reload', '只保存和构建后应标记待重载')
  const staleAttempt = await submit('reload', reloadRequest(candidate, staleDigest))
  assert.ok(staleAttempt.rejected, `旧摘要未收到预期拒绝 · ${staleAttempt.receipt.error?.message ?? staleAttempt.receipt.status ?? ''}`)
  const [protectedState, protectedProbe] = await Promise.all([observe(context, 'pending_reload', staleDigest), workflowProbe(entry, fixture)])
  retained(previous.observed, protectedState)
  assert.deepEqual(protectedState.container, previous.observed.container, '拒绝过期重载后原容器发生变化')
  assert.equal(protectedState.currentDigest, candidate.current_asset_digest, '拒绝过期重载后候选发生变化')
  assert.equal(protectedProbe.active, false, '失败操作已提前激活待重载的工作流')
  save?.('runtime-stale-reload.json', { staleDigest, candidateDigest: candidate.current_asset_digest, protectedState, protectedProbe, rejected: true })

  progress?.('重新预览并重载同一开发实例，核对真正装载的候选版本')
  const fresh = await previewReload(context), current = fresh.current_asset_digest
  assert.equal(current, candidate.current_asset_digest, '重新预览前候选已发生变化')
  assert.equal(fresh.generation_digest, candidate.generation_digest, '重新预览前原运行代次已发生变化')
  const reload = await submit('reload', reloadRequest(fresh))
  assert.ok(reload.receipt.ok, `重载失败 · ${reload.receipt.error?.message ?? reload.receipt.status ?? ''}`)
  const receipt = reload.receipt.value?.value
  const loadedDigest = receipt?.asset_status?.loaded?.digest ?? ''
  assert.ok(receipt?.name === name && receipt.launch_digest === fresh.launch_digest && receipt.asset_status?.status === 'current'
    && receipt.asset_status.current_digest === loadedDigest && sha256.test(loadedDigest), '重载回执没有绑定本次预览或实际装载')
  const [reloaded, liveProbe, closure, reloadedPreview] = await Promise.all([
    observe(context, 'current', loadedDigest), workflowProbe(entry, fixture), loadedClosure(context, loadedDigest), previewReload(context),
  ])
  verifyCandidateClosure(fixture, previous.closure, closure)
  assert.equal(closure.businessSourceDigest, receipt.business_control?.source_digest, '业务来源投影与实际注册回执不一致')
  assert.equal(reloadedPreview.current_asset_digest, loadedDigest, '重载回执与同一实例的最新来源读取不一致')
  assert.notDeepEqual(reloaded.container, protectedState.container, '重载未产生新运行代次')
  assert.ok(liveProbe.active, `重载后原生工作流探针未生效 · HTTP ${liveProbe.httpStatus}`)
  retained(previous.observed, reloaded)

  progress?.('重启后重新核对候选摘要、原生工作流和 03 会话')
  const restart = await call('preview', { operation: 'restart', name })
  assert.ok(restart.name === name && restart.operation === 'restart' && restart.plan?.source_id === mockSource
    && restart.plan.port === handoff.instance.port && restart.plan.image_id === handoff.instance.image_id
    && sha256.test(restart.plan.business_control?.source_digest) && sha256.test(restart.plan.launch_digest)
    && /^[a-f0-9]{64}$/.test(restart.model_policy_hash), '重启预览未固定当前来源、镜像和配置')
  assert.deepEqual(restart.model_selection, handoff.preview.model_selection)
  const restartedReceipt = await submit('restart', { model_selection: restart.model_selection, expected_source_id: mockSource,
    expected_source_digest: restart.plan.business_control.source_digest, expected_launch_digest: restart.plan.launch_digest,
    expected_model_policy_hash: restart.model_policy_hash })
  assert.ok(restartedReceipt.receipt.ok, `重启失败 · ${restartedReceipt.receipt.error?.message ?? restartedReceipt.receipt.status ?? ''}`)
  const [restarted, restartProbe, restartedClosure] = await Promise.all([
    observe(context, 'current', loadedDigest), workflowProbe(entry, fixture), loadedClosure(context, loadedDigest),
  ])
  assert.deepEqual(restartedClosure, closure, '重启后实际装载闭包已变化')
  assert.notDeepEqual(restarted.container, reloaded.container, '重启未产生新运行代次')
  assert.ok(restartProbe.active, `重启后原生工作流探针未生效 · HTTP ${restartProbe.httpStatus}`)
  retained(previous.observed, restarted)
  return { candidateDigest: loadedDigest, preReloadCasDigest: current, staleRejected: true, recovered: true,
    reloaded, restarted, liveProbe, restartProbe, receipts }
}

/** 恢复源文件前回查已提交操作；状态未知时把目标留给原回执流程处理。 */
export async function assertHarnessOperationsSettled(context: Context, operations: RuntimeOperation[]) {
  verifiedEntry(context)
  assert.equal(new Set(operations.map(item => item.operation_id)).size, operations.length, '恢复清单有重复实例操作')
  return Promise.all(operations.map(operation => readSettledOperation(context, operation)))
}

/** 只在原来源完整恢复后，以当前实际代次重新预览并恢复原装载。 */
export async function rollbackHarnessRuntime(context: Context, baseline: Awaited<ReturnType<typeof captureHarnessRuntime>>,
  operations: RuntimeOperation[] = []) {
  await assertHarnessOperationsSettled(context, operations)
  const { handoff, fixture, progress, save } = context, entry = verifiedEntry(context)
  const before = baseline.observed, original = handoff.instance.asset_status.loaded.digest
  assert.equal(before.loaded.digest, original, '原运行快照与 03 交接不符')
  const preview = await previewReload(context)
  if (preview.asset_status.status === 'current') {
    assert.equal(preview.current_asset_digest, original, '原来源摘要未恢复，或还有其他资产发生变化')
    const [observed, probe] = await Promise.all([observe(context, 'current', original), workflowProbe(entry, fixture)])
    retained(before, observed)
    assert.deepEqual(probe, baseline.probe, '恢复后临时工作流入口与原状态不符')
    const result = { action: 'verified-original', observed, probe }
    save?.('runtime-rollback.json', result)
    return result
  }

  const loaded = preview.asset_status.loaded?.digest
  assert.ok(preview.asset_status.status === 'pending_reload' && sha256.test(loaded) && loaded !== original
    && operations.some(operation => operation.operation === 'reload' && operation.observedAssetDigest === loaded),
    '无法把实际装载归属于本轮候选，原实例状态需核对')
  assert.ok(fixture.read && fixture.files && fixture.emittedPath && fixture.manifest, '缺少本轮编辑前的资产快照')
  const restoredFiles = [...fixture.files, ...(fixture.rebuiltOutputs ?? [])].map(file => ({ path: file.path, sha256: file.before.sha256 })).concat([
    { path: fixture.emittedPath, sha256: null }, { path: 'harness.yaml', sha256: fixture.manifest.sha256 }])
  const [pending, candidate, ...files] = await Promise.all([observe(context, 'pending_reload', loaded), loadedClosure(context, loaded),
    ...restoredFiles.map(file => fixture.read!(file.path))])
  verifyCandidateClosure(fixture, baseline.closure, candidate)
  for (const [index, file] of restoredFiles.entries()) assert.equal(files[index].sha256, file.sha256, `原资产字节未恢复 ${file.path}`)
  const differences = expectedHarnessEdits(fixture).filter(file => file.sha256 !== file.previous)
    .map(file => ({ path: file.path, change: file.previous === null ? 'removed' : 'modified' })).toSorted(byPath)
  assert.deepEqual(preview.asset_status.changed_files?.toSorted(byPath), differences, '恢复后存在超出本轮改动的来源差异')
  retained(before, pending)
  assert.equal(pending.currentDigest, preview.current_asset_digest, '恢复预览后原来源再次变化')
  const idle = await native(entry, 'session/wait', { sessionId: handoff.sessionId, timeoutMs: 3000, maxMessages: 1 })
  assert.equal(idle.reason, 'idle', '原会话仍在执行，恢复重载尚未派发')
  progress?.('已核对原来源字节，按当前运行投影和代次恢复原 Harness')
  const intent = { operation: 'reload' as const, name: handoff.instance.name, operation_id: randomUUID(), expectedAssetDigest: preview.current_asset_digest }
  save?.('runtime-rollback-operation.json', intent)
  const receipt = await submitRuntimeOperation(context, intent, reloadRequest(preview))
  assert.ok(receipt.ok, `恢复重载失败 · ${receipt.error?.message ?? receipt.status ?? ''}`)
  assert.equal(receipt.value?.value?.launch_digest, preview.launch_digest, '恢复重载回执未对应本次预览')
  const [observed, probe, closure] = await Promise.all([observe(context, 'current', original), workflowProbe(entry, fixture), loadedClosure(context, original)])
  assert.deepEqual(closure, baseline.closure, '恢复后原 Harness 文件或运行投影与快照不符')
  assert.notDeepEqual(observed.container, pending.container, '原 Harness 恢复没有产生新的已验证运行代次')
  retained(before, observed)
  assert.deepEqual(probe, baseline.probe, '恢复后临时工作流入口与原状态不符')
  const result = { action: 'reloaded-original', operationId: intent.operation_id, observed, probe }
  save?.('runtime-rollback.json', result)
  return result
}

function hasMockAsset(value: any): boolean {
  if (typeof value === 'string') {
    try { return hasMockAsset(JSON.parse(value)) } catch { return false }
  }
  if (!value || typeof value !== 'object') return false
  return (value.code === 200 && value.simulated === true && value.sideEffect === false
    && value.data?.assetId === 9106 && value.data?.hostname === 'mock-app') || Object.values(value).some(hasMockAsset)
}

function textParts(content: any) {
  return Array.isArray(content) ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : ''
}

function toolArguments(call: any) {
  const args = call?.data?.arguments
  try { return typeof args === 'string' ? JSON.parse(args) : args } catch { return undefined }
}

export function workflowEvidence(rows: any[], begin: any, end: any, fixture: Fixture, skillName: string) {
  const mounted = fixture.skillPath && mountedHarnessPath(fixture.skillPath, fixture.mounts)
  assert.ok(mounted && mounted.endsWith(`/${skillName}/SKILL.md`), '本轮原生 Skill 缺少与加载闭包一致的文件路径')
  const skillDirectory = dirname(mounted)
  const turn = rows.filter(row => row.seq > begin.seq && row.seq < end.seq)
  // 原生 DSH 在配置或工具目录变化时才写新的请求头。同一会话沿用最近的请求头。
  const inherited = rows.findLast(row => row.seq < begin.seq && row.type === 'request/header')
  const changedHeaders = turn.filter(row => row.type === 'request/header')
  const headers = [...(inherited ? [inherited] : []), ...changedHeaders]
  const activeHeader = (call: any, name: string) => call && headers.findLast(row => row.seq < call.seq
    )?.data?.header?.tools?.some((tool: any) => tool.name === name) === true
  const calls = turn.filter(row => row.type === 'tool/call')
  const mockCalls = calls.filter(row => row.data?.name === fixture.toolName), mock = mockCalls[0]
  const skillCalls = calls.filter(row => row.data?.name === 'skill'), skill = skillCalls[0]
  const resultsFor = (call: any) => call?.data?.callId ? turn.filter(row => row.type === 'tool/result'
    && row.seq > call.seq && row.data?.message?.toolCallId === call.data.callId) : []
  const [mockResults, skillResults] = [resultsFor(mock), resultsFor(skill)]
  const mockResult = mockResults[0], skillResult = skillResults[0]
  const skillText = textParts(skillResult?.data?.message?.content)
  const skillResources = skillText.split('<skill_resources>\n', 2)[1]?.split('\n</skill_resources>', 1)[0]
  const baseDirectory = `Base directory for this skill: ${skillDirectory}`
  const directoryVerified = skillResources?.split('\n').some(line => line === baseDirectory || line.startsWith(`${baseDirectory} on host "`)) === true
  const reply = turn.filter(row => row.type === 'assistant/message').map(row => textParts(row.data?.message?.content ?? row.data?.content)).join('\n')
  return { beginSequence: begin.seq, endSequence: end.seq, terminalReason: end.data?.reason?.kind,
    headerContinuity: changedHeaders.length ? 'updated-in-turn' : 'inherited',
    headerSequences: headers.map(row => row.seq), modelRoutes: headers.map(row => {
      const config = row.data?.header?.config
      return { provider: config?.provider, model: config?.model, reasoningEffort: config?.reasoningEffort }
    }), allowedCallCount: mockCalls.length + skillCalls.length, callCount: calls.length,
    mock: { count: mockCalls.length, toolAvailable: Boolean(activeHeader(mock, fixture.toolName)), callId: mock?.data?.callId,
      resultSequence: mockResult?.seq, argumentsVerified: JSON.stringify(toolArguments(mock)) === JSON.stringify({ assetId: 9106 }),
      resultVerified: mockResults.length === 1 && mockResult.data.message.isError !== true && hasMockAsset(mockResult.data.message) },
    skill: { name: skillName, directory: skillDirectory, count: skillCalls.length, toolAvailable: Boolean(activeHeader(skill, 'skill')),
      callId: skill?.data?.callId, resultSequence: skillResult?.seq,
      argumentsVerified: JSON.stringify(toolArguments(skill)) === JSON.stringify({ name: skillName }),
      resultVerified: skillResults.length === 1 && skillResult.data.message.isError !== true
        && skillText.includes(`<skill_content name="${skillName}">`)
        && directoryVerified && skillText.includes(fixture.marker),
      beforeMock: Boolean(skillResult && mock && skillResult.seq < mock.seq) },
    replySha256: fileHash(reply), replyVerified: reply.includes(fixture.marker) && reply.includes('9106') && reply.includes('mock-app') }
}

/** 在新会话做受控调试，并用同一候选的真实模型与 Mock 业务结果作为阶段 05 输入。 */
export async function runHarnessDebug(context: Context & { runtime: Awaited<ReturnType<typeof runHarnessReload>> }) {
  const { target, handoff, platform, fixture, save, progress, runtime } = context, entry = verifiedEntry(context)
  const skillName = fixture.fixtureId
  assert.ok(skillName && /^zz-test-j04-[a-z0-9]{8,32}$/.test(skillName), '调试缺少本轮原生 Skill 身份')
  progress?.('实际调用 DeepSeek 和本地 Mock，再核对新工作流的原生工具结果')
  const business = await probeInstanceSession({ platform, target, instance: handoff.instance, modelSelection: handoff.preview.model_selection, progress,
    prompt: `${mockAssetDetailPrompt} 只调用一次资产明细查询工具，随后直接回复。省略 MCP 资源枚举、文件读取和其他工具调用。`,
    async toolReady(entry, sessionId) {
      const url = new URL(fixture.probePath, entry)
      url.searchParams.set('sessionId', sessionId)
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(error => {
        if (error instanceof Error && error.name === 'TimeoutError') return undefined
        throw error
      })
      if (!response || [502, 503, 504].includes(response.status)) return false
      assert.equal(response.status, 200, '原生会话工具目录探针不可读')
      const result = await response.json()
      assert.equal(typeof result.ready, 'boolean', '原生会话工具目录探针没有返回就绪状态')
      return result.ready
    },
    save: (name, evidence) => save?.(`business-${name}`, evidence) })
  assert.equal(business.harnessDigest, runtime.candidateDigest, '业务任务使用的不是已核验的候选 Harness')
  const { sessionId, completionSequence } = business, requestId = randomUUID()
  const idle = await native(entry, 'session/wait', { sessionId, afterSeq: completionSequence, timeoutMs: 3000, maxMessages: 1 })
  assert.equal(idle.reason, 'idle', '候选业务会话尚未空闲')
  save?.('workflow-request.json', { sessionId, requestId, name: handoff.instance.name, digest: runtime.candidateDigest, tool: fixture.toolName })
  let pending = true
  try {
    const accepted = await native(entry, 'session/prompt', { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: fixture.prompt }] })
    assert.equal(accepted?.accepted, true, '未受理工作流调试请求')
    const deadline = Date.now() + 180_000
    for (;;) {
      const rows = await events(entry, sessionId)
      const begin = rows.find(row => row.type === 'user/message' && row.data?.source?.rpcId === requestId)
      const end = begin && rows.find(row => row.type === 'turn/end' && row.seq > begin.seq)
      if (end) {
        pending = false
        const observed = workflowEvidence(rows, begin, end, fixture, skillName)
        const workflow = { sessionId, requestId, tool: fixture.toolName, marker: fixture.marker, ...observed }
        save?.('workflow-observation.json', workflow)
        assert.ok(observed.beginSequence > completionSequence && observed.terminalReason === 'completed', '工作流调试请求未正常结束')
        assert.ok(observed.mock.toolAvailable && observed.skill.toolAvailable, '实际工具调用缺少对应的原生模型工具目录')
        for (const route of observed.modelRoutes) assert.deepEqual(route, handoff.preview.model_selection, '调试过程使用了与交接不符的模型')
        assert.ok(observed.callCount === observed.allowedCallCount && observed.mock.count === 1 && observed.skill.count === 1,
          '调试必须仅调用一次本轮原生 Skill 和一次固定 Mock 工具')
        assert.ok(observed.skill.argumentsVerified && observed.skill.beforeMock, '调试必须先取得指定 Skill 回执，再查询本机 Mock')
        assert.ok(observed.skill.resultVerified, '原生 Skill 回执未包含本次装载目录或固定标记')
        assert.ok(observed.mock.argumentsVerified && observed.mock.resultVerified, '调试未收到正确的本地 Mock 固定资产结果')
        assert.ok(observed.replyVerified, '模型最终回复缺少新 Harness 行为标记或真实 Mock 结果')
        const current = await observe(context, 'current', runtime.candidateDigest)
        assert.deepEqual(current.container, runtime.restarted.container, '调试期间运行代次发生变化')
        retained(runtime.restarted, current)
        return { business, workflow, current }
      }
      if (Date.now() >= deadline) throw new Error('180 秒内未读取到工作流调试结束事件')
      await delay(1000)
    }
  } finally {
    if (pending) {
      const cancelled = await native(entry, 'session/cancel', { sessionId }, 8000).then(() => true, () => false)
      save?.('workflow-cancel.json', { sessionId, requestId, cancelled })
    }
  }
}
