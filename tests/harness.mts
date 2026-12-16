import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { freezeInstanceBaseline, runHarnessCommand } from './harness-support.mts'
import { instanceContainerName } from '../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { setEnvironment } from '../harness-engineering-platform/packages/host/hep-context/contracts/environment.ts'
import { corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '../harness-engineering-platform/packages/tooling/hep-deploy/postgres-core.mts'
import { activateInstanceDatabase, importInstances, planInstanceImport } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/store/instances.mts'
import { readInstanceRegistration } from '../harness-engineering-platform/packages/host/hep-persistence-postgres/contracts/instance-registration.ts'
import { prepareResilienceProgram } from '../harness-engineering-platform/tests/support/resilience-program.mts'
import { inspectImage, inspectImageArchive } from '../harness-engineering-platform/packages/tooling/hep-deploy/image.mts'
import { sha256File } from '../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'
import { workspaceLocalPath } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'

const { values } = parseArgs({ options: {
  output: { type: 'string' }, mode: { type: 'string', default: 'all' },
  image: { type: 'string' },
  'runtime-archive': { type: 'string' }, 'build-evidence': { type: 'string' },
  'timeout-ms': { type: 'string', default: '300000' }, cleanup: { type: 'boolean' },
  plan: { type: 'boolean' }, help: { type: 'boolean' },
} })
if (values.help) {
  console.log('tools/with-env.sh node tests/harness.mts [--mode harness|resilience|image|all] [--image 标准镜像ID或tag] [--output PATH] [--timeout-ms 300000] [--plan]\n' +
    '创建私有数据根及独立业务Git，验证原生插件V1→待重载→V2→重启保持；恢复场景仅作用本次容器。无模型调用，不修改真实业务Harness。\n' +
    '--mode image --runtime-archive PATH --build-evidence PATH 在私有实例演练现有归档导入、按 Image ID 切换、回退并核对原生会话。\n' +
    '--cleanup --output PATH 从本驱动自己的证据恢复清理，保留夹具、HOME与原生会话。')
  process.exit(0)
}
const mode = values.mode!
assert.ok(['harness', 'resilience', 'image', 'all'].includes(mode), '--mode 必须是 harness、resilience、image 或 all')
assert.ok(values.cleanup || values.plan || mode !== 'image' || values['runtime-archive'] && values['build-evidence'],
  '--mode image 需要 --runtime-archive 与 --build-evidence')
assert.ok(mode === 'image' || !values['runtime-archive'] && !values['build-evidence'], '镜像归档与构建证据仅用于 --mode image')
const timeoutMs = Number(values['timeout-ms'])
assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000, '--timeout-ms 必须为至少 1000 的整数')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const program = resolve(process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform'))
const yaml = createRequire(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('js-yaml')
if (values.plan) {
  const baseline = ['独立业务Git与私有PostgreSQL登记', '真实原生插件V1与持久会话']
  const edit = ['平台编辑预览、应用和回读', 'pending_reload且旧行为保持', '真实重载V2', '重启保持V2、镜像ID、HOME和会话']
  const recovery = ['仅本次Docker端点不可达及恢复', '仅本次容器退出及恢复', '装载失败及修复后恢复']
  const image = ['核对离线归档与构建证明', '实际导入不改变既有实例登记', '按Image ID切换及回退，核对实际容器、HOME和原生会话']
  const scenario = [...baseline, ...{ harness: edit, resilience: recovery, image, all: [...edit, ...recovery] }[mode as 'harness' | 'resilience' | 'image' | 'all']]
  console.log(JSON.stringify({ mode, program, scenario, model: '不调用模型；原生HTTP插件响应证明实际代码效果',
    assistant_write: '未验证真实管理模型受控写入；编辑使用相同公开agents CLI', cleanup: '清理本次唯一命名的容器、实例登记和PostgreSQL，保留HOME与证据' }, null, 2))
  process.exit(0)
}
const runId = 'harness-uat-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8)
const directory = resolve(values.output || join(root, '.hep/evidence/harness', runId))
const write = (path: string, content: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, content, { mode: 0o600 })
}
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const safeText = (value: string) => value.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]+)\b/g, '[REDACTED]')
  .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
let report: any
if (values.cleanup) {
  assert.ok(values.output, '--cleanup 必须显式指定 --output')
  assert.equal(realpathSync(directory), directory, '清理证据目录必须是实体目录')
  report = json(join(directory, 'result.json'))
  assert.match(report.run_id, /^harness-uat-[a-z0-9]+-[a-f0-9]{8}$/)
  assert.equal(report.instance, report.run_id)
  assert.equal(report.data_root, join(directory, 'fixture/data'))
  assert.equal(report.business_root, join(directory, 'fixture/business-agents'))
  assert.equal(json(join(report.data_root, 'workspace.json')).id, report.workspace_id)
} else {
  assert.ok(!existsSync(directory), '验收目录已经存在；请选择新目录或显式执行 --cleanup')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  report = { at: new Date().toISOString(), run_id: runId, instance: runId, state: 'running', mode,
    data_root: join(directory, 'fixture/data'), business_root: join(directory, 'fixture/business-agents'),
    workspace_id: 'workspace-' + randomUUID(), agent_id: 'zz-test-' + randomUUID().replaceAll('-', '').slice(0, 16),
    scope: mode === 'image' ? '真实离线归档导入、实例镜像切换与回退、原生HTTP与会话回查' :
      '真实标准Runtime、公开CLI编辑/重载、原生HTTP插件执行及空Session；不证明模型输出或外部业务效果',
    assistant_write: '真实管理模型受控写入另行验收；本次不启动第二个平台', checks: [], commands: [], cleanup: null }
}
const data = report.data_root, business = report.business_root, name = report.instance
const agent = join(business, 'agents', report.agent_id), source = 'business:' + report.agent_id
const manifestPath = join(data, '.hep/state/instances', name, 'instance.json')
const privateProgram = join(directory, 'fixture/program')
const entry = join(privateProgram, 'packages/tooling/hep-deploy/platform-support/hep')
const privateHome = join(directory, 'fixture/host-home')
mkdirSync(privateHome, { recursive: true, mode: 0o700 })
// 统一环境负责真实工具定位；这里只隔离本次夹具的事实根与凭据，故障注入也仅覆盖该子进程。
const environment: NodeJS.ProcessEnv = { ...process.env }
for (const key of Object.keys(environment)) {
  if (/^(?:HARNESS_|DSH_|XDG_)/.test(key) || /(?:_API_KEY|_TOKEN)$/.test(key)) delete environment[key]
}
Object.assign(environment, { HOME: privateHome, HEP_ROOT: privateProgram, HEP_DATA_ROOT: data, HARNESS_PROGRAM_ROOT: privateProgram, HARNESS_ASSET_ROOT: data,
  HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_MANAGER_DSH_HOME: join(privateHome, 'manager'),
  HEP_PROGRAM_ROOT: privateProgram, HEP_ASSET_ROOT: data })
delete environment.HEP_DATABASE_URL_FILE
delete environment.HEP_TEST_INSTANCE_REGISTRY
const save = () => write(join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n')
const check = (label: string, valid: unknown, detail?: unknown) => {
  report.checks.push({ name: label, ok: Boolean(valid), ...(detail === undefined ? {} : { detail }) })
  save(); assert.ok(valid, label); console.log('通过：' + label)
}
let interrupted = false, cleaning = false
const abort = new AbortController()
const stop = () => { interrupted = true; abort.abort() }
process.once('SIGTERM', stop); process.once('SIGINT', stop)
async function command(executable: string, args: string[], options: { allowFailure?: boolean; cwd?: string; fault?: boolean } = {}) {
  if (interrupted && !cleaning) throw new Error('验收已中断，开始清理本次实例')
  const number = report.commands.length + 1, log = join(directory, 'commands', String(number).padStart(3, '0') + '.log')
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 })
  const descriptor = openSync(log, 'w', 0o600), started = Date.now()
  const childEnvironment = { ...environment }
  if (options.fault) {
    delete childEnvironment.DOCKER_CONTEXT
    delete childEnvironment.DOCKER_TLS_VERIFY
    delete childEnvironment.DOCKER_CERT_PATH
    childEnvironment.DOCKER_HOST = 'unix://' + join(directory, 'deliberately-missing-docker.sock')
  }
  const receipt: any = { executable, args, log: relative(directory, log), fault: options.fault ? '本次CLI Docker端点不可达，不停止宿主daemon' : null }
  report.commands.push(receipt); save()
  writeSync(descriptor, JSON.stringify({ executable, args }) + '\n')
  try {
    let stdout = '', stderr = ''
    const result = await runHarnessCommand(executable, args, {
      cwd: options.cwd || program, env: childEnvironment, timeoutMs, signal: cleaning ? undefined : abort.signal,
      onData: (kind, bytes) => {
        const text = safeText(bytes.toString())
        writeSync(descriptor, text)
        if (kind === 'stdout') stdout += text
        else stderr += text
      },
    })
    Object.assign(receipt, { code: result.code, signal: result.signal, timed_out: result.timedOut,
      aborted: result.aborted, elapsed_ms: Date.now() - started }); save()
    if (result.error) writeSync(descriptor, safeText(result.error.message) + '\n')
    if (result.error || result.timedOut || result.aborted || (result.code !== 0 && !options.allowFailure)) {
      throw new Error('命令未完成：' + log + '（' + (result.error?.message || (result.timedOut ? 'timeout' : result.aborted ? 'interrupted' : result.code)) + '）')
    }
    return { code: result.code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }
  } finally { closeSync(descriptor) }
}
const instance = (args: string[], options: { allowFailure?: boolean; fault?: boolean } = {}) =>
  command(entry, ['instance', '--repo', data, ...args], options)
const docker = (...args: string[]) => command('docker', args)
async function git(path: string, ...args: string[]) {
  return (await command('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', path, ...args])).stdout
}
async function agentCall(action: string, payload: any) {
  const file = join(directory, 'requests', String(report.commands.length) + '.json')
  write(file, JSON.stringify(payload))
  const response = JSON.parse((await command(entry, ['agent', action, '--asset-root', data, '--input', file, '--json'])).stdout)
  assert.equal(response.ok, true, '公开agents CLI成功：' + action)
  return response.value
}
const plugin = (version: string, broken = false) => 'export const name="hep-uat-version";\nexport const inject=["connection"];\n' +
  'export function apply(ctx){' + (broken ? 'throw new Error("intentional-private-fixture-load-failure");' :
    'ctx.connection.fetch.register({path:"/api/hep-uat/version",methods:["GET"],requestBody:"buffered",fetch:async()=>Response.json(' +
    JSON.stringify({ version, agent_id: report.agent_id }) + ')});') + '}\n'
async function configure() {
  write(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: report.workspace_id }))
  write(join(data, 'config/repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [{ id: 'business-agents', path: business }] }))
  write(join(data, 'config/sites.json'), JSON.stringify({ assistant: '/assistant/', platform: '/hep/' }))
  // 只采用标准Runtime自己声明的公开默认路由，不复制真实模型凭据，本例不发模型请求。
  const defaults = yaml.load(readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/runtime-model.patch.yml'), 'utf8'))
    .find((entry: any) => entry.id === 'agent-default-model')?.config
  assert.ok(defaults?.provider && defaults?.model, '标准Runtime必须声明默认路由')
  write(join(data, 'config/business-model-default.json'), JSON.stringify({ schema_version: '1.2', default: defaults }))
  write(join(business, 'manifest.yaml'), 'schema_version: 1\nagents:\n- {agent_id: ' + report.agent_id + ', path: agents/' + report.agent_id + ', status: active, evaluation_path: agents/' + report.agent_id + '/evaluation.md}\n')
  write(join(agent, 'harness.yaml'), yaml.dump({ schema_version: '1.0', agent: { id: report.agent_id, name: '私有重载验收', retention: 'ephemeral' },
    loadable_assets: { workspace: 'dsh/workspace', preset_root: 'dsh/presets', managed_root: 'dsh/managed',
      preset_id: report.agent_id, preset_file: report.agent_id + '/agent.cordis.yml', profile_patch: 'dsh/managed/main.patch.yml' },
    credential_environment_keys: [] }))
  write(join(agent, 'evaluation.md'), '# 私有验收\n\n#### U-RELOAD-001 版本\n**用户输入**\n> 读取版本。\n**预期**\n与当前生效版本一致。\n')
  write(join(agent, 'dsh/workspace/AGENTS.md'), '# 私有验收\n\n版本 V1；不访问任何外部系统。\n')
  copyFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/verification-home-controls/locked-bootstrap.env'), join(agent, 'dsh/workspace/.env'))
  write(join(agent, 'dsh/presets', report.agent_id, 'agent.cordis.yml'), yaml.dump([
    { id: 'persona', name: '/opt/dsh/packages/preset/persona/lib/index.js', config: { prefix: '你是私有验收助手；不调用外部系统。' } },
    { id: 'agent-instructions', name: '/opt/dsh/packages/context/agent-instructions/lib/index.js', config: { maxBytes: 65536 } },
  ]))
  write(join(agent, 'dsh/managed/main.patch.yml'), yaml.dump([
    { id: 'agent-preset-registry', config: { default: report.agent_id } },
    { insert: [
      { id: 'uat-preset', name: '@deepseek-ai/dsh-agent-preset', config: { id: report.agent_id, plugins: [
        { id: 'uat-harness', name: 'cordis:include', config: { path: '/opt/dsh-presets/' + report.agent_id + '/agent.cordis.yml' } },
      ] } },
      { id: 'uat-version', name: '/opt/dsh-managed/version.mjs' },
    ] },
  ]))
  write(join(agent, 'dsh/managed/version.mjs'), plugin('V1'))
  // 公开夹具可由镜像内固定UID读取；外层证据目录仍为0700，不包含真实凭据。
  const publicAsset = (path: string) => {
    chmodSync(path, 0o755)
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name)
      if (entry.isDirectory()) publicAsset(file)
      else if (entry.isFile()) chmodSync(file, 0o644)
    }
  }
  publicAsset(agent)
  for (const path of [business, data]) {
    write(join(path, '.gitignore'), '.hep/state/\n')
    await git(path, 'init', '-b', 'main'); await git(path, 'config', 'user.name', 'Harness acceptance')
    await git(path, 'config', 'user.email', 'fixture@example.invalid')
    await git(path, 'add', '.'); await git(path, 'commit', '-m', '建立私有原生Harness验收夹具')
  }
  report.business_commit = await git(business, 'rev-parse', 'HEAD')
  save()
}
const registration = () => report.database?.active ? readInstanceRegistration(privateProgram, data, name)
  : existsSync(manifestPath) ? json(manifestPath) : null
async function configureDatabase() {
  const context = corePostgresPaths(data)
  const image = corePostgresImage(context, process.env.HEP_TEST_POSTGRES_IMAGE)
  report.database = { image, active: false }; save()
  const initialized = await initializeCorePostgres(privateProgram, data, image)
  assert.equal(initialized.location, 'local', '只使用本次 PostgreSQL')
  assert.equal(initialized.status.state, 'ready')
  const { activateInstanceDatabase, importInstances, planInstanceImport } = await loadProgramInstanceBackend(privateProgram, 'registry', { requireDeclaredEntry: true })
  const { source_digest: digest } = planInstanceImport(data)
  await importInstances(data, context.appUrlFile, digest)
  await activateInstanceDatabase(data, context.appUrlFile, digest)
  setEnvironment({ root: privateProgram, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
  report.database.active = true
  check('本次私有实例使用已激活的 PostgreSQL 登记', await registration() === null, { workspace: context.workspaceId })
}
async function manifest() {
  const value = await registration()
  assert.ok(value, '本次实例登记不存在')
  assert.equal(value.name, name); assert.equal(value.asset_root, data); assert.equal(value.workspace_id, report.workspace_id)
  assert.equal(value.agent_id, report.agent_id)
  return value
}
async function status() {
  const rows = JSON.parse((await instance(['ps', '--all'])).stdout)
  return rows.instances.find((entry: any) => entry.name === name)
}
const launchArgs = () => ['up', '--source', source, '--mode', 'eval', '--name', name, '--unsafe-no-auth', '--skip-testing-notice',
  '--image-tag', report.selected_image.tag, '--image-id', report.selected_image.id,
  '--image-fingerprint', report.selected_image.fingerprint, '--image-platform', report.selected_image.platform]
let base: URL
async function launch(replace = false) {
  const response = JSON.parse((await instance([...launchArgs(), ...(replace ? ['--replace'] : [])])).stdout)
  const record = await manifest()
  freezeInstanceBaseline(report, record)
  const container = instanceContainerName(record, name)
  if (report.container_name !== undefined) assert.equal(container, report.container_name, '实例重启保留容器标识')
  report.container_name = container
  base = new URL(response.base_url || 'http://127.0.0.1:' + record.port + record.web_base_path)
  report.base = base.href
  save()
}
async function native(method: string, args: any) {
  const rpcId = randomUUID()
  const response = await fetch(new URL('api/' + method, base), { method: 'POST', headers: { origin: base.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]) })
  assert.equal(response.status, 200, '原生RPC HTTP：' + method)
  const value: any = await response.json()
  assert.equal(value.rpcId, rpcId)
  assert.equal(value.result?.ok, true, '原生RPC：' + method)
  return value.result.value
}
async function version(expected: string) {
  const response = await fetch(new URL('api/hep-uat/version', base), { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]) })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { version: expected, agent_id: report.agent_id })
  check('实际原生插件返回' + expected, true)
}
async function edit(version: string, broken = false) {
  const changes = [
    { path: 'dsh/workspace/AGENTS.md', content: '# 私有验收\n\n版本 ' + version + '；不访问任何外部系统。\n' },
    { path: 'dsh/managed/version.mjs', content: plugin(version, broken) },
  ]
  const edits = []
  for (const change of changes) {
    const previous = await agentCall('edit/read', { experiment_id: source, path: change.path })
    edits.push({ ...change, expected_sha256: previous.sha256 })
  }
  const payload = { experiment_id: source, edits }
  const before = changes.map(change => hash(readFileSync(join(agent, change.path))))
  await agentCall('edit/preview', payload)
  check('编辑预览不写入当前业务文件', before.every((digest, index) => digest === hash(readFileSync(join(agent, changes[index].path)))))
  await agentCall('edit/apply', payload)
  for (const change of changes) {
    const actual = await agentCall('edit/read', { experiment_id: source, path: change.path })
    assert.equal(actual.content, change.content); assert.equal(actual.sha256, hash(change.content))
  }
  check('公开编辑应用后回读与实际文件一致', true)
}
async function reload(allowFailure = false) {
  const preview = JSON.parse((await instance(['reload', name, '--dry-run'])).stdout)
  write(join(directory, 'reload-preview-' + report.commands.length + '.json'), JSON.stringify(preview, null, 2))
  const result = await instance(['reload', name, '--expected-asset-digest', preview.current_asset_digest,
    '--expected-generation-digest', preview.generation_digest], { allowFailure })
  if (!allowFailure) check('重载返回实际装载current回执', JSON.parse(result.stdout).asset_status?.status === 'current')
  return result
}
function retainedFiles() {
  const files: any[] = []
  const walk = (path: string) => {
    if (!existsSync(path)) return
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.isFile() && file.includes('/' + report.session_id + '/') && !/\.(lock|pid|tmp)$/.test(file)) {
        const bytes = readFileSync(file); files.push({ path: file, size: bytes.length, sha256: hash(bytes) })
      }
    }
  }
  walk(join(report.home, 'sessions'))
  return files
}
async function retained(stage: string, image = report.image_id) {
  const record = await manifest()
  assert.equal(record.home_directory, report.home); assert.equal(record.port, report.port); assert.equal(record.image_id, image)
  const sessions = await native('session/list', { _request: {} })
  assert.ok(sessions.items.some((entry: any) => entry.sessionId === report.session_id))
  for (const file of report.retained_files) {
    const bytes = readFileSync(file.path)
    assert.ok(bytes.length >= file.size); assert.equal(hash(bytes.subarray(0, file.size)), file.sha256)
  }
  check(stage + '保留HOME、端口、镜像及原生会话日志前缀', true)
}
async function verifyOfflineImageUpdate(arch: 'amd64' | 'arm64') {
  const archive = realpathSync(resolve(values['runtime-archive']!))
  const proof = realpathSync(resolve(values['build-evidence']!))
  const expected = inspectImageArchive(archive, '', arch)
  assert.equal(expected.os, 'linux'); assert.equal(expected.arch, arch)
  assert.notEqual(expected.id, report.image_id, '更新必须使用另一真实 Image ID')
  // Docker 守护进程由其他工作区共用；归档中的标签不得改指向。
  for (const tag of expected.repoTags ?? []) assert.equal(inspectImage(tag).id, expected.id, '归档标签不是当前同一镜像')
  const request = async (action: string, args: string[]) => {
    const result = await command(entry, ['deploy', `runtime-image-${action}`,
      '--program-root', privateProgram, '--data-root', data, ...args])
    assert.ok(result.stdout, `runtime-image-${action} 没有返回 JSON 回执`)
    return JSON.parse(result.stdout)
  }
  const before = await manifest()
  const compose = join(data, '.hep/state/instances', name, 'compose.yaml')
  const sourceDigest = hash(readFileSync(join(agent, 'dsh/managed/version.mjs')))
  async function inspectRunning(record: any) {
    const observed = JSON.parse((await docker('container', 'inspect', '--format',
      '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"workspace":{{json (index .Config.Labels "io.hep.workspace")}},' +
      '"mounts":[{{range .Mounts}}{{if or (eq .Destination "/var/lib/dsh") (eq .Destination "/opt/node_modules")}}{{json .}},{{end}}{{end}}null]}',
      instanceContainerName(record, name))).stdout)
    const home = observed.mounts.find((mount: any) => mount?.Destination === '/var/lib/dsh')
    const fallback = observed.mounts.find((mount: any) => mount?.Destination === '/opt/node_modules')
    assert.ok(home?.Type === 'bind' && home.Source === report.home && home.RW === true, '运行容器必须保留原可写HOME')
    assert.ok(fallback?.Type === 'volume' && fallback.Name && fallback.RW === false, '运行容器必须只读挂载可信依赖卷')
    return { id: observed.id, image: observed.image, running: observed.running, workspace: observed.workspace,
      home: { source: home.Source, type: home.Type }, fallback: { name: fallback.Name, type: fallback.Type } }
  }
  const original = await inspectRunning(before)
  assert.ok(original.running && original.image === before.image_id && original.workspace === report.workspace_id, '原运行容器须与本次实例登记一致')
  const imported = (await request('import', ['--archive', archive, '--evidence', proof, '--arch', arch])).imported
  report.offline_image = { archive_sha256: sha256File(archive), imported, original }; save()
  check('离线归档解析与实际导入的 Image ID、构建证明一致', imported.id === expected.id && imported.source?.kind === 'build-evidence'
    && imported.fingerprint === expected.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'])
  const afterImport = await manifest()
  assert.deepEqual(await inspectRunning(afterImport), original, '只导入镜像时，运行中的原容器与挂载必须保持')
  check('导入镜像没有改变既有实例登记和运行容器', afterImport.image_id === before.image_id)
  async function observe(stage: string, result: any, image: string) {
    const current = await manifest()
    const container = await inspectRunning(current)
    check(stage + '的实际容器、装载回执和本地镜像引用一致', result.image_verified === true && result.home?.verified === true
      && result.asset_status?.status === 'current' && container.running && container.image === image
      && container.workspace === report.workspace_id && /pull_policy:\s*never/.test(readFileSync(compose, 'utf8')),
    { image, container: container.id, loaded: result.asset_status?.status, home: container.home, fallback: container.fallback })
    const isRollback = image === before.image_id
    check(stage + '的可信依赖卷与实际镜像对应', isRollback === (container.fallback.name === original.fallback.name), container.fallback)
    assert.deepEqual(current.model_policy, before.model_policy)
    assert.equal(current.source_id, before.source_id)
    assert.equal(hash(readFileSync(join(agent, 'dsh/managed/version.mjs'))), sourceDigest)
    await version('V1'); await retained(stage, image)
  }
  const updated = (await request('update-instance', ['--instance', name, '--image-id', imported.id, '--fingerprint', imported.fingerprint, '--arch', arch])).result
  report.offline_image.updated = updated; await observe('按 Docker Image ID 更新后', updated, imported.id)
  const rollback = (await request('rollback', ['--instance', name])).result
  report.offline_image.rollback = rollback; await observe('镜像回退后', rollback, before.image_id)
}
async function cleanup() {
  cleaning = true
  report.cleanup = { state: 'running', name, data_root: data }; save()
  const value = await registration()
  if (value) {
    assert.equal(value.asset_root, data); assert.equal(value.workspace_id, report.workspace_id)
    report.container_name = instanceContainerName(value, name)
    await instance(['delete', name])
    check('产品删除仅清理本次实例登记并保留HOME', await registration() === null && existsSync(value.home_directory))
  }
  const remaining = await command('docker', ['ps', '-a', '--filter', `label=io.hep.workspace=${report.workspace_id}`,
    '--filter', `label=io.hep.instance=${name}`, '--format', '{{.ID}}'])
  assert.equal(remaining.stdout, '', '本次容器必须已移除')
  if (report.container_name === name || !report.container_name) {
    const legacy = await command('docker', ['ps', '-a', '--filter', 'name=^/' + name + '$', '--format', '{{.ID}}'])
    assert.equal(legacy.stdout, '', '本次旧登记容器必须已移除')
  }
  const ownedVolumes = async () => (await docker('volume', 'ls', '--filter', `label=io.hep.workspace=${report.workspace_id}`,
    '--filter', `label=io.hep.instance=${name}`, '--format', '{{.Name}}')).stdout.split('\n').filter(Boolean)
  const volumes = await ownedVolumes()
  for (const volume of volumes) {
    const labels = JSON.parse((await docker('volume', 'inspect', '--format', '{{json .Labels}}', volume)).stdout)
    assert.equal(labels['io.hep.workspace'], report.workspace_id)
    assert.equal(labels['io.hep.instance'], name)
    await docker('volume', 'rm', volume)
  }
  check('本次验收专属Docker卷已移除', (await ownedVolumes()).length === 0, { volumes })
  if (report.database && !report.database.cleaned) {
    const context = corePostgresPaths(data, report.workspace_id)
    purgeCorePostgres(context, report.database.image)
    assert.deepEqual(corePostgresResources(context), { containers: [], volumes: [] })
    rmSync(context.directory, { recursive: true, force: true })
    report.database = { ...report.database, active: false, cleaned: true }
  }
  report.cleanup = { state: 'complete', name, home_preserved: !report.home || existsSync(report.home) }; save()
}
try {
  if (values.cleanup) {
    if (report.state === 'running') {
      interrupted = true
      report.state = 'fail'
      report.failure ??= '验收中断，随后恢复清理'
    }
    await cleanup(); report.cleanup_recovered_at = new Date().toISOString()
  } else {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    const expected = JSON.parse((await command(process.env.HEP_NODE || process.execPath, [
      join(program, 'packages/runtime/hep-business-runtime/adapter/image-identity.mts'), '--image-identity-for', 'linux/' + arch])).stdout)
    const selected = JSON.parse((await docker('image', 'inspect', values.image || expected.tag)).stdout)[0]
    const fingerprint = selected.Config.Labels['org.harness-engineering-platform.dsh.image-build-fingerprint']
    if (values.image) {
      const { inspectRuntimeImage } = await import(pathToFileURL(join(deployToolRoot(program), 'runtime-image.mts')).href)
      assert.match(selected.Id, /^sha256:[a-f0-9]{64}$/)
      let { image } = inspectRuntimeImage(program, data, selected.Id, 'lab', arch)
      if (!image.standard && process.env.HARNESS_ASSET_ROOT) {
        const relativeProof = `runtime-images/proofs/${selected.Id.slice(7)}.json`
        const origin = workspaceLocalPath(process.env.HARNESS_ASSET_ROOT, relativeProof)
        if (existsSync(origin)) write(workspaceLocalPath(data, relativeProof), readFileSync(origin))
        else {
          const registry = workspaceLocalPath(process.env.HARNESS_ASSET_ROOT, 'runtime-images/registry.json')
          let prior
          try { if (existsSync(registry)) prior = json(registry).verifiedById?.[selected.Id] } catch { /* 损坏的历史登记不作为构建证明。 */ }
          if (prior?.id === selected.Id) write(workspaceLocalPath(data, relativeProof), JSON.stringify(prior) + '\n')
        }
        image = inspectRuntimeImage(program, data, selected.Id, 'lab', arch).image
      }
      assert.ok(image.standard && image.fingerprint === fingerprint, '显式选择的镜像须有对应的标准 Runtime 身份')
    } else assert.equal(fingerprint, expected.fingerprint, '默认镜像须匹配当前构建输入')
    assert.equal(selected.Architecture, arch); assert.equal(selected.Os, 'linux')
    report.selected_image = { tag: values.image || expected.tag, id: selected.Id, fingerprint, platform: 'linux/' + arch }
    save()
    prepareResilienceProgram(privateProgram, program)
    await configure()
    await configureDatabase()
    const existing = await command('docker', ['ps', '-a', '--filter', 'name=^/' + name + '$', '--format', '{{.ID}}'])
    assert.equal(existing.stdout, '', '本次唯一名称不能覆盖任何已有容器')
    report.stage = 'creating'; save(); await launch()
    check('实际加载V1并采用同一标准Runtime', (await status())?.asset_status?.status === 'current', { image_id: report.image_id })
    await version('V1')
    await docker('exec', report.container_name, 'node', '--test', '/opt/dsh-adapter/test_home_submounts.mjs')
    check('验证容器的HOME可写与控制资产只读挂载均生效', true)
    const workspace = await native('workspace/create', { request: { path: '/work/harness/workspace' } })
    const session = await native('session/create', { request: { workspaceId: workspace.workspace.workspaceId, agentPreset: report.agent_id } })
    report.session_id = session.sessionId
    await native('session/rename', { request: { sessionId: report.session_id, title: name + ' 原生持久验收' } })
    // 原生持久化异步写入；以实际日志出现作为观察条件，不把RPC回执当成落盘。
    const persistedBefore = Date.now() + 30_000
    do {
      report.retained_files = retainedFiles()
      if (report.retained_files.length) break
      await new Promise(done => setTimeout(done, 100))
    } while (Date.now() < persistedBefore && !interrupted)
    check('真实原生会话已持久化', report.retained_files.length > 0)
    if (mode === 'harness' || mode === 'all') {
      report.stage = 'editing'; save(); await edit('V2')
      check('未提交业务修改只提示并标记待重载', (await status())?.asset_status?.status === 'pending_reload')
      check('业务Git确有未提交资产', Boolean(await git(business, 'status', '--porcelain')))
      await version('V1')
      await reload(); await version('V2'); await retained('重载后')
      await launch(true); await version('V2'); await retained('重启后')
    }
    const stable = mode === 'resilience' ? 'V1' : 'V2'
    if (mode === 'image') {
      report.stage = 'offline-image-update'; save()
      await verifyOfflineImageUpdate(arch)
    }
    if (mode === 'resilience' || mode === 'all') {
      report.stage = 'docker-endpoint-fault'; save()
      const unavailable = await command('docker', ['version'], { fault: true, allowFailure: true })
      check('本次不可达Docker端点返回真实失败', unavailable.code !== 0)
      const unknown = JSON.parse((await instance(['ps', '--all'], { fault: true, allowFailure: true })).stdout)
      check('产品查询把端点故障标为未知', unknown.instances.some((entry: any) => entry.name === name && (entry.state === 'unknown' || entry.ps_query === 'unknown')))
      await version(stable); await retained('Docker端点恢复后')
      const record = await manifest(), containerName = instanceContainerName(record, name)
      const container = JSON.parse((await docker('container', 'inspect', containerName)).stdout)[0]
      assert.equal(container.Config.Labels['com.docker.compose.project'], record.project)
      assert.equal(container.Config.Labels['io.hep.workspace'], report.workspace_id)
      assert.equal(container.Config.Labels['io.hep.instance'], name)
      assert.ok(container.Mounts.some((mount: any) => mount.Destination === '/var/lib/dsh' && mount.Source === report.home))
      report.stage = 'own-container-exit'; save(); await docker('stop', container.Id)
      check('本次容器退出对产品可见', (await status())?.state !== 'running')
      await launch(true); await version(stable); await retained('容器退出恢复后')
      report.stage = 'own-load-failure'; save(); await edit(stable, true)
      const failed = await reload(true)
      check('私有插件装载故障未返回成功', failed.code !== 0)
      check('装载失败不伪称current', (await status())?.asset_status?.status !== 'current')
      await edit(stable); await launch(true); await version(stable); await retained('装载故障修复后')
    }
    report.state = 'pass'
  }
} catch (error) {
  report.state = 'fail'; report.failure = safeText((error as Error).stack || String(error))
} finally {
  if (!values.cleanup) {
    try { await cleanup() } catch (error) { report.state = 'fail'; report.cleanup_error = safeText((error as Error).message) }
  }
  report.finished_at = new Date().toISOString(); report.interrupted = interrupted || report.interrupted === true; save()
  process.off('SIGTERM', stop); process.off('SIGINT', stop)
  console.log(JSON.stringify({ state: report.state, evidence: directory, instance: name, checks: report.checks.length, cleanup: report.cleanup, failure: report.failure }))
  process.exitCode = report.state === 'pass' || values.cleanup && report.cleanup?.state === 'complete' ? 0 : 1
}
