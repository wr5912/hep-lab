import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPlatformGroupReference } from '../../harness-engineering-platform/packages/host/hep-mcp/contracts/connections.ts'
import { harnessMcpConnections } from '../../harness-engineering-platform/packages/host/hep-mcp/contracts/harness-connections.ts'
import { platformEntryProjectionPath } from '../../harness-engineering-platform/packages/host/hep-context/contracts/platform-entry.ts'

/** 调用方先核对托管 Mock 的 MCP 发布修订和固定 Harness。 */
export function verifyAssetReadOnlySupport({ data, base, workspaceId, groups, candidatePath, profilePatch }: {
  data: string; base: URL; workspaceId: string; groups: { id: string; members: unknown[] }[]; candidatePath: string; profilePatch: string;
}) {
  const entry = JSON.parse(readFileSync(platformEntryProjectionPath(data), 'utf8'))
  assert.ok(entry.schemaVersion === 1 && entry.workspaceId === workspaceId && entry.publicUrl === base.href,
    '只读辅助查询须使用当前私有平台分组入口')
  const groupId = 'soc-readonly'
  const { servers } = harnessMcpConnections(join(candidatePath, 'dsh/managed'), profilePatch)
  const references = servers.filter(server => server.enabled !== false && (server.serverName ?? server.id) === groupId)
  const matchingGroups = groups.filter(group => group.id === groupId)
  const emptyResourceGroups = references.length === 1 && references[0].id === groupId && !references[0].specUrl
    && isPlatformGroupReference(references[0]) && matchingGroups.length === 1 && matchingGroups[0].members.length === 0 ? [groupId] : []
  return { emptyResourceGroups }
}

export function firstRequestHasTool(trace: string | undefined, sessionId: string, toolName: string) {
  const rows = trace?.trim().split('\n').map(row => JSON.parse(row)) ?? []
  const session = rows.find(row => row.event?.type === 'session' && row.event.id === sessionId)
  assert.ok(session, '缺少当前原生会话的根轨迹')
  const request = rows.find(row => row.session_log === session.session_log && row.event?.type === 'request/header')
  const header = request?.event.data?.header
  assert.ok(Array.isArray(header?.tools), '缺少当前原生会话的首轮请求头')
  return header.tools.some((tool: { name: string }) => tool.name === toolName)
}
