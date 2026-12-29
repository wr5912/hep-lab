import { directAssetTool, groupedAssetTool, journeyAgentId, journeyAssetGroup, journeyAssetOperation } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, isIPv4 } from 'node:net'
import { userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseEnv, promisify } from 'node:util'
import { inspectImageArchive } from '../harness-engineering-platform/packages/tooling/hep-deploy/image.mts'
import { collectEntries, sha256File } from '../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'
import { withHttpClient } from '../harness-engineering-platform/packages/host/hep-mcp/src/client-http.ts'
import { standaloneInstallRoot } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/install-location.mts'
import { harnessDigest } from '../harness-engineering-platform/packages/host/hep-assets/contracts/installed-harness-digest.ts'
import { isBusinessAncestor } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-git-history.ts'
import { deployToolRoot } from './deploy-tool-path.mts'
import { publicOutput } from '../tools/package.mts'
import { beginOperation, requireOperationScratch } from '../tools/operation-registry.mts'
import { privateAccountEnvironment } from './account-home.mts'
import { verifyBaselineMockService } from './baseline-journey-mock.mts'
import { journeyModel, journeyModelBaseUrl, journeyModelEnvironment } from './configuration-settings.mts'
import type { inspectStandaloneMedia } from './delivery-journey-artifact.mts'
import { fixedDeliverySource } from './delivery-journey-hosted.mts'
import { confirmCodeOnlyAssetTurn } from './instance-journey-native.mts'
import { isCodeOnlyModelRoute } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/workflow-model-route.ts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { idleWatch, readStatus } from './journey-status.mts'
import { assertJourneyLayout, inspectJourneyLayout, verifyJourneyMounts, installedRepositoryLayout } from './journey-layout.mts'
import { inspectWebDirectoryRuntime } from './journey-web-directory.mts'
import { observeStandaloneJourneyPlugins } from './journey-plugin-runtime.mts'
import type { PluginReleaseMedia } from '../harness-engineering-platform/packages/host/hep-context/contracts/plugin-release-media.ts'

const require = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const run = promisify(execFile)
const agentId = journeyAgentId
const controlRoot = fileURLToPath(new URL('..', import.meta.url))
const sourceServer = 'ai-soc-master'
const rawTool = journeyAssetOperation
const asset = { assetId: 9106 }
const result = { ...asset, hostname: 'mock-app', simulated: true, sideEffect: false }
const model = journeyModel
const modelPatch = [
  { id: 'agent-default-model', config: model },
  { id: 'llm-deepseek', disabled: true },
  { id: 'llm-deepseek-account', disabled: true },
  { id: 'llm-pi-ai', config: { providers: {
    [model.provider]: { api: 'openai-completions', baseURL: journeyModelBaseUrl, apiKeyEnv: 'LOCAL_LLM_API_KEY',
      models: [{ id: model.model, contextWindow: 262144, maxTokens: 32768, reasoningEfforts: { off: null, xhigh: 'xhigh' },
        compat: { supportsDeveloperRole: false, thinkingFormat: 'qwen-chat-template', maxTokensField: 'max_tokens' } }] },
  } } },
]
const runtimeEnvironment = {
  SECURITY_NOTIFICATIONS_NATS_URL: 'nats://127.0.0.1:14222',
  DSH_TALK_TOKEN_URL: '',
  LOCAL_LLM_BASE_URL: new URL(journeyModelBaseUrl).origin,
  THREAT_ANALYSIS_MODEL: model.model,
  THREAT_ANALYSIS_MODEL_PROVIDER: model.provider,
  THREAT_ANALYSIS_REASONING_EFFORT: model.reasoningEffort,
}
const deploymentKeys = new Set(['AGENT_ID', 'AGENT_ARCH', 'AGENT_PROFILE', 'IMAGE_TAG', 'IMAGE_ID', 'IMAGE_FINGERPRINT',
  'SECURITY_NOTIFICATIONS_SUBJECTS', 'SECURITY_NOTIFICATIONS_USER_NAME', ...Object.keys(runtimeEnvironment)])
const seedKeys = new Set(['agentId', 'experimentId', 'presetId', 'profilePatch', 'profile', 'environmentKeys', 'sourceDigest',
  'modelPatch', 'defaultModel', 'mcp', 'offlineKnowledge'])
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const seedPath = 'config/seed/standalone.json'
const keyPath = 'config/seed/environment.llm-api-key'
const deploymentPath = 'config/deployment.env'
const sha256Pattern = /^[a-f0-9]{64}$/
type Save = (name: string, value: unknown) => void
type Progress = (message: string) => void
type Source = { program: string; data: string; sourceId: string; arch: 'amd64' | 'arm64'; computeRoute?: 'code-only' }
type Medium = Awaited<ReturnType<typeof inspectStandaloneMedia>>
type StandaloneEdition = { source: Source; medium: Medium; exportSha256: string }
type SealedFile = { path: string; sha256: string }
type HostedQualification = SealedFile & { workspaceId: string; sourceSha256: string }
type StandalonePredecessor = StandaloneEdition & { qualification: HostedQualification }
type InitialStandaloneObservation = { delivery: SealedFile; cleanup: SealedFile }

/** 显式保留禁用的原生连接 ID，避免原生启动补齐缺项后连接其它来源。 */
export function standaloneMockMcp(declared: readonly string[], endpoint: string, codeOnly = false) {
  const url = new URL(endpoint)
  assert.ok(url.protocol === 'http:' && isIPv4(url.hostname) && url.port === '18087' && url.pathname === '/mcp/'
    && !url.username && !url.password && !url.search && !url.hash, '独立 Mock 源须使用固定的本机 MCP 地址格式')
  const enabled = { id: sourceServer, enabled: true, url: endpoint, headers: [], tools: { mode: 'selected', names: [rawTool] } }
  const disabled = [...new Set(declared)].filter(id => id !== sourceServer && (codeOnly || id !== journeyAssetGroup)).sort().map(id => ({
    id, enabled: false, tools: { mode: 'selected', names: [] },
  }))
  assert.ok(disabled.every(({ id }) => /^[A-Za-z0-9_-]{1,32}$/.test(id)), '独立 Mock 声明的连接 ID 无效')
  const groups = codeOnly ? [] : [{ id: journeyAssetGroup,
    members: [{ serverId: sourceServer, names: [rawTool], resourceUris: [], resourceTemplates: [] }] }]
  return { servers: [enabled, ...disabled], groups, mountServerIds: [codeOnly ? sourceServer : journeyAssetGroup], sharedToken: '' }
}

async function standaloneSeed({ program, data, sourceId, arch, computeRoute }: Source, endpoint: string) {
  const identity = fixedDeliverySource(sourceId)
  const [{ inspectAgentSnapshot }, connections, { standalonePathsForSource, standaloneSourcePatches }] = await Promise.all([
    import(pathToFileURL(join(deployToolRoot(program), 'agent/snapshot.mts')).href),
    import(pathToFileURL(join(program, 'packages/host/hep-mcp/contracts/harness-connections.ts')).href),
    import(pathToFileURL(join(program, 'packages/runtime/hep-business-runtime/adapter/standalone/source.mts')).href),
  ])
  const snapshot = inspectAgentSnapshot({ programRoot: program, assetRoot: data, agentId, experimentId: sourceId, arch, mode: 'offline' })
  assert.ok(snapshot.git.commit === identity.tag && !snapshot.git.dirty
    && snapshot.source.preset_id === agentId && (snapshot.source.profile ?? 'web') === 'web', '独立导出来源或原生 Profile 不符')
  const paths = standalonePathsForSource(snapshot.source)
  const nativeHome = Boolean(paths)
  const managed = join(snapshot.candidate, 'dsh/managed')
  const declarations = paths
    ? connections.mcpConnectionsFromPatches(standaloneSourcePatches(snapshot.candidate, managed, snapshot.source.patch, paths))
    : connections.harnessMcpConnections(managed, snapshot.source.patch)
  const ids = declarations.servers.map(({ id }: { id: string }) => id)
  const declared = new Set(snapshot.source.optional_env_names)
  const environment = Object.fromEntries(Object.entries(runtimeEnvironment).filter(([name]) => declared.has(name)))
  const codeModel = snapshot.source.harness_runtime?.model_bindings?.main
  const defaultModel = computeRoute === 'code-only' ? codeModel : model
  if (computeRoute === 'code-only') {
    assert.ok(identity.variantId && isCodeOnlyModelRoute(defaultModel) && defaultModel.reasoningEffort === 'off',
      '低算力独立包须使用此固定变体声明的本机代码路由')
  }
  const selectedPatch = computeRoute === 'code-only'
    ? [{ id: 'agent-default-model', config: defaultModel }, ...modelPatch.slice(1).map(({ id }) => ({ id, disabled: true }))]
    : modelPatch
  return { profilePatch: snapshot.source.patch, nativeHome,
    knowledgeIndex: nativeHome ? '/opt/standalone/harness/knowledge/offline/index.json' : '/work/harness/workspace/knowledge/offline/index.json',
    seed: { mcp: standaloneMockMcp(ids, endpoint, computeRoute === 'code-only'), modelPatch: selectedPatch, defaultModel, environment } }
}

/** 此种子用于验收媒体的 --seed-file，真实模型 Key 由首次安装后的统一配置入口写入。 */
export async function writeStandaloneAcceptanceSeed(source: Source, path: string) {
  const endpoint = `http://${dockerBridgeAddress()}:18087/mcp/`
  const { seed } = await standaloneSeed(source, endpoint)
  writeFileSync(path, JSON.stringify(seed, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  return { path, endpoint, sha256: sha256File(path) }
}

function assertMcp(value: any, expected: ReturnType<typeof standaloneMockMcp>, initialized: boolean) {
  assert.ok(value && isDeepStrictEqual({ ...value, sharedToken: '' }, expected)
    && (initialized ? /^[a-f0-9]{64}$/.test(value.sharedToken) : value.sharedToken === ''),
  '独立运行配置超出本机固定 Mock 查询范围')
}

async function requireSafeMedium(medium: Medium, source: Source, endpoint: string, exportSha256: string) {
  const { seed: expected, profilePatch, nativeHome, knowledgeIndex } = await standaloneSeed(source, endpoint)
  const zip = await require('yauzl').openPromise(medium.archive, { strictFileNames: true })
  const files = new Map<string, Buffer>()
  try {
    for await (const entry of zip.eachEntry()) {
      if (![seedPath, keyPath, deploymentPath].includes(entry.fileName)) continue
      assert.ok(!files.has(entry.fileName) && entry.uncompressedSize <= 4 * 1024 * 1024, '独立配置入口大小或数量异常')
      const parts: Buffer[] = []
      for await (const part of await zip.openReadStreamPromise(entry)) parts.push(part)
      files.set(entry.fileName, Buffer.concat(parts))
    }
  } finally { zip.close() }
  assert.equal(files.size, 3, '独立离线包缺少可在首次启动前核对的配置')
  assert.equal(digest(JSON.stringify(Object.fromEntries([deploymentPath, seedPath, keyPath].map(name => [name, digest(files.get(name)!)])))),
    medium.configurationSha256, '独立包配置在核对介质后发生变化')
  let seed, keys
  try { seed = JSON.parse(files.get(seedPath)!.toString()); keys = JSON.parse(files.get(keyPath)!.toString()) }
  catch { throw new Error('独立离线配置种子格式无效') }
  assert.ok(seed && medium.nativeHome === nativeHome && Object.keys(seed).every(name => seedKeys.has(name))
    && (seed.offlineKnowledge === undefined || isDeepStrictEqual(seed.offlineKnowledge, { indexPath: knowledgeIndex }))
    && seed.agentId === agentId && seed.experimentId === source.sourceId && seed.sourceDigest === exportSha256
    && seed.profile === 'web' && seed.presetId === agentId && seed.profilePatch === profilePatch && isDeepStrictEqual(seed.defaultModel, expected.defaultModel)
    && Array.isArray(seed.modelPatch) && seed.modelPatch.length === expected.modelPatch.length
    && expected.modelPatch.every(row => seed.modelPatch.some((item: unknown) => isDeepStrictEqual(item, row)))
    && isDeepStrictEqual(keys, {}) && isDeepStrictEqual(seed.environmentKeys, []), '独立包首次启动前的模型、凭据或来源不符')
  assertMcp(seed.mcp, expected.mcp, false)
  const launch = parseEnv(files.get(deploymentPath)!.toString())
  assert.ok(Object.keys(launch).every(name => deploymentKeys.has(name)) && launch.AGENT_ID === agentId
    && launch.AGENT_ARCH === source.arch && launch.AGENT_PROFILE === 'web'
    && launch.IMAGE_ID === medium.image.id && launch.IMAGE_FINGERPRINT === medium.image.fingerprint
    && Object.entries(runtimeEnvironment).every(([name, value]) => launch[name] === expected.environment[name] && (launch[name] === undefined || launch[name] === value)),
  '独立介质包含额外运行连接、凭据或 Compose 标识；请使用验收种子重新导出')
  return expected
}

async function httpPort(requested = 0) {
  const listener = createServer()
  await new Promise<void>((done, reject) => listener.once('error', reject).listen(requested, '127.0.0.1', done))
  const address = listener.address()
  await new Promise<void>((done, reject) => listener.close(error => error ? reject(error) : done()))
  assert.ok(address && typeof address !== 'string' && address.port >= 1024 && address.port !== 18120)
  return address.port
}

async function native(entry: URL, method: string, request: unknown) {
  const rpcId = randomUUID()
  const response = await fetch(new URL(`api/${method}`, entry), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { origin: entry.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }),
  })
  assert.equal(response.status, 200, `独立原生 ${method} 返回 HTTP ${response.status}`)
  const envelope = await response.json()
  assert.ok(envelope.rpcId === rpcId && envelope.result?.ok === true, `独立原生 ${method} 未返回成功回执`)
  return envelope.result.value
}

function mockReceipt(value: any): boolean {
  if (typeof value === 'string') {
    try { return mockReceipt(JSON.parse(value)) } catch { return false }
  }
  if (!value || typeof value !== 'object' || value.isError === true) return false
  if (Array.isArray(value)) return value.some(mockReceipt)
  return (value.code === 200 && value.simulated === true && value.sideEffect === false
    && value.data?.assetId === result.assetId && value.data?.hostname === result.hostname)
    || mockReceipt(value.structuredContent ?? value.content ?? value.text)
}

/** 对关闭/失败、额外调用、错误参数和缺失真实回执均保持失败。 */
export function confirmStandaloneTurn(rows: any[], requestId: string, codeOnlySession?: string) {
  const start = rows.find(row => row.type === 'user/message' && row.data?.source?.rpcId === requestId)
  const end = start && rows.find(row => row.type === 'turn/end' && row.seq > start.seq)
  if (!end) return undefined
  assert.ok(end.data?.reason?.kind === 'completed' && !end.data?.reason?.error, '独立原生请求未正常完成')
  const turn = rows.filter(row => row.seq > start.seq && row.seq < end.seq)
  const reply = turn.filter(row => row.type === 'assistant/message').flatMap(row => row.data?.message?.content ?? row.data?.content ?? [])
    .filter(part => part.type === 'text').map(part => part.text).join('\n')
  assert.ok(/\b9106\b/.test(reply) && reply.includes(result.hostname) && /模拟|\bsimulated\b|\bsynthetic\b|\bmock (?:data|source)\b/i.test(reply),
    '独立业务答复未使用实际 Mock 资产的编号、主机名及模拟来源')
  if (codeOnlySession) {
    const proof = confirmCodeOnlyAssetTurn(turn, codeOnlySession, rows)
    const { name, callId, arguments: args, resultSequence } = proof.tool
    return { completed: true, requestId, modelRequestHeaderCount: 0, modelReceiptSha256: proof.modelReceiptSha256,
      workflowReceiptSha256: proof.workflowReceiptSha256,
      replyVerified: true, result, tool: { name, callId, arguments: args, resultSequence },
      requestSequence: start.seq, completionSequence: end.seq }
  }
  const headers = turn.filter(row => row.type === 'request/header').map(row => row.data?.header)
  assert.ok(headers.length > 0 && headers.every(header => header?.config?.provider === model.provider
    && header.config.model === model.model && header.config.reasoningEffort === model.reasoningEffort)
    && isDeepStrictEqual(headers[0].tools?.map((item: { name?: string }) => item?.name).filter((name: string | undefined) => name?.startsWith('mcp__')), [groupedAssetTool]),
  '独立首次请求的实际模型或可用 MCP 工具与验收配置不符')
  const calls = turn.filter(row => row.type === 'tool/call')
  const call = calls[0]?.data
  assert.ok(calls.length === 1 && call?.name === groupedAssetTool && call.callId, '独立原生请求须实际调用一次指定的 Mock 工具')
  let args
  try { args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments }
  catch { throw new Error('独立 Mock 工具参数不是有效对象') }
  assert.ok(isDeepStrictEqual(args, asset), '独立 Mock 工具的实际参数与 9106 不符')
  const receipts = turn.filter(row => row.type === 'tool/result' && row.data?.message?.toolCallId === call.callId)
  assert.ok(receipts.length === 1 && mockReceipt(receipts[0].data.message), '独立业务请求缺少本机 Mock 的成功回执')
  return { completed: true, requestId, model, modelRequestHeaderCount: headers.length, replyVerified: true, result,
    tool: { name: groupedAssetTool, callId: call.callId, arguments: asset, resultSequence: receipts[0].seq },
    requestSequence: start.seq, completionSequence: end.seq }
}

function isolatedStandalone(scratch: string, progress: Progress, homeDirectory: Medium['homeDirectory'], temporary: string) {
  const home = join(scratch, 'home')
  mkdirSync(home, { mode: 0o700 })
  const target = standaloneInstallRoot(agentId, home)
  const runtimeHome = join(target, homeDirectory)
  const owner = digest(target), project = `hep-agent-${agentId}-${owner.slice(0, 12)}`
  const cli = join(target, 'dsh-dev')
  const account = userInfo()
  const environment = privateAccountEnvironment(temporary, home, { HOME: home, TMPDIR: temporary, TMP: temporary, TEMP: temporary,
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', USER: account.username, LOGNAME: account.username })
  const command = async (label: string, file: string, args: string[], timeout = 360_000) => {
    progress(label)
    const started = Date.now(), tick = setInterval(() => progress(`${label}，已用时 ${Math.round((Date.now() - started) / 1000)} 秒`), 20_000)
    try { return (await run(file, args, { cwd: scratch, env: environment, timeout, maxBuffer: 4 * 1024 * 1024 })).stdout.trim() }
    catch (err) {
      const { code, signal, stderr } = err as { code?: unknown; signal?: string; stderr?: string }
      const detail = publicOutput(stderr ?? '').split(/\r?\n/).filter(line => line.trim()).slice(-3).join(' ').slice(0, 800)
      const exit = typeof code === 'number' ? `，退出 ${code}` : signal ? `，收到 ${signal}` : ''
      throw new Error(`${label}失败${exit}${detail ? `。${detail}` : ''}`)
    } finally { clearInterval(tick) }
  }
  const docker = (args: string[], timeout = 15_000) => command('核对独立 Docker 运行状态', '/usr/bin/docker', args, timeout)
  const containers = async (service = false) => (await docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`,
    ...(service ? ['--filter', 'label=com.docker.compose.service=dsh'] : [])])).split(/\s+/).filter(Boolean)
  const networks = () => docker(['network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`])
  async function cleanup(retainHome: boolean) {
    const ids = await containers()
    const labels = ids.length ? (await docker(['container', 'inspect', '--format', '{{index .Config.Labels "io.hep.standalone"}}', ...ids])).split('\n') : []
    assert.ok(labels.every(label => label === owner), '独立验收项目包含其它容器，保留现场')
    if (existsSync(join(target, 'state/instance.json'))) await command('清理本次独立验收的容器与网络', cli, ['cleanup'])
    assert.ok(!(await containers()).length && !(await networks()), '本次独立验收仍有容器或网络，保留安装目录')
    if (!retainHome || !existsSync(runtimeHome)) {
      rmSync(scratch, { recursive: true, force: true })
      return
    }
    assert.ok(realpathSync(runtimeHome) === runtimeHome && lstatSync(runtimeHome).isDirectory(), '独立验收 HOME 归属异常，保留现场')
    // 演练只保留原生会话。释放已停机安装中的镜像归档和仅供本次启动的配置。
    const reservedHome = join(scratch, 'retained-home')
    renameSync(runtimeHome, reservedHome)
    rmSync(target, { recursive: true, force: true })
    mkdirSync(dirname(runtimeHome), { recursive: true, mode: 0o700 })
    renameSync(reservedHome, runtimeHome)
  }
  return { scratch, temporary, home, target, owner, project, cli, command, docker, containers, networks, cleanup, runtimeHome, homeDirectory }
}

type StandaloneLaunch = ReturnType<typeof isolatedStandalone>
type BasicJourney = { directory: string; idle: number; pluginMedia?: PluginReleaseMedia }

async function observeStandaloneRuntime(launch: StandaloneLaunch, path: URL, medium: Medium, sourceId: string,
  exportSha256: string, mcp: ReturnType<typeof standaloneMockMcp>, { workspaceWritable = true, pluginMedia }:
    { workspaceWritable?: boolean; pluginMedia?: PluginReleaseMedia } = {}) {
  const { target, owner, project, containers, docker, runtimeHome } = launch
  const installed = read(join(target, 'state/instance.json'))
  assert.ok(installed.root === target && installed.owner === owner && installed.project === project && installed.harness === join(target, 'harness')
    && installed.host === path.hostname && installed.port === Number(path.port) && installed.image === medium.image.id && installed.profile === 'web',
  '独立产品登记与此次隔离安装不一致')
  const ids = await containers(true)
  assert.ok(ids.length === 1 && /^[a-f0-9]{12,64}$/.test(ids[0]), '本次独立安装没有唯一的 DSH 容器')
  const info = JSON.parse(await docker(['container', 'inspect', '--format',
    '{"id":{{json .Id}},"image":{{json .Image}},"owner":{{json (index .Config.Labels "io.hep.standalone")}},"health":{{json .State.Health.Status}},"ports":{{json .NetworkSettings.Ports}},"mounts":{{json .Mounts}}}', ids[0]]))
  assert.ok(info.image === medium.image.id && info.owner === owner && info.health === 'healthy'
    && isDeepStrictEqual(info.ports?.[`${path.port}/tcp`], [{ HostIp: '127.0.0.1', HostPort: path.port }])
    && info.mounts?.some((item: any) => item.Source === join(target, 'harness') && item.Destination === '/opt/standalone/harness' && item.RW === false),
  '独立容器的实际镜像、启动范围、健康状态或 Harness 装载点不符')
  assert.equal(await docker(['image', 'inspect', '--format', '{{index .Config.Labels "org.harness-engineering-platform.dsh.image-build-fingerprint"}}', info.image]),
    medium.image.fingerprint, '实际运行的独立镜像指纹不同')
  const manifest = join(target, 'manifest.json')
  assert.equal(sha256File(manifest), medium.manifestSha256, '独立安装后的清单与介质不同')
  const installedManifest = read(manifest)
  assert.equal(harnessDigest(join(target, 'harness'), installedManifest.source.files), medium.harnessSha256, '独立容器绑定的 Harness 资产与离线介质不同')
  const initialized = read(join(runtimeHome, 'standalone/initialized.json'))
  assert.ok(initialized.agentId === agentId && initialized.experimentId === sourceId && initialized.sourceDigest === exportSha256,
    '独立运行 HOME 的已装载来源或摘要与交付冻结项不同')
  const configured = read(join(runtimeHome, 'standalone/config.json'))
  assertMcp(configured.mcp, mcp, true)
  const page = await fetch(path, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
  assert.ok(page.ok && page.headers.get('content-type')?.includes('text/html'), '独立原生 Web 未返回 HTML 页面')
  await page.body?.cancel()
  const directoryMounts = launch.homeDirectory === 'harness/dsh-home'
    ? verifyJourneyMounts(info.mounts, runtimeHome, join(target, 'project-workspace'), { workspaceWritable }) : undefined
  const pluginRuntime = await observeStandaloneJourneyPlugins(target, { agentId, containerId: info.id, imageId: info.image, mounts: info.mounts },
    installed.pluginProfile, installedManifest, pluginMedia, docker)
  return { id: info.id as string, image: info.image as string, fingerprint: medium.image.fingerprint, entry: path.href,
    harnessSha256: medium.harnessSha256, exportSha256, sourceId, initializedAt: initialized.initializedAt,
    mcpToken: configured.mcp.sharedToken as string, pluginRuntime, ...(directoryMounts ? { directoryMounts } : {}) }
}

async function startReadonlyStandalone(launch: StandaloneLaunch) {
  const configuration = join(launch.target, 'config/deployment.env')
  const original = lstatSync(configuration)
  assert.ok(original.isFile() && realpathSync(configuration) === configuration && statSync(launch.temporary).dev === original.dev,
    '独立只读验证要求真实配置文件和同盘暂存')
  const environment = readFileSync(configuration, 'utf8').split('\n').filter(line => !line.startsWith('AGENT_WORKSPACE_MODE=')).join('\n').trimEnd()
  const staged = join(launch.temporary, 'standalone-readonly-deployment.env')
  writeFileSync(staged, `${environment}\nAGENT_WORKSPACE_MODE='read-only'\n`, { flag: 'wx', mode: 0o600 })
  try {
    const info = lstatSync(staged)
    assert.ok(info.uid === original.uid && info.gid === original.gid, '独立只读验证改变了配置所有者')
    chmodSync(staged, original.mode & 0o777)
    renameSync(staged, configuration)
  } finally { rmSync(staged, { force: true }) }
  await launch.command('用同一独立安装启动只读 Web', launch.cli, ['up', '--replace'])
}

async function configureStandaloneModel({ temporary, cli, command, runtimeHome, homeDirectory }: StandaloneLaunch) {
  const configuration = join(temporary, 'standalone-configuration.json')
  try {
    writeFileSync(configuration, JSON.stringify({ environment: journeyModelEnvironment, defaultModel: model, modelPatch }), { flag: 'wx', mode: 0o600 })
    await command('用统一配置写入本次验收的本地 Qwen 凭据引用', cli, ['configure', '--config-file', configuration])
  } finally { rmSync(configuration, { force: true }) }
  await command('重启独立运行使统一配置生效', cli, ['up', '--replace'])
  const modelFile = homeDirectory === 'harness/dsh-home' ? 'standalone/model.patch.yml' : 'profiles/web/cordis.patch.yml'
  const nativeModel = require('js-yaml').load(readFileSync(join(runtimeHome, modelFile), 'utf8'))
  const keyFile = join(runtimeHome, 'standalone/environment.llm-api-key')
  const keyStat = lstatSync(keyFile)
  assert.ok(isDeepStrictEqual(nativeModel, modelPatch) && keyStat.isFile() && (keyStat.mode & 0o077) === 0
    && realpathSync(keyFile) === keyFile && isDeepStrictEqual(read(keyFile), journeyModelEnvironment), '统一配置生效后的模型或凭据范围不符')
}

async function runStandaloneAssetTurn(entry: URL, mcpToken: string, save: Save, codeOnly = false, timing?: { idle: number; progress: Progress }) {
  const mcp = new URL(codeOnly ? `mcp/servers/${sourceServer}/v2` : `mcp/groups/${journeyAssetGroup}/v2`, entry)
  const signal = AbortSignal.timeout(15_000)
  await withHttpClient({ id: sourceServer, url: mcp.href, headers: [{ name: 'Authorization', value: `Bearer ${mcpToken}` }],
    platformSignal: signal, platformFetch(input: RequestInfo | URL, options?: RequestInit) {
      assert.ok(new URL(input instanceof Request ? input.url : String(input)).href === mcp.href, '独立 MCP 目录请求超出了已核对的本机发布入口')
      return fetch(input, { ...options, redirect: 'error' })
    },
  }, async client => {
    const { tools } = await client.listTools(undefined, { signal })
    assert.ok(tools.length === 1 && tools[0].name === rawTool && tools[0].inputSchema?.properties?.assetId?.type === 'integer',
      '独立已发布 MCP 目录尚未就绪或开放了其它工具')
  })
  save('standalone-mcp-catalog.json', { endpoint: mcp.href, tool: rawTool, ready: true, requiredInteger: 'assetId' })
  const created = await native(entry, 'session/create', {})
  const sessionId: string = created?.sessionId
  assert.ok(/^session-[a-z0-9-]+$/i.test(sessionId) && created.agentPreset === agentId, '独立运行未创建固定 Preset 的原生会话')
  if (!codeOnly) await native(entry, 'session/selectModel', { sessionId, ...model })
  const requestId = randomUUID()
  const tool = codeOnly ? directAssetTool : groupedAssetTool
  save('standalone-request.json', { sessionId, requestId, tool, ...(codeOnly ? { computeRoute: 'code-only' } : { model }), entry: entry.href })
  const prompt = `请仅调用 ${tool} 一次，使用参数 {"assetId":9106} 读取本地模拟资产。根据回执回复编号、主机名和是否为模拟数据。不要执行巡检、写入、子任务或访问工作区文件。`
  const accepted = await native(entry, 'session/prompt', { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] })
  assert.equal(accepted?.accepted, true, '独立原生会话未受理固定 Mock 请求')
  let completed = false
  try {
    const deadline = Date.now() + 180_000
    const watch = idleWatch(timing?.idle)
    while (timing || Date.now() < deadline) {
      const page = await readStatus(() => native(entry, 'session/events', { address: { kind: 'session', sessionId }, maxMessages: 100 }))
      if (timing) {
        const sequence = page.records.at(-1)?.event?.seq
        const state = watch(sequence ?? null)
        if (state === 'stalled') throw Error(`独立会话 ${sessionId} 无进展`)
        if (state === 'changed') timing.progress(`独立会话 ${sessionId} · 事件 ${sequence}`)
      }
      assert.ok(Array.isArray(page.records) && !page.hasMore, '独立原生事件已超出可关联范围')
      const proof = confirmStandaloneTurn(page.records.map((item: any) => item.event), requestId, codeOnly ? sessionId : undefined)
      if (proof) {
        completed = true
        const business = { ...proof, sessionId, expectationSha256: digest(JSON.stringify(result)), resultSha256: digest(JSON.stringify(proof.result)) }
        return business
      }
      await delay(1000)
    }
    throw new Error('等待独立原生业务请求 180 秒仍未完成')
  } finally { if (!completed) await native(entry, 'session/cancel', { sessionId }).catch(() => {}) }
}

async function runStandaloneInstall({ source, medium, exportSha256 }: StandaloneEdition, save: Save, progress: Progress,
  reuse?: { port: number; retainHome: true; keepRunning?: boolean; temporaryRoot?: string }, basic?: BasicJourney) {
  assert.equal(medium.arch, source.arch, '独立介质架构与安装来源不一致')
  const explicit = reuse?.temporaryRoot
  if (explicit) {
    const scope = /^operation-([0-9a-f-]{36})-([a-z0-9][a-z0-9-]{0,39})$/.exec(basename(explicit))
    assert.ok(scope && dirname(explicit) === join(controlRoot, '.tmp/work'), '独立介质的解包暂存须由控制仓登记')
    assert.equal(requireOperationScratch(controlRoot, 'hep-operation-' + scope[1], scope[2]), explicit)
  }
  const archiveIdentity = () => {
    const item = lstatSync(medium.archive)
    assert.ok(item.isFile() && realpathSync(medium.archive) === medium.archive, '独立介质必须是已核对的普通文件')
    return [item.dev, item.ino, item.size, item.mtimeMs, item.ctimeMs]
  }
  const archiveStat = archiveIdentity()
  const mock = await verifyBaselineMockService()
  const expected = await requireSafeMedium(medium, source, mock.upstream, exportSha256)
  const report = basic && join(basic.directory, 'standalone-operation.json')
  const operation = beginOperation(controlRoot, { kind: 'standalone-install', archiveSha256: medium.archiveSha256, report })
  let temporary: string | undefined, launch: StandaloneLaunch | undefined
  let primaryFailure: unknown
  try {
    if (report) save('standalone-operation.json', { operationId: operation.id })
    const scratch = operation.createScratch('installation')
    temporary = explicit ? mkdtempSync(join(explicit, 'operation-standalone-unpack-')) : operation.createScratch('unpack')
    launch = isolatedStandalone(scratch, progress, medium.homeDirectory, temporary)
    const { home, target, project, command, containers, networks, runtimeHome } = launch
    assert.ok(!(await containers()).length && !(await networks()) && !lstatSync(target, { throwIfNoEntry: false }), '独立安装目标或 Docker 项目已存在')
    assert.equal(await command('核对本次隔离的系统账户主目录', process.execPath, ['-p', 'require("node:os").userInfo().homedir'], 10_000), home)
    const port = await httpPort(reuse?.port)
    const entry = new URL(`http://127.0.0.1:${port}/assistant/`)
    assert.ok(isDeepStrictEqual(archiveIdentity(), archiveStat) && sha256File(medium.installer) === medium.installerSha256,
      '独立 ZIP 或安装器在核对后发生变化')
    await command('用随包安装器离线安装独立智能体', '/bin/bash', [medium.installer, '--archive', medium.archive, '--prefix', target,
      '--host', '127.0.0.1', '--port', String(port)], 1_200_000)
    const { mcpToken: _initialToken, ...installed } = await observeStandaloneRuntime(launch, entry, medium, source.sourceId, exportSha256, expected.mcp, basic)
    assert.ok(Object.entries(medium.programFiles).every(([name, sha256]) => sha256File(join(target, name)) === sha256),
      '独立安装后的运行文件与同批介质不同')
    const archive = join(target, 'images/dsh-runtime.tar')
    assert.equal(sha256File(archive), medium.image.archiveSha256, '实际安装的镜像归档与平台原件不一致')
    const packedImage = inspectImageArchive(archive, '', medium.arch)
    assert.ok(packedImage.id === medium.image.id && packedImage.arch === medium.arch
      && packedImage.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'] === medium.image.fingerprint
      && packedImage.labels['io.hep.runtime-role'] === medium.image.role, '随包镜像归档不包含已经核对的平台标准 Runtime')
    save('standalone-install.json', { archiveSha256: medium.archiveSha256, installerSha256: medium.installerSha256,
      target, project, source: source.sourceId, mode: 'offline', ...installed })
    if (source.computeRoute !== 'code-only') await configureStandaloneModel(launch)
    const { mcpToken, ...runtime } = await observeStandaloneRuntime(launch, entry, medium, source.sourceId, exportSha256, expected.mcp, basic)
    const directoryLayout = basic || medium.homeDirectory === 'harness/dsh-home'
      ? await inspectJourneyLayout(source.program, target, 'standalone') : undefined
    if (directoryLayout) {
      save('standalone-directory-layout.json', directoryLayout)
      assertJourneyLayout(directoryLayout, target, 'standalone')
    }
    const directoryRuntime = runtime.directoryMounts && inspectWebDirectoryRuntime({ root: target, layout: 'standalone',
      home: runtimeHome, projectWorkspace: join(target, 'project-workspace'), containerId: runtime.id,
      mounts: runtime.directoryMounts, workspaceWritable: true })
    const observed = { ...runtime, ...(directoryRuntime ? { directoryRuntime } : {}) }
    save('standalone-runtime.json', { ...observed, previousContainerId: installed.id, model: expected.defaultModel, mock })
    const business = await runStandaloneAssetTurn(entry, mcpToken, save, source.computeRoute === 'code-only', basic && { idle: basic.idle, progress })
    save('standalone-business.json', { runtime: observed, business })
    let readonlyWeb
    if (basic) {
      assert.ok(directoryRuntime, '独立只读验收缺少普通工作区的原始回执')
      const projectWorkspace = join(target, 'project-workspace')
      const directoryIdentities = () => [runtimeHome, projectWorkspace].map(path => {
        const info = lstatSync(path)
        assert.ok(info.isDirectory() && realpathSync(path) === path, '独立 Web 的 HOME 或工作区已被替换')
        return { device: info.dev, inode: info.ino }
      })
      const original = directoryIdentities()
      await startReadonlyStandalone(launch)
      const readonly = await observeStandaloneRuntime(launch, entry, medium, source.sourceId, exportSha256, expected.mcp,
        { workspaceWritable: false, pluginMedia: basic.pluginMedia })
      assert.notEqual(readonly.id, runtime.id, '独立只读 Web 未创建新容器')
      assert.deepEqual(directoryIdentities(), original, '独立只读 Web 更换了原有 HOME 或工作区')
      assert.ok(readonly.directoryMounts, '缺少独立只读 Web 的目录挂载')
      const readonlyLayout = await inspectJourneyLayout(source.program, target, 'standalone')
      assertJourneyLayout(readonlyLayout, target, 'standalone')
      const readonlyRuntime = inspectWebDirectoryRuntime({ root: target, layout: 'standalone', home: runtimeHome,
        projectWorkspace, containerId: readonly.id, mounts: readonly.directoryMounts, workspaceWritable: false })
      assert.deepEqual(readonlyRuntime.registration, directoryRuntime.registration, '独立只读 Web 未复用原暂存登记')
      readonlyWeb = { id: readonly.id, sourceId: readonly.sourceId, image: readonly.image, directoryLayout: readonlyLayout,
        directoryMounts: readonly.directoryMounts, directoryRuntime: readonlyRuntime, pluginRuntime: readonly.pluginRuntime }
      save('standalone-readonly-directory.json', readonlyWeb)
    }
    return { installation: { target, project, mode: 'offline' as const, archiveSha256: medium.archiveSha256, homeDirectory: medium.homeDirectory },
      runtime: observed, business, ...(directoryLayout ? { directoryLayout } : {}), ...(readonlyWeb ? { readonlyWeb } : {}) }
  } catch (error) { primaryFailure = error; throw error }
  finally {
    try {
      if (launch) {
        const { project, target, runtimeHome } = launch
        if (reuse?.retainHome && existsSync(runtimeHome)) operation.recordRetained(runtimeHome, '独立验收交接保留的原生 HOME')
        if (reuse?.keepRunning && !primaryFailure) {
          save('standalone-cleanup.json', { project, target, cleaned: false, retainedHome: true, retainedForHandoff: true })
        } else {
          let cleaned = false
          try { await launch.cleanup(reuse?.retainHome ?? false); cleaned = true }
          catch (error) { if (!primaryFailure) throw error }
          finally { save('standalone-cleanup.json', { project, target, cleaned, ...(reuse ? { retainedHome: existsSync(runtimeHome) } : {}) }) }
        }
      }
    } finally {
      if (explicit && temporary) rmSync(temporary, { recursive: true, force: true })
      const cleanup = operation.close(primaryFailure ? 'failed' : 'succeeded')
      if (cleanup.failed.length && !primaryFailure) throw Error('独立包验收暂存回收失败')
    }
  }
}

export function runStandaloneDelivery(source: Source, medium: Medium, exportSha256: string, save: Save, progress: Progress, basic?: BasicJourney) {
  return runStandaloneInstall({ source, medium, exportSha256 }, save, progress, undefined, basic)
}

/** 已复核的旧托管版本须同时确认工具返回和真实提供方，裸提交散列不能作为回退资格。 */
export function verifyStandalonePredecessor(sourceId: string, qualification: HostedQualification) {
  const { path, sha256, workspaceId, sourceSha256 } = qualification
  fixedDeliverySource(sourceId)
  assert.ok(sha256Pattern.test(sha256) && sha256Pattern.test(sourceSha256), '独立回退缺少冻结旧版本或资格回执摘要')
  const file = lstatSync(path)
  assert.ok(file.isFile() && file.size <= 1024 * 1024 && realpathSync(path) === path, '旧版本资格回执须是已确认的普通文件')
  const bytes = readFileSync(path)
  assert.equal(digest(bytes), sha256, '旧版本资格回执已发生变化')
  const proof = JSON.parse(bytes.toString('utf8'))
  const { business, sourceDigest, loadedDigest, containerId, image } = proof ?? {}
  assert.ok(proof?.qualifyPredecessor === true && proof.workspaceId === workspaceId && proof.source === sourceId
    && sourceDigest === `sha256:${sourceSha256}` && sha256Pattern.test(containerId) && /^sha256:[a-f0-9]{64}$/.test(loadedDigest)
    && /^sha256:[a-f0-9]{64}$/.test(image) && business?.sourceId === sourceId && business.imageId === image
    && business.harnessContainerId === containerId && business.harnessDigest === loadedDigest
    && /^session-[a-z0-9-]+$/i.test(business.sessionId) && typeof business.requestId === 'string' && business.requestId.length > 0
    && business.turnEnd === 'completed' && business.replyVerified === true && business.modelError === false
    && business.modelRoutes?.length > 0 && business.modelRoutes.every((route: unknown) => isDeepStrictEqual(route, model))
    && business.calls?.length === 1 && business.calls[0]?.name === directAssetTool && business.calls[0]?.callId === business.tool?.callId
    && business.tool?.name === directAssetTool && isDeepStrictEqual(business.tool.arguments, asset)
    && Object.entries(result).every(([name, expected]) => business.tool[name] === expected),
  '旧版本未通过当前工作区、冻结来源、本地 Qwen3.8-27B/off 和固定 Mock 的实际业务复核')
  return { state: 'pass' as const, receiptSha256: sha256, sourceSha256, workspaceId }
}

async function verifyReinstallPair(current: StandaloneEdition, previous: StandaloneEdition) {
  const currentSource = fixedDeliverySource(current.source.sourceId), previousSource = fixedDeliverySource(previous.source.sourceId)
  assert.ok(current.source.sourceId !== previous.source.sourceId && current.source.program === previous.source.program
    && current.source.data === previous.source.data && current.source.arch === previous.source.arch
    && current.medium.archiveSha256 !== previous.medium.archiveSha256 && isDeepStrictEqual(current.medium.image, previous.medium.image),
  '独立回退需要同批固定程序、同架构镜像、两个不同版本的已核对离线包')
  const repository = installedRepositoryLayout(dirname(current.source.program)).business
  assert.equal(realpathSync(repository), repository, '独立回退须在同批业务仓核对 Git 历史')
  assert.ok(isBusinessAncestor(repository, previousSource.tag, currentSource.tag), '独立回退包的版本关系不符')
}

function retainedHome({ target, homeDirectory }: { target: string; homeDirectory: Medium['homeDirectory'] }) {
  const path = join(target, homeDirectory)
  assert.equal(realpathSync(path), path, '独立回退的原生 HOME 归属发生变化')
  const identity = statSync(path, { bigint: true })
  return { path, inode: `${identity.dev}:${identity.ino}`, sha256: digest(JSON.stringify(collectEntries(path))) }
}

async function observeStandaloneGeneration(edition: StandaloneEdition, stage: string, port: number, save: Save, progress: Progress,
  options: { keepRunning?: boolean; temporaryRoot?: string } = {}) {
  const scopedSave: Save = (file, value) => save(`${stage}-${file}`, value)
  const observed = await runStandaloneInstall(edition, scopedSave, progress, { port, retainHome: true, ...options })
  const observation = { stage, ...observed, home: retainedHome(observed.installation) }
  save(`${stage}-standalone-generation.json`, observation)
  return observation
}

type Generation = Awaited<ReturnType<typeof observeStandaloneGeneration>>

function confirmStandaloneGenerations(initial: Awaited<ReturnType<typeof runStandaloneInstall>>, later: Generation[], running?: Generation) {
  const observations = [initial, ...later]
  assert.ok(new Set(observations.map(item => item.runtime.entry)).size === 1
    && new Set(observations.map(item => item.runtime.id)).size === observations.length
    && new Set(observations.map(item => item.business.sessionId)).size === observations.length
    && new Set(observations.map(item => item.business.requestId)).size === observations.length
    && new Set(observations.map(item => item.business.expectationSha256)).size === 1
    && new Set(observations.map(item => item.business.resultSha256)).size === 1
    && new Set(later.map(item => item.home.inode)).size === later.length
    && later.filter(item => item !== running).every(item => isDeepStrictEqual(item.home, retainedHome(item.installation))),
  '独立回退的地址、分代 HOME、实例或业务验收结果不一致')
}

/** 固定程序目前仅支持干净重装不同版本。保持同一回环地址，分代保存独立 HOME。 */
export async function runStandaloneRollback(current: StandaloneEdition, previous: StandalonePredecessor, save: Save, progress: Progress,
  { keepFinalRunning = false, temporaryRoot }: { keepFinalRunning?: boolean; temporaryRoot?: string } = {}) {
  await verifyReinstallPair(current, previous)
  const qualification = verifyStandalonePredecessor(previous.source.sourceId, previous.qualification)
  const port = await httpPort()
  const stages = [
    { stage: 'delivery', edition: current, label: '安装当前独立交付版本' },
    { stage: 'rollback', edition: previous, label: '在同一地址离线安装已复核的旧版本' },
    { stage: 'redeploy', edition: current, label: '在同一地址再次离线安装当前版本' },
  ] as const
  const observations = []
  for (const { stage, edition, label } of stages) {
    progress(label)
    observations.push(await observeStandaloneGeneration(edition, stage, port, save, progress, {
      keepRunning: stage === 'redeploy' && keepFinalRunning, temporaryRoot,
    }))
  }
  const [initial, restored, redeployed] = observations
  confirmStandaloneGenerations(initial, [restored, redeployed], keepFinalRunning ? redeployed : undefined)
  assert.ok(![restored, redeployed].some(item => item.home.inode === initial.home.inode)
    && isDeepStrictEqual(initial.home, retainedHome(initial.installation)), '独立回退更改了原生初始 HOME')
  const proof = { state: 'pass' as const, initial, previous: { sourceId: previous.source.sourceId, qualification },
    restored, redeployed, deployment: 'same-address-reinstall' as const }
  save('standalone-rollback-observed.json', proof)
  return proof
}

function readSealedStandaloneFile({ path, sha256 }: SealedFile) {
  const file = lstatSync(path)
  assert.ok(sha256Pattern.test(sha256) && file.isFile() && file.size <= 1024 * 1024 && realpathSync(path) === path,
    '独立首次安装需要已核对的原始回执文件')
  const bytes = readFileSync(path)
  assert.equal(digest(bytes), sha256, '独立首次安装回执已发生变化')
  return JSON.parse(bytes.toString('utf8'))
}

export function standaloneJourneyOperation(target: unknown) {
  if (typeof target !== 'string') return undefined
  const scratch = dirname(dirname(dirname(target)))
  const match = /^operation-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-installation$/.exec(basename(scratch))
  if (match && dirname(scratch) === join(controlRoot, '.tmp/work') && target === standaloneInstallRoot(agentId, join(scratch, 'home'))) {
    return { scratch, operationId: 'hep-operation-' + match[1] }
  }
}

/** 使用首次同批离线安装和清理的原始回执，后续演练可复用这次业务结果和回环端口。 */
export function verifyInitialStandaloneObservation(edition: StandaloneEdition, observation: InitialStandaloneObservation) {
  const initial = readSealedStandaloneFile(observation.delivery)
  const cleanup = readSealedStandaloneFile(observation.cleanup)
  const { runtime, business, installation } = initial ?? {}
  const { medium, source, exportSha256 } = edition
  fixedDeliverySource(source.sourceId)
  const codeOnly = source.computeRoute === 'code-only'
  const expectedResult = digest(JSON.stringify(result))
  assert.ok(installation?.mode === 'offline' && installation.archiveSha256 === medium.archiveSha256
    && typeof installation.target === 'string' && (standaloneJourneyOperation(installation.target)
      || /^\/var\/tmp\/hep-journey-10-[A-Za-z0-9]+\/home\/standalone\/security-operations-expert$/.test(installation.target))
    && installation.project === `hep-agent-${agentId}-${digest(installation.target).slice(0, 12)}`
    && cleanup?.cleaned === true && cleanup.project === installation.project && cleanup.target === installation.target
    && sha256Pattern.test(runtime?.id) && runtime.image === medium.image.id && runtime.fingerprint === medium.image.fingerprint
    && runtime.harnessSha256 === medium.harnessSha256 && runtime.exportSha256 === exportSha256 && runtime.sourceId === source.sourceId
    && business?.completed === true && business.replyVerified === true
    && (codeOnly ? business.modelRequestHeaderCount === 0 && sha256Pattern.test(business.modelReceiptSha256)
      && sha256Pattern.test(business.workflowReceiptSha256)
      : isDeepStrictEqual(business.model, model) && Number.isSafeInteger(business.modelRequestHeaderCount) && business.modelRequestHeaderCount >= 1)
    && /^session-[a-z0-9-]+$/i.test(business.sessionId) && typeof business.requestId === 'string' && business.requestId.length > 0
    && business.expectationSha256 === expectedResult && business.resultSha256 === expectedResult && isDeepStrictEqual(business.result, result)
    && business.tool?.name === (codeOnly ? directAssetTool : groupedAssetTool)
    && typeof business.tool.callId === 'string' && isDeepStrictEqual(business.tool.arguments, asset)
    && Number.isSafeInteger(business.tool.resultSequence) && business.tool.resultSequence > business.requestSequence
    && business.tool.resultSequence < business.completionSequence,
  '独立首次安装、原生模型与本机 Mock 回执、退出状态或交付版本不一致')
  const entry = new URL(runtime.entry)
  const port = Number(entry.port)
  assert.ok(entry.protocol === 'http:' && entry.hostname === '127.0.0.1' && port >= 1024 && port !== 18120
    && entry.pathname === '/assistant/' && !entry.username && !entry.password && !entry.search && !entry.hash, '独立回退只能复用首次验收的专用本机端口')
  return { initial: initial as Awaited<ReturnType<typeof runStandaloneInstall>>, port }
}

/** 交付版本已通过真实会话后，可升级到独立试验后继，再恢复并重装同一已验收交付版本。 */
export async function runStandaloneRecovery(delivery: StandaloneEdition, successor: StandaloneEdition,
  observation: InitialStandaloneObservation, save: Save, progress: Progress,
  { keepFinalRunning = false, temporaryRoot }: { keepFinalRunning?: boolean; temporaryRoot?: string } = {}) {
  if (fixedDeliverySource(delivery.source.sourceId).variantId) await verifyReinstallPair(delivery, successor)
  else await verifyReinstallPair(successor, delivery)
  const { initial, port } = verifyInitialStandaloneObservation(delivery, observation)
  const mock = await verifyBaselineMockService()
  await Promise.all([delivery, successor].map(edition => requireSafeMedium(edition.medium, edition.source, mock.upstream, edition.exportSha256)))
  let changed: Generation | undefined, changeError: unknown
  let restored: Generation | undefined, redeployed: Generation | undefined
  try { changed = await observeStandaloneGeneration(successor, 'successor', port, save, progress, { temporaryRoot }) }
  catch (error) { changeError = error }
  let phase = 'rollback'
  try {
    restored = await observeStandaloneGeneration(delivery, 'rollback', port, save, progress, { temporaryRoot })
    if (!changed) {
      confirmStandaloneGenerations(initial, [restored])
      phase = 'successor'
      throw new Error('后继版本未通过独立原生业务复验，已按原离线介质恢复交付版本', { cause: changeError })
    }
    phase = 'redeploy'
    redeployed = await observeStandaloneGeneration(delivery, 'redeploy', port, save, progress, { keepRunning: keepFinalRunning, temporaryRoot })
    phase = 'evidence'
    confirmStandaloneGenerations(initial, [changed, restored, redeployed], keepFinalRunning ? redeployed : undefined)
  } catch (error) {
    save('standalone-recovery-observed.json', { state: 'fail', failedStage: phase, initialReceipts: observation,
      successorVerified: Boolean(changed), restored, redeployed })
    throw error
  }
  const proof = { state: 'pass' as const, initial, initialReceipts: observation, changed, restored, redeployed,
    deployment: 'same-address-reinstall' as const }
  save('standalone-recovery-observed.json', proof)
  return proof
}
