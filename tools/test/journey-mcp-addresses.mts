import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { journeyMockUrl } from './journey-contract.mts'

export { journeyMockUrl }
const addressFields = ['url', 'specUrl', 'loginUrl', 'managementUrl'] as const
const digestPattern = /^[a-f0-9]{64}$/

type Server = { id: string; enabled: boolean; url?: string; specUrl?: string; tools?: { mode: string; names: string[] } } & Record<string, unknown>
type Group = { id: string; members: Array<{ serverId: string; names: string[]; resourceUris?: string[]; resourceTemplates?: string[] }> }
type Configuration = { value: { servers: Server[]; groups: Group[]; sharedToken: string; sourceTokenDigests?: unknown }; revision: string }
type Platform = (method: string, payload?: unknown) => Promise<any>
type Scope = { installation: string; workspaceId: string }
type Snapshot = { version: 1; workspaceId: string; original: Configuration; mock: Configuration['value'] }

export function localizeMcpAddresses(server: Server): Server {
  const local = { ...server }
  for (const key of addressFields) {
    const address = server[key]
    if (typeof address !== 'string' || !/^https?:\/\//i.test(address)) continue
    const url = new URL(address)
    if (url.hostname !== '127.0.0.1') {
      url.hostname = '127.0.0.1'
      Object.assign(local, { [key]: url.href })
    }
  }
  return local
}

export function hashMcpConfiguration(value: Configuration['value']) {
  return createHash('sha256').update(JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest('hex')
}

function snapshotPath(installation: string) { return join(installation, '.hep/state/journey-mcp-addresses.json') }

export function readJourneyMcpSnapshot({ installation, workspaceId }: Scope): Snapshot | undefined {
  const path = snapshotPath(installation), stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  assert.ok(stat.isFile() && !(stat.mode & 0o077) && stat.uid === process.getuid?.() && realpathSync(path) === path,
    'MCP 恢复快照必须是私有工作区中的文件')
  const snapshot: Snapshot = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(snapshot.version === 1 && snapshot.workspaceId === workspaceId && digestPattern.test(snapshot.original?.revision)
    && validValue(snapshot.original.value) && validValue(snapshot.mock), 'MCP 恢复快照内容或工作区身份无效')
  return snapshot
}

function saveSnapshot({ installation, workspaceId }: Scope, original: Configuration, mock: Snapshot['mock']): Snapshot {
  const path = snapshotPath(installation), parent = dirname(path)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync(parent), parent, 'MCP 快照目录须位于私有安装内')
  const snapshot: Snapshot = { version: 1, workspaceId, original: { revision: original.revision, value: original.value }, mock }
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, JSON.stringify(snapshot) + '\n')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    linkSync(temporary, path)
    const directory = openSync(parent, 'r')
    try { fsyncSync(directory) } finally { closeSync(directory) }
  } finally { rmSync(temporary, { force: true }) }
  return snapshot
}

function validValue(value?: Configuration['value']) {
  return Array.isArray(value?.servers) && Array.isArray(value?.groups) && typeof value.sharedToken === 'string'
}

async function readConfiguration(platform: Platform): Promise<Configuration> {
  const current = await platform('mcp/configuration')
  assert.ok(digestPattern.test(current?.revision) && validValue(current.value), '未取得私有工作区的 MCP 配置版本')
  return current
}

export async function switchJourneyMcpAddresses(platform: Platform, scope: Scope, direction: 'mock' | 'restore',
  buildMock?: (original: Configuration['value']) => Configuration['value']) {
  const current = await readConfiguration(platform)
  const previous = readJourneyMcpSnapshot(scope)
  assert.ok(previous || direction === 'mock' && buildMock, '私有安装缺少切换前的 MCP 快照')
  const snapshot = previous ?? saveSnapshot(scope, current, buildMock!(current.value))
  const expected = direction === 'mock' ? snapshot.mock : snapshot.original.value
  const prior = direction === 'mock' ? snapshot.original.value : snapshot.mock
  assert.ok(isDeepStrictEqual(current.value, expected) || isDeepStrictEqual(current.value, prior),
    '私有安装的 MCP 配置有同批切换之外的变更，请先核对当前修订')
  if (!isDeepStrictEqual(current.value, expected)) {
    await platform('mcp/saveConfiguration', { revision: current.revision, ops: [
      { op: 'set', path: ['servers'], value: expected.servers },
      { op: 'set', path: ['groups'], value: expected.groups },
    ] }).catch(async (error: unknown) => {
      const observed = await readConfiguration(platform).catch(() => undefined)
      if (!isDeepStrictEqual(observed?.value, expected)) throw error
    })
  }
  const readback = await readConfiguration(platform)
  assert.ok(isDeepStrictEqual(readback.value, expected), 'MCP 地址切换后的读回与快照不一致')
  return { readback, snapshot, evidence: { workspaceId: scope.workspaceId, originalRevision: snapshot.original.revision,
    originalSha256: hashMcpConfiguration(snapshot.original.value), mockSha256: hashMcpConfiguration(snapshot.mock),
    readbackSha256: hashMcpConfiguration(readback.value), readbackRevision: readback.revision } }
}
