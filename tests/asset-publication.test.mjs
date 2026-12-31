import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test, { before } from 'node:test'
import { testScratch } from '../tools/storage.mts'
import { prepareNativeBusinessTestResources, withNativeBusinessTestAssets } from './native-business-fixture.mts'
import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import { readCompositions, publishedCompositionService } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/composition-catalog.ts'
import { compositionResultReader } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/composition-results.ts'
import { createMcpHandler } from '../harness-engineering-platform/packages/host/hep-mcp/src/composition-handler.ts'
import { createPublishedCompositionClient } from '../harness-engineering-platform/packages/host/hep-mcp/src/composition-protocol.ts'
import { toolsFor, businessToolsFor, groupCatalogMetadata, groupTargetMetadata, callSelectedTool } from '../harness-engineering-platform/packages/host/hep-mcp/src/group-publication.ts'
import { isolateAssetState } from '../manager-workspace/business-agents/agents/security-operations-expert/tests/asset-test-state.mjs'

const lab = resolve(import.meta.dirname, '..')
const paths = repositoryPathsFor(lab)
const program = join(lab, paths.platform)
const data = join(lab, paths.data, 'mcp')
const { discoveryReceiver, op, taskId, findingId } = await import(join(data, 'tests/asset-discovery/fixtures/discovery-receiver.mjs'))
const native = await import(createRequire(join(program, 'package.json')).resolve('@harness-engineering-platform/hep-business-control/runtime-control'))
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const group = read(join(data, 'manager.json')).groups.find(g => g.id === 'asset-management')
const targetGroup = 'asset-management'
const asset = 'asset-discovery'
const agentId = 'security-operations-expert'
const accesses = ['get_composition_run', 'get_composition_artifact', 'get_composition_details']
await isolateAssetState()
let nativeResources
before(async () => { nativeResources = await prepareNativeBusinessTestResources(lab) })

function runtimeFiles(t) {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'mcp/compositions.json')
  const entry = read(join(data, 'compositions.json')).compositions.find(row => row.id === asset)
  const source = join(data, 'compositions', asset)
  cpSync(source, join(root, 'mcp/compositions', asset), { recursive: true })
  writeFileSync(file, JSON.stringify({ schema_version: '2.0', compositions: [entry] }))
  const { catalog } = readCompositions(file)
  assert.equal(catalog.compositions[0].versions.length, 1)
  assert.equal(catalog.compositions[0].draft, undefined)
  return { root, file, service: publishedCompositionService(catalog) }
}

function sessions(root, agentId) {
  const control = native.configureBusinessControlStateRoot(root, join(root, 'zz-test-control'))
  const auth = 'http://auth-fixture.invalid'
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true,
    agents: [{ agentId, enabled: true, actions: ['*'], subjects: ['a', 'b'], sourceDigest: 'fixed' }],
    authentication: { endpoint: auth + '/authenticate' }, identityTrust: { endpoint: auth + '/trust' } }))
  const binding = { workspaceId: 'workspace-fixture', agentId, instanceId: 'zz-test-fixture', runtimeGeneration: 'one', sourceDigest: 'fixed' }
  control.registerInstance(binding)
  const heartbeat = () => {
    control.recordAgentAuthentication(binding)
    const snapshot = control.issueSnapshot(binding.instanceId)
    assert.equal(control.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId), true)
  }
  heartbeat()
  const contexts = ['a', 'b'].map(subject => {
    const expiresAt = new Date(Date.now() + 120_000).toISOString()
    return control.bindSession(control.createContext({ subject: { kind: 'human', id: subject, identitySource: auth }, expiresAt,
      evidence: { issuer: auth, method: 'fixture', externalSubject: subject, expiresAt, verifiedAt: new Date().toISOString() } }, binding), 'session-' + randomUUID())
  })
  const dispatch = (context, run) => {
    heartbeat()
    return native.withBusinessContext(context, run)
  }
  return { contexts, dispatch }
}

function localSoc(writes, readbacks) {
  const paths = { list_soc_asset: '/soc/asset/list', get_soc_asset_by_asset_id: '/soc/asset/{assetId}',
    get_soc_discovery_tasks_scope: '/soc/discovery/tasks/{taskId}/scope', get_soc_discovery_tasks_by_task_id: '/soc/discovery/tasks/{taskId}' }
  const member = group.members.find(item => item.serverId === 'ai-soc-master')
  const tools = member.names.map(name => ({ name, inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
    httpOperation: { method: paths[name] ? 'GET' : 'POST', path: paths[name] ?? '/fixture', urlTemplate: 'http://soc.invalid' + (paths[name] ?? '/fixture') } }))
  const reply = data => ({ structuredContent: { contents: [{ text: JSON.stringify({ code: 200, data }) }] } })
  return { id: member.serverId, enabled: true, specUrl: 'http://soc.invalid/openapi', tools: { mode: 'all', names: [] },
    platformPublishedCatalog: async () => ({ tools }), platformOpenApi: {
      loadOpenApi: async () => ({ businessTools: tools }),
      async callOpenApiTool(_source, name, args) {
        if (name === 'list_soc_asset') return reply({ rows: [], total: 0 })
        if (name === 'get_soc_asset_by_asset_id') {
          assert.equal(String(args.assetId), '321')
          assert.equal(writes.length, 1)
          readbacks.push(String(args.assetId))
          return reply(structuredClone(writes[0]))
        }
        assert.equal(name, 'create_soc_discovery_tasks_adopt')
        assert.equal(args.taskId, taskId)
        assert.equal(args.body.length, 1)
        assert.equal(args.body[0].findingId, findingId)
        writes.push({ ...args.body[0], assetId: '321' })
        return { structuredContent: { code: 200, data: { adopted: 1, failed: 0, results: [{ findingId, assetId: '321', created: true }] } } }
      },
    } }
}

async function fixture(t, agentId) {
  const { root, file, service } = runtimeFiles(t)
  const { contexts: [owner, other], dispatch } = sessions(root, agentId)
  const { soc, calls, read } = discoveryReceiver(t, { suggestName: 'fixture-host', suggestAssetType: 'host', deployForm: 'physical', fixture: '分页𠮷'.repeat(8000) })
  read.resolve()
  const runtime = { lfxAdapter: soc }
  const extension = { providerSnapshot: () => ({ select: config => ({ reference: config.provider, runtime }) }) }
  const handler = createMcpHandler(root, { compositionsFile: file, extension,
    servers: () => [{ id: 'ai-soc-master', specUrl: 'http://soc.invalid/openapi' }] })
  const client = createPublishedCompositionClient(root, handler)
  const published = { ...service, platformClient: client, platformPublishedCatalog: () => client.listTools() }
  const writes = [], reads = [], starts = [], readbacks = []
  const target = { kind: 'group', group, servers: [localSoc(writes, readbacks), published] }
  const meta = groupCatalogMetadata(groupTargetMetadata(target, 2), true)
  const readResult = compositionResultReader(handler, { get: () => [group] }, () => published)
  const within = fn => dispatch(owner, fn)
  const backend = {
    businessCompositionResults: { pageBytes: 65536, supports: id => id === group.id,
      read: (request, exec) => within(() => { reads.push(request); return readResult(request, exec.signal) }) },
    mcpSessionManager: {
      async listGroupTools(id, version) {
        assert.equal(id, targetGroup)
        const tools = await within(() => toolsFor(target, version))
        assert.equal(tools.some(tool => accesses.includes(tool.name)), false)
        return { tools, _meta: meta }
      },
      callGroupTool(id, version, name, args, meta, exec) {
        assert.equal(id, targetGroup)
        assert.ok(!accesses.includes(name))
        if (name === 'discover_assets') starts.push(args)
        return within(() => callSelectedTool(target, version, name, args, meta, exec.signal))
      },
    },
  }
  return { root, owner, other, dispatch, backend, target, published, readResult, writes, reads, calls, starts, readbacks }
}

async function loadAgent(business, agentId, backend, sid) {
  const base = join(business, 'agents', agentId, 'dsh-home/profiles/web/harness-bundle/plugins')
  const { runtimeRequire } = await import(join(base, 'runtime-require.mjs'))
  const { markAgentLoopRequest } = runtimeRequire()('@deepseek-ai/dsh-llm')
  const preset = readFileSync(join(base, '../presets', agentId, 'agent.cordis.yml'), 'utf8')
  const filename = preset.match(/^- id: asset-onboarding-runtime\n  name: \/var\/lib\/dsh\/profiles\/web\/harness-bundle\/plugins\/([\w-]+\.mjs)\n  disabled: false$/m)?.[1]
  assert.equal(filename, 'asset-onboarding-runtime.mjs')
  const runtime = await import(join(base, filename))
  const hooks = new Map(), events = [{ type: 'turn/start', data: { turn: 1 } }]
  const agent = { id: sid, session: { id: sid, header: { id: sid, version: 4, createdAt: 0, isSeeded: false, delegationDepth: 0 },
    snapshotEvents: () => events.map((event, i) => ({ ...event, seq: i + 1 })) } }
  let turn = 1, tool
  runtime.apply({ ...backend, on: (name, fn) => hooks.set(name, fn), tools: { guard() {}, register: def => { tool = def }, get() {} } })
  async function step(number, text) {
    const signal = AbortSignal.timeout(30_000)
    const messages = text ? [{ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }] : []
    if (text && events.length > 1) events.push({ type: 'turn/end', data: { turn } }, { type: 'turn/start', data: { turn: ++turn } })
    for (const data of messages) events.push({ type: 'user/message', data })
    await hooks.get('agent/pre-step')({ agent, signal, turn, step: number, messages }, async () => ({ kind: 'enter', messages }))
    const stream = hooks.get('llm/stream')(markAgentLoopRequest({ sessionId: sid, signal }), async function* () { assert.fail('确定性续办不得请求模型') })
    let action
    for await (const chunk of stream) if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') action = chunk.block
    assert.ok(action, '应由原生主轮发出本步动作')
    const value = await tool.execute(JSON.parse(action.arguments), { agent, signal, callId: action.id })
    events.push({ type: 'tool/call', data: { turn, step: number, name: action.name, callId: action.id, arguments: action.arguments } },
      { type: 'tool/result', time: Date.now(), data: { turn, step: number, message: { role: 'tool', toolCallId: action.id,
        source: { kind: 'tool', callId: action.id }, content: [{ type: 'text', text: JSON.stringify(value) }] } } })
    return value
  }
  return { step, show: text => events.push({ type: 'assistant/message', data: { content: [{ type: 'text', text }] } }) }
}

test(agentId + ' 使用真实发布目录、原 Run 和分页产物，确认后只登记一次', { timeout: 60_000 }, t =>
  withNativeBusinessTestAssets(lab, nativeResources, business => verifyAssetPublication(t, business)))

async function verifyAssetPublication(t, business) {
  const f = await fixture(t, agentId)
  const { step, show } = await loadAgent(business, agentId, f.backend, f.owner.scope.sessionId)
  const directory = await f.backend.mcpSessionManager.listGroupTools(targetGroup, 2)
  assert.ok(directory.tools.some(t => t.name === 'discover_assets'), JSON.stringify(directory.tools.map(t => t.name)))
  const readonly = await businessToolsFor(f.target, () => true)
  assert.ok(!readonly.some(t => accesses.includes(t.name) || t.name === 'discover_assets' || t.name === 'create_soc_discovery_tasks_adopt'))
  const submitted = await step(1, '对192.0.2.0/30进行资产扫描和纳管，排除192.0.2.1')
  assert.equal(submitted.submission, 'accepted', JSON.stringify(submitted))
  const runId = submitted.native_run_id
  const query = { kind: 'run', groupId: targetGroup, runId }
  const getRun = (user, request = query, signal = AbortSignal.timeout(5000)) => f.dispatch(user, () => f.readResult(request, signal))
  await assert.rejects(getRun(f.other))
  await assert.rejects(getRun(f.owner, { ...query, groupId: 'unrelated' }))
  await assert.rejects(getRun(f.owner, query, AbortSignal.abort()))
  const versions = f.published.publishedToolVersions, published = versions.discover_assets
  versions.discover_assets = 'e'.repeat(64)
  await assert.rejects(getRun(f.owner))
  versions.discover_assets = published
  let run
  for (let i = 0; i < 300; i++) {
    run = (await getRun(f.owner)).structuredContent.result
    if (!['accepted', 'running'].includes(run.status)) break
    await delay(80)
  }
  assert.equal(run.status, 'completed', JSON.stringify(run.error))
  const path = join(f.root, '.hep/state/mcp/runs', runId + '.json')
  const original = readFileSync(path)
  const changed = JSON.parse(original)
  changed.version.implementationDigest = '0'.repeat(64)
  writeFileSync(path, JSON.stringify(changed))
  try { await assert.rejects(getRun(f.owner)) } finally { writeFileSync(path, original) }
  const continuation = performance.now()
  const result = await step(2)
  assert.equal(result.ready_for_preview, true, JSON.stringify(result).slice(0, 660))
  assert.ok(f.reads.filter(row => row.kind === 'artifact').length >= 2)
  assert.ok(f.reads.every(row => row.runId === runId))
  const preview = await step(3)
  assert.equal(preview.route, 'adopt', JSON.stringify(preview).slice(0, 440))
  assert.equal(f.writes.length, 0)
  const observed = { agentId, runId, continuationMs: Math.ceil(performance.now() - continuation),
    reads: f.reads.length, soc: f.calls.map(([operation]) => operation), writesBeforeConfirmation: f.writes.length }
  show(preview.markdown)
  const receipt = await step(1, '确认纳管')
  assert.equal(receipt.state, 'completed', JSON.stringify(receipt).slice(0, 650))
  assert.equal(receipt.handoff_assets[0].assetId, '321')
  assert.deepEqual(f.readbacks, [receipt.handoff_assets[0].assetId])
  await step(1, '确认纳管')
  assert.equal(f.writes.length, 1)
  assert.equal(f.starts.length, 1)
  assert.equal(f.calls.filter(([name]) => name === op.start).length, 1)
  t.diagnostic(JSON.stringify({ ...observed, starts: f.starts.length, writes: f.writes.length, readbacks: f.readbacks.length }))
}
