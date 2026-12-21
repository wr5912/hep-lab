import { readJourneyAccount } from './journey-account.mts'
import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { businessAgentsRoot, workspaceIdentity } from '../harness-engineering-platform/packages/host/hep-context/contracts/workspace.ts'
import { instanceContainerName } from '../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { instanceStateRoot, workspaceLocalPath } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { createEphemeralAgent } from './ephemeral-agent.mts'
import { runHarnessCommand } from './harness-support.mts'

const { values } = parseArgs({ options: { output: { type: 'string' }, 'data-root': { type: 'string' }, 'timeout-ms': { type: 'string', default: '300000' }, help: { type: 'boolean' } } })
if (values.help) { console.log('tools/with-env.sh node tests/instance-ports.mts [--output PATH] [--data-root PATH]\n真实平台专用bridge实例停止后，私有数据根CLI自动选另一端口，再恢复原实例。只删本次两实例，保留HOME/空Session；不调用模型或更改默认镜像。'); process.exit(0) }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), program = resolve(process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform'))
const data = resolve(values['data-root'] || process.env.HARNESS_ASSET_ROOT || join(root, repositoryPathsFor(root).data))
const registryFile = workspaceLocalPath(data, 'artifacts', 'runtime-images', 'registry.json')
const runId = 'ports-uat-' + Date.now().toString(36), a = runId, b = runId
const directory = resolve(values.output || join(root, '.hep/evidence/instance-ports', runId)), privateData = join(directory, 'data'), business = join(directory, 'business-agents')
assert.ok(!existsSync(directory), '验收目录已经存在，请选择新目录以保留原始证据')
const agentId = 'zz-test-' + randomUUID().replaceAll('-', '').slice(0, 16), agent = join(business, 'agents', agentId), timeoutMs = Number(values['timeout-ms'])
assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000)
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const write = (path: string, value: string | unknown) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }) }
const report: any = { at: new Date().toISOString(), run_id: runId, state: 'running', checks: [], commands: [], instances: { a, b }, scope: '平台真实bridge实例与私有工作区原生CLI，停止端口保留/自动分配/原端口恢复；不调用模型，不证明业务效果' }
const save = () => write(join(directory, 'result.json'), report)
const check = (name: string, value: unknown, detail?: unknown) => { report.checks.push({ name, ok: Boolean(value), detail }); save(); assert.ok(value, name); console.log('通过：' + name) }
const redact = (text: string) => text.replace(/(token=)[^\s&"']+/gi, '$1[redacted]').replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
async function command(executable: string, args: string[], env = process.env) {
  let stdout = '', stderr = ''
  const result = await runHarnessCommand(executable, args, { cwd: program, env, timeoutMs, onData: (kind, bytes) => { if (kind === 'stdout') stdout += bytes; else stderr += bytes } })
  report.commands.push({ executable, args, code: result.code, stderr: redact(stderr).slice(-4000) }); save()
  assert.ok(!result.error && !result.timedOut && result.code === 0, `${executable} ${args[0]}: ${redact(stderr).slice(-2000)}`)
  return stdout.trim()
}
const state = read(join(data, '.hep/state/platform-service/state.json')), base = new URL(state.publicUrl || state.url)
if (!base.pathname.endsWith('/')) base.pathname += '/'
let cookie = '', createdA = false, createdB = false
let source: ReturnType<typeof createEphemeralAgent> | undefined
async function rpc(url: URL, channel: string, endpoint: string, payload: unknown, authenticated = false): Promise<any> {
  const rpcId = randomUUID(), response = await fetch(new URL(channel + '/' + endpoint, url), { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', ...(authenticated ? { cookie } : {}) },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }), signal: AbortSignal.timeout(90_000) })
  assert.equal(response.status, 200); const envelope: any = await response.json(); assert.equal(envelope.rpcId, rpcId)
  assert.ok(envelope.result?.ok, envelope.result?.error?.message || endpoint); return envelope.result.value
}
const platform = (endpoint: string, payload: unknown = {}) => rpc(base, 'harness-platform', 'instances/' + endpoint, payload, true)
async function operation(input: any) {
  const target = { operation_id: randomUUID(), name: a, operation: input.operation }
  report.operation_ids ??= []; report.operation_ids.push(target); save()
  return instanceOperation<any>((endpoint, payload) => platform(endpoint, payload), target, { submit: { ...input, ...target }, timeoutMs, intervalMs: 1000 })
}
const pathA = join(instanceStateRoot(data), a, 'instance.json'), pathB = join(privateData, '.hep/state/instances', b, 'instance.json')
const privateEnvironment: NodeJS.ProcessEnv = { ...process.env }
for (const key of Object.keys(privateEnvironment)) if (/^(?:HARNESS_|DSH_|XDG_)/.test(key) || /(?:_API_KEY|_TOKEN)$/.test(key)) delete privateEnvironment[key]
Object.assign(privateEnvironment, { HOME: join(directory, 'host-home'), HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: privateData,
  HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_MANAGER_DSH_HOME: join(directory, 'host-home/manager'), HEP_PROGRAM_ROOT: program, HEP_ASSET_ROOT: privateData })
const instance = (target: string, args: string[], env = process.env) => command(join(program, 'packages/tooling/hep-deploy/platform-support/hep'), ['instance', '--repo', target, ...args], env)
async function configurePrivate() {
  mkdirSync(privateEnvironment.HOME!, { recursive: true, mode: 0o700 })
  const yaml = createRequire(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('js-yaml')
  const defaults = yaml.load(readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/runtime-model.patch.yml'), 'utf8')).find((row: any) => row.id === 'agent-default-model').config
  write(join(privateData, 'workspace.json'), { schemaVersion: 1, id: 'workspace-' + randomUUID() })
  write(join(privateData, 'config/repositories.json'), { schemaVersion: 1, repositories: [{ id: 'business-agents', path: business }] })
  write(join(privateData, 'config/sites.json'), { assistant: '/assistant/', platform: '/hep/' })
  write(join(privateData, 'config/business-model-default.json'), { schema_version: '1.2', default: defaults })
  write(join(business, 'manifest.yaml'), yaml.dump({ schema_version: 1, agents: [{ agent_id: agentId, path: 'agents/' + agentId, status: 'active', evaluation_path: 'agents/' + agentId + '/evaluation.md' }] }))
  write(join(agent, 'harness.yaml'), yaml.dump({ schema_version: '1.0', agent: { id: agentId, name: '跨工作区端口验收', retention: 'ephemeral' }, loadable_assets: { workspace: 'dsh/workspace', preset_root: 'dsh/presets', managed_root: 'dsh/managed', preset_id: agentId, preset_file: agentId + '/agent.cordis.yml', profile_patch: 'dsh/managed/main.patch.yml' }, credential_environment_keys: [] }))
  write(join(agent, 'evaluation.md'), '# 私有端口验收\n')
  write(join(agent, 'dsh/workspace/AGENTS.md'), '# 私有端口验收\n不调用模型或外部系统。\n')
  copyFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/verification-home-controls/locked-bootstrap.env'), join(agent, 'dsh/workspace/.env'))
  write(join(agent, 'dsh/presets', agentId, 'agent.cordis.yml'), yaml.dump([{ id: 'persona', name: '/opt/dsh/packages/preset/persona/lib/index.js', config: { prefix: '私有端口验收。' } }]))
  write(join(agent, 'dsh/managed/main.patch.yml'), yaml.dump([{ id: 'agent-preset-registry', config: { default: agentId } }, { insert: [{ id: 'ports-preset', name: '@deepseek-ai/dsh-agent-preset', config: { id: agentId, plugins: [{ id: 'identity', name: 'cordis:include', config: { path: '/opt/dsh-presets/' + agentId + '/agent.cordis.yml' } }] } }] }]))
  function readable(path: string) { chmodSync(path, 0o755); for (const item of readdirSync(path, { withFileTypes: true })) { const file = join(path, item.name); if (item.isDirectory()) readable(file); else chmodSync(file, 0o644) } }
  readable(agent)
  for (const target of [privateData, business]) {
    write(join(target, '.gitignore'), '.hep/state/\n')
    for (const args of [['init', '-b', 'main'], ['add', '.'], ['-c', 'user.name=Port acceptance', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', '建立私有端口验收夹具']])
      await command('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', target, ...args], privateEnvironment)
  }
}
try {
  save(); report.original_default = read(registryFile).selected.id
  const account = readJourneyAccount(data), login = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual', headers: { origin: base.origin }, body: new URLSearchParams(account) })
  assert.equal(login.status, 303)
  cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; '); assert.ok(cookie)
  source = createEphemeralAgent(businessAgentsRoot(data), { pin: true })
  report.fixture_source = source.source
  const request = { operation: 'create', source: source.source, name: a, business_control: true, access_mode: 'anonymous', identity_mode: 'development' }
  const preview = await platform('preview', request); createdA = true
  const created = await operation({ ...request, port: preview.port ?? preview.plan?.port, model_selection: preview.model_selection, expected_source_id: preview.source_id ?? preview.plan?.source_id, expected_model_policy_hash: preview.model_policy_hash, expected_source_digest: preview.plan?.business_control?.source_digest })
  assert.ok(created.ok, created.error?.message); const before = read(pathA); report.a = { port: before.port, home: before.home_directory, image_id: before.image_id }
  const access = await platform('url', { name: a }), gateway = new URL(access.url)
  const session = await rpc(gateway, 'api', 'session/create', { args: { request: {} } }); report.session_id = session.sessionId
  await rpc(gateway, 'api', 'session/rename', { args: { request: { sessionId: session.sessionId, title: a + ' 保留空Session' } } })
  const stopped = JSON.parse(await instance(data, ['stop', a])); report.stop = stopped
  const stoppedDocker = JSON.parse(await command('docker', ['container', 'inspect', instanceContainerName(before, a)]))[0]
  check('普通stop保留原生停止容器及其TCP端口', stopped.stopped && !stopped.containers_removed && !stoppedDocker.State.Running && Object.values(stoppedDocker.HostConfig.PortBindings).flat().some((binding: any) => binding.HostPort === String(before.port)))
  await configurePrivate(); createdB = true
  const launched = JSON.parse(await instance(privateData, ['up', '--source', 'business:' + agentId, '--mode', 'eval', '--name', b, '--image-id', before.image_id, '--image-tag', before.image_tag, '--image-fingerprint', before.image_build_fingerprint, '--image-platform', before.image_platform], privateEnvironment))
  const recordB = read(pathB)
  report.b = { port: recordB.port, home: recordB.home_directory, response: launched }
  check('其它私有dataRoot自动分配跳过停止实例的保留端口', report.b.port !== before.port, { stopped_a: before.port, running_b: report.b.port })
  const restartPreview = await platform('preview', { operation: 'start', name: a })
  const restarted = await operation({ operation: 'start', model_selection: restartPreview.model_selection, expected_source_id: restartPreview.source_id ?? restartPreview.plan?.source_id,
    expected_model_policy_hash: restartPreview.model_policy_hash, expected_source_digest: restartPreview.plan?.business_control?.source_digest })
  assert.ok(restarted.ok, restarted.error?.message)
  const after = read(pathA), nameA = instanceContainerName(after, a), nameB = instanceContainerName(recordB, b)
  assert.notEqual(nameA, nameB, '不同工作区的同名实例必须获得不同容器标识')
  const runningDocker = JSON.parse(await command('docker', ['container', 'inspect', nameA, nameB]))
  check('两个工作区的同名实例由准确标签区分', runningDocker.length === 2 && runningDocker.every((item: any, i: number) =>
    item.Config.Labels['io.hep.workspace'] === workspaceIdentity(i === 0 ? data : privateData).id
      && item.Config.Labels['io.hep.instance'] === runId))
  check('原实例在另一工作区运行时仍按原端口恢复', after.port === before.port && runningDocker.every((item: any) => item.State.Running))
  const sessions = await rpc(gateway, 'api', 'session/list', { args: { _request: {} } })
  check('恢复保持HOME、镜像和原生空Session', after.home_directory === before.home_directory && after.image_id === before.image_id && sessions.items.some((item: any) => item.sessionId === session.sessionId))
  check('当前数据根新实例默认镜像保持', read(registryFile).selected.id === report.original_default)
  report.state = 'pass'
} catch (error) { report.state = 'fail'; report.failure = redact((error as Error).stack || String(error)) }
finally {
  try {
    if (createdB && existsSync(pathB)) { await instance(privateData, ['delete', b], privateEnvironment); check('仅删除本次私有B容器登记并保留HOME', !existsSync(pathB) && (!report.b?.home || existsSync(report.b.home))) }
    if (createdA && existsSync(pathA)) { const deleted = await operation({ operation: 'delete' }); assert.ok(deleted.ok); check('仅删除本次A容器网络登记并保留HOME', !existsSync(pathA) && (!report.a?.home || existsSync(report.a.home))) }
    if (!existsSync(pathA)) source?.cleanup()
  } catch (error) { report.state = 'fail'; report.cleanup_error = redact((error as Error).stack || String(error)) }
  report.finished_at = new Date().toISOString(); save(); console.log(JSON.stringify({ state: report.state, evidence: directory, checks: report.checks.length, session_id: report.session_id, failure: report.failure, cleanup_error: report.cleanup_error })); process.exitCode = report.state === 'pass' ? 0 : 1
}
