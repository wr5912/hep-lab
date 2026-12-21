import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { deepSeekFlash1017 } from './configuration-settings.mts'
import { readOperationsConfigurationEvidence, sourceForSwitch } from './operations-journey-configuration.mts'

const endpoint = new URL('http://127.0.0.1:18087/mcp/')
const server = { id: 'ai-soc-master', url: endpoint.href, enabled: true, headers: [],
  tools: { mode: 'selected', names: ['get_soc_asset_by_asset_id'] } }
const configuration = (...servers) => ({ revision: 'a'.repeat(64), value: { servers, groups: [] } })
const tool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const asset = { code: 200, simulated: true, sideEffect: false, data: { assetId: 9106, hostname: 'mock-app' } }
const codeOnlyModel = { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' }
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

test('MCP 配置演练只写同一来源中明确选择的本机只读资产工具', () => {
  assert.equal(sourceForSwitch(configuration({ id: 'another-source' }, server), endpoint), 1)
  for (const view of [configuration(), configuration(server, server),
    configuration({ ...server, url: 'http://127.0.0.1:18088/mcp/' }),
    configuration({ ...server, enabled: false }),
    configuration({ ...server, authType: 'credential' }),
    configuration({ ...server, headers: [{ name: 'Authorization', value: 'fixture' }] }),
    configuration({ ...server, tools: { mode: 'all', names: [] } }),
    configuration({ ...server, tools: { mode: 'selected', names: [...server.tools.names, 'unrelated_tool'] } }),
  ]) assert.throws(() => sourceForSwitch(view, endpoint), /本地固定只读范围/)
  assert.throws(() => sourceForSwitch({ ...configuration(server), revision: 'invalid' }, endpoint), /缺少当前 MCP 配置修订/)
})

function configurationEvidence(t, codeOnly = false) {
  const root = mkdtempSync(join(tmpdir(), 'hep-config-evidence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const save = (name, value) => writeFileSync(join(root, name + '.json'), JSON.stringify(value))
  const model = codeOnly ? codeOnlyModel : deepSeekFlash1017
  const source = { workspaceId: 'private-workspace', sha256: 'c'.repeat(64), delivery: { hosted: { instanceId: 'zz-test-10-fixture' } },
    selection: { computeRoute: codeOnly ? 'code-only' : 'remote-model' } }
  const binding = { workspaceId: source.workspaceId, sourceReportSha256: source.sha256, delivery: source.delivery, originalRevision: 'a'.repeat(64) }
  const cleanup = { restored: true, originalRevision: binding.originalRevision, observedRevision: binding.originalRevision }
  const scope = { ...binding, execute: true, instance: source.delivery.hosted.instanceId, sourceId: server.id }
  const snapshots = []
  const turns = Array.from({ length: 4 }, (_, index) => {
    const sessionId = index < 3 ? 'session-A' : 'session-B'
    const requestId = 'request-' + index
    const callId = 'call-' + index
    const child = 'operation-' + index
    const turn = index < 3 ? index + 1 : 1
    const stale = index === 1
    const previous = turn === 1 ? [] : snapshots.at(-1)
    const error = { content: [{ type: 'text', text: 'MCP 服务器目标已变化或已停用' }] }
    const status = stale ? 'failed' : 'completed'
    const graph = { execution_id: 'graph-' + index, session_id: sessionId, tool_call_id: callId, role: 'target',
      execution_mode: 'code-only', complete: true, status, model_attempts: [],
      trace: [{ node: tool, call_id: child, status, arguments: { assetId: 9106 }, result: stale ? error : asset }],
      ...(stale ? { failure_context: { kind: 'tool', operation: tool, phase: 'response', tool_calls_started: 1 } } : {}) }
    const message = codeOnly ? { toolCallId: callId, content: [] }
      : { toolCallId: callId, ...(stale ? { isError: true, ...error } : { structuredContent: asset }) }
    const reply = stale ? '工具调用失败，已停止后续步骤。' : '模拟服务资产详情 9106 mock-app'
    const assistant = (step, content) => ({ turn, step, message: { role: 'assistant', id: requestId + '-' + step,
      source: { kind: 'model', ...model }, content } })
    const events = [
      ['turn/start', { turn }],
      ['user/message', { source: { rpcId: requestId } }],
      ['step/start', { turn, step: 1 }],
      ...(turn === 1 ? [['request/header', { header: { config: model } }]] : []),
      ['assistant/message', assistant(1, [])],
      ['tool/call', { callId, name: codeOnly ? 'zz_test_asset' : tool, arguments: { assetId: 9106 } }],
      ['tool/result', { message, ...(codeOnly ? { meta: { graph_execution: graph } } : {}) }],
      ['step/end', { turn, step: 1 }],
      ['step/start', { turn, step: 2 }],
      ['assistant/message', assistant(2, [{ type: 'text', text: reply }])],
      ['step/end', { turn, step: 2 }],
      ['turn/end', { turn, reason: { kind: 'completed' } }],
    ].map(([type, data], position) => ({ type, data, seq: previous.length + position, time: 30 * index + position }))
    const rows = [...previous, ...events]
    snapshots.push(rows)
    save('native-request-' + (index + 1), { sessionId, requestId, expectedObsoleteReply: stale, model })
    save('native-events-' + (index + 1), rows)
    return { sessionId, requestId, callId: codeOnly ? child : callId, model, staleRejected: stale,
      ...(stale ? { rejection: 'source-changed' } : {}), startedAt: events[1].time, finishedAt: events.at(-1).time,
      traceSha256: digest(rows), ...(codeOnly ? { modelCalls: 0, workflowReceiptSha256: digest(graph),
        modelReceiptSha256: digest([{ type: 'session', id: sessionId }, ...rows]) } : {}) }
  })
  const changes = [{ old: binding.originalRevision, next: 'd'.repeat(64), at: 0 }, { old: 'd'.repeat(64), next: 'e'.repeat(64), at: 35 }]
  const ledger = ['A/received', 'A/returned', 'A/received', 'A/returned', 'B/received', 'B/returned', 'B/received', 'B/returned']
    .map((value, index) => {
      const [phase, outcome] = value.split('/')
      return { phase, outcome, at: Math.floor(index / 2) * 30 + (outcome === 'received' ? 4 : 7) }
    })
  save('scope', scope)
  const evidence = { ...binding, turns, changes, ledger }
  save('mcp-and-business-model', evidence)
  save('cleanup', cleanup)
  return { root, source, save, cleanup, evidence, snapshots }
}

test('配置回执复核四个原生请求、在途顺序及恢复原修订', t => {
  const { root, source, save, cleanup, evidence, snapshots } = configurationEvidence(t)
  assert.equal(Object.keys(readOperationsConfigurationEvidence(root, source).sourceSha256).length, 11)
  save('cleanup', { ...cleanup, observedRevision: 'f'.repeat(64) })
  assert.throws(() => readOperationsConfigurationEvidence(root, source), /原 MCP 修订/)
  save('cleanup', cleanup)
  save('mcp-and-business-model', { ...evidence, changes: [evidence.changes[0], { ...evidence.changes[1], at: 50 }] })
  assert.throws(() => readOperationsConfigurationEvidence(root, source), /在途请求未对齐/)
  save('mcp-and-business-model', evidence)
  const changedSession = structuredClone(snapshots[1])
  changedSession[0].data.turn = 900
  save('native-events-2', changedSession)
  assert.throws(() => readOperationsConfigurationEvidence(root, source), /缺少前一轮回执/)
})

test('低算力配置演练复算零模型调用，并核对旧工具结果的原生拒绝', t => {
  const { root, source, save, evidence, snapshots } = configurationEvidence(t, true)
  const observed = readOperationsConfigurationEvidence(root, source)
  assert.deepEqual(observed.turns.map(turn => turn.modelCalls), [0, 0, 0, 0])
  assert.equal(observed.turns[1].rejection, 'source-changed')
  const rows = structuredClone(snapshots[1])
  const graph = rows.findLast(row => row.type === 'tool/result').data.meta.graph_execution
  graph.trace[0].result = { content: [{ type: 'text', text: '其他工具错误' }] }
  save('native-events-2', rows)
  const turns = structuredClone(evidence.turns)
  turns[1].traceSha256 = digest(rows)
  turns[1].workflowReceiptSha256 = digest(graph)
  turns[1].modelReceiptSha256 = digest([{ type: 'session', id: 'session-A' }, ...rows])
  save('mcp-and-business-model', { ...evidence, turns })
  assert.throws(() => readOperationsConfigurationEvidence(root, source), /没有留下明确的来源变更拒绝/)
  save('mcp-and-business-model', evidence)
  save('native-events-2', snapshots[1])
  const forged = structuredClone(snapshots[2])
  forged.splice(2, 1)
  save('native-events-3', forged)
  assert.throws(() => readOperationsConfigurationEvidence(root, source), /无法证明零模型调用/)
  save('native-events-3', snapshots[2])
  assert.throws(() => readOperationsConfigurationEvidence(root, {
    ...source, selection: { computeRoute: 'remote-model' },
  }), /原生请求与交付模型不符/)
})
