import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { McpConfigurationView } from '../../harness-engineering-platform/packages/host/hep-mcp/contracts/configuration-shape.ts'
import { migrateServiceOrigins } from '../../harness-engineering-platform/packages/host/hep-mcp/contracts/resource-address.ts'

const addressFields = ['url', 'specUrl', 'managementUrl', 'loginUrl'] as const
type AddressField = typeof addressFields[number]
type AddressChange = { id: string; field: AddressField; original: string; loopback: string }
type Platform = (method: string, payload?: unknown) => Promise<McpConfigurationView>

function loopbackAddress(value: unknown) {
  if (typeof value !== 'string') return
  const match = /^(https?:\/\/)172\.16\.138\.(0|[1-9]\d{0,2})(?=[:/?#]|$)/i.exec(value)
  if (match && Number(match[2]) <= 255) return `${match[1]}127.0.0.1${value.slice(match[0].length)}`
}

export function journeyMcpAddressChanges(view: McpConfigurationView): AddressChange[] {
  return view.value.servers.flatMap(server => addressFields.flatMap(field => {
    const loopback = loopbackAddress(server[field])
    return loopback ? [{ id: server.id, field, original: server[field], loopback }] : []
  }))
}

function addressOperations(view: McpConfigurationView, changes: AddressChange[], restore: boolean) {
  return changes.flatMap(({ id, field, original, loopback }) => {
    const index = view.value.servers.findIndex(server => server.id === id)
    const before = restore ? loopback : original
    const after = restore ? original : loopback
    const current = view.value.servers[index]?.[field]
    if (current === after) return []
    assert.ok(current === before, `MCP 地址被其他操作改动，请核对 ${id}.${field}`)
    return [{ op: 'set', path: ['servers', String(index), field], value: after }]
  })
}

function configurationAfter(view: McpConfigurationView, ops: ReturnType<typeof addressOperations>) {
  const value = structuredClone(view.value)
  for (const { path: [, index, field], value: address } of ops) value.servers[Number(index)][field] = address
  migrateServiceOrigins(view.value, value)
  return value
}

async function configuration(platform: Platform) {
  const view = await platform('mcp/configuration')
  assert.ok(/^[a-f0-9]{64}$/.test(view.revision) && Array.isArray(view.value?.servers) && Array.isArray(view.value?.groups), 'MCP 配置回执无效')
  return view
}

export async function restoreJourneyMcpAddresses(platform: Platform, changes: AddressChange[]) {
  const pending = (view: McpConfigurationView) => changes.filter(({ id, field, loopback }) =>
    view.value.servers.find(server => server.id === id)?.[field] === loopback)
  let failure: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await configuration(platform)
    const ops = addressOperations(current, pending(current), true)
    if (!ops.length) break
    try { await platform('mcp/saveConfiguration', { revision: current.revision, ops }) }
    catch (error) { failure = error }
  }
  const restored = await configuration(platform)
  if (pending(restored).length && failure) throw failure
  assert.equal(addressOperations(restored, changes, true).length, 0, 'MCP 地址复原回读未通过')
  return restored
}

/** 验收期间保留服务 ID 和连接形状。即使验收失败也复原该批地址。 */
export async function withJourneyMcpLoopback<T>(platform: Platform, run: (view: McpConfigurationView, changes: AddressChange[]) => Promise<T>,
  record: (proof: { phase: 'planned' | 'applied' | 'restored'; revision: string; changes: AddressChange[] }) => void) {
  const initial = await configuration(platform)
  const changes = journeyMcpAddressChanges(initial)
  const ops = addressOperations(initial, changes, false)
  const expected = configurationAfter(initial, ops)
  const applied = { revision: initial.revision, value: expected }
  assert.ok(isDeepStrictEqual(configurationAfter(applied, addressOperations(applied, changes, true)), initial.value),
    '现有 MCP 分组资源地址无法随主机地址往返复原')
  record({ phase: 'planned', revision: initial.revision, changes })
  try {
    if (ops.length) await platform('mcp/saveConfiguration', { revision: initial.revision, ops })
    const readback = await configuration(platform)
    assert.ok(isDeepStrictEqual(readback.value, expected), 'MCP 临时切换回读不符')
    record({ phase: 'applied', revision: readback.revision, changes })
    return await run(readback, changes)
  } finally {
    const restored = await restoreJourneyMcpAddresses(platform, changes)
    record({ phase: 'restored', revision: restored.revision, changes })
    assert.ok(isDeepStrictEqual(restored.value, initial.value), 'MCP 地址已复原，本轮前后的其他配置有差异')
  }
}
