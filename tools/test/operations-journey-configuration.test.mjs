import assert from 'node:assert/strict'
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

test('配置回执需要同一交付、四个原生请求、在途顺序及恢复原修订', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-config-evidence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const save = (name, value) => writeFileSync(join(root, name + '.json'), JSON.stringify(value))
  const source = { workspaceId: 'private-workspace', sha256: 'c'.repeat(64), delivery: { hosted: { instanceId: 'zz-test-10-fixture' } } }
  const binding = { workspaceId: source.workspaceId, sourceReportSha256: source.sha256, delivery: source.delivery, originalRevision: 'a'.repeat(64) }
  const cleanup = { restored: true, originalRevision: binding.originalRevision, observedRevision: binding.originalRevision }
  const scope = { ...binding, execute: true, instance: source.delivery.hosted.instanceId, sourceId: server.id }
  const turns = Array.from({ length: 4 }, (_, index) => ({ sessionId: index < 3 ? 'session-A' : 'session-B', requestId: 'request-' + index,
    callId: 'call-' + index, traceSha256: 'b'.repeat(64), staleRejected: index === 1, model: deepSeekFlash1017,
    ...(index === 1 ? { rejection: 'source-changed' } : {}) }))
  for (const [index, turn] of turns.entries()) save('native-request-' + (index + 1), { ...turn, expectedObsoleteReply: index === 1 })
  const changes = [{ old: binding.originalRevision, next: 'd'.repeat(64), at: 0 }, { old: 'd'.repeat(64), next: 'e'.repeat(64), at: 3 }]
  const ledger = ['A/received', 'A/returned', 'A/received', 'A/returned', 'B/received', 'B/returned', 'B/received', 'B/returned']
    .map((value, at) => { const [phase, outcome] = value.split('/'); return { phase, outcome, at } })
  save('scope', scope)
  save('mcp-and-business-model', { ...binding, turns, changes, ledger })
  save('cleanup', cleanup)
  assert.equal(Object.keys(readOperationsConfigurationEvidence(root, source).sourceSha256).length, 7)
  save('cleanup', { ...cleanup, observedRevision: 'f'.repeat(64) })
  assert.throws(() => readOperationsConfigurationEvidence(root, source), /原 MCP 修订/)
  save('cleanup', cleanup)
  save('mcp-and-business-model', { ...binding, turns, changes: [changes[0], { ...changes[1], at: 5 }], ledger })
  assert.throws(() => readOperationsConfigurationEvidence(root, source), /在途请求未对齐/)
})
