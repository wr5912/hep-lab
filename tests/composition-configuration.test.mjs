import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setEnvironment } from '../harness-engineering-platform/packages/host/hep-context/contracts/environment.ts'
import { invalidateMcpAuthorityProjection, writeMcpAuthorityProjection } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/credential-projection.ts'
import { writeMcpFixture } from '../harness-engineering-platform/tests/support/mcp.mts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { readCompositionConfiguration } from './composition-configuration.mts'

const local = { id: 'mock', specUrl: 'http://127.0.0.1:18087/openapi.json', apiKey: 'fixture-key' }
const credential = 'fixture-publication-token'

function fixture(t, postgres) {
  const data = temporaryDirectory(t, 'hep-composition-configuration-')
  const program = join(data, 'program')
  mkdirSync(program)
  setEnvironment({ root: program, entries: [`HEP_MCP_PG_ENABLED=${postgres}`] })
  const file = join(data, 'mcp', 'manager.json')
  const write = (servers, groups = []) => writeMcpFixture(file, { servers, groups, sharedToken: credential })
  return { data, program, write, read: () => readCompositionConfiguration(data, program) }
}

function project(data, servers, sharedToken = credential) {
  writeMcpAuthorityProjection(data, { revision: 'a'.repeat(64), servers, sharedToken })
}

test('文件模式读取现行 v2 配置，分别核对分组和有效凭据', t => {
  const sample = fixture(t, false)
  sample.write([local])
  const original = sample.read()
  assert.equal(original.authority, 'file')
  assert.deepEqual(original.optionalCredentialServers, ['mock'])
  assert.doesNotMatch(JSON.stringify(original), /fixture-key|fixture-publication-token/)
  sample.write([local], [{ id: 'review', members: [] }])
  const grouped = sample.read()
  assert.notEqual(grouped.configurationSha256, original.configurationSha256)
  assert.equal(grouped.credentialSha256, original.credentialSha256)
  sample.write([{ ...local, apiKey: 'different-fixture-key' }])
  assert.notEqual(sample.read().credentialSha256, original.credentialSha256)
})

test('PostgreSQL 模式使用绑定投影，检测轮换并拒绝缺失投影', t => {
  const sample = fixture(t, true)
  sample.write([{ ...local, specUrl: 'https://unused.example.invalid/openapi.json' }])
  assert.throws(sample.read, /PostgreSQL MCP 投影缺失或无效/)
  project(sample.data, [local])
  const original = sample.read()
  assert.equal(original.authority, 'postgres-projection')
  assert.deepEqual(original.optionalCredentialServers, ['mock'])
  project(sample.data, [local], 'fixture-rotated-token')
  const rotated = sample.read()
  assert.equal(rotated.configurationSha256, original.configurationSha256)
  assert.notEqual(rotated.credentialSha256, original.credentialSha256)
  invalidateMcpAuthorityProjection(sample.data)
  assert.throws(sample.read, /PostgreSQL MCP 投影缺失或无效/)
})

test('现场组合命令帮助可读，PG 投影含外部登录地址时在登录前退出', t => {
  const sample = fixture(t, true)
  const script = fileURLToPath(new URL('./compositions.mts', import.meta.url))
  const plugin = join(sample.program, 'packages/tooling/hep-deploy/platform-support', 'plugin')
  mkdirSync(plugin, { recursive: true })
  symlinkSync(fileURLToPath(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/node_modules', import.meta.url)),
    join(plugin, 'node_modules'), 'dir')
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', timeout: 15_000, env: { ...process.env, HARNESS_PROGRAM_ROOT: sample.program },
  })
  const help = run('--help')
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /tools\/test\/compositions\.mts/)
  sample.write([local])
  project(sample.data, [{ ...local, authType: 'login', loginUrl: 'https://outside.example.invalid/login' }])
  const service = join(sample.data, '.hep/state', 'platform-service')
  mkdirSync(service, { recursive: true })
  writeFileSync(join(service, 'state.json'), JSON.stringify({ url: 'http://127.0.0.1:18120/hep/' }))
  const output = join(sample.data, 'evidence')
  const rejected = run('--data-root', sample.data, '--output', output)
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(rejected.stderr, /组合验收需要本地 Mock 服务：mock/)
  assert.equal(existsSync(output), false)
})
