import { readJourneyAccount } from './journey-account.mts'
import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
function mergeSchema(parent: any, branch: any) {
  return { ...parent, ...branch,
    ...(parent.properties || branch.properties ? { properties: { ...parent.properties, ...branch.properties } } : {}),
    ...(parent.required || branch.required ? { required: [...new Set([...(parent.required || []), ...(branch.required || [])])] } : {}),
  }
}

/** 使用发现合同中的样例；组合约束保留父对象的字段与必填声明。 */
export function sample(input: any = {}): any {
  if (input === false) throw new Error('该 Schema 不允许生成请求')
  let schema = input && typeof input === 'object' ? { ...input } : {}
  if (schema.default !== undefined) return structuredClone(schema.default)
  if (schema.examples?.length) return structuredClone(schema.examples[0])
  if (schema.example !== undefined) return structuredClone(schema.example)
  if (schema.const !== undefined) return structuredClone(schema.const)
  if (schema.enum?.length) return structuredClone(schema.enum[0])
  const all = schema.allOf || []
  delete schema.allOf
  if (all.length) return sample(all.reduce(mergeSchema, schema))
  const choices = schema.oneOf || schema.anyOf
  delete schema.oneOf; delete schema.anyOf
  if (choices?.length) {
    const branch = choices.find((item: any) => item !== false && item?.type !== 'null') ?? choices[0]
    return sample(mergeSchema(schema, branch))
  }
  const kind = Array.isArray(schema.type) ? schema.type.find((item: string) => item !== 'null') ?? 'null' : schema.type
  if (kind === 'object' || schema.properties || schema.required) {
    const properties = schema.properties || {}, required = new Set(schema.required || [])
    return Object.fromEntries(Object.entries(properties).filter(([key, value]: [string, any]) => required.has(key)
      || value.default !== undefined || value.example !== undefined || value.examples?.length)
      .map(([key, value]) => [key, sample(value)]))
  }
  if (kind === 'array') return Array.from({ length: schema.minItems || 0 }, () => sample(schema.items))
  if (kind === 'integer' || kind === 'number') return Math.max(schema.minimum ?? 0, 1)
  if (kind === 'boolean') return false
  if (kind === 'null' || kind === undefined) return null
  if (schema.format === 'date-time') return '2026-11-15T00:00:00Z'
  if (schema.format === 'date') return '2026-11-15'
  return '固定样例'
}

function simulated(value: any): boolean {
  if (typeof value === 'string') { try { return simulated(JSON.parse(value)) } catch { return false } }
  if (!value || typeof value !== 'object') return false
  if (value.simulated === true && value.sideEffect === false) return true
  return Object.values(value).some(simulated)
}
function failed(value: any): boolean { return Boolean(value?.isError || value?.error || value?.ok === false) }
export async function main() {
  const data = process.env.HARNESS_ASSET_ROOT || join(root, repositoryPathsFor(root).data)
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
  const service = read(join(data, '.hep/state/platform-service/state.json'))
  const base = service.publicUrl || service.url, origin = new URL(base).origin
  const manager = read(join(data, 'mcp/manager.json'))
  for (const server of manager.servers) {
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(server.specUrl || server.url).hostname), `Mock 验收仅调用本地服务：${server.id}`)
  }
  const directory = join(root, '.hep/evidence/mock', new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const report: any = { at: new Date().toISOString(), base, state: 'running', servers: [], failures: [] }
  const account = readJourneyAccount(data)
  const auth = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(account) })
  assert.equal(auth.status, 303, '真实平台登录')
  const cookie = auth.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  const invoke = async (payload: unknown) => {
    const response = await fetch(new URL('api/mcp-manager', base), { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(45_000) })
    const result = await response.json()
    if (!response.ok) throw new Error(`MCP 管理接口 HTTP ${response.status}：${JSON.stringify(result).slice(0, 400)}`)
    return result as any
  }

  try {
    for (const server of manager.servers) {
      const row: any = { id: server.id, discovery: null, tools: [], resources: [] }
      report.servers.push(row)
      try {
        const discovered = await invoke({ action: 'test', serverId: server.id })
        assert.ok(Array.isArray(discovered.tools), '平台没有返回工具列表')
        row.discovery = { tools: discovered.tools.length, resources: discovered.resources, resourceTemplates: discovered.resourceTemplates }
        for (const tool of discovered.tools) {
          const entry: any = { name: tool.name }
          row.tools.push(entry)
          try {
            const result = await invoke({ action: 'callTool', serverId: server.id, toolName: tool.name, arguments: sample(tool.inputSchema || tool.input_schema) })
            entry.ok = !failed(result) && simulated(result)
            if (!entry.ok) entry.result = result
          } catch (error) { entry.ok = false; entry.error = (error as Error).message }
        }
        const resources = discovered.resources?.resources || discovered.resources || []
        const templates = discovered.resourceTemplates?.resourceTemplates || discovered.resourceTemplates || []
        const entries = [...(Array.isArray(resources) ? resources.map(item => ({ uri: item.uri })) : []), ...(Array.isArray(templates) ? templates.map(item => ({ uriTemplate: item.uriTemplate, arguments: sample(item.inputSchema) })) : [])]
        assert.ok(discovered.tools.length + entries.length > 0, '平台没有发现可调用工具或资源')
        for (const input of entries) {
          const entry: any = { ...input }
          row.resources.push(entry)
          try { const result = await invoke({ action: 'readResource', serverId: server.id, ...input }); entry.ok = !failed(result) && simulated(result); if (!entry.ok) entry.result = result }
          catch (error) { entry.ok = false; entry.error = (error as Error).message }
        }
      } catch (error) { row.error = (error as Error).message }
      row.ok = !row.error && row.tools.length + row.resources.length > 0 && row.tools.every((item: any) => item.ok) && row.resources.every((item: any) => item.ok)
      console.log(`${row.ok ? '通过' : '失败'}：平台装载 ${row.id}，调用 ${row.tools.length} 个工具、读取 ${row.resources.length} 个资源`)
    }
    report.state = report.servers.length === manager.servers.length && report.servers.every((item: any) => item.ok) ? 'pass' : 'fail'
    report.failures = report.servers.flatMap((server: any) => [
      ...(server.error ? [{ server: server.id, kind: 'discovery', error: server.error }] : []),
      ...['tools', 'resources'].flatMap(kind => server[kind].filter((entry: any) => !entry.ok).map((entry: any) => ({
        server: server.id, kind, target: entry.name || entry.uri || entry.uriTemplate,
        error: entry.error || JSON.stringify(entry.result)?.slice(0, 500) || '未取得有效模拟回执',
      }))),
    ])
  } finally {
    writeFileSync(join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
    console.log(JSON.stringify({ state: report.state, evidence: directory, servers: report.servers.length, tools: report.servers.reduce((sum: number, item: any) => sum + item.tools.length, 0) }))
    process.exitCode = report.state === 'pass' ? 0 : 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1 })
