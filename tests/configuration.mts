import assert from 'node:assert/strict'
import { repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { corePostgresPaths, corePostgresResources } from '../harness-engineering-platform/packages/tooling/hep-deploy/postgres-core.mts'
import { createStore, databaseUrlFile, readDatabaseUrl } from '../harness-engineering-platform/packages/host/hep-persistence-postgres/contracts/postgres-store.ts'
import { publicOutput } from '../tools/package.mts'
import { registerMcpTestGroup, verifyMcpTestGroup } from './configuration-mcp.mts'
import { configureBusinessDefault, configureImageAndAssistant, configureRuntimeAccess, observeBusinessDefault } from './configuration-settings.mts'
import { prepareMockConnectivity, verifyRuntimeProjection } from './instance-journey-native.mts'
import { checkEvaluationCaseBrowser } from './journey-browser.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { readConfigurationHandoff } from './journey-checks.mts'
import { journeyContract } from './journey-deep.mts'
import { readJourneyMcpSnapshot, switchJourneyMcpAddresses } from './journey-mcp-addresses.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const execute = promisify(execFile)
const { sql } = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const imagePattern = /^sha256:[a-f0-9]{64}$/
const progress = (message: string) => console.error(`旅程 02 ${message}`)
const blocked = (message: string) => Object.assign(new Error(message), { blocked: true })

export async function probeFeedbackReadiness(platform: Awaited<ReturnType<typeof openPrivatePlatform>>['platform']) {
  try {
    const result = await platform('agents/feedback/list', { limit: 1 }, AbortSignal.timeout(8000))
    assert.ok(Array.isArray(result?.items) && result.items.length <= 1, '反馈列表接口未返回可核对的数据')
    return { state: 'ready' as const }
  } catch (error) {
    const reason = publicOutput(error instanceof Error ? error.message : String(error)).split('\n', 1)[0]
    const action = reason.includes('反馈存储未启用')
      ? '请在当前私有安装备份并迁移评测数据，启用评测 PostgreSQL 后重启平台，再回读反馈列表。'
      : '请先核对当前私有平台的认证与评测数据库连接，再回读反馈列表。'
    return { state: 'warning' as const, reason, action }
  }
}

function effectiveControlDigest(configuration: unknown) {
  assert.ok(configuration && typeof configuration === 'object' && !Array.isArray(configuration), '运行权限配置须可读取')
  return sha256(JSON.stringify(configuration))
}

export function verifyConfigurationForInstance(expected: { mcpRevision: string; controlRevision: string; effectiveControlSha256?: string },
  mcp: { revision: string }, control: { revision: string; configuration: unknown }) {
  assert.equal(mcp.revision, expected.mcpRevision, '当前 MCP 配置与 02 交接不符，请重新验收 02 的配置')
  if (expected.effectiveControlSha256 !== undefined) {
    assert.equal(effectiveControlDigest(control.configuration), expected.effectiveControlSha256,
      '当前有效运行权限配置与 02 交接不符，请重新验收 02 的配置')
  } else {
    assert.equal(control.revision, expected.controlRevision, '当前运行权限修订与旧版 02 交接不符，请重新验收 02 的配置')
  }
}

async function installedPlatform(installation: string, home: string, args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(HEP_|HARNESS_|DSH_|PYTHONHOME$|PYTHONPATH$|NODE_PATH$)/.test(key)))
  const { stdout } = await execute('/bin/bash', ['-c', 'source ./tools/hep-env.sh --inherit && exec ./harness-engineering-platform/packages/tooling/hep-deploy/platform-support/hep "$@"', 'journey-02', ...args], {
    cwd: installation, timeout: 180_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
      XDG_CACHE_HOME: join(home, '.cache'), XDG_RUNTIME_DIR: join(home, '.runtime'), DBUS_SESSION_BUS_ADDRESS: undefined },
  })
  return stdout
}

/** 离线包保存旧 Run 时，在私有验收安装内按正式顺序启用反馈依赖的数据库域。 */
export async function prepareJourneyDatabase(target: Awaited<ReturnType<typeof activateHandoff>>, directory: string) {
  const installation = dirname(target.program), home = dirname(installation)
  const cli = async (...args: string[]) => JSON.parse(await installedPlatform(installation, home, args))
  const domains = [
    ['instances', 'HEP_INSTANCE_PG_ENABLED'],
    ['business-control', 'HEP_BUSINESS_CONTROL_PG_ENABLED'],
    ['evaluation', 'HEP_EVALUATION_PG_ENABLED'],
  ] as const
  const settings = await cli('config', 'explain', '--json')
  const pending = domains.filter(([, key]) => !settings.keys.some((entry: { key: string; value: unknown }) =>
    entry.key === key && (entry.value === true || entry.value === 'true')))
  if (!pending.length) return { changed: false, domains: domains.map(([domain]) => domain) }

  mkdirSync(directory, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync(directory), directory)
  const save = (name: string, value: unknown) => writeFileSync(join(directory, name + '.json'),
    JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await installedPlatform(installation, home, ['platform', 'stop'])
  assert.equal((await cli('platform', 'status', '--json')).status, 'stopped')
  for (const [domain, key] of pending) {
    const command = ['data', 'migrate-domain', domain]
    const plan = await cli(...command, '--dry-run', '--json')
    assert.match(plan.source_digest, /^[a-f0-9]{64}$/)
    assert.equal(plan.issues.length, 0)
    save(domain + '-plan', plan)
    const file = join(directory, domain + '.dump')
    if (!existsSync(file)) save(domain + '-backup', await cli('db', 'backup', '--file', file, '--json'))
    const proof = ['--source-digest', plan.source_digest, '--backup-file', file, '--json']
    if (domain === 'business-control') {
      assert.match(plan.instance_binding_digest, /^[a-f0-9]{64}$/)
      proof.push('--instance-binding-digest', plan.instance_binding_digest)
    }
    save(domain + '-apply', await cli(...command, '--apply', ...proof))
    save(domain + '-activate', await cli(...command, '--activate', ...proof))
    if (domain === 'business-control') await cli(...command, '--refresh-projection', '--json')
    assert.ok((await cli('config', 'set', key + '=true', '--json')).ok)
    const verified = await cli('data', 'reconcile', domain, '--json')
    assert.equal(verified.issues.length, 0)
    save(domain + '-reconcile', verified)
  }
  await installedPlatform(installation, home, ['platform', 'start', '--host', target.base.hostname, '--port',
    target.base.port, '--public-url', target.base.href])
  return { changed: true, domains: domains.map(([domain]) => domain) }
}

export async function activateHandoff(handoff: ReturnType<typeof readConfigurationHandoff>) {
  const receipt = handoff.installation
  const details = receipt.journey01Details['installation-handoff']
  const recovered = receipt.journey01Details['database-recovery'] ?? receipt.journey01Details.database
  const evidence = dirname(handoff.installationEvidence)
  const home = join(evidence, 'home'), installation = receipt.paths.installation
  assert.equal(receipt.paths.evidence, evidence)
  assert.equal(receipt.paths.home, home)
  assert.ok([join(home, 'hep-lab'), join(evidence, 'installation')].includes(installation), '01 安装须位于本次离线验收目录')
  const program = join(installation, 'harness-engineering-platform')
  const data = join(installation, repositoryPathsForLayout(receipt.release?.directoryLayoutVersion).data)
  const manager = join(installation, 'platform-manager-dsh-home')
  for (const path of [installation, home, program, data, manager]) assert.equal(realpathSync(path), path, '01 安装目录须保持真实路径')
  assert.equal(receipt.paths.program, program)
  assert.equal(receipt.paths.data, data)
  assert.equal(receipt.paths.manager, manager)
  assert.equal(details.program, program)
  assert.equal(details.data, data)
  assert.equal(read(join(data, 'workspace.json')).id, handoff.workspaceId)
  assert.equal(receipt.install.database.location, 'local')
  assert.equal(receipt.install.database.project, details.postgresProject)
  assert.equal(recovered.project, details.postgresProject)
  assert.equal(recovered.workspaceId, handoff.workspaceId)
  assert.match(recovered.image, imagePattern)
  assert.match(receipt.install.image.id, imagePattern)
  assert.ok(['amd64', 'arm64'].includes(receipt.arch), '01 安装架构无效')
  assert.ok(!process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith('unix:///'), '02 要求本机 Docker 套接字')
  const local = corePostgresPaths(data, handoff.workspaceId)
  const resources = corePostgresResources(local)
  assert.ok(local.project === details.postgresProject && recovered.volume === `${local.project}_data`
    && resources.containers.length === 1 && resources.volumes.includes(recovered.volume),
  '02 需要 01 原有的本机私有 PostgreSQL 和数据卷')
  const readPrivateConnection = () => {
    assert.ok(databaseUrlFile(program) === local.appUrlFile && realpathSync(local.appUrlFile) === local.appUrlFile,
      '安装环境的连接文件与 01 私有 PostgreSQL 不符')
    const connection = new URL(readDatabaseUrl(local.appUrlFile))
    assert.ok(connection.hostname === '127.0.0.1' && connection.port && connection.pathname === '/hep'
      && connection.username === 'hep_runtime' && !connection.search, '数据库连接应指向 01 私有环回 PostgreSQL')
    return connection
  }
  readPrivateConnection()
  const base = new URL(details.base)
  const businessOrigin = details.businessOrigin ? new URL(details.businessOrigin) : undefined
  const port = Number(base.port)
  const privateHost = businessOrigin ? dockerBridgeAddress() : '127.0.0.1'
  assert.ok(base.protocol === 'http:' && base.hostname === privateHost && port >= 1024 && port === receipt.ports.platform
    && !base.username && !base.password && !base.search && !base.hash && base.pathname.endsWith('/')
    && (!businessOrigin || businessOrigin.href === `http://${privateHost}:${receipt.ports.gateway}/`), '02 只接续 01 记录的本机私有端口')
  assert.match(handoff.environment, /^[a-z0-9-]+$/, '01 批次环境无效')
  const managed = managedState(data, program)
  const startArgs = ['platform', 'start', '--host', base.hostname, '--port', base.port, '--public-url', base.href]
  if (!managed) {
    console.error('阶段：resume-installation')
    const resumed = JSON.parse(await installedPlatform(installation, home, ['db', 'init', '--root', program, '--data-root', data, '--postgres-image', recovered.image, '--json']))
    assert.ok(resumed.location === 'local' && resumed.project === local.project && resumed.workspace_id === handoff.workspaceId
      && resumed.status?.state === 'ready', '数据库恢复回执未绑定到 01 的私有 Compose 项目')
    await installedPlatform(installation, home, startArgs)
  } else if ((managed.phase === 'starting' || managed.phase === 'initializing')
    && managed.host === base.hostname && managed.port === port && new URL(managed.publicUrl ?? managed.url).href === base.href
    && ownsPort(managed.pid, managed.host, managed.port)) {
    const status = JSON.parse(await installedPlatform(installation, home, ['platform', 'status', '--json']))
    if (status.status !== 'running' || status.pid !== managed.pid || status.programRoot !== program || status.dataRoot !== data) {
      console.error('阶段：resume-installation')
      await installedPlatform(installation, home, startArgs)
    }
  }
  const assertReady = async () => {
    const state = managedState(data, program)
    assert.ok(state && state.host === base.hostname && state.port === port
      && new URL(state.publicUrl ?? state.url).href === base.href && ownsPort(state.pid, state.host, state.port), '没有找到 01 安装对应的私有平台监听')
    for (let attempt = 0; ; attempt++) {
      const status = JSON.parse(await installedPlatform(installation, home, ['platform', 'status', '--json']))
      assert.ok(status.pid === state.pid && status.programRoot === program && status.dataRoot === data, '私有平台进程或数据根与原安装不一致')
      if (status.status === 'running' && status.database?.state === 'ready') break
      assert.ok(attempt < 2, '私有平台或 PostgreSQL 尚未就绪')
      await delay(750)
    }
    if (businessOrigin) assert.ok(ownsPort(state.pid, businessOrigin.hostname, Number(businessOrigin.port)), '私有业务网关监听与 01 安装交接不符')
    const filters = ['io.hep.workspace=' + handoff.workspaceId, 'io.hep.component=postgres', 'com.docker.compose.project=' + local.project]
    const { stdout } = await execute('docker', ['ps', '--quiet', '--no-trunc', ...filters.flatMap(value => ['--filter', 'label=' + value])], { timeout: 10_000 })
    const container = stdout.trim()
    assert.match(container, /^[a-f0-9]{64}$/, '01 私有 PostgreSQL 必须唯一且正在运行')
    const inspected = await execute('docker', ['container', 'inspect', '--format',
      '[{{json .Image}},{{json .Mounts}},{{json .NetworkSettings.Ports}}]', container], { timeout: 10_000 })
    const [image, mounts, ports] = JSON.parse(inspected.stdout)
    // 重启后 Docker 可以重新分配宿主端口，正式数据库入口会同步连接文件。
    const connection = readPrivateConnection()
    assert.ok(image === recovered.image && mounts.some((item: any) => item.Type === 'volume' && item.Name === recovered.volume
      && item.Destination === '/var/lib/postgresql/data') && mounts.some((item: any) => item.Type === 'bind'
      && item.Source === local.adminSecret && item.Destination === '/run/secrets/hep_pg_admin_password'),
    '正在使用的 PostgreSQL 镜像、卷或凭据挂载与 01 不一致')
    assert.ok(ports['5432/tcp']?.some((item: any) => item.HostIp === connection.hostname && item.HostPort === connection.port),
      '当前私有连接文件与 PostgreSQL 容器的环回端口不一致')
    if (receipt.journey01Details.database) return { pid: state.pid, birth: state.birth, postgresContainer: container, restoredMarkers: [] }
    const restoredMarkers = [recovered.beforeMarker, recovered.afterMarker]
    assert.ok(restoredMarkers.every(marker => typeof marker === 'string') && new Set(restoredMarkers).size === 2, '01 恢复标记无效')
    const db = createStore(connection.href)
    try {
      const result = await sql`select distinct request_id from hep.audit_events
        where detail->>'workspaceId' = ${handoff.workspaceId} and object_kind = 'acceptance-run' and object_id = ${receipt.id}
          and actor = 'isolated-acceptance' and action = 'journey-db-probe' and outcome = 'succeeded'
          and request_id in (${restoredMarkers[0]}, ${restoredMarkers[1]})`.execute(db)
      assert.equal(result.rows.length, 2, '无法回读 01 记录的两个 PostgreSQL 恢复标记')
    } finally { await db.destroy() }
    return { pid: state.pid, birth: state.birth, postgresContainer: container, restoredMarkers }
  }
  return { base, program, data, manager, imageId: receipt.install.image.id, arch: receipt.arch, environment: handoff.environment,
    postgresProject: details.postgresProject, assertReady, identity: await assertReady() }
}

export async function openPrivatePlatform(base: URL, data: string, workspaceId: string) {
  const account = read(join(data, '.hep/state/credentials/admin.json'))
  const login = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual',
    headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: account.username, password: account.password }), signal: AbortSignal.timeout(30_000) })
  const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  assert.ok(login.status === 303 && cookie, '01 私有平台的管理员认证失败')
  const send = async (channel: string, method: string, payload: unknown, authenticated = true, signal?: AbortSignal) => {
    const rpcId = randomUUID()
    const response = await fetch(new URL(`${channel}/${method}`, base), { method: 'POST', redirect: 'manual',
      headers: { origin: base.origin, ...(authenticated ? { cookie } : {}), 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000) })
    const envelope = response.ok && response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined
    if (envelope) assert.equal(envelope.rpcId, rpcId, '原生 RPC 回执身份不符')
    return { response, result: envelope?.result }
  }
  const rpc = async (channel: string, method: string, payload: unknown, signal?: AbortSignal) => {
    const { response, result } = await send(channel, method, payload, true, signal)
    if (!result?.ok) {
      const rpcCode = result?.error?.code
      const reason = result?.error?.details?.reason
      const details = [result?.error?.message ?? '没有成功回执', reason]
        .filter((part): part is string => typeof part === 'string' && Boolean(part.trim()))
        .map(part => publicOutput(part).trim().replace(/\s*\r?\n\s*/g, ' / ').slice(0, 3000))
      const message = `${method} HTTP ${response.status} ${details.join(' / ')}`
      throw Object.assign(new Error(message), {
        httpStatus: response.status,
        ...(typeof rpcCode === 'string' && /^[a-z0-9_-]{1,64}$/i.test(rpcCode) ? { rpcCode } : {}),
      })
    }
    return result.value
  }
  const platform = (method: string, payload: unknown = {}, signal?: AbortSignal) => rpc('harness-platform', method, payload, signal)
  const native = (method: string, request: unknown, signal?: AbortSignal) => rpc('api', method, { args: { request } }, signal)
  const anonymous = async (method: string, payload: unknown = {}) => {
    const { response, result } = await send('harness-platform', method, payload, false)
    return { status: response.status, ok: result?.ok === true }
  }
  const inventory = await platform('inventory')
  assert.equal(inventory.root, data)
  assert.equal(inventory.workspace?.id, workspaceId, '在线工作区与 01 交接不符')
  const downloadRunEvidence = async (runId: string, path: string) => {
    assert.match(runId, /^run-[a-f0-9-]{36}$/i, '评测证据下载须绑定本次 Run')
    assert.ok(typeof path === 'string' && !path.includes('\\') && path.length <= 512
      && path.split('/').every(part => part && part !== '.' && part !== '..'), '评测证据路径须在同一 Run 内')
    const url = new URL('api/harness-platform/runs/download', base)
    url.search = new URLSearchParams({ kind: 'file', run_id: runId, path }).toString()
    const signal = AbortSignal.timeout(90_000)
    const observe = () => fetch(url, { headers: { cookie }, redirect: 'error', signal })
    let response = await observe()
    for (const interval of [250, 750]) {
      const pending = response.status === 409
        && (await response.json().catch(() => null))?.error?.code === 'run_not_sealed'
      if (!pending && ![500, 502, 503, 504].includes(response.status)) break
      if (!response.bodyUsed) await response.body?.cancel()
      await delay(interval, undefined, { signal })
      response = await observe()
    }
    assert.equal(response.status, 200, `评测原始证据下载失败（HTTP ${response.status}）`)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength
      assert.ok(size <= 16 * 1024 * 1024, '评测原始证据超过本轮保留预算')
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  return { platform, native, anonymous, downloadRunEvidence }
}

function toolArguments(event: any) {
  const value = event.data?.arguments
  return typeof value === 'string' ? JSON.parse(value) : value
}

function mockReceipt(value: unknown, expected: { assetId: number; hostname: string }): { assetId: number; hostname: string; simulated: true; sideEffect: false } | undefined {
  if (typeof value === 'string') {
    try { return mockReceipt(JSON.parse(value), expected) } catch { return undefined }
  }
  if (!value || typeof value !== 'object') return undefined
  if ('simulated' in value && value.simulated === true && 'sideEffect' in value && value.sideEffect === false
    && 'code' in value && value.code === 200 && 'data' in value && value.data && typeof value.data === 'object'
    && 'assetId' in value.data && value.data.assetId === expected.assetId && 'hostname' in value.data && value.data.hostname === expected.hostname) {
    return { assetId: expected.assetId, hostname: expected.hostname, simulated: true, sideEffect: false }
  }
  return Object.values(value).map(item => mockReceipt(item, expected)).find(Boolean)
}

async function probeAssistant({ platform, native }: Awaited<ReturnType<typeof openPrivatePlatform>>, selection: any,
  group: Awaited<ReturnType<typeof verifyMcpTestGroup>>, save: (name: string, value: unknown) => void) {
  const prepared = await platform('assistant/prepare-session')
  const sessionId = prepared.session_id, requestId = randomUUID()
  assert.match(sessionId, /^session-[a-z0-9-]+$/i)
  await native('session/rename', { sessionId, title: '旅程 02 模型与 MCP 分组验收' })
  const tool = { action: 'callTool', input: { groupId: group.groupId, toolName: group.toolName, arguments: group.arguments } }
  const task = `执行一次平台基础配置验收。请立即且仅调用一次已授权的只读工具 platform_mcp，参数为 ${JSON.stringify(tool)}。读取工具回执后简要回复实际结果，不调用其他工具。`
  save('assistant-request.json', { sessionId, requestId, groupId: group.groupId, toolName: group.toolName })
  const started = Date.now()
  let nextNotice = started + 20_000
  let rows: any[] = [], user: any, ended: any
  try {
    const result = await platform('assistant/session', { session_id: sessionId, request_id: requestId, task, context: { page: 'mcp' } })
    assert.ok(result.accepted === true && result.session_id === sessionId, '管理助手未受理本次真实请求')
    while (Date.now() - started < 180_000) {
      const value = await native('session/events', { address: { kind: 'session', sessionId }, maxMessages: 100 })
      assert.ok(!value.hasMore, '验收会话超过工具调用证据窗口')
      rows = value.records.map((record: any) => record.event)
      user = rows.find(row => row.type === 'user/message' && row.data?.source?.rpcId === requestId)
      ended = user && rows.find(row => row.type === 'turn/end' && row.seq > user.seq)
      if (ended) break
      if (Date.now() >= nextNotice) {
        progress(`等待管理助手真实调用，已用时 ${Math.floor((Date.now() - started) / 1000)} 秒`)
        nextNotice = Date.now() + 20_000
      }
      await delay(1500)
    }
    assert.ok(ended, '管理助手请求未在 180 秒内产生结束事件')
  } catch (error) {
    const cancelled = await platform('assistant/cancel', { session_id: sessionId }).then(() => true, () => false)
    save('assistant-cancel.json', { sessionId, requestId, cancelled })
    throw error
  }
  const turn = rows.filter(row => row.seq > user.seq && row.seq <= ended.seq)
  const routes = turn.filter(row => row.type === 'request/header').map(row => {
    const config = row.data?.header?.config
    return { provider: config?.provider, model: config?.model, reasoningEffort: config?.reasoningEffort }
  })
  const calls = turn.filter(row => row.type === 'tool/call')
  const turnOutcome = { sessionId, requestId, routes, calls: calls.map(row => ({ name: row.data?.name, callId: row.data?.callId })),
    turnEnd: ended.data?.reason?.kind }
  save('assistant-turn.json', turnOutcome)
  if (ended.data?.reason?.kind !== 'completed') {
    const diagnostic = ended.data?.reason?.error?.message ?? ended.data?.reason?.message ?? ''
    if (/\b(401|402|429)\b|余额|insufficient balance|invalid api key/i.test(diagnostic)) {
      throw blocked('实际模型请求被提供方拒绝，请核对 DeepSeek 凭据、余额或限流')
    }
    throw new Error(`管理助手实际请求结束状态异常 ${ended.data?.reason?.kind ?? 'unknown'}`)
  }
  assert.ok(routes.length > 0 && routes.every(route => ['provider', 'model', 'reasoningEffort'].every(key => route[key as keyof typeof route] === selection[key])), '实际模型请求与已保存的管理助手默认模型不一致')
  assert.ok(calls.length === 1 && calls[0].data.name === 'platform_mcp', '本次管理助手须实际执行一次平台 MCP 工具')
  assert.deepEqual(toolArguments(calls[0]), tool, '实际工具参数与已验证的分组和只读工具不符')
  const receipt = turn.find(row => row.type === 'tool/result' && row.data?.message?.toolCallId === calls[0].data.callId && row.data?.meta?.kind === 'platform-operation')
  const observation = mockReceipt(receipt?.data?.meta?.result?.value, group.expected)
  assert.ok(receipt?.data?.message?.isError !== true && receipt?.data?.meta?.domain === 'mcp' && receipt.data.meta.action === 'callTool'
    && receipt.data.meta.result?.ok === true && observation, '未取得管理助手沿分组调用返回的真实只读 Mock 回执')
  return { ...turnOutcome, groupId: group.groupId, toolName: group.toolName, callId: calls[0].data.callId, ...observation }
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, output: { type: 'string' } } })
  assert.ok(values.handoff && values.output, '用法：configuration.mts --handoff <01 通过的报告> --output <新证据目录>')
  const output = resolve(values.output)
  assert.ok(!existsSync(output), '02 的证据目录必须是新的')
  mkdirSync(output, { recursive: true, mode: 0o700 })
  const report: any = { journey: '02', state: 'running', checkpoints: [] }
  const save = (name: string, evidence: unknown) => writeFileSync(join(output, name), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 })
  const definition = journeyContract[1]
  let current: string = definition.checkpoints[0].id
  const record = (id: string, evidence: unknown, extra: string[] = []) => {
    save(`${id}.json`, evidence)
    report.checkpoints.push({ id, state: 'pass', evidence: [`${id}.json`, ...extra] })
    current = definition.checkpoints[report.checkpoints.length]?.id ?? id
    save('result.json', report)
  }
  try {
    const source = readConfigurationHandoff(root, values.handoff)
    const { runId, releaseId, archiveSha256, workspaceId } = source
    report.handoff = { runId, releaseId, archiveSha256, workspaceId }
    progress('核对 01 交接与在线身份')
    const target = await activateHandoff(source)
    const client = await openPrivatePlatform(target.base, target.data, workspaceId)
    assert.ok(source.installation.journey01Details['installation-handoff'].businessOrigin, '02 需要 01 已验的私有业务网关')
    const installation = source.installation.paths.installation
    const mcpScope = { installation, workspaceId }
    if (readJourneyMcpSnapshot(mcpScope)) {
      const restored = await switchJourneyMcpAddresses(client.platform, mcpScope, 'restore')
      verifyRuntimeProjection(target.data, restored.readback)
      progress('已恢复上次切换前的 MCP 配置，继续验收本轮配置')
    }
    progress('提前核对评测用例页面和反馈存储')
    const feedbackCheck = probeFeedbackReadiness(client.platform).then(feedback => {
      if (feedback.state === 'warning') progress(`后续 06 反馈存储暂不可用 · ${feedback.reason}。${feedback.action}`)
      return feedback
    })
    const browserDirectory = 'evaluation-browser-preflight'
    const browserCheck = checkEvaluationCaseBrowser(target, join(output, browserDirectory), source.installation.paths.installation).then(browser => {
      if (browser.state === 'attention') progress(`后续 05 评测页面请先核对 · ${browser.message}`)
      return browser
    })
    console.error('阶段：image-and-assistant')
    progress('通过平台入口配置标准镜像与管理助手')
    const setting = await configureImageAndAssistant({ platform: client.platform, imageId: target.imageId, environment: target.environment, arch: target.arch })
    record('image-and-assistant', setting)
    console.error('阶段：models-and-mcp')
    progress('登记本机 MCP 服务和分组')
    const registered = await registerMcpTestGroup({ platform: client.platform, base: target.base, workspaceId })
    progress('将同一私有安装的业务资产查询接到本机 Mock')
    const { evidence: businessMock } = await prepareMockConnectivity({ platform: client.platform, target: { ...target, workspaceId }, installation })
    assert.equal(businessMock.beforeRevision, registered.revision, '业务 Mock 配置前分组已发生变化')
    const group = await verifyMcpTestGroup({ platform: client.platform, workspaceId, group: registered, mockRevision: businessMock.afterRevision })
    record('models-and-mcp', { selection: setting.selection, group, businessMock })
    console.error('阶段：access-and-runtime')
    progress('写入运行参数并核对权限拒绝路径')
    const access = await configureRuntimeAccess(client)
    const currentControl = await client.platform('mcp/control/status')
    assert.equal(currentControl.revision, access.revision, '运行权限测试后配置已变化')
    const effectiveControlSha256 = effectiveControlDigest(currentControl.configuration)
    record('access-and-runtime', { ...access, effectiveControlSha256 })
    console.error('阶段：live-probes')
    progress('使用配置后的管理助手发送真实模型和 MCP 请求')
    const live = await probeAssistant(client, setting.selection, group, save)
    progress('核对业务默认模型，按需保存已实测的可用路由')
    const businessDefault = await configureBusinessDefault({ platform: client.platform, testedSelection: setting.selection })
    const [feedback, browser] = await Promise.all([feedbackCheck, browserCheck])
    save('feedback-readiness.json', feedback)
    save('evaluation-browser-readiness.json', browser)
    const browserTrace = `${browserDirectory}/result.json`
    record('live-probes', { ...live, businessDefault }, ['assistant-request.json', 'assistant-turn.json', 'feedback-readiness.json',
      'evaluation-browser-readiness.json', ...(existsSync(join(output, browserTrace)) ? [browserTrace] : [])])
    console.error('阶段：configuration-handoff')
    const identity = await target.assertReady()
    assert.deepEqual(identity, target.identity, '基础配置验收期间平台进程发生变化')
    const [images, models, mcp, control] = await Promise.all([
      client.platform('instances/runtime-images/list', { environment: target.environment, arch: target.arch }),
      client.platform('models/list'), client.platform('mcp/configuration'), client.platform('mcp/control/status'),
    ])
    assert.ok(images.selected?.id === setting.image.id && images.selected?.fingerprint === setting.image.fingerprint,
      '交接时的镜像身份与已验配置不一致')
    assert.deepEqual(models.platform_default, setting.selection, '交接时的管理助手默认模型发生变化')
    assert.deepEqual(observeBusinessDefault(models), businessDefault.after, '交接时的业务默认模型或连接就绪状态发生变化')
    assert.equal(mcp.revision, businessMock.afterRevision, '交接时的 MCP 配置版本发生变化')
    assert.equal(effectiveControlDigest(control.configuration), effectiveControlSha256, '交接时的有效运行权限配置发生变化')
    const versions = Object.fromEntries(report.checkpoints.map((item: any) => [item.id, sha256(readFileSync(join(output, item.evidence[0])))]))
    record('configuration-handoff', { ...report.handoff, ...identity, base: target.base.href, program: target.program, data: target.data,
      manager: target.manager, imageId: target.imageId, imageFingerprint: setting.image.fingerprint, selection: setting.selection,
      businessDefault: businessDefault.after,
      mcpGroupId: group.groupId, mcpRevision: mcp.revision, controlRevision: access.revision, effectiveControlSha256,
      postgresProject: target.postgresProject, versions })
    report.state = 'pass'
  } catch (error) {
    const unavailable = error as { blocked?: boolean; state?: string }
    report.state = !report.handoff || unavailable.blocked || unavailable.state === 'blocked' ? 'blocked' : 'fail'
    report.failure = { message: publicOutput((error as Error).message.split('\n', 1)[0]) }
    save('failure.json', report.failure)
    report.checkpoints.push({ id: current, state: report.state, evidence: ['failure.json'], reason: report.failure.message })
  } finally { save('result.json', report) }
  console.log(JSON.stringify({ state: report.state, evidence: output, failure: report.failure }))
  process.exitCode = report.state === 'pass' ? 0 : report.state === 'blocked' ? 2 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(publicOutput((error as Error).message)); process.exitCode = 1 })
}
