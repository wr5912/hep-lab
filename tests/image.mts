import { readJourneyAccount } from './journey-account.mts'
import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { businessAgentsRoot } from '../harness-engineering-platform/packages/host/hep-context/contracts/workspace.ts'
import { instanceContainerName } from '../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { instanceStateRoot, workspaceLocalPath } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { createEphemeralAgent } from './ephemeral-agent.mts'
import { parseArgs } from 'node:util'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { managedRuntimeFileRoot } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/instance-assets.ts'
import { interruptImageSwitch, publicImageSwitchReceipt, selectedImageMatchesInspection } from './image-support.mts'

const { values } = parseArgs({ options: { 'data-root': { type: 'string' }, base: { type: 'string' }, output: { type: 'string' },
  'timeout-ms': { type: 'string', default: '300000' }, 'compare-image': { type: 'string' }, 'gui-archive': { type: 'string' }, help: { type: 'boolean' } } })
if (values.help) {
  console.log('node tests/image.mts [--timeout-ms 300000] [--output PATH] [--data-root PATH] [--base URL] [--compare-image 新标准镜像ID]\n--compare-image 验收真实不同构建指纹的标准版本与CJK渲染，保留正式镜像；默认模式使用技术fixture。\n从真实标准镜像派生本次技术 fixture，验证归档导入、无 tag 默认创建、在途会话、真实启动失败与切换进程中断恢复、多实例隔离、HOME/Session及跨工作区清理保护。在途检查使用现配模型的专用有界会话；不声称跨 DSH 版本业务等效。')
  process.exit(0)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const program = resolve(process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform'))
const data = resolve(values['data-root'] || process.env.HARNESS_ASSET_ROOT || join(root, repositoryPathsFor(root).data))
const runId = `runtime-uat-${Date.now().toString(36)}`, directory = resolve(values.output || join(root, '.hep/evidence/image', runId))
mkdirSync(directory, { recursive: true, mode: 0o700 })
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const write = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }) }
const report: any = { at: new Date().toISOString(), run_id: runId, state: 'running', checks: [], commands: [], fixtures: [],
  scope: '真实 Docker/平台专用实例；技术 fixture 验证 immutable ID、真实启动失败、切换进程中断及恢复合同，在途检查使用现配模型的专用有界会话；不证明 DSH 跨版本业务效果' }
const save = () => write(join(directory, 'result.json'), report)
const check = (name: string, valid: unknown, detail?: unknown) => { report.checks.push({ name, ok: Boolean(valid), detail }); save(); assert.ok(valid, name); console.log(`通过：${name}`) }
const timeoutMs = Number(values['timeout-ms']); assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000)
async function command(executable: string, args: string[], options: { cwd?: string; allowFailure?: boolean; input?: string; result?: any } = {}) {
  const started = Date.now()
  return await new Promise<string>((done, reject) => {
    const child = spawn(executable, args, { cwd: options.cwd || program, env: process.env,
      detached: process.platform !== 'win32', stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    if (options.input !== undefined) child.stdin?.end(options.input)
    let stdout = '', stderr = ''; child.stdout!.on('data', part => { stdout += part }); child.stderr!.on('data', part => { stderr += part })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reject(error) }
    }, timeoutMs)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', (code, signal) => {
      const result = { executable, args, code, signal, timed_out: timedOut, elapsed_ms: Date.now() - started, stderr: stderr.slice(-12000) }
      if (options.result) Object.assign(options.result, result)
      clearTimeout(timer); report.commands.push(result); save()
      if (timedOut || code !== 0 && !options.allowFailure) reject(new Error(`${executable} ${args[0]} exit ${code}${timedOut ? ' timed-out' : ''}: ${stderr.slice(-12000)}`))
      else done(stdout.trim())
    })
  })
}
const deploy = join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
const cliArgs = (action: string, args: string[] = [], target = data) => [`runtime-image-${action}`, '--data-root', target, ...args]
const cli = async (action: string, args: string[] = [], target = data): Promise<any> => JSON.parse(await command(deploy, cliArgs(action, args, target)))
const docker = (...args: string[]) => command('docker', args)
const inspect = async (id: string) => JSON.parse(await docker('image', 'inspect', id))[0]
const runtimeRegistry = (root: string) => workspaceLocalPath(root, 'artifacts', 'runtime-images', 'registry.json')
const registryFile = runtimeRegistry(data)
let original: any, cookie = '', created = false, defaultChanged = false, native: ((method: string, request?: any) => Promise<any>) | undefined
let source: ReturnType<typeof createEphemeralAgent> | undefined
const peers: Array<{ name: string; home?: string; created: boolean }> = []
const unverifiedFixtures: string[] = []
const fixtureAliases: string[] = []
const instances = instanceStateRoot(data)
const instanceDirectory = join(instances, runId), manifestPath = join(instanceDirectory, 'instance.json')
const serviceState = read(join(data, '.hep/state/platform-service/state.json'))
const base = new URL(values.base || serviceState.publicUrl || serviceState.url)
if (!base.pathname.endsWith('/')) base.pathname += '/'
async function rpc(url: URL, channel: string, endpoint: string, payload: unknown, authenticated = false): Promise<any> {
  const id = randomUUID(), readOnly = /(?:\/list|\/detail|\/url|\/operation)$/.test(endpoint)
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(new URL(`${channel}/${endpoint}`, url), { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', ...(authenticated ? { cookie } : {}) },
        body: JSON.stringify({ type: 'client-request', rpcId: id, method: endpoint, payload }), signal: AbortSignal.timeout(90_000) })
      assert.equal(response.status, 200, `${endpoint} HTTP ${response.status}`)
      const envelope: any = await response.json(); assert.equal(envelope.rpcId, id)
      if (!envelope.result?.ok) throw Object.assign(new Error(envelope.result?.error?.message || 'RPC 缺少结果'), { code: envelope.result?.error?.code })
      return envelope.result.value
    } catch (error) {
      if (!readOnly || attempt >= 3 || (error as any).code) throw error
      await new Promise(done => setTimeout(done, 1000 * (attempt + 1)))
    }
  }
}
const platform = (endpoint: string, payload: unknown = {}) => rpc(base, 'harness-platform', endpoint, payload, true)
async function operation(input: any, name = runId) {
  const target = { operation_id: randomUUID(), name, operation: input.operation }
  return await instanceOperation<any>((endpoint, payload) => platform(`instances/${endpoint}`, payload), target,
    { submit: { ...input, ...target }, intervalMs: 1000, timeoutMs })
}
const updateArgs = (image: any, name = runId) => ['--instance', name, '--image-id', image.id, '--fingerprint', image.fingerprint || original.fingerprint, '--arch', original.arch]
const update = (image: any, name = runId) => cli('update-instance', updateArgs(image, name))
const receipt = () => publicImageSwitchReceipt(read(join(instanceDirectory, 'runtime-image-switch.json')))
const nonce = () => read(join(managedRuntimeFileRoot(instanceDirectory, read(manifestPath).harness_schema_version), 'asset-load/expected.json')).nonce
const inspectInstance = (name: string, record: Record<string, unknown>) => docker('container', 'inspect', instanceContainerName(record, name)).then(value => JSON.parse(value)[0])
const running = () => inspectInstance(runId, read(manifestPath))
async function preserveSession(stage: string) {
  const sessions = await native!('session/list', {})
  check(`${stage}保留原生 Session`, sessions.items.some((item: any) => item.sessionId === report.session_id), { session_id: report.session_id })
  verifyRetainedFiles(stage)
}
function retainedFile(path: string, appendOnly = false) {
  const bytes = readFileSync(path)
  return { path, append_only: appendOnly, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}
function sessionFiles(directory: string): any[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    if (entry.isSymbolicLink()) return []
    if (entry.isDirectory()) return sessionFiles(path)
    return path.includes(`/${report.session_id}/`) && !/\.(lock|pid)$/.test(entry.name) ? [retainedFile(path, true)] : []
  })
}
function manifestRetention(manifest: any) {
  return Object.fromEntries(['home_directory', 'port', 'source_id', 'session_preset', 'model_policy', 'model_selection', 'mounts'].map(key => [key, manifest[key] ?? null]))
}
function verifyRetainedFiles(stage: string) {
  for (const file of report.retained_files) {
    const bytes = readFileSync(file.path)
    if (!file.append_only) assert.equal(bytes.length, file.size, `${stage}专用用户资产完整大小保持`)
    assert.equal(createHash('sha256').update(bytes.subarray(0, file.size)).digest('hex'), file.sha256, `${stage}真实会话历史/专用用户资产前缀保持：${file.path}`)
  }
  if (existsSync(manifestPath)) assert.deepEqual(manifestRetention(read(manifestPath)), report.retained_manifest, `${stage}保持端口、HOME、Harness与模型配置`)
  check(`${stage}保留用户资产及真实会话日志前缀`, true, { files: report.retained_files.length })
}
async function deleteOwnInstance() {
  if (!created) return
  if (!report.home && existsSync(manifestPath)) report.home = read(manifestPath).home_directory
  const result = await operation({ operation: 'delete' }); report.cleanup_instance = result
  assert.ok(result.ok, result.error?.message || '专用实例删除结果未知')
  created = false
  if (report.retained_files) verifyRetainedFiles('删除服务后')
  check('产品入口删除本次实例，保留持久 HOME', !existsSync(manifestPath) && (!report.home || existsSync(report.home)), { home: report.home })
}
async function createSelectedInstance(expectedId: string) {
  const request = { operation: 'create', source: source!.source, name: runId, business_control: true, access_mode: 'anonymous', identity_mode: 'development' }
  const preview = await platform('instances/preview', request); report.preview = preview
  created = true
  const result = await operation({ ...request, port: preview.port ?? preview.plan?.port, model_selection: preview.model_selection,
    expected_source_id: preview.source_id ?? preview.plan?.source_id, expected_model_policy_hash: preview.model_policy_hash, expected_source_digest: preview.plan?.business_control?.source_digest })
  report.created = result; check('产品创建采用已选镜像的实际ID', result.ok && read(manifestPath).image_id === expectedId, result)
  report.home = read(manifestPath).home_directory
  check('实际Compose禁止拉取镜像', /pull_policy:\s*never/.test(readFileSync(join(instanceDirectory, 'compose.yaml'), 'utf8')))
  const restored = await cli('select', ['--image', original.id]); check('创建后恢复原默认镜像', restored.selected?.id === original.id); defaultChanged = false
  const entry = await platform('instances/url', { name: runId }), gateway = new URL(entry.url)
  native = (method, request = {}) => rpc(gateway, 'api', method, { args: { [method === 'session/list' ? '_request' : 'request']: request } })
  const session = await native('session/create'); report.session_id = session.sessionId
  await native('session/rename', { sessionId: report.session_id, title: `${runId} Runtime恢复空会话` })
  const marker = join(report.home, `${runId}.json`); write(marker, { run_id: runId, purpose: '本次专用用户资产，镜像切换须原样保留' })
  report.retained_files = [retainedFile(marker), ...sessionFiles(join(report.home, 'sessions'))]
  check('真实持久会话日志与专用用户资产纳入验收', report.retained_files.length >= 2, report.retained_files)
  report.retained_manifest = manifestRetention(read(manifestPath)); save()
}

async function createPeerInstance(expectedId: string) {
  const peer = { name: `${runId}-peer`, home: undefined as string | undefined, created: true }
  peers.push(peer); report.peers = peers; save()
  const request = { operation: 'create', source: source!.source, name: peer.name, business_control: true, access_mode: 'anonymous', identity_mode: 'development' }
  const preview = await platform('instances/preview', request)
  const result = await operation({ ...request, port: preview.port ?? preview.plan?.port, model_selection: preview.model_selection,
    expected_source_id: preview.source_id ?? preview.plan?.source_id, expected_model_policy_hash: preview.model_policy_hash,
    expected_source_digest: preview.plan?.business_control?.source_digest }, peer.name)
  const manifest = read(join(instances, peer.name, 'instance.json'))
  peer.home = manifest.home_directory
  check('多实例验收的第二专用实例实际采用原默认镜像', result.ok && manifest.image_id === expectedId, { name: peer.name, image_id: manifest.image_id })
  return peer
}

async function verifyBusySession(target: any) {
  const accepted = await native!('session/prompt', { sessionId: report.session_id, requestId: randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: '这是当前专用实例的在途任务验收。不要使用工具，请用约1500字连续说明如何区分计划、真实执行证据和未知结果。不要把本次验收说成外部设备或业务效果已经通过。' }] })
  check('本次专用原生会话接受有界模型任务', accepted.accepted === true)
  try {
    const deadline = Date.now() + Math.min(timeoutMs, 30_000)
    let busy: any
    while (Date.now() < deadline) {
      const listing = await native!('session/list', {})
      busy = listing.items.find((item: any) => item.sessionId === report.session_id && item.running === true)
      if (busy) break
      await new Promise(done => setTimeout(done, 20))
    }
    check('原生session/list实际确认本次会话在运行', busy, { session_id: report.session_id, running: busy?.running })
    const before = await running(), failed: any = {}
    await command(deploy, cliArgs('update-instance', updateArgs(target)), { allowFailure: true, result: failed })
    report.busy_switch = failed
    check('真实在途任务阻止镜像切换且原容器保持', failed.code !== 0 && /在途会话/.test(failed.stderr)
      && (await running()).Id === before.Id && read(manifestPath).image_id === before.Image, failed)
  } finally {
    // 在途检查完成后只取消自己的专用任务，不继续消耗无关模型输出。
    report.busy_task_cancel = await native!('session/cancel', { sessionId: report.session_id })
    let settled = false
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      const waiting = await native!('session/wait', { sessionId: report.session_id, timeoutMs: Math.min(30_000, Math.max(1, until - Date.now())),
        afterSeq: -1, maxMessages: 100 })
      if (waiting.reason === 'idle') { settled = true; report.busy_task_settled = waiting.reason; break }
      if (waiting.reason === 'input-required') throw new Error('专用在途任务转为等待输入，未自动结束')
    }
    check('在途验收任务实际结束后才继续切换', settled)
  }
  await preserveSession('在途任务后')
}

async function verifyInterruptedSwitch(target: any) {
  const path = join(instanceDirectory, 'runtime-image-switch.json')
  const interrupted = await interruptImageSwitch({ executable: deploy,
    args: cliArgs('update-instance', updateArgs(target)), cwd: program, env: process.env,
    receiptFile: path, imageId: target.id, timeoutMs: Math.min(timeoutMs, 30_000) })
  report.interrupted_process = interrupted; save()
  check('真实切换写出本次switching回执后命令组被中断', interrupted.pid && interrupted.observed
    && interrupted.signal === 'SIGKILL' && interrupted.interrupted_at && !interrupted.timed_out, interrupted)
  check('中断后原产品回执保留真实previous与目标', receipt().started_at === interrupted.observed.started_at
    && receipt().previous.image_id === interrupted.observed.previous.image_id && receipt().image.image_id === target.id)
  const interruptedNonce = nonce(), rollback = await cli('rollback', ['--instance', runId])
  report.interrupted_rollback = rollback
  check('真实进程中断回退终结原回执并恢复镜像与HOME', rollback.result?.status === 'rolled_back' && rollback.result?.image_verified
    && receipt().status === 'rolled_back' && (await running()).Image === interrupted.observed.previous.image_id
    && nonce() !== interruptedNonce && rollback.result.home?.verified, rollback)
  await preserveSession('真实进程中断恢复后')
}

async function verifyMixedInstanceFailure(success: any, failure: any) {
  const peer = await createPeerInstance(original.id)
  const peerManifestPath = join(instances, peer.name, 'instance.json')
  const peerManifest = read(peerManifestPath), before = await inspectInstance(peer.name, peerManifest)
  const marker = join(peer.home!, `${runId}-peer.json`)
  write(marker, { run_id: runId, purpose: '启动失败自动恢复仍须保留的专用用户资产' })
  const retained = retainedFile(marker), failed: any = {}
  const [switched] = await Promise.all([update(success), command(deploy,
    cliArgs('update-instance', updateArgs(failure, peer.name)), { allowFailure: true, result: failed })])
  const afterManifest = read(peerManifestPath), peerAfter = await inspectInstance(peer.name, afterManifest)
  const saved = publicImageSwitchReceipt(read(join(instances, peer.name, 'runtime-image-switch.json')))
  report.mixed_instances = { success: { name: runId, result: switched }, failure: { name: peer.name, command: failed, receipt: saved } }; save()
  check('多实例混合更新一项成功且实际目标ID一致', switched.result?.image_verified && (await running()).Image === success.id)
  check('第二实例实际启动失败并自动恢复旧镜像', failed.code !== 0 && saved.status === 'rolled_back'
    && saved.rollback?.verified === true && saved.image.image_id === failure.id && saved.previous.image_id === before.Image
    && peerAfter.Image === before.Image && peerAfter.State.Running === true, { command: failed, receipt: saved, image_id: peerAfter.Image })
  check('失败实例恢复保留其端口HOME来源及用户资产', JSON.stringify(manifestRetention(peerManifest)) === JSON.stringify(manifestRetention(afterManifest))
    && retainedFile(marker).sha256 === retained.sha256 && afterManifest.image_id === before.Image)
  await preserveSession('多实例混合更新后')
}

async function verifyInvalidImageInputs() {
  const before = readFileSync(registryFile)
  write(metadataRegistry, { schemaVersion: 1, environment: 'lab', previousByInstance: {}, selected: original })
  const privateBefore = readFileSync(metadataRegistry)
  const corrupt = join(directory, 'truncated-runtime.tar'), failure: any = {}
  writeFileSync(corrupt, Buffer.from('private truncated Docker archive\n'))
  await command(deploy, cliArgs('import', ['--archive', corrupt], metadataData), { allowFailure: true, result: failure })
  report.corrupt_archive = failure
  check('损坏Docker归档明确失败且不改变现场与私有默认登记', failure.code !== 0 && readFileSync(registryFile).equals(before)
    && readFileSync(metadataRegistry).equals(privateBefore), failure)
  rmSync(corrupt)
  const rootfs = join(directory, 'nonstandard-rootfs'), archive = join(directory, 'nonstandard-rootfs.tar')
  mkdirSync(rootfs); writeFileSync(join(rootfs, `${runId}.txt`), '仅本次镜像元数据负向验收，不执行此rootfs\n')
  await command('tar', ['-cf', archive, '-C', rootfs, '.'])
  const pseudoTag = `hep_standard_image:uat-${runId}`
  const pseudo = await docker('import', '--platform', `linux/${original.arch}`, archive, pseudoTag)
  unverifiedFixtures.push(pseudo); report.unverified_fixtures = unverifiedFixtures; save()
  const listed = await cli('list', [], metadataData), row = listed.items.find((item: any) => item.id === pseudo), actual = await inspect(pseudo)
  const selected: any = {}
  const selectedResult = JSON.parse(await command(deploy, cliArgs('select', ['--image', pseudoTag], metadataData), { result: selected }))
  check('缺指纹镜像提示差异但可在私有工作区选择，现场默认保持', row && row.standard === false && row.warnings.length > 0
    && selectedResult.warnings?.length > 0 && selectedImageMatchesInspection(selectedResult, actual)
    && read(metadataRegistry).selected?.id === pseudo && readFileSync(registryFile).equals(before), { row, selected, result: selectedResult })
  const wrongArch = original.arch === 'amd64' ? 'arm64' : 'amd64'
  const opposite = await docker('import', '--platform', `linux/${wrongArch}`, '--change',
    `LABEL org.harness-engineering-platform.dsh.image-build-fingerprint=${original.fingerprint}`, archive)
  unverifiedFixtures.push(opposite); save()
  const info = await inspect(opposite), selection: any = {}
  const selectionResult = JSON.parse(await command(deploy, cliArgs('select', ['--image', opposite, '--arch', original.arch], metadataData), { result: selection }))
  check('相反架构镜像仅提醒并在私有工作区记录实际ID与架构，现场默认保持', info.Architecture === wrongArch
    && selectionResult.warnings?.some((text: string) => /架构/.test(text)) && selectedImageMatchesInspection(selectionResult, info)
    && read(metadataRegistry).selected?.id === opposite && readFileSync(registryFile).equals(before), { actual_arch: info.Architecture, selection, result: selectionResult })
  for (const id of [pseudo, opposite]) check('元数据样本未创建或执行容器：' + id.slice(7, 19),
    !(await docker('ps', '--all', '--filter', `ancestor=${id}`, '--format', '{{.ID}}')).trim())
  rmSync(archive)
}

async function verifyMovedAlias(before: any, after: any) {
  const alias = `hep-runtime-uat:${runId}`, unreachable = `hep-runtime-unreachable.invalid/uat:${runId}`
  await docker('image', 'tag', before.id, alias)
  fixtureAliases.push(alias)
  const initial = await cli('inspect', ['--image', alias]), container = await running()
  await docker('image', 'tag', after.id, alias)
  const moved = await cli('inspect', ['--image', alias])
  check('同一技术tag移动后按实际ID区分且既有实例保持', initial.image.id === before.id && moved.image.id === after.id
    && (await running()).Id === container.Id && (await running()).Image === before.id)
  await docker('image', 'tag', after.id, unreachable)
  fixtureAliases.push(unreachable)
  const result = await cli('update-instance', [...updateArgs(after), '--image-tag', unreachable])
  check('不可达Registry显示别名仍按本地不可变ID切换', result.result?.image_verified
    && (await running()).Image === after.id && read(manifestPath).image_tag === unreachable, { image_id: after.id, display_tag: unreachable })
  await preserveSession('不可达Registry别名切换后')
  await update(before)
}

async function verifyTechnicalFixtures() {
  const evidenceFiles = readdirSync(join(data, '.hep/state/image-build')).filter(name => name.endsWith('.json')).map(name => join(data, '.hep/state/image-build', name))
  const sourceEvidence = evidenceFiles.map(path => ({ path, value: read(path) })).find(item => item.value.local_image_id === original.id && item.value.build_status === 'pass')
  assert.ok(sourceEvidence, '没有绑定实际默认 Image ID 的成功构建证据，停止而不虚构来源')
  report.base_build_evidence = sourceEvidence.path
  await docker('image', 'tag', original.id, fixtureBase); fixtureBaseCreated = true
  check('技术fixture本地构建别名绑定原始ID', (await inspect(fixtureBase)).Id === original.id)
  await verifyInvalidImageInputs()
  for (const label of ['b', 'c', 'startup-failure']) {
    const context = join(directory, `fixture-${label}`); mkdirSync(context, { recursive: true })
    const startupFailure = label === 'startup-failure'
    const fault = 'process.stderr.write("hep-private-runtime-startup-failure\\n");process.exit(73);\n'
    const dockerfile = `FROM ${fixtureBase}\nLABEL hep.runtime.technical-fixture="${runId}-${label}"\n` + (startupFailure
      ? 'USER root\nCOPY startup-failure.js /opt/dsh/apps/cli/lib/bin.js\nUSER node\n' : '')
    writeFileSync(join(context, 'Dockerfile'), dockerfile)
    if (startupFailure) writeFileSync(join(context, 'startup-failure.js'), fault)
    const id = (await docker('build', '--pull=false', '--network', 'none', '--quiet', context)).split('\n').at(-1)!
    const info = await inspect(id); check(`技术fixture ${label}是独立无tag镜像`, id !== original.id && !info.RepoTags?.length, { id })
    const proof = { ...sourceEvidence.value, local_image_id: id, build_network_mode: 'none', recorded_at: new Date().toISOString(),
      image_input_digests: { ...sourceEvidence.value.image_input_digests, fixture_Dockerfile: `sha256:${createHash('sha256').update(dockerfile).digest('hex')}`,
        ...(startupFailure ? { fixture_startup_failure: `sha256:${createHash('sha256').update(fault).digest('hex')}` } : {}) },
      scope: startupFailure ? '真实标准镜像的本次受控CLI启动失败技术fixture；不证明DSH跨版本业务等效'
        : '仅在真实标准镜像上添加唯一LABEL的技术fixture；不证明DSH跨版本业务等效' }
    const evidence = join(context, 'build-evidence.json'); write(evidence, proof)
    report.fixtures.push({ label, id, evidence, scope: proof.scope }); save()
  }
  const [b, c, failure] = report.fixtures
  const archive = join(directory, 'runtime-fixture.tar'); await docker('save', '--output', archive, b.id)
  report.archive_bytes = statSync(archive).size
  const imported = await cli('import', ['--archive', archive, '--evidence', b.evidence]); report.imported = imported
  check('真实归档导入绑定实际ID与技术来源', imported.imported.id === b.id && imported.imported.source.scope.includes('技术fixture'))
  rmSync(archive); report.archive_removed = true
  const verified = await cli('validate', ['--image', c.id, '--evidence', c.evidence]); check('另一个技术版本可独立验证', verified.image.standard)
  const bad = await cli('validate', ['--image', failure.id, '--evidence', failure.evidence])
  check('受控启动失败镜像具有独立技术来源证明', bad.image.standard && bad.image.source.scope.includes('启动失败'))
  const registryBeforeProofs = readFileSync(registryFile, 'utf8')
  report.concurrent_proofs = await Promise.all([b, c].map(image => cli('validate', ['--image', image.id, '--evidence', image.evidence])))
  check('真实并发来源验证保留逐Image proof且不改共享registry', [b, c].every(image => read(workspaceLocalPath(data, 'artifacts', 'runtime-images', 'proofs', `${image.id.slice(7)}.json`)).id === image.id)
    && readFileSync(registryFile, 'utf8') === registryBeforeProofs)
  defaultChanged = true
  const selection = await cli('select', ['--image', b.id, '--evidence', b.evidence])
  check('无tag技术镜像按实际ID成为默认引用', selectedImageMatchesInspection(selection, await inspect(b.id))
    && (!selection.selected.tag || selection.selected.tag === b.id))
  await createSelectedInstance(b.id)
  await verifyBusySession(c)
  await verifyMovedAlias(b, c)
  const initialNonce = nonce(), toA = await update(original); report.to_original = toA
  check('实际切换验证加载及HOME', toA.result?.image_verified && toA.result.home?.verified && nonce() !== initialNonce, toA.result)
  await preserveSession('切换后')
  const concurrent = await Promise.all([update(b), update(c)]); report.concurrent = concurrent
  const lastReceipt = receipt(), lastManifest = read(manifestPath), savedPrevious = read(registryFile).previousByInstance[runId]
  check('并发操作锁内回执与registry前态一致', concurrent.every(value => value.result?.image_verified)
    && savedPrevious.id === lastReceipt.previous.image_id && lastManifest.image_id === lastReceipt.image.image_id
    && lastReceipt.previous.image_id !== original.id, { savedPrevious, receipt: lastReceipt })
  await update(original); await update(b)
  await verifyInterruptedSwitch(c)
  const restoredContainer = (await running()).Id
  const repeated = await cli('rollback', ['--instance', runId]); report.repeated_rollback = repeated
  check('恢复后重复回退幂等', repeated.result?.status === 'unchanged' && (await running()).Id === restoredContainer)
  const afterRecovery = await update(c); check('已终结pending不阻止后续合法切换', afterRecovery.result?.image_verified && (await running()).Image === c.id)
  await preserveSession('后续切换后')
  await verifyMixedInstanceFailure(b, failure)
  await deleteOwnInstance()
  const otherInstance = join(other, '.hep/state/instances/technical-reference')
  for (const mode of ['default', 'registered', 'pending', 'rollback']) {
    rmSync(join(other, '.hep/state/instances'), { recursive: true, force: true })
    const state: any = { schemaVersion: 1, environment: 'lab', previousByInstance: {} }
    if (mode === 'default') state.selected = { id: b.id }
    else {
      write(join(otherInstance, 'instance.json'), { name: 'technical-reference', asset_root: other, source_id: source!.source, image_id: mode === 'registered' ? b.id : original.id })
      if (mode === 'rollback') state.previousByInstance['technical-reference'] = { id: b.id }
      if (mode === 'pending') write(join(otherInstance, 'runtime-image-switch.json'), { status: 'switching', previous: { image_id: original.id }, image: { image_id: b.id } })
    }
    write(otherRegistry, state); const synchronized = await cli('sync', [], other)
    const pruned = await cli('prune', ['--image-ids-json', JSON.stringify([b.id])])
    check(`其他dataRoot无容器${mode}引用阻止误清理`, !synchronized.warnings?.length && pruned.protected_image_ids.includes(b.id) && !pruned.deleted.length && (await inspect(b.id)).Id === b.id, { synchronized, pruned })
  }
}

async function runtimeImageBrowser(config) {
  const packageName = 'playwright', assertPackage = 'node:assert/strict'
  const { chromium } = await import(packageName), { default: assert } = await import(assertPackage), fs = await import('node:fs')
  const report = JSON.parse(JSON.stringify({ state: 'running', checks: [], requests: [], errors: [], imported: null, scope: '真实平台Runtime页面与本次专用实例；仅prune预览，绝不执行全盘清理' }))
  const base = config.base.endsWith('/') ? config.base : config.base + '/', origin = new URL(base).origin
  const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }), page = await context.newPage()
  page.setDefaultTimeout(90_000)
  const save = () => fs.writeFileSync('/evidence/runtime-gui.json', JSON.stringify(report, null, 2) + '\n')
  const check = (...args) => { const [name, ok, detail] = args; report.checks.push({ name, ok: Boolean(ok), detail }); save(); assert.ok(ok, name) }
  const rpc = async (endpoint, payload = {}) => {
    const response = await context.request.post(base + 'harness-platform/instances/' + endpoint, { headers: { origin }, data: { type: 'client-request', rpcId: crypto.randomUUID(), method: 'instances/' + endpoint, payload } })
    const result = (await response.json()).result; assert.ok(result?.ok, result?.error?.message || endpoint); return result.value
  }
  const ui = async (control, endpoint) => {
    const pending = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/instances/runtime-images/' + endpoint) && response.request().method() === 'POST', { timeout: 240_000 })
    await control.click(); const response = await pending, envelope = await response.json()
    assert.ok(envelope.result?.ok, envelope.result?.error?.message || `Runtime ${endpoint}失败`)
    return envelope.result.value
  }
  await context.route('**/harness-platform/instances/runtime-images/**', async route => {
    const request = route.request(), endpoint = new URL(request.url()).pathname.split('/').at(-1) || '', payload = request.postDataJSON()?.payload || {}
    report.requests.push({ endpoint, payload })
    const outside = ['update-instance', 'rollback'].includes(endpoint) && payload.instance !== config.instance
    const forbidden = endpoint === 'prune' && payload.dry_run !== true || endpoint === 'select' && ![config.original.id, config.target.id].includes(payload.image)
    if (outside || forbidden) { report.errors.push('阻止超出本次验收目标的写请求'); save(); await route.abort('failed'); return }
    await route.continue()
  })
  page.on('pageerror', error => report.errors.push(error.message))
  try {
    const auth = await context.request.post(base + 'login', { form: config.account, headers: { origin }, maxRedirects: 0 })
    check('GUI原生平台认证', auth.status() === 303)
    await page.goto(base + '#/instances', { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: '实例管理', exact: true }).waitFor()
    await page.getByRole('button', { name: '标准 Runtime 镜像', exact: true }).click()
    const picker = page.locator('#runtime-image-picker'), row = id => picker.locator('tbody tr').filter({ has: page.locator(`code[title="${id}"]`) })
    await row(config.target.id).waitFor(); await row(config.original.id).waitFor()
    check('GUI列表展示真实新旧标准Image ID', await row(config.target.id).count() === 1 && await row(config.original.id).count() === 1)
    await picker.locator('summary').filter({ hasText: '镜像详情、校验与清理' }).click()
    await picker.getByLabel('查询镜像使用情况', { exact: true }).selectOption(config.target.id)
    const inspected = await ui(picker.getByRole('button', { name: '读取镜像详情', exact: true }), 'inspect')
    await picker.getByLabel('镜像详情结果', { exact: true }).waitFor()
    check('GUI详情读取实际指纹/大小/来源', inspected.image.id === config.target.id && inspected.image.fingerprint === config.target.fingerprint && inspected.image.size > 0 && inspected.image.source)
    const validated = await ui(picker.getByRole('button', { name: '校验所选镜像', exact: true }), 'validate')
    check('GUI校验所选标准镜像', validated.image.standard && validated.image.id === config.target.id)
    await picker.getByLabel('查询镜像使用情况', { exact: true }).selectOption(config.original.id)
    const usage = await ui(picker.getByRole('button', { name: '查询使用情况', exact: true }), 'usage')
    await picker.getByLabel('镜像使用情况结果', { exact: true }).waitFor()
    check('GUI使用情况包含本次真实实例', usage.image_id === config.original.id && usage.instances.some(item => item.name === config.instance))
    const prune = await ui(picker.getByRole('button', { name: '预览可清理镜像', exact: true }), 'prune')
    check('GUI清理只预览并保留新旧引用', prune.dry_run === true && prune.protected_image_ids.includes(config.original.id) && prune.protected_image_ids.includes(config.target.id))
    if (config.archive) {
      await picker.locator('summary').filter({ hasText: '导入服务器上的镜像归档' }).click()
      await picker.getByLabel('服务器镜像归档绝对路径', { exact: true }).fill(config.archive)
      const imported = await ui(picker.getByRole('button', { name: '导入镜像归档', exact: true }), 'import')
      await row(config.target.id).waitFor(); report.imported = imported.imported
      check('GUI导入服务器真实归档并刷新列表', imported.imported.id === config.target.id)
    } else report.import_boundary = '未提供匹配新标准Image ID的服务器归档，本轮未实操GUI导入；CLI真实归档导入另有专项证据'
    const selected = await ui(row(config.target.id).getByRole('button', { name: '设为默认', exact: true }), 'select')
    check('GUI显式选择新标准默认且不改既有实例', selected.selected?.id === config.target.id && (await rpc('detail', { name: config.instance })).instance.image_id === config.original.id)
    const restored = await ui(row(config.original.id).getByRole('button', { name: '设为默认', exact: true }), 'select')
    check('GUI恢复原标准默认', restored.selected?.id === config.original.id)
    await page.screenshot({ path: '/evidence/runtime-gui-list.png' })
    await picker.getByRole('button', { name: '关闭标准 Runtime 镜像选择', exact: true }).click()
    await page.getByLabel('搜索实例', { exact: true }).fill(config.instance)
    await page.locator('.instance-table tbody tr').filter({ hasText: config.instance }).getByRole('button', { name: '切换镜像', exact: true }).click()
    const detail = page.locator('.harness-instance-detail')
    await detail.getByLabel('选择实例目标 Runtime 镜像', { exact: true }).waitFor()
    check('GUI实例操作明确绑定专用实例', (await detail.innerText()).includes(config.instance))
    await detail.getByLabel('选择实例目标 Runtime 镜像', { exact: true }).selectOption(config.target.id)
    const switched = await ui(detail.getByRole('button', { name: '切换实例镜像', exact: true }), 'update-instance')
    check('GUI指定实例真正切换到新标准镜像', switched.result?.image_verified && switched.result?.image?.image_id === config.target.id && (await rpc('detail', { name: config.instance })).instance.image_id === config.target.id)
    const rollback = await ui(detail.getByRole('button', { name: '回退当前镜像', exact: true }), 'rollback')
    check('GUI指定实例回退真实旧标准镜像', rollback.result?.image_verified && (await rpc('detail', { name: config.instance })).instance.image_id === config.original.id)
    await page.screenshot({ path: '/evidence/runtime-gui-instance.png' })
    check('GUI未执行实际prune且无脚本错误', !report.requests.some(item => item.endpoint === 'prune' && item.payload.dry_run !== true) && report.errors.length === 0, report.errors)
    report.state = 'pass'
  } catch (error) {
    report.state = 'fail'; report.failure = String(error?.stack || error)
    await page.screenshot({ path: '/evidence/runtime-gui-failure.png' }).catch(() => {})
    throw error
  } finally { save(); await browser.close() }
}
async function verifyRuntimeGui(target: any) {
  const driver = join(directory, 'runtime-image-browser.mjs')
  writeFileSync(driver, `const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk); await (${runtimeImageBrowser.toString()})(JSON.parse(Buffer.concat(chunks).toString()));\n`, { mode: 0o600 })
  await command(process.execPath, ['--check', driver])
  let archive = values['gui-archive']
  if (!archive) {
    const candidate = join(program, '.hep/state/deploy-assets', original.arch, 'images/dsh-runtime.tar')
    if (existsSync(candidate)) {
      const imageModule = await import('../harness-engineering-platform/packages/tooling/hep-deploy/image.mts')
      try { if (imageModule.inspectImageArchive(candidate, target.tag || target.id).id === target.id) archive = candidate } catch { /* 仅导入身份匹配的既有归档。 */ }
    }
  }
  defaultChanged = true
  try {
    await command('docker', ['run', '--rm', '-i', '--network', 'host', '--shm-size', '256m', '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, '--env', 'HOME=/tmp/chromium-home',
      '--mount', `type=bind,src=${driver},dst=/opt/dsh/apps/web/hep-runtime-image.mjs,readonly`, '--mount', `type=bind,src=${directory},dst=/evidence`,
      '--entrypoint', 'node', target.id, '/opt/dsh/apps/web/hep-runtime-image.mjs'], { input: JSON.stringify({ base: base.href, account: readJourneyAccount(data), instance: runId, original, target, archive }) })
    report.gui = read(join(directory, 'runtime-gui.json'))
    check('真实GUI Runtime管理与指定实例切换回退通过', report.gui.state === 'pass', { checks: report.gui.checks.length })
    check('GUI结束保持原默认', read(registryFile).selected?.id === original.id); defaultChanged = false
    await preserveSession('GUI切换回退后')
  } finally { if (existsSync(join(directory, 'runtime-gui.json'))) report.gui = read(join(directory, 'runtime-gui.json')); save() }
}

async function verifyStandardVersion(targetName: string) {
  const checked = await cli('validate', ['--image', targetName]), target = checked.image
  check('比较目标是真实不同构建指纹的已验证标准版本', target.standard && target.id !== original.id && target.fingerprint !== original.fingerprint && !String(target.source?.scope ?? '').includes('fixture'), target)
  report.scope = '真实不同构建指纹的标准Runtime版本；镜像内CJK字体/中文截图、专用实例切换/回退与持久数据；无模型，不删除正式版本，不等同全部跨版本业务效果'
  report.standard_versions = { original, target }
  const family = await docker('run', '--rm', '--network', 'none', '--entrypoint', 'fc-match', target.id, '-f', '%{family}\n', 'sans-serif:lang=zh-cn')
  check('新标准镜像自身提供Noto CJK字体', /Noto.*CJK/.test(family), { family, image_id: target.id })
  const screenshot = join(directory, 'standard-runtime-chinese.png')
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body style="font-family:system-ui,sans-serif;padding:48px;background:#f6f8fb;color:#182236"><h1>标准 Runtime 中文显示验证</h1><p style="font-size:28px">工程平台 · 智能助手 · 实例镜像 · 巡检报告</p><p style="font-size:22px">中文、简体、字体、会话、持久化：均应清晰显示。</p></body></html>'
  await docker('run', '--rm', '--network', 'none', '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, '--env', 'HOME=/tmp/chromium-home',
    '--mount', `type=bind,source=${directory},target=/evidence`, '--entrypoint', '/usr/bin/chromium', target.id,
    '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--lang=zh-CN', '--window-size=1200,720', '--screenshot=/evidence/standard-runtime-chinese.png', `data:text/html,${encodeURIComponent(html)}`)
  check('新镜像Chromium实际生成中文页面截图', readFileSync(screenshot).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
  report.font = { image_id: target.id, family, screenshot, host_fonts_mounted: false, visual_review: 'pending-image-inspection' }
  defaultChanged = true
  const selected = await cli('select', ['--image', target.id]); check('显式选择新标准版本', selected.selected?.id === target.id)
  await createSelectedInstance(target.id)
  const before = nonce(), old = await update(original); report.switch_to_old = old
  check('新标准到旧标准切换实际ID与新加载回执通过', old.result?.image_verified && (await running()).Image === original.id && nonce() !== before, old.result)
  await preserveSession('新到旧标准切换后')
  const newer = await update(target); report.switch_to_new = newer
  check('旧标准到新标准切换实际ID与HOME通过', newer.result?.image_verified && newer.result.home?.verified && (await running()).Image === target.id, newer.result)
  await preserveSession('旧到新标准切换后')
  const rollback = await cli('rollback', ['--instance', runId]); report.standard_rollback = rollback
  check('显式回退恢复真实旧标准版本', rollback.result?.image_verified && (await running()).Image === original.id, rollback.result)
  await preserveSession('标准版本回退后')
  const id = (await running()).Id, unchanged = await update(original)
  check('同一标准目标重复选择不重建容器', unchanged.result?.status === 'unchanged' && (await running()).Id === id)
  await verifyRuntimeGui(target)
  await deleteOwnInstance()
}

const fixtureBase = `hep-runtime-cache:fixture-base-${runId}`
let fixtureBaseCreated = false
const other = join(directory, 'other-data-root'), otherRegistry = runtimeRegistry(other)
const metadataData = join(directory, 'metadata-data-root'), metadataRegistry = runtimeRegistry(metadataData)
try {
  const auth = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual', headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(readJourneyAccount(data)), signal: AbortSignal.timeout(30_000) })
  check('原生平台认证', auth.status === 303); cookie = auth.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  report.protected_containers = {}
  for (const name of ['security-operations-expert-22', 'test01-1']) {
    const manifestFile = join(instances, name, 'instance.json')
    const container = instanceContainerName(existsSync(manifestFile) ? read(manifestFile) : {}, name)
    const raw = await command('docker', ['container', 'inspect', container], { allowFailure: true })
    if (raw) { const item = JSON.parse(raw)[0]; report.protected_containers[name] = { container, id: item.Id, image: item.Image, status: item.State.Status } }
  }
  original = read(registryFile).selected; report.original_default = original
  check('已有默认镜像具有不可变身份', /^sha256:[a-f0-9]{64}$/.test(original?.id ?? ''))
  const baseImage = await inspect(original.id)
  check('默认镜像实际架构及指纹一致', baseImage.Architecture === original.arch && baseImage.Config.Labels['org.harness-engineering-platform.dsh.image-build-fingerprint'] === original.fingerprint)
  source = createEphemeralAgent(businessAgentsRoot(data), { pin: true })
  report.fixture_source = source.source
  if (values['compare-image']) await verifyStandardVersion(values['compare-image'])
  else await verifyTechnicalFixtures()
  report.state = 'pass'
} catch (error) { report.state = 'fail'; report.failure = { message: (error as Error).message, stack: (error as Error).stack }; console.error((error as Error).message) }
finally {
  const cleanupErrors: Array<{ stage: string; message: string }> = []
  const cleanup = async (stage: string, task: () => Promise<void>) => {
    try { await task() } catch (error) { cleanupErrors.push({ stage, message: (error as Error).message }) }
  }
  await cleanup('default', async () => {
    if (defaultChanged && original) { const result = await cli('select', ['--image', original.id]); assert.equal(result.selected?.id, original.id); defaultChanged = false; report.cleanup_default = result }
  })
  await cleanup('instance', async () => { if (created) await deleteOwnInstance() })
  for (const peer of peers.filter(item => item.created)) {
    await cleanup(peer.name, async () => {
      const result = await operation({ operation: 'delete' }, peer.name)
      assert.ok(result.ok, result.error?.message || `第二专用实例 ${peer.name} 删除结果未知`)
      peer.created = false
      check('产品入口仅删除本次第二实例并保留HOME', !existsSync(join(instances, peer.name, 'instance.json'))
        && (!peer.home || existsSync(peer.home)), { name: peer.name, home: peer.home })
    })
  }
  await cleanup('ephemeral-source', async () => {
    if (source && !created && !peers.some(peer => peer.created)) source.cleanup()
  })
  await cleanup('metadata-workspace-references', async () => {
    if (existsSync(metadataRegistry)) {
      write(metadataRegistry, { schemaVersion: 1, environment: 'lab', previousByInstance: {} })
      report.cleanup_metadata_references = await cli('sync', [], metadataData)
    }
  })
  for (const id of unverifiedFixtures) await cleanup(id, async () => {
    const result: any = {}
    await command('docker', ['image', 'rm', id], { allowFailure: true, result })
    if (result.code !== 0 && !/No such image|does not exist/.test(result.stderr)) throw new Error(result.stderr || `删除本次元数据样本失败：${id}`)
  })
  await cleanup('workspace-references', async () => {
    if (existsSync(other)) {
      rmSync(join(other, '.hep/state/instances'), { recursive: true, force: true }); write(otherRegistry, { schemaVersion: 1, environment: 'lab', previousByInstance: {} })
      report.cleanup_references = await cli('sync', [], other)
    }
  })
  await cleanup('fixture-images', async () => {
    if (report.fixtures.length) {
      // 即使导入阶段中断，也通过已有来源验证/清理入口回收本次已创建的技术镜像。
      for (const fixture of report.fixtures) await cli('validate', ['--image', fixture.id, '--evidence', fixture.evidence])
      const cleaned = await cli('prune', ['--image-ids-json', JSON.stringify(report.fixtures.map((item: any) => item.id))]); report.cleanup_images = cleaned
      check('仅清理本次技术fixtures，默认镜像与用户实例不受影响', cleaned.failed.length === 0 && report.fixtures.every((item: any) => cleaned.deleted.includes(item.id)), cleaned)
      report.cleanup_aliases = fixtureAliases
    }
  })
  await cleanup('base-alias', async () => { if (fixtureBaseCreated) { await docker('image', 'rm', fixtureBase); fixtureBaseCreated = false } })
  await cleanup('original-default', async () => { if (original) check('最终默认镜像保持原值', read(registryFile).selected?.id === original.id) })
  for (const [name, before] of Object.entries(report.protected_containers ?? {}) as [string, any][]) {
    await cleanup(name, async () => {
      const after = JSON.parse(await docker('container', 'inspect', before.container))[0]
      check(`用户实例 ${name} 容器与状态保持原值`, before.id === after.Id && before.image === after.Image && before.status === after.State.Status)
    })
  }
  if (cleanupErrors.length) { report.state = 'fail'; report.cleanup_error = cleanupErrors }
  rmSync(join(directory, 'runtime-fixture.tar'), { force: true }); report.finished_at = new Date().toISOString(); save()
  console.log(JSON.stringify({ state: report.state, evidence: directory, instance: runId, session_id: report.session_id, failure: report.failure, cleanup_error: report.cleanup_error }))
  process.exitCode = report.state === 'pass' ? 0 : 1
}
