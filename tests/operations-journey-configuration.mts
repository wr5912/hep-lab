import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { CODE_ONLY_MODEL, CODE_ONLY_PROVIDER, isCodeOnlyModelBinding } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/workflow-model-route.ts'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { withHttpClient } from '../harness-engineering-platform/packages/host/hep-mcp/src/client-http.ts'
import { publicOutput } from '../tools/package.mts'
import { verifyBaselineMockService } from './baseline-journey-mock.mts'
import { openPrivatePlatform } from './configuration.mts'
import { deepSeekFlash1017 } from './configuration-settings.mts'
import { codeOnlyAssetReplyMatches, confirmCodeOnlyAssetTurn, readCodeOnlyAssetTrace, waitForMockAssetTool } from './instance-journey-native.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { journeyMockUrl } from './journey-mcp-addresses.mts'
import { mockAssetDetailPrompt } from './mock-asset-followup.mts'
import type { readOperationsHandoff } from './operations-journey-handoff.mts'
import { readNativeEvents } from './operations-journey-native.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const sourceId = 'ai-soc-master'
const tool = 'get_soc_asset_by_asset_id'
const nativeTool = `mcp__${sourceId}__${tool}`
const args = { assetId: 9106 }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const revisionPattern = /^[a-f0-9]{64}$/
const modelRoute = (route: any) => ({ provider: route?.provider, model: route?.model, reasoningEffort: route?.reasoningEffort })
const codeOnlyModel = { provider: CODE_ONLY_PROVIDER, model: CODE_ONLY_MODEL, reasoningEffort: 'off' } as const
const credentials = new Set(['auth', 'authType', 'authHeader', 'apiKey', 'loginUrl', 'loginUsername', 'loginPassword', 'loginTokenPath'])
type Phase = 'A' | 'B'
type Action = { phase: Phase; outcome: 'received' | 'returned'; at: number }
type Source = { id: string; enabled?: boolean; url?: string; headers?: unknown[]; tools?: { mode: string; names: string[] }; specUrl?: string }
type Configuration = { revision: string; value: { servers: Source[]; groups: unknown[] } }

function receipt(value: any): boolean {
  if (typeof value === 'string') {
    try { return receipt(JSON.parse(value)) } catch { return false }
  }
  if (!value || typeof value !== 'object' || value.isError === true) return false
  if (Array.isArray(value)) return value.some(item => receipt(item?.text ?? item))
  return (value.code === 200 && value.data?.assetId === 9106 && value.data?.hostname === 'mock-app'
    && value.simulated === true && value.sideEffect === false) || receipt(value.structuredContent ?? value.content)
}

export function sourceForSwitch(configuration: Configuration, expected: URL) {
  assert.match(configuration.revision, revisionPattern, '缺少当前 MCP 配置修订')
  const selected = configuration.value.servers.filter(server => server.id === sourceId)
  assert.ok(selected.length === 1 && selected[0].url === expected.href && selected[0].enabled === true
    && !selected[0].specUrl && Array.isArray(selected[0].headers) && !selected[0].headers.length
    && !Object.keys(selected[0]).some(key => credentials.has(key))
    && selected[0].tools?.mode === 'selected' && isDeepStrictEqual(selected[0].tools.names, [tool]), '资产源超出了本地固定只读范围')
  return configuration.value.servers.indexOf(selected[0])
}

type OperationsSource = Pick<ReturnType<typeof readOperationsHandoff>, 'sha256' | 'delivery' | 'workspaceId' | 'selection'>
type BusinessModel = typeof deepSeekFlash1017 | typeof codeOnlyModel
const businessModel = (source: OperationsSource): BusinessModel =>
  source.selection.computeRoute === 'code-only' ? codeOnlyModel : deepSeekFlash1017

function receiptBytes(file: string, maxBytes = 65_536) {
  const stat = lstatSync(file)
  assert.ok(stat.isFile() && stat.size < maxBytes && realpathSync(file) === file, '配置验收回执须为规定大小的原始文件')
  return readFileSync(file)
}

/** 核对同一交付代次的原始回执，只有业务对照与原配置恢复同时成功才返回。 */
export function readOperationsConfigurationEvidence(directory: string, source: OperationsSource) {
  const path = resolve(directory)
  const files: Record<string, string> = {}
  const read = (name: string, maxBytes?: number) => {
    const file = join(path, name)
    const bytes = receiptBytes(file, maxBytes)
    files[name] = createHash('sha256').update(bytes).digest('hex')
    return JSON.parse(bytes.toString('utf8'))
  }
  const scope = read('scope.json')
  const evidence = read('mcp-and-business-model.json')
  const cleanup = read('cleanup.json')
  for (const value of [scope, evidence]) {
    assert.ok(value.workspaceId === source.workspaceId && value.sourceReportSha256 === source.sha256
      && isDeepStrictEqual(value.delivery, source.delivery), '配置演练使用了其他交付版本或工作区')
  }
  const original = scope.originalRevision
  assert.ok(scope.execute === true && scope.instance === source.delivery.hosted.instanceId && scope.sourceId === sourceId
    && revisionPattern.test(original) && evidence.originalRevision === original
    && cleanup.restored === true && cleanup.originalRevision === original && cleanup.observedRevision === original, '配置验收缺少原 MCP 修订的实际恢复回执')
  const changes = evidence.changes
  const ledger = evidence.ledger
  const turns = evidence.turns
  assert.ok(Array.isArray(changes) && changes.length === 2 && changes[0].old === original && changes[1].old === changes[0].next
    && [changes[0].next, changes[1].next].every(value => revisionPattern.test(value))
    && new Set([original, changes[0].next, changes[1].next]).size === 3, '配置演练缺少两次实际修订变化')
  assert.ok(Array.isArray(ledger) && isDeepStrictEqual(ledger.map(item => item.phase + '/' + item.outcome),
    ['A/received', 'A/returned', 'A/received', 'A/returned', 'B/received', 'B/returned', 'B/received', 'B/returned'])
    && ledger.every((item, index) => Number.isFinite(item.at) && (!index || item.at >= ledger[index - 1].at))
    && changes.every(change => Number.isFinite(change.at)) && changes[0].at <= ledger[0].at
    && changes[1].at >= ledger[2].at && changes[1].at <= ledger[3].at, '配置变化与原在途请求未对齐')
  const model = businessModel(source)
  const snapshots = new Map<string, NativeConfigurationEvent[]>()
  assert.ok(Array.isArray(turns) && turns.length === 4
    && turns.every((turn, index) => {
      const request = read('native-request-' + (index + 1) + '.json')
      const obsolete = index === 1
      assert.ok(request.sessionId === turn.sessionId && request.requestId === turn.requestId && request.expectedObsoleteReply === obsolete
        && isDeepStrictEqual(request.model, model), '配置演练的原生请求与交付模型不符')
      const rows = read('native-events-' + (index + 1) + '.json', 16 * 1024 * 1024)
      const observed = configurationTurn(rows, request.sessionId, request.requestId, model, obsolete)
      const earlier = snapshots.get(request.sessionId)
      assert.ok(!earlier || rows.length > earlier.length && isDeepStrictEqual(rows.slice(0, earlier.length), earlier),
        '同一会话的原生事件缺少前一轮回执')
      snapshots.set(request.sessionId, rows)
      return observed && isDeepStrictEqual(turn, observed) && observed.startedAt <= ledger[2 * index].at
        && observed.finishedAt >= ledger[2 * index + 1].at
    }) && turns[0].sessionId === turns[1].sessionId && turns[0].sessionId === turns[2].sessionId && turns[0].sessionId !== turns[3].sessionId
    && new Set(turns.map(turn => turn.requestId)).size === 4 && new Set(turns.map(turn => turn.callId)).size === 4, '原生业务会话或在途的配置证据不完整')
  return { workspaceId: source.workspaceId, sourceReportSha256: source.sha256, delivery: source.delivery,
    originalRevision: original, restored: true, turns, changes, ledger, sourceSha256: files }
}

type ModelScopeSource = Pick<ReturnType<typeof readOperationsHandoff>, 'releaseId' | 'archiveSha256' | 'selection'>

/** 只接受同批程序上用独立本地响应源完成的原生模型默认值演练。 */
export function readModelScopeEvidence(directory: string, source: ModelScopeSource) {
  const path = resolve(directory)
  const provenance = receiptBytes(join(path, 'fixed-program-verification.json'))
  const proof = JSON.parse(provenance.toString('utf8'))
  assert.ok(proof.state === 'pass' && proof.scope === 'isolated-native-dsh-model-config-with-local-synthetic-upstream'
    && proof.releaseId === source.releaseId && proof.archiveSha256 === source.archiveSha256
    && proof.programCommit === source.selection.version.programCommit && revisionPattern.test(proof.sourceReportSha256),
  '模型配置演练不属于同批已执行的原生程序')
  const read = (name: string) => {
    const bytes = receiptBytes(join(path, name))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), proof.files?.[name], '模型演练原始证据摘要变化')
    return bytes.toString('utf8')
  }
  read('model-inflight-probe.mjs')
  assert.match(read('native-model-scope.test.tap'), /^# pass 1$/m, '原生模型配置演练未通过')
  const scope = JSON.parse(read('native-model-scope.json'))
  const { original, saved } = scope
  const expected = [original, original, saved]
  assert.ok(scope.isolation === 'private-platform-and-loopback-mock' && typeof original === 'string' && typeof saved === 'string'
    && original !== saved && scope.businessRevisionPreserved === true && scope.inFlight === original
    && scope.preexistingSessionOnNextTurn === original && scope.newSession === saved && isDeepStrictEqual(scope.modelRequests, expected)
    && Array.isArray(scope.nativeTurns) && scope.nativeTurns.length === 3 && scope.nativeTurns.every((turn: any, index: number) =>
      turn.outcome === 'completed' && turn.fixedReplyVerified === true && turn.endSeq > turn.startSeq
      && turn.routes?.length > 0 && turn.routes.every((route: any) => route.provider === 'hep-fixture' && route.model === expected[index]))
    && scope.nativeTurns[0].sessionId === scope.nativeTurns[1].sessionId && scope.nativeTurns[1].sessionId !== scope.nativeTurns[2].sessionId
    && new Set(scope.nativeTurns.map((turn: any) => turn.requestId)).size === 3, '模型保存缺少与原生会话相符的变更对照')
  const ledger = JSON.parse(read('model-mock-request-ledger.json')) as any[]
  const old = ledger.find(item => item.event === 'upstream-opened' && item.direct && item.chosen === original)
  const savedAt = ledger.findIndex(item => item.event === 'save-manager-returned')
  const completeAt = ledger.findIndex(item => item.event === 'upstream-closed' && item.ordinal === old?.ordinal && item.finished)
  assert.ok(savedAt > ledger.indexOf(old) && completeAt > savedAt
    && isDeepStrictEqual(ledger.filter(item => item.event === 'upstream-opened' && item.direct).map(item => item.chosen), expected),
  '模型默认切换与在途请求的顺序不一致')
  return { ...scope, source: proof, evidenceSha256: createHash('sha256').update(provenance).digest('hex') }
}

/** 两个临时地址只转发真实本地 Mock 的同一个只读操作，可暂缓 A 的一次响应。 */
export async function startMirrors(upstream: URL) {
  assert.equal(upstream.href, 'http://' + dockerBridgeAddress() + ':18087/mcp/', '验收镜像只允许本机固定 Mock 上游')
  const [{ McpServer, createMcpHandler }, { toNodeHandler }, { withHttpClient }] = await Promise.all([
    import(pathToFileURL(require.resolve('@modelcontextprotocol/server')).href),
    import(pathToFileURL(require.resolve('@modelcontextprotocol/node')).href),
    import('../harness-engineering-platform/packages/host/hep-mcp/lib/client-http.js'),
  ])
  const connection = (signal: AbortSignal) => ({ id: sourceId, url: upstream.href, platformSignal: signal,
    platformFetch(input: RequestInfo | URL, init?: RequestInit) {
      assert.equal(input instanceof Request ? input.url : String(input), upstream.href)
      return fetch(input, { ...init, redirect: 'error', signal })
    } })
  const discovery = AbortSignal.timeout(12_000)
  const catalog = await withHttpClient(connection(discovery), client => client.listTools(undefined, { signal: discovery }))
  const matches = catalog.tools.filter(candidate => candidate.name === tool)
  const published = matches[0]
  assert.ok(matches.length === 1 && published.inputSchema?.properties?.assetId?.type === 'integer'
    && published.inputSchema.required?.includes('assetId'), '原 Mock 缺少已发布的固定只读资产工具合同')
  // 地址切换沿用上游工具合同。业务执行的 9106 限制在入口校验，不能改合同描述这项限制。
  const observed: Action[] = []
  let held: { arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined
  const mirror = (phase: Phase) => createMcpHandler(() => {
    const mcp = new McpServer({ name: `hep-11-readonly-${phase}`, version: '1' }, { capabilities: { tools: {} } })
    mcp.server.setRequestHandler('tools/list', async () => ({ tools: [published] }))
    mcp.server.setRequestHandler('tools/call', async (request: any) => {
      assert.ok(request.params.name === tool && isDeepStrictEqual(request.params.arguments, args), 'MCP 镜像拒绝固定只读范围以外的调用')
      const signal = AbortSignal.timeout(12_000)
      const result = await withHttpClient(connection(signal), client => client.callTool({ name: tool, arguments: args }, { signal }))
      assert.ok(receipt(result), '本地 Mock 未交回固定资产结果')
      observed.push({ phase, outcome: 'received', at: Date.now() })
      if (phase === 'A' && held) {
        held.arrived.resolve()
        await held.release.promise
      }
      observed.push({ phase, outcome: 'returned', at: Date.now() })
      return result
    })
    return mcp
  })
  const handlers = { A: mirror('A'), B: mirror('B') }
  const routes = new Map([['/a/mcp/', toNodeHandler(handlers.A)], ['/b/mcp/', toNodeHandler(handlers.B)]])
  const server = createServer((request, response) => {
    const handle = routes.get(request.url ?? '')
    if (!handle) { response.writeHead(404).end(); return }
    void Promise.resolve().then(() => handle(request, response)).catch(() => {
      if (response.headersSent) response.destroy()
      else response.writeHead(502).end()
    })
  })
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, upstream.hostname, () => { server.off('error', reject); done() })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string' && address.address === upstream.hostname)
  const endpoint = (phase: Phase) => new URL(`http://${address.address}:${address.port}/${phase.toLowerCase()}/mcp/`)
  return { endpoint, observed, hold() {
    const gate = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    held = gate
    return { arrived: gate.arrived.promise, release: () => { held = undefined; gate.release.resolve() } }
  }, async close() {
    held?.release.resolve()
    await Promise.all(Object.values(handlers).map(handler => handler.close()))
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  } }
}

async function native(entry: URL, method: string, request: unknown, rpcId = randomUUID()) {
  const response = await fetch(new URL(`api/${method}`, entry), { redirect: 'error', method: 'POST', signal: AbortSignal.timeout(30_000),
    headers: { origin: entry.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }),
  })
  assert.equal(response.status, 200, `原生 ${method} 无成功回执`)
  const envelope = await response.json()
  assert.ok(envelope.rpcId === rpcId && envelope.result?.ok === true, `原生 ${method} 回执不一致`)
  return envelope.result.value
}

type NativeConfigurationEvent = { type: string; seq: number; time: number; data?: any }

function latestReply(turn: NativeConfigurationEvent[], after: number) {
  const answer = turn.findLast(row => row.type === 'assistant/message' && row.seq > after)
  const content = answer?.data?.message?.content ?? answer?.data?.content ?? []
  assert.ok(Array.isArray(content) && !answer?.data?.interrupted, '配置演练缺少完整的原生答复')
  return content.filter(part => part?.type === 'text').map(part => part.text).join('\n')
}

function requireStaleResult(value: any) {
  assert.ok(value && !receipt({ ...value, isError: false }) && JSON.stringify(value).includes('目标已变化或已停用'),
    '原在途请求没有留下明确的来源变更拒绝回执')
}

function observeCodeOnly(turn: NativeConfigurationEvent[], sessionId: string, rows: NativeConfigurationEvent[], stale: boolean) {
  if (!stale) {
    const proof = confirmCodeOnlyAssetTurn(turn, sessionId, rows)
    assert.ok(codeOnlyAssetReplyMatches(latestReply(turn, proof.tool.resultSequence), proof.tool), '低算力业务答复未回读本次 Mock 结果')
    return { callId: proof.tool.callId, modelCalls: proof.modelCalls, modelReceiptSha256: proof.modelReceiptSha256,
      workflowReceiptSha256: proof.workflowReceiptSha256 }
  }
  const { action, receipt, usage } = readCodeOnlyAssetTrace(turn, sessionId, rows, 'failed')
  const failure = receipt.data.meta.graph_execution.failure_context
  assert.ok(failure?.kind === 'tool' && failure.operation === nativeTool && failure.phase === 'response'
    && failure.tool_calls_started === 1, '低算力工作流未记录在途工具响应失败')
  requireStaleResult(action.result)
  const reply = latestReply(turn, receipt.seq)
  assert.ok(reply.includes('工具调用失败') && !reply.includes('mock-app'), '低算力答复未说明当前工具结果已拒绝')
  return { callId: action.call_id as string, modelCalls: usage.modelCalls, modelReceiptSha256: usage.modelReceiptSha256,
    workflowReceiptSha256: usage.workflowReceiptSha256 }
}

function observeRemoteModel(turn: NativeConfigurationEvent[], rows: NativeConfigurationEvent[], begin: NativeConfigurationEvent,
  model: BusinessModel, stale: boolean) {
  const configs = turn.filter(row => row.type === 'request/header').map(row => row.data?.header?.config)
  if (!configs.length) configs.push(rows.findLast(row => row.type === 'request/header' && row.seq < begin.seq)?.data?.header?.config)
  assert.ok(configs.every(config => isDeepStrictEqual(modelRoute(config), model)), '配置切换过程中业务模型偏离交付绑定')
  const calls = turn.filter(row => row.type === 'tool/call'), results = turn.filter(row => row.type === 'tool/result')
  assert.ok(calls.length === 1 && results.length === 1 && calls[0].data?.name === nativeTool
    && typeof calls[0].data.callId === 'string' && results[0].seq > calls[0].seq
    && results[0].data?.message?.toolCallId === calls[0].data.callId, '原生调用和回执未形成一次可核对的闭环')
  const call = calls[0].data
  assert.deepEqual(typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments, args)
  const message = results[0].data.message
  if (stale) {
    assert.equal(message.isError, true, '原在途请求没有拒绝过期结果')
    requireStaleResult(message)
  } else {
    assert.ok(receipt(message), '当前来源未返回固定只读资产')
    const reply = latestReply(turn, results[0].seq)
    assert.ok(reply.includes('9106') && reply.includes('mock-app'), '最终答复未回读固定资产结果')
  }
  return { callId: call.callId as string }
}

function configurationTurn(rows: NativeConfigurationEvent[], sessionId: string, requestId: string, model: BusinessModel, stale: boolean) {
  assert.ok(Array.isArray(rows) && rows.every((row, index) => row && typeof row.type === 'string'
    && Number.isSafeInteger(row.seq) && (!index || row.seq > rows[index - 1].seq)), '配置演练的原生事件缺失或顺序异常')
  const requests = rows.filter(row => row.type === 'user/message' && row.data?.source?.rpcId === requestId)
  assert.ok(requests.length <= 1, '原生请求编号重复')
  const begin = requests[0]
  const end = begin && rows.find(row => row.type === 'turn/end' && row.seq > begin.seq)
  if (!end) return
  const turn = rows.filter(row => row.seq > begin.seq && row.seq < end.seq)
  assert.ok(end.data?.reason?.kind === 'completed' && Number.isFinite(begin.time) && Number.isFinite(end.time) && end.time >= begin.time
    && !turn.some(row => row.type === 'user/message' && row.data?.source?.rpcId), '配置演练缺少同一原生请求的完整轮次')
  const proof = isCodeOnlyModelBinding(model) ? observeCodeOnly(turn, sessionId, rows, stale) : observeRemoteModel(turn, rows, begin, model, stale)
  return { sessionId, requestId, ...proof, model, staleRejected: stale,
    ...(stale ? { rejection: 'source-changed' } : {}), startedAt: begin.time, finishedAt: end.time, traceSha256: digest(rows) }
}

async function observeTurn(entry: URL, sessionId: string, requestId: string, model: BusinessModel, stale: boolean) {
  const signal = AbortSignal.timeout(150_000)
  while (!signal.aborted) {
    const rows = await readNativeEvents(entry, sessionId)
    assert.ok(rows, '验收会话无法读取原生轨迹')
    const proof = configurationTurn(rows, sessionId, requestId, model, stale)
    if (proof) return { rows, proof }
    await delay(800, undefined, { signal })
  }
  throw new Error('未取得原生请求的结束回执')
}

async function main() {
  const { operationsEntry, readOperationsHandoff } = await import('./operations-journey-handoff.mts')
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, output: { type: 'string' },
    'model-evidence': { type: 'string' }, execute: { type: 'boolean' } } })
  assert.ok(values.handoff && values.output, '需要 --handoff <10 通过报告> 和 --output <新目录>')
  const source = readOperationsHandoff(root, values.handoff)
  const model = values['model-evidence'] && readModelScopeEvidence(values['model-evidence'], source)
  const instanceModel = businessModel(source)
  const { program, data, base: url } = source.platform
  const base = new URL(url), live = managedState(data, program)
  assert.ok(base.hostname === dockerBridgeAddress() && base.port !== '18120' && base.pathname === '/hep/'
    && live?.phase === 'running' && ownsPort(live.pid, live.host, live.port) && base.hostname === live.host
    && Number(base.port) === live.port, '验收仅适用于 10 的同批本机隔离平台')
  const { platform } = await openPrivatePlatform(base, data, source.workspaceId)
  const name = source.delivery.hosted.instanceId
  assert.match(name, /^zz-test-10-[a-z0-9-]+$/)
  const detail = (await platform('instances/detail', { name })).instance
  assert.ok(detail.state === 'running' && detail.source_id === source.selection.version.sourceId
    && detail.asset_status?.loaded?.container_id === source.delivery.hosted.runtimeId
    && detail.asset_status.loaded.digest === source.delivery.hosted.loadedDigest
    && isDeepStrictEqual(modelRoute(detail.model_policy?.default), instanceModel), '待测容器代次或模型与 10 准确交付不同')
  const entry = operationsEntry((await platform('instances/url', { name })).url, source)
  assert.ok(entry && (entry.hostname === base.hostname || entry.hostname === '127.0.0.1'))
  const routeBefore = await platform('models/list')
  assert.deepEqual(modelRoute(routeBefore.business_default), deepSeekFlash1017)
  const upstream = new URL((await verifyBaselineMockService()).upstream)
  const beginning = await platform('mcp/configuration') as Configuration
  const original = new URL(journeyMockUrl)
  sourceForSwitch(beginning, original)
  const output = resolve(values.output)
  mkdirSync(output, { mode: 0o700 })
  const save = (file: string, value: unknown) => writeFileSync(join(output, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  const binding = { sourceReportSha256: source.sha256, delivery: source.delivery, workspaceId: source.workspaceId, originalRevision: beginning.revision }
  save('scope.json', { ...binding, instance: name, sourceId, originalUrl: original.href, execute: values.execute === true })
  if (!values.execute) return

  const mirrors = await startMirrors(upstream)
  let currentUrl = original, configuration = beginning
  const changes: Array<{ old: string; next: string; at: number }> = []
  async function switchTo(target: URL) {
    const view = await platform('mcp/configuration') as Configuration
    const index = sourceForSwitch(view, currentUrl)
    assert.equal(view.revision, configuration.revision, 'MCP 配置被其它操作修改，保留现场')
    const from = currentUrl.href
    const expected = structuredClone(view.value)
    expected.servers[index].url = target.href
    let update: Configuration
    try {
      update = await platform('mcp/saveConfiguration', { revision: view.revision,
        ops: [{ op: 'set', path: ['servers', String(index), 'url'], value: target.href }] }) as Configuration
    } catch (error) {
      // 写入已生效但回执丢失时用真实回读恢复，不重发原变更。
      const observed = await platform('mcp/configuration').catch(() => undefined) as Configuration | undefined
      if (observed && isDeepStrictEqual(observed.value, expected)) {
        configuration = observed
        currentUrl = target
        save('mcp-write-readback-' + randomUUID() + '.json', { from, target: target.href, previousRevision: view.revision, observedRevision: observed.revision })
      }
      throw error
    }
    configuration = update
    currentUrl = target
    const latest = await platform('mcp/configuration') as Configuration
    assert.ok(update.revision !== view.revision && latest.revision === update.revision, 'MCP 变更未从当前配置回读')
    assert.equal(sourceForSwitch(latest, target), index)
    assert.deepEqual(latest.value, expected, 'MCP 回读显示本轮地址之外的配置发生变化')
    const change = { old: view.revision, next: latest.revision, at: Date.now() }
    changes.push(change)
    save('mcp-change-' + changes.length + '.json', { ...change, from, target: target.href })
  }
  async function create() {
    const created = await native(entry, 'session/create', {})
    assert.ok(/^session-[a-z0-9-]+$/i.test(created.sessionId) && created.agentPreset === journeyAgentId)
    await waitForMockAssetTool(entry, created.sessionId)
    return created.sessionId as string
  }
  let turnNo = 0
  async function submit(sessionId: string, stale = false) {
    const requestId = randomUUID()
    const index = ++turnNo
    save('native-request-' + index + '.json', { sessionId, requestId, expectedObsoleteReply: stale, model: instanceModel })
    const text = isCodeOnlyModelBinding(instanceModel) ? mockAssetDetailPrompt
      : `请发起一次新的本地只读 Mock 资产查询，使用 ${nativeTool} 和参数 {"assetId":9106}。成功后告诉我编号、主机名、模拟来源；失败请说明，勿重试或调用其它工具。`
    const accepted = await native(entry, 'session/prompt', { requestId, sessionId, mode: 'queue', content: [{ type: 'text',
      text }] }, requestId)
    assert.equal(accepted.accepted, true)
    return { requestId, async wait() {
      const { rows, proof } = await observeTurn(entry, sessionId, requestId, instanceModel, stale)
      save('native-events-' + index + '.json', rows)
      return proof
    } }
  }
  const turns = []
  let restored = false
  try {
    await switchTo(mirrors.endpoint('A'))
    console.error('MCP 已切换到 A，核对旧会话的正常只读查询。')
    const old = await create()
    turns.push(await (await submit(old)).wait())
    const gate = mirrors.hold()
    let pending: Awaited<ReturnType<typeof submit>> | undefined
    try {
      pending = await submit(old, true)
      await Promise.race([gate.arrived, delay(90_000, undefined, { ref: false }).then(() => { throw new Error('未观察到旧上游的在途请求') })])
      console.error('已观察到 A 的在途结果，切换 MCP 到 B。')
      await switchTo(mirrors.endpoint('B'))
    } finally { gate.release() }
    assert.ok(pending)
    turns.push(await pending.wait())
    turns.push(await (await submit(old)).wait())
    turns.push(await (await submit(await create())).wait())
    assert.deepEqual(mirrors.observed.map(item => `${item.phase}/${item.outcome}`),
      ['A/received', 'A/returned', 'A/received', 'A/returned', 'B/received', 'B/returned', 'B/received', 'B/returned'])
    assert.ok(changes[1].at >= mirrors.observed[2].at && changes[1].at <= mirrors.observed[3].at, 'MCP 变更须发生在 A 处理请求期间')
    const latest = await platform('models/list')
    assert.deepEqual(latest.business_default, routeBefore.business_default)
    assert.equal(latest.business_model_revision, routeBefore.business_model_revision)
    const active = (await platform('instances/detail', { name })).instance
    assert.ok(active.state === 'running' && active.source_id === detail.source_id
      && active.asset_status?.loaded?.container_id === source.delivery.hosted.runtimeId
      && active.asset_status.loaded.digest === source.delivery.hosted.loadedDigest
      && isDeepStrictEqual(modelRoute(active.model_policy?.default), instanceModel), 'MCP 变更期间交付实例的模型、已加载资产或运行代次发生变化')
    save('mcp-and-business-model.json', { ...binding, turns, changes, ledger: mirrors.observed })
  } finally {
    try {
      if (currentUrl.href !== original.href) await switchTo(original)
      assert.equal(configuration.revision, beginning.revision, '确认恢复原 MCP 配置修订')
      restored = true
      console.error('已核对 MCP 恢复原地址和配置修订。')
    } finally {
      await mirrors.close()
      save('cleanup.json', { restored, originalRevision: beginning.revision, observedRevision: configuration.revision })
    }
  }
  save('result.json', { checkpoint: 'configuration-isolation', state: model ? 'pass' : 'partial',
    ...readOperationsConfigurationEvidence(output, source), ...(model ? { modelScope: model } : {}) })
}

if (import.meta.main) {
  main().catch(error => {
    console.error(publicOutput(String(error.message).split('\n', 1)[0]))
    process.exitCode = 1
  })
}
