import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { deepSeekFlash1017 } from './configuration-settings.mts'
import { privateAccountEnvironment } from './account-home.mts'
import { sample } from './mock.mts'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { instanceContainerName } from '../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { bindPlatformGroupConnection } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/connections.ts'
import { sha256File } from '../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'
import { installedHarnessSnapshot } from '../harness-engineering-platform/packages/host/hep-assets/contracts/installed-harness-digest.ts'
import { standaloneInstallRoot } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/install-location.mts'
import { standaloneHostHome } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/standalone-compose.mts'

type Command = (label: string, executable: string, args: string[], environment?: NodeJS.ProcessEnv, allowFailure?: boolean) => Promise<{ code: number | null; stdout: string }>
export type McpAcceptanceContext = {
  evidence: string; installation: string; program: string; data: string; manager: string
  base: URL; cookie: string; imageId: string; environment: NodeJS.ProcessEnv; signal: AbortSignal
  release: { directory: string; manifest: any }; command: Command
  cleanupCommand: Command
}
type Ledger = { target: string; method: string; path: string; forwarded: boolean; status?: number; cancelled?: boolean; responseDropped?: boolean }
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const failed = (value: any) => Boolean(value?.isError || value?.error || value?.ok === false)
const simulated = (value: any): boolean => {
  if (typeof value === 'string') { try { return simulated(JSON.parse(value)) } catch { return false } }
  return Boolean(value && typeof value === 'object' && (value.simulated === true && value.sideEffect === false || Object.values(value).some(simulated)))
}
const sourceUri = (uri: string) => {
  const grouped = /^mcp-group:\/[^/]+\/[^/]+\/[rt]\/([A-Za-z0-9_-]+)(?:\{[^{}]+\}|\?[^#]*)?$/.exec(uri)
  return grouped ? Buffer.from(grouped[1], 'base64url').toString() : uri
}
/** 比较业务资源身份时排除连接的 origin；不改写发现或调用返回的数据。 */
export function resourceIdentity(uri: string) {
  const actual = sourceUri(uri)
  if (!/^https?:\/\//.test(actual)) return actual
  return actual.replace(/^https?:\/\/[^/]+/, '')
}
const schemaIdentity = (value: any): any => Array.isArray(value) ? value.map(schemaIdentity) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, schemaIdentity(item)])) : value
export function catalogIdentity(value: any) {
  return {
    tools: (value.tools ?? []).map((tool: any) => ({ name: tool.name, inputSchema: schemaIdentity(tool.inputSchema ?? tool.input_schema), outputSchema: schemaIdentity(tool.outputSchema) })).sort((a: any, b: any) => a.name.localeCompare(b.name)),
    resources: (value.resources?.resources ?? value.resources ?? []).map((item: any) => ({ name: item.name, uri: resourceIdentity(item.uri), mimeType: item.mimeType })).sort((a: any, b: any) => a.uri.localeCompare(b.uri)),
    templates: (value.resourceTemplates?.resourceTemplates ?? value.resourceTemplates ?? []).map((item: any) => ({ name: item.name, uriTemplate: resourceIdentity(item.uriTemplate), inputSchema: schemaIdentity(item.inputSchema) })).sort((a: any, b: any) => a.uriTemplate.localeCompare(b.uriTemplate)),
  }
}
export function mcpInstallationHost(interfaces = networkInterfaces()) {
  const address = interfaces.docker0?.find(item => item.family === 'IPv4' && !item.internal)?.address
  assert.ok(address, '真实 bridge MCP 验收需要已有 Docker docker0 IPv4，不创建宿主网络')
  return address
}
/** 直接复用公开回执消费者，受理丢包与 unknown 不会重新派发写请求。 */
export async function mcpInstanceOperation(call: any, input: any, options: { signal?: AbortSignal; intervalMs?: number; timeoutMs?: number } = {}) {
  const target = { name: input.name, operation: input.operation, operation_id: input.operation_id ?? randomUUID() }
  const receipt = await instanceOperation<any>(call, target, { ...options, submit: { ...input, ...target } })
  assert.ok(receipt.ok, receipt.error?.message || JSON.stringify(receipt))
  return receipt
}
/** 现场连接参数沿用已有分组绑定，保留来源、工具和资源选择。 */
export function privateGroupConnections(mcp: any, entry: URL, token: string) {
  return { ...mcp, servers: mcp.servers.map((server: any) => {
    const bound = bindPlatformGroupConnection(server, id => new URL(`mcp/groups/${id}/v2`, entry).href)
    return bound ? { ...bound, headers: [...(server.headers ?? []).filter((header: any) => header.name.toLowerCase() !== 'authorization'), { name: 'Authorization', value: `Bearer ${token}` }] } : server
  }) }
}
const connectionProof = (mcp: any) => mcp.servers.map((server: any) => {
  const address = (value?: string) => { if (!value) return undefined; const url = new URL(value); return url.origin + url.pathname }
  return { id: server.id, url: address(server.url), specUrl: address(server.specUrl), credential_configured: Boolean(server.apiKey || server.headers?.some((header: any) => header.value)), selection_sha256: digest(server.tools) }
})

/** 在既有 ZIP 安装的生命周期内验收；所有连接修改仅作用本次私有数据根。 */
export async function runMcpAcceptance(context: McpAcceptanceContext) {
  const accountHome = join(context.evidence, 'home')
  assert.equal(context.installation, join(accountHome, 'hep-lab'), 'MCP验收只接受本次私有账户主目录中的平台安装')
  assert.equal(context.program, join(context.installation, 'harness-engineering-platform'))
  assert.equal(context.data, join(context.installation, 'manager-workspace/harness-engineering-platform-data'))
  const directory = join(context.evidence, 'mcp'), upstreamRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../mock_service')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const report: any = { state: 'running', at: new Date().toISOString(), checks: [], sessions: {}, ledger: [], scope: '最终 ZIP 私有平台、同 Harness 托管和独立 Web 实例；原生 MCP/官方 SDK、真实本地固定无害 Mock；不代表外部设备业务效果' }
  const save = (name: string, value: unknown) => writeFileSync(join(directory, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  const persist = () => save('result.json', report)
  const check = (name: string, ok: unknown, detail?: unknown) => { report.checks.push({ name, ok: Boolean(ok), detail }); persist(); assert.ok(ok, name); console.log(`通过：MCP ${name}`) }
  let cleaning = false
  const timed = () => cleaning ? AbortSignal.timeout(45_000) : AbortSignal.any([context.signal, AbortSignal.timeout(45_000)])
  let base = new URL(context.base), cookie = context.cookie, current: any, original: any, managed = false, standalone = false
  const sessionEntries = new Map<string, URL>()
  let originalSites: string | undefined, originalAccess: string | undefined, standaloneHome: string | undefined
  const name = `mcp-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`, groupId = name.slice(0, 32)
  const installed = standaloneInstallRoot('security-operations-expert', accountHome)
  const launcher = join(installed, 'dsh-dev'), children: { child: ChildProcess; fd: number; closed: Promise<void> }[] = [], fronts: Server[] = []
  const clients: any[] = [], ledger: Ledger[] = report.ledger
  const rpc = async (entry: URL, channel: string, method: string, payload: unknown, authenticated = true): Promise<any> => {
    const rpcId = randomUUID(), response = await fetch(new URL(`${channel}/${method}`, entry), { method: 'POST', headers: { origin: entry.origin, 'content-type': 'application/json', ...(authenticated ? { cookie } : {}) },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload }), signal: timed() })
    assert.equal(response.status, 200, `${method} HTTP`)
    const result: any = await response.json(); assert.equal(result.rpcId, rpcId); assert.ok(result.result?.ok, result.result?.error?.message || method)
    return result.result.value
  }
  const platform = (method: string, input: unknown = {}) => rpc(base, 'harness-platform', method, input)
  const native = (entry: URL, method: string, request: unknown = {}) => rpc(entry, 'api', method, { args: { [method === 'session/list' ? '_request' : 'request']: request } }, entry.origin === base.origin)
  async function configuration() { return platform('mcp/configuration') }
  async function update(patch: Record<string, unknown>) {
    current = await configuration()
    current = await platform('mcp/saveConfiguration', { revision: current.revision, ops: Object.entries(patch).map(([field, value]) => ({ op: 'set', path: [field], value })) })
    return current
  }
  async function admin(entry: URL, input: unknown, signal = timed()) {
    const response = await fetch(new URL('api/mcp-manager', entry), { method: 'POST', headers: { origin: entry.origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(input), signal })
    const result: any = await response.json()
    return { status: response.status, value: result }
  }
  async function discovery(entry: URL, target: { serverId?: string; groupId?: string }) {
    const result = await admin(entry, { action: 'test', ...target })
    assert.equal(result.status, 200, JSON.stringify(result.value)); assert.ok(Array.isArray(result.value.tools))
    return result.value
  }
  async function call(entry: URL, target: { serverId?: string; groupId?: string }, toolName: string, args: any, signal = timed()) {
    return admin(entry, { action: 'callTool', ...target, toolName, arguments: args }, signal)
  }
  async function operation(input: any) {
    const operation_id = randomUUID(), target = { name, operation: input.operation, operation_id }
    report.operations ??= []; report.operations.push(target); persist()
    return mcpInstanceOperation((endpoint: string, payload: unknown) => platform(`instances/${endpoint}`, payload), { ...input, ...target }, {
      signal: cleaning ? undefined : context.signal, timeoutMs: 300_000, intervalMs: 1000,
    })
  }
  async function until(predicate: () => Promise<unknown> | unknown, label: string, timeout = 30_000) {
    const end = Date.now() + timeout
    while (!await predicate()) { assert.ok(Date.now() < end, label); await delay(100, undefined, { signal: context.signal }) }
  }
  async function port() {
    const server = createServer(); await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const value = (server.address() as any).port; await new Promise<void>(done => server.close(() => done())); return value
  }
  async function startUpstream(id: string, secret: string, listen = 0) {
    const python = join(upstreamRoot, '.venv/bin/python')
    listen ||= await port()
    assert.ok(existsSync(python), '本地 Mock 使用其已有 .venv，不安装新依赖')
    const fd = openSync(join(directory, `${id}-mock.log`), 'wx', 0o600)
    const child = spawn(python, ['-m', 'uvicorn', 'mcp_upstream:app', '--app-dir', directory, '--host', '127.0.0.1', '--port', String(listen), '--no-access-log'], {
      cwd: upstreamRoot, detached: process.platform !== 'win32', env: { ...context.environment, PYTHONPATH: upstreamRoot, SOC_MOCK_API_KEY: secret }, stdio: ['ignore', fd, fd],
    })
    let spawnError: Error | undefined
    child.once('error', error => { spawnError = error })
    const closed = new Promise<void>(done => child.once('close', () => done()))
    const owned = { child, fd, closed }; children.push(owned)
    await until(async () => { if (spawnError) throw spawnError; assert.equal(child.exitCode, null, '私有 Mock 进程仍运行'); return fetch(`http://127.0.0.1:${listen}/uat/master/health`).then(r => r.ok).catch(() => false) }, '私有 Mock 就绪')
    return { listen, owned }
  }
  async function stopUpstream(owned: typeof children[number]) {
    if (owned.child.exitCode !== null || owned.child.signalCode !== null) { await owned.closed; return }
    const signal = (value: NodeJS.Signals) => { try { if (owned.child.pid && process.platform !== 'win32') process.kill(-owned.child.pid, value); else owned.child.kill(value) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error } }
    signal('SIGTERM'); const timeout = setTimeout(() => signal('SIGKILL'), 3000)
    try { await owned.closed } finally { clearTimeout(timeout) }
  }
  async function front(id: string, upstream: number) {
    const fault = { unavailable: false, hold: '', dropOnce: '' }, held = new Set<import('node:http').ServerResponse>()
    const server = createServer((req, res) => {
      const row: Ledger = { target: id, method: req.method || 'GET', path: new URL(req.url || '/', 'http://localhost').pathname, forwarded: false }; ledger.push(row)
      res.once('close', () => { if (!res.writableFinished) row.cancelled = true; held.delete(res) })
      if (fault.unavailable) { row.status = 503; res.writeHead(503).end('本次测试上游暂不可用'); return }
      if (fault.hold && row.path === fault.hold) { held.add(res); return }
      row.forwarded = true
      const remote = httpRequest({ hostname: '127.0.0.1', port: upstream, path: req.url, method: req.method, headers: req.headers }, response => {
        row.status = response.statusCode
        if (fault.dropOnce === row.path) { fault.dropOnce = ''; row.responseDropped = true; response.resume(); res.destroy(); return }
        res.writeHead(response.statusCode || 502, response.headers); response.pipe(res)
      })
      remote.once('error', () => { if (!res.headersSent) { row.status = 502; res.writeHead(502).end('本次测试上游连接中断') } else res.destroy() })
      res.once('close', () => { if (!res.writableFinished) remote.destroy() }); req.pipe(remote)
    })
    await new Promise<void>(done => server.listen(0, '0.0.0.0', done)); fronts.push(server)
    const listen = (server.address() as any).port
    return { id, port: listen, fault, origin: `http://127.0.0.1:${listen}`, local: `http://host.docker.internal:${listen}`, releaseHeld() { for (const response of held) response.destroy(); held.clear() } }
  }
  async function sdk(entry: URL, token: string) {
    const require = createRequire(join(context.program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
    const { Client, StreamableHTTPClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/client')).href)
    const client = new Client({ name: 'hep-mcp-acceptance', version: '1' }, { versionNegotiation: { mode: 'auto' } })
    await client.connect(new StreamableHTTPClientTransport(entry, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    clients.push(client); return client
  }
  async function session(entry: URL, label: string) {
    const created = await native(entry, 'session/create')
    check(`${label}创建原生 SOC 专用 Session`, Boolean(created.sessionId) && created.agentPreset === 'security-operations-expert')
    await native(entry, 'session/rename', { sessionId: created.sessionId, title: `${name} ${label} MCP验收` })
    const selection = deepSeekFlash1017
    await native(entry, 'session/selectModel', { sessionId: created.sessionId, ...selection })
    report.sessions[label] = { session_id: created.sessionId, selection }; persist(); return created.sessionId
  }
  async function events(entry: URL, sessionId: string) {
    const rows: any[] = []; let beforeSeq: number | undefined
    for (let page = 0; page < 100; page++) {
      const result = await native(entry, 'session/events', { address: { kind: 'session', sessionId }, maxMessages: 100, ...(beforeSeq === undefined ? {} : { beforeSeq }) })
      rows.unshift(...result.records.map((record: any) => record.event))
      if (!result.hasMore || !result.records.length) return rows
      const next = result.records[0].event.seq; assert.ok(beforeSeq === undefined || next < beforeSeq); beforeSeq = next
    }
    throw new Error('MCP验收会话分页未读全')
  }
  async function modelRead(entry: URL, label: string, sessionId: string) {
    const before = await events(entry, sessionId), requestId = randomUUID()
    const accepted = await native(entry, 'session/prompt', { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: '这是只读接口验收。请仅调用 ai-soc-master 中 get_soc_asset_by_asset_id 查询资产 9106 一次，按返回的 simulated/sideEffect 与资产事实作答。不要执行巡检、写入或子任务；不要读取工作区文件。' }] })
    assert.equal(accepted.accepted, true)
    const deadline = Date.now() + 180_000; let rows: any[] = [], completed = false
    while (Date.now() < deadline) {
      const waiting = await native(entry, 'session/wait', { sessionId, timeoutMs: 30_000, afterSeq: before.at(-1)?.seq ?? -1, maxMessages: 100 })
      rows = await events(entry, sessionId); save(`${label}-events.json`, rows)
      if (waiting.reason === 'input-required') throw new Error(`${label}验收等待用户输入，未完成`)
      const user = rows.find(row => row.type === 'user/message' && row.data?.source?.rpcId === requestId)
      const end = rows.filter(row => row.type === 'turn/end' && user && row.seq > user.seq).at(-1)
      if (waiting.reason === 'idle' && end) { assert.equal(end.data?.reason?.kind, 'completed'); completed = true; break }
    }
    check(`${label}真实模型正常结束`, completed)
    const added = rows.filter(row => row.seq > (before.at(-1)?.seq ?? -1)), calls = added.filter(row => row.type === 'tool/call')
    const reads = calls.filter(row => /get_soc_asset_by_asset_id$/.test(row.data?.name ?? row.data?.toolName ?? ''))
    check(`${label}真实原生 MCP 只读调用发生`, reads.length === 1 && calls.every(row => /get_soc_asset_by_asset_id$/.test(row.data?.name ?? row.data?.toolName ?? '')), calls.map(row => ({ type: row.type, name: row.data?.name ?? row.data?.toolName })))
    const receipts = added.filter(row => row.type === 'tool/result' && reads.some(call => call.data.callId === row.data?.message?.toolCallId)).map(row => row.data.message)
    check(`${label}原生工具回执返回实际模拟结果`, receipts.length === 1 && receipts.every(message => message.isError !== true && simulated(message)))
    const headers = added.filter(row => row.type === 'request/header').map(row => row.data?.header?.config)
    const { provider, model, reasoningEffort } = deepSeekFlash1017
    check(`${label}实际使用 DeepSeek Flash 1017 并关闭推理`, headers.length > 0
      && headers.every(header => header?.provider === provider && header.model === model && header.reasoningEffort === reasoningEffort))
    check(`${label}原会话事件保持`, before.every(row => rows.some(after => row.seq === after.seq && digest(row) === digest(after))))
    return rows
  }
  try {
    persist()
    original = await configuration(); current = original
    check('首次私有平台自动准备 Token', /^[a-f0-9]{64}$/.test(current.value.sharedToken))
    check('重复读取 Token 稳定', (await configuration()).value.sharedToken === current.value.sharedToken)
    const withoutExternalCredentials = current.value.servers.map((server: any) => [server.id, server.apiKey ?? '', server.loginPassword ?? ''])
    await update({ sharedToken: '' })
    check('保存空 Token 后自动准备分组链接凭据', /^[a-f0-9]{64}$/.test(current.value.sharedToken) && (await configuration()).value.sharedToken === current.value.sharedToken)
    check('平台不伪造外部服务凭据', digest(withoutExternalCredentials) === digest(current.value.servers.map((server: any) => [server.id, server.apiKey ?? '', server.loginPassword ?? ''])))
    writeFileSync(join(directory, 'mcp_upstream.py'), 'from fastapi import FastAPI\nfrom app.soc_port_mock import create_app\napp=FastAPI()\napp.mount("/uat/master",create_app("ai-soc-master"))\napp.mount("/uat/ingest",create_app("ai-soc-ingest"))\n', { mode: 0o600 })
    const keyA = randomBytes(24).toString('hex'), keyB = randomBytes(24).toString('hex')
    const upstreamA = await startUpstream('a', keyA), upstreamB = await startUpstream('b', keyB)
    const a = await front('a', upstreamA.listen), b = await front('b', upstreamB.listen)
    const connection = (server: any, target: typeof a, key: string, docker = false) => ({ ...server, specUrl: `${docker ? target.local : target.origin}/uat/${server.id === 'ai-soc-ingest' ? 'ingest' : 'master'}/v3/api-docs/mcp`, apiKey: key, authType: 'credential', authHeader: 'X-API-Key', headers: [], url: '', managementUrl: '' })
    const serversAt = (target: typeof a, key: string) => original.value.servers.map((server: any) => ['ai-soc-master', 'ai-soc-ingest'].includes(server.id) ? connection(server, target, key) : server)
    await update({ servers: serversAt(a, keyA) })
    const masterCatalog = await discovery(base, { serverId: 'ai-soc-master' }), ingestCatalog = await discovery(base, { serverId: 'ai-soc-ingest' })
    save('platform-master-catalog.json', masterCatalog); save('platform-ingest-catalog.json', ingestCatalog)
    check('真实 Mock 非默认地址与前缀被实际发现', masterCatalog.tools.length > 0 && ledger.some(row => row.target === 'a' && row.path === '/uat/master/v3/api-docs/mcp' && row.status === 200))
    const groupReadTool = 'get_soc_asset_registration_children'
    const assetTemplate = masterCatalog.resourceTemplates?.resourceTemplates?.find((item: any) => item.name === groupReadTool)
    assert.ok(assetTemplate, '真实来源提供资产 Resource 模板')
    const browserConfig = { base: base.href, account: read(join(context.data, '.hep/state/credentials/admin.json')), groupId, serverId: 'ai-soc-master', toolName: groupReadTool, resourceTemplate: assetTemplate.uriTemplate }
    save('browser-config.llm-api-key', browserConfig)
    await context.command('mcp-save-group-browser', 'docker', ['run', '--rm', '--network', 'host', '--shm-size', '256m', '--workdir', '/opt/dsh/apps/web',
      '--user', `${process.getuid!()}:${process.getgid!()}`, '--env', 'HOME=/tmp',
      '--mount', `type=bind,src=${fileURLToPath(new URL('./mcp-browser.mjs', import.meta.url))},dst=/opt/dsh/apps/web/hep-mcp-browser.mjs,readonly`,
      '--mount', `type=bind,src=${directory},dst=/evidence`, '--entrypoint', 'node', context.imageId, '/opt/dsh/apps/web/hep-mcp-browser.mjs'])
    const browser = read(join(directory, 'browser-result.json')); check('GUI保存分组即取得链接', browser.state === 'pass', browser.checks)
    current = await configuration()
    const groupLink = new URL(browser.link), group = await sdk(groupLink, current.value.sharedToken)
    const groupTools = await group.listTools(), groupTemplates = await group.listResourceTemplates()
    save('group-sdk-discovery.json', { tools: groupTools, resourceTemplates: groupTemplates })
    check('分组 GET 工具与资源选择只发布一个工具', groupTools.tools.length === 1 && groupTools.tools[0].name === groupReadTool && groupTemplates.resourceTemplates.length === 1)
    const missingAuth = await fetch(groupLink, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'missing-token', version: '1' } } }), signal: timed() })
    check('真实分组链接要求正确Token', missingAuth.status === 401)
    const groupCall = await group.callTool({ name: groupReadTool, arguments: { assetId: 9106 } })
    check('官方SDK分组调用返回真实固定模拟结果', !failed(groupCall) && simulated(groupCall))
    const groupResource = groupTemplates.resourceTemplates[0].uriTemplate.replace(/\{\?[^}]+\}$/, '?assetId=9106')
    const groupRead = await group.readResource({ uri: groupResource })
    check('官方SDK读取所选Resource模板', groupRead.contents.length === 1 && groupRead.contents[0].uri === groupResource && simulated(JSON.parse(groupRead.contents[0].text)))
    const beforeNotSelected = ledger.filter(row => row.path === '/uat/master/soc/asset/probe' && row.forwarded).length
    let notSelected: any
    try { notSelected = await group.callTool({ name: 'create_soc_asset_probe', arguments: { body: {} } }) }
    catch (error) { notSelected = { error: (error as Error).message } }
    check('分组不扩大到未选择的写工具', failed(notSelected) && ledger.filter(row => row.path === '/uat/master/soc/asset/probe' && row.forwarded).length === beforeNotSelected)
    await assert.rejects(group.readResource({ uri: groupResource.replace(`/${groupId}/`, '/other-group/') }))
    check('分组资源不能跨组读取', true)
    const typed = ingestCatalog.tools.find((tool: any) => tool.name === 'get_admin_baseline_report_latest')
    check('integer/boolean发现合同保持类型', typed?.inputSchema?.properties?.assetId?.type === 'integer' && typed?.inputSchema?.properties?.includeChildren?.type === 'boolean')
    const typedGood = await call(base, { serverId: 'ai-soc-ingest' }, typed.name, { assetId: 9106, includeChildren: true })
    const typedBad = await call(base, { serverId: 'ai-soc-ingest' }, typed.name, { assetId: '9106', includeChildren: 'true' })
    check('integer/boolean有效值实际调用', typedGood.status === 200 && !failed(typedGood.value) && simulated(typedGood.value))
    check('integer/boolean错误类型明确拒绝', typedBad.status >= 400 || failed(typedBad.value))
    const multi = masterCatalog.resourceTemplates.resourceTemplates.find((item: any) => item.name === 'get_soc_asset_port_evidence')
    assert.ok(multi)
    const multiRead = await admin(base, { action: 'readResource', serverId: 'ai-soc-master', uriTemplate: multi.uriTemplate, arguments: { ip: '192.0.2.10', port: 443, protocol: 'TCP' } })
    check('多参数Resource模板实际读取', multiRead.status === 200 && !failed(multiRead.value) && multiRead.value.contents?.length === 1 && simulated(JSON.parse(multiRead.value.contents[0].text)))
    const request = { operation: 'create', source: 'business:security-operations-expert', name, business_control: true, access_mode: 'anonymous', identity_mode: 'development', model_selection: deepSeekFlash1017 }
    const preview = await platform('instances/preview', request); managed = true
    await operation({ ...request, port: preview.port ?? preview.plan?.port, model_selection: preview.model_selection, expected_source_id: preview.source_id ?? preview.plan?.source_id, expected_model_policy_hash: preview.model_policy_hash, expected_source_digest: preview.plan?.business_control?.source_digest })
    const managedDetail = (await platform('instances/detail', { name })).instance, entry = new URL((await platform('instances/url', { name })).url)
    report.managed = { name, source_id: managedDetail.source_id, home: managedDetail.home_directory, image_id: managedDetail.image_id, port: managedDetail.port, source_digest: managedDetail.source_digest, url: entry.href }
    const dockerFacts = '{"id":{{json .Id}},"image":{{json .Image}},"network":{{json .HostConfig.NetworkMode}},"running":{{json .State.Running}},"ports":{{json .NetworkSettings.Ports}}}'
    const managedContainerName = instanceContainerName(managedDetail, name)
    const managedContainer = JSON.parse((await context.command('mcp-managed-container', 'docker', ['container', 'inspect', '--format', dockerFacts, managedContainerName])).stdout)
    const managedBindings = Object.values(managedContainer.ports).flat().filter(Boolean)
    report.managed.container = managedContainer
    check('新建托管实例自动使用随包实际镜像', managedDetail.image_id === context.imageId && managedContainer.image === context.imageId)
    check('托管MCP实际运行在private bridge', managedContainer.running && !['host', 'none'].includes(managedContainer.network) && managedBindings.length > 0 && managedBindings.every((binding: any) => binding.HostIp === '127.0.0.1'))
    const managedClient = await sdk(new URL('mcp/servers/ai-soc-master/v2', entry), current.value.sharedToken)
    const managedCatalog = { ...await managedClient.listTools(), ...await managedClient.listResources(), ...await managedClient.listResourceTemplates() }
    save('managed-master-catalog.json', managedCatalog)
    const managedSession = await session(entry, 'managed')
    sessionEntries.set(managedSession, entry)
    check('bridge 托管出口实际访问宿主 loopback Mock', ledger.some(row => row.path === '/uat/master/v3/api-docs/mcp' && row.forwarded && row.status === 200))
    const artifact = context.release.manifest.artifacts?.filter((item: any) => item.path?.startsWith('agent-bundles/security-operations-expert-') && item.path.endsWith('.zip'))
    assert.equal(artifact?.length, 1, '同发布必须包含唯一SOC独立ZIP')
    const archive = resolve(context.release.directory, artifact[0].path), installer = join(dirname(archive), 'install.sh'), standalonePort = await port()
    assert.ok(!lstatSync(installed, { throwIfNoEntry: false }), '本次验收的独立安装目录已存在')
    standalone = true
    await context.command('mcp-standalone-install', '/bin/bash', [installer, '--archive', archive, '--prefix', installed, '--port', String(standalonePort), '--host', '127.0.0.1'],
      privateAccountEnvironment(directory, accountHome, context.environment, true))
    const instance = read(join(installed, 'state/instance.json'))
    check('独立安装在私有账户的约定目录', instance.root === installed && instance.name === 'security-operations-expert')
    standaloneHome = standaloneHostHome(instance)
    const configFile = join(standaloneHome, 'standalone/config.json'), stored = read(configFile)
    check('托管与独立包冻结同一业务来源', stored.agentId === 'security-operations-expert' && stored.experimentId?.split('@')[0] === managedDetail.source_id?.split('@')[0])
    const sourceRoot = join(context.installation, 'manager-workspace/business-agents/agents/security-operations-expert')
    const manifest = read(join(installed, 'manifest.json'))
    const { entries: packageFiles, sha256: installedSha256 } = installedHarnessSnapshot(join(installed, 'harness'), manifest.source.files)
    check('独立安装实际 Harness 与包清单摘要一致', installedSha256 === manifest.source.harnessSha256)
    const compared: any[] = [], generated: string[] = []
    for (const item of packageFiles) {
      const relative = item.path, source = join(sourceRoot, relative)
      if (!existsSync(source)) { generated.push(relative); continue }
      const original = lstatSync(source)
      const same = item.type === 'symlink' ? original.isSymbolicLink() && readlinkSync(source) === item.target
        : original.isFile() && sha256File(source) === item.sha256
      compared.push({ path: relative, same })
    }
    save('same-harness-files.json', { compared, package_generated_files: generated })
    const fromBundle = (group: 'managed' | 'presets') => {
      const path = manifest.source.paths?.[group]
      return typeof path === 'string' && path.startsWith('harness/')
        && compared.some(item => (`harness/${item.path}`).startsWith(path + '/'))
    }
    check('同来源Harness实际字节一致', compared.some(item => item.path === 'harness.yaml')
      && fromBundle('managed') && fromBundle('presets') && compared.every(item => item.same), { files: compared.length, generated: generated.length })
    let independentMcp = privateGroupConnections(structuredClone(stored.mcp), base, current.value.sharedToken)
    independentMcp.servers = independentMcp.servers.map((server: any) => server.id === 'ai-soc-master' ? connection(server, a, keyA, true) : server)
    const configureFile = join(directory, 'standalone-connection.llm-api-key')
    save('standalone-source.json', { agent_id: stored.agentId, source_id: stored.experimentId, source_digest: stored.sourceDigest, mountServerIds: stored.mcp.mountServerIds })
    save('standalone-connections-original.json', connectionProof(stored.mcp))
    writeFileSync(configureFile, JSON.stringify({ mcp: independentMcp, defaultModel: request.model_selection }), { mode: 0o600 })
    await context.command('mcp-standalone-configure', launcher, ['configure', '--config-file', configureFile])
    await context.command('mcp-standalone-start', launcher, ['up'])
    const independentId = (await context.command('mcp-standalone-container-id', 'docker', ['ps', '--filter', `label=com.docker.compose.project=${instance.project}`, '--filter', 'label=com.docker.compose.service=dsh', '--format', '{{.ID}}'])).stdout.trim()
    assert.match(independentId, /^[a-f0-9]{12,64}$/, '本次独立安装只有一个运行中dsh服务')
    const independentContainer = JSON.parse((await context.command('mcp-standalone-container', 'docker', ['inspect', '--format', dockerFacts, independentId])).stdout)
    report.standalone = { installation: installed, project: instance.project, container: independentContainer, port: standalonePort }
    check('同发布独立包实际使用同一随包镜像', independentContainer.running && independentContainer.image === context.imageId)
    save('standalone-connections-configured.json', connectionProof(read(configFile).mcp))
    check('现场连接参数不改变Harness的工具和资源选择', digest(stored.mcp.groups) === digest(read(configFile).mcp.groups) && digest(stored.mcp.servers.map((server: any) => [server.id, server.tools])) === digest(read(configFile).mcp.servers.map((server: any) => [server.id, server.tools])))
    const independent = new URL(`http://127.0.0.1:${standalonePort}/assistant/`)
    const standaloneClient = await sdk(new URL('mcp/servers/ai-soc-master/v2', independent), read(configFile).mcp.sharedToken)
    const standaloneCatalog = { ...await standaloneClient.listTools(), ...await standaloneClient.listResources(), ...await standaloneClient.listResourceTemplates() }
    save('standalone-master-catalog.json', standaloneCatalog)
    check('托管与独立 tools/resources/schema 一致', digest(catalogIdentity(managedCatalog)) === digest(catalogIdentity(standaloneCatalog)), { managed: catalogIdentity(managedCatalog), standalone: catalogIdentity(standaloneCatalog) })
    for (const args of [{ assetId: 9106 }, { assetId: 9999 }]) {
      const managedResult = await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', args), independentResult = await call(independent, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', args)
      check(`同 Harness 结果/错误一致 assetId=${args.assetId}`, digest(managedResult) === digest(independentResult) && (args.assetId === 9106 ? !failed(managedResult.value) && simulated(managedResult.value) : failed(managedResult.value)))
      save(`same-harness-${args.assetId}.json`, { managed: managedResult, independent: independentResult })
    }
    const independentSession = await session(independent, 'standalone')
    sessionEntries.set(independentSession, independent)
    await modelRead(entry, 'managed', managedSession)
    await modelRead(independent, 'standalone', independentSession)
    const baselineIdentity = { image_id: managedDetail.image_id, home: managedDetail.home_directory, port: managedDetail.port }
    await update({ servers: serversAt(b, keyB) })
    const beforeB = ledger.filter(row => row.target === 'b' && row.path === '/uat/master/soc/asset/9106').length
    const changed = await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('同实例动态采用新地址端口凭据', !failed(changed.value) && ledger.filter(row => row.target === 'b' && row.path === '/uat/master/soc/asset/9106' && row.status === 200).length > beforeB)
    const afterDetail = (await platform('instances/detail', { name })).instance
    const afterContainerId = JSON.parse((await context.command('mcp-managed-after-connection', 'docker', ['container', 'inspect', '--format', '{{json .Id}}', instanceContainerName(afterDetail, name)])).stdout)
    check('动态连接不重建实际容器/HOME/端口', afterContainerId === managedContainer.id && digest(baselineIdentity) === digest({ image_id: afterDetail.image_id, home: afterDetail.home_directory, port: afterDetail.port }))
    check('动态连接后原生 Session 保持', (await native(entry, 'session/list')).items.some((item: any) => item.sessionId === managedSession))
    await modelRead(entry, 'managed-after-connection', managedSession)
    const wrong = serversAt(b, keyA); await update({ servers: wrong })
    const denied = await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('错误外部凭据明确失败且不回退旧目标', failed(denied.value) || denied.status >= 400)
    await update({ servers: serversAt(b, keyB) })
    const recovered = await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('恢复正确凭据后同实例恢复调用', !failed(recovered.value) && simulated(recovered.value))
    const movedGroup = await sdk(groupLink, current.value.sharedToken), movedTemplates = await movedGroup.listResourceTemplates()
    const movedResource = movedTemplates.resourceTemplates[0].uriTemplate.replace(/\{\?[^}]+\}$/, '?assetId=9106')
    const movedRead = await movedGroup.readResource({ uri: movedResource })
    check('连接地址变化后资源绑定仍保持当前目标', movedTemplates.resourceTemplates.length === 1 && resourceIdentity(movedTemplates.resourceTemplates[0].uriTemplate) === resourceIdentity(groupTemplates.resourceTemplates[0].uriTemplate)
      && simulated(JSON.parse(movedRead.contents[0].text)) && ledger.some(row => row.target === 'b' && row.path === '/uat/master/soc/asset/9106' && row.status === 200))
    b.fault.unavailable = true
    const unavailable = await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('上游中断明确失败', unavailable.status >= 400 || failed(unavailable.value))
    b.fault.unavailable = false
    check('上游恢复无需重建实例', !failed((await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })).value))
    await stopUpstream(upstreamB.owned)
    const stoppedUpstream = await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('真实上游进程停止明确失败', stoppedUpstream.status >= 400 || failed(stoppedUpstream.value))
    await startUpstream('b-restarted', keyB, upstreamB.listen)
    check('真实上游进程重启后恢复', !failed((await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })).value))
    b.fault.hold = '/uat/master/soc/asset/9106'
    const cancelled = new AbortController(), pending = call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 }, cancelled.signal)
      .then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
    await until(() => ledger.some(row => row.target === 'b' && row.path === b.fault.hold && !row.forwarded), '真实请求进入故障等待')
    cancelled.abort(); assert.ok((await pending).error, '本次取消返回实际中断')
    await until(() => ledger.some(row => row.target === 'b' && row.path === b.fault.hold && !row.forwarded && row.cancelled), '取消传到外部请求')
    b.fault.hold = ''; b.releaseHeld(); check('取消传播到实际外部请求', true)
    const stableToken = current.value.sharedToken, source = await sdk(new URL('mcp/servers/ai-soc-master/v2', base), stableToken)
    const sourceTools = await source.listTools()
    check('官方 SDK 发现真实来源工具', sourceTools.tools.some((tool: any) => tool.name === 'get_soc_asset_by_asset_id'))
    const previewWrite = sourceTools.tools.find((tool: any) => tool.name === 'create_soc_asset_probe')
    assert.ok(previewWrite)
    b.fault.dropOnce = '/uat/master/soc/asset/probe'
    const beforeWrite = ledger.filter(row => row.target === 'b' && row.path === b.fault.dropOnce && row.forwarded).length
    let lostWrite: any
    try { lostWrite = await source.callTool({ name: previewWrite.name, arguments: sample(previewWrite.inputSchema) }) }
    catch (error) { lostWrite = { error: (error as Error).message } }
    check('外部写响应丢失返回失败或未知', failed(lostWrite))
    await delay(300)
    check('外部写响应丢失不自动重放', ledger.filter(row => row.target === 'b' && row.path === '/uat/master/soc/asset/probe' && row.forwarded).length === beforeWrite + 1)
    const disabled = serversAt(b, keyB).map((server: any) => server.id === 'ai-soc-master' ? { ...server, enabled: false } : server)
    await update({ servers: disabled })
    const disabledResult = await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('已停用来源不继续调用', disabledResult.status >= 400 || failed(disabledResult.value))
    await update({ servers: serversAt(b, keyB) })
    check('重新启用恢复', !failed((await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })).value))
    const groupsBeforeDelete = current.value.groups
    await update({ servers: serversAt(b, keyB).filter((server: any) => server.id !== 'ai-soc-master'), groups: groupsBeforeDelete.map((group: any) => ({ ...group, members: group.members.filter((member: any) => member.serverId !== 'ai-soc-master') })) })
    const beforeDeleteRead = ledger.filter(row => row.path === '/uat/master/soc/asset/9106' && row.forwarded).length
    const missing = await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('删除来源后不继续旧连接请求', (missing.status >= 400 || failed(missing.value)) && ledger.filter(row => row.path === '/uat/master/soc/asset/9106' && row.forwarded).length === beforeDeleteRead)
    await update({ servers: serversAt(b, keyB), groups: groupsBeforeDelete })
    check('恢复来源后原实例重新可用', !failed((await call(entry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })).value))
    const sitesPath = join(context.data, 'config/sites.json'), accessPath = join(context.data, 'config/business-access.json')
    originalSites = readFileSync(sitesPath, 'utf8'); originalAccess = readFileSync(accessPath, 'utf8')
    const sites = JSON.parse(originalSites), previousBase = new URL(base)
    sites.platform = `/uat-${name}/hep/`
    const movedBase = new URL(sites.platform, base)
    writeFileSync(sitesPath, JSON.stringify(sites, null, 2) + '\n')
    await context.command('mcp-platform-prefix-prepare', join(context.program, 'packages/tooling/hep-deploy/platform-support/hep'), ['platform', 'prepare', '--offline', '--use-prebuilt'])
    await context.command('mcp-platform-prefix-restart', join(context.program, 'packages/tooling/hep-deploy/platform-support/hep'), ['platform', 'restart', '--host', base.hostname, '--port', base.port, '--public-url', movedBase.href])
    check('平台地址切换保持业务配置原文', readFileSync(accessPath, 'utf8') === originalAccess)
    base = movedBase
    const account = read(join(context.data, '.hep/state/credentials/admin.json'))
    const login = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual', headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(account), signal: timed() })
    cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    check('私有平台新前缀实际可登录', login.status === 303 && cookie.length > 0, { previous: previousBase.href, current: base.href })
    const movedEntry = new URL((await platform('instances/url', { name })).url)
    sessionEntries.set(managedSession, movedEntry)
    const prefixRead = await call(movedEntry, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('平台前缀变化后现有托管连接恢复', !failed(prefixRead.value) && simulated(prefixRead.value))
    const prefixGroup = await sdk(new URL(`mcp/groups/${groupId}/v2`, base), current.value.sharedToken), prefixTemplates = await prefixGroup.listResourceTemplates()
    const prefixResource = prefixTemplates.resourceTemplates[0].uriTemplate.replace(/\{\?[^}]+\}$/, '?assetId=9106')
    check('新平台前缀仍保留资源模板', prefixTemplates.resourceTemplates.length === 1 && simulated(JSON.parse((await prefixGroup.readResource({ uri: prefixResource })).contents[0].text)))
    check('新平台前缀原生Session保持', (await native(movedEntry, 'session/list')).items.some((item: any) => item.sessionId === managedSession))
    const movedDetail = (await platform('instances/detail', { name })).instance
    check('平台前缀变更不重建业务容器', JSON.parse((await context.command('mcp-managed-after-prefix', 'docker', ['container', 'inspect', '--format', '{{json .Id}}', instanceContainerName(movedDetail, name)])).stdout) === managedContainer.id)
    const beforeStandalone = await events(independent, independentSession)
    independentMcp = privateGroupConnections(independentMcp, base, current.value.sharedToken)
    independentMcp.servers = independentMcp.servers.map((server: any) => server.id === 'ai-soc-master' ? connection(server, b, keyB, true) : server)
    writeFileSync(configureFile, JSON.stringify({ mcp: independentMcp }), { mode: 0o600 })
    await context.command('mcp-standalone-reconfigure', launcher, ['configure', '--config-file', configureFile])
    await context.command('mcp-standalone-restart', launcher, ['up', '--replace'])
    const standaloneCurrent = read(configFile)
    save('standalone-connections-prefix-configured.json', connectionProof(standaloneCurrent.mcp))
    check('独立目标配置通过公开入口持久保存', standaloneCurrent.mcp.servers.find((server: any) => server.id === 'ai-soc-master')?.specUrl === `${b.local}/uat/master/v3/api-docs/mcp`)
    const afterStandalone = await events(independent, independentSession)
    check('独立重启保留原会话与完整已有事件', beforeStandalone.every(row => afterStandalone.some(after => row.seq === after.seq && digest(row) === digest(after))))
    check('独立重启采用新目标可继续调用', !failed((await call(independent, { serverId: 'ai-soc-master' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })).value))
    const independentGroupRead = await call(independent, { serverId: 'soc-readonly' }, 'get_soc_asset_by_asset_id', { assetId: 9106 })
    check('独立现场配置采用新平台前缀的原生分组连接', !failed(independentGroupRead.value) && simulated(independentGroupRead.value))
    await modelRead(independent, 'standalone-after-restart', independentSession)
    report.state = 'pass'
  } catch (error) { report.state = 'fail'; report.error = (error as Error).message; throw error }
  finally {
    cleaning = true
    const cleanupErrors: string[] = []
    for (const [sessionId, entry] of sessionEntries) { try { await native(entry, 'session/cancel', { sessionId }) } catch (error) { cleanupErrors.push((error as Error).message) } }
    for (const client of clients) await client.close().catch((error: Error) => cleanupErrors.push(error.message))
    if (standalone && existsSync(join(installed, 'state/instance.json'))) {
      try { await context.cleanupCommand('mcp-standalone-stop', launcher, ['stop']); await context.cleanupCommand('mcp-standalone-cleanup', launcher, ['cleanup']) } catch (error) { cleanupErrors.push((error as Error).message) }
    }
    if (managed) { try { await operation({ operation: 'delete' }); check('只删除专用托管容器登记并保留 HOME', !existsSync(join(context.data, '.hep/state/instances', name, 'instance.json')) && (!report.managed?.home || existsSync(report.managed.home))) } catch (error) { cleanupErrors.push((error as Error).message) } }
    if (original) { try { await update(original.value); check('恢复本次私有平台原配置', digest((await configuration()).value) === digest(original.value)) } catch (error) { cleanupErrors.push((error as Error).message) } }
    if (originalSites !== undefined && originalAccess !== undefined) {
      try {
        writeFileSync(join(context.data, 'config/sites.json'), originalSites)
        await context.cleanupCommand('mcp-platform-prefix-restore-prepare', join(context.program, 'packages/tooling/hep-deploy/platform-support/hep'), ['platform', 'prepare', '--offline', '--use-prebuilt'])
        await context.cleanupCommand('mcp-platform-prefix-restore', join(context.program, 'packages/tooling/hep-deploy/platform-support/hep'), ['platform', 'restart', '--host', context.base.hostname, '--port', context.base.port, '--public-url', context.base.href])
        const entry = read(join(context.data, '.hep/state/platform-service/public/entry.json'))
        check('恢复私有平台原站点和运行入口', readFileSync(join(context.data, 'config/sites.json'), 'utf8') === originalSites
          && entry.publicUrl === context.base.href)
      } catch (error) { cleanupErrors.push((error as Error).message) }
    }
    for (const server of fronts) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())) }
    for (const owned of children) { try { await stopUpstream(owned) } catch (error) { cleanupErrors.push((error as Error).message) } finally { closeSync(owned.fd) } }
    report.cleanup = { errors: cleanupErrors, private_platform: context.installation, standalone_home_retained: Boolean(standaloneHome && existsSync(standaloneHome)) }
    if (cleanupErrors.length) report.state = 'fail'
    report.finishedAt = new Date().toISOString(); persist()
    if (cleanupErrors.length) throw new Error(`MCP清理失败：${cleanupErrors.join('；')}`)
  }
  return report
}
