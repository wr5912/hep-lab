import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { McpConfigStore } from '../../harness-engineering-platform/packages/host/hep-mcp/contracts/configuration-store.ts'
import { platformMcpConfigurationScope } from '../../harness-engineering-platform/packages/host/hep-mcp/contracts/mcp-configuration-scope.ts'

function checksum(input: string | Buffer) {
  return createHash('sha256').update(input).digest('hex')
}

function isLocalMockUrl(address: unknown) {
  if (typeof address !== 'string' || !URL.canParse(address)) return false
  const url = new URL(address)
  return ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && !url.username && !url.password
}

export function readCompositionConfiguration(data: string, program: string) {
  const scope = platformMcpConfigurationScope(data, program)
  const path = scope.configFile()
  const configurationSha256 = checksum(readFileSync(path))
  const { value } = new McpConfigStore(scope, () => {}).view()
  if (scope.configFile() !== path || checksum(readFileSync(path)) !== configurationSha256) {
    throw new Error('读取期间 MCP 管理配置发生变化')
  }
  const { servers, sharedToken, sourceTokenDigests } = value
  for (const server of servers) {
    const urls = [server.specUrl, server.url, server.loginUrl, server.managementUrl].filter(url => url !== undefined && url !== '')
    assert.ok((server.specUrl || server.url) && urls.every(isLocalMockUrl),
      `组合验收需要本地 Mock 服务：${server.id}`)
  }
  return {
    configurationSha256,
    credentialSha256: checksum(JSON.stringify({ servers, sharedToken, sourceTokenDigests })),
    authority: scope.authority ? 'postgres-projection' : 'file',
    optionalCredentialServers: servers.filter(server => server.specUrl && server.authType !== 'login').map(server => server.id),
  }
}
