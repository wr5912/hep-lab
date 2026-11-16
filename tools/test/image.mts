import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { instanceOperation } from '../../harness-engineering-platform/platform/plugin/src/instances/operation-client.ts'

const { values } = parseArgs({ options: { 'data-root': { type: 'string' }, base: { type: 'string' }, output: { type: 'string' },
  'timeout-ms': { type: 'string', default: '300000' }, 'compare-image': { type: 'string' }, 'gui-archive': { type: 'string' }, help: { type: 'boolean' } } })
if (values.help) {
  console.log('node tools/test/image.mts [--timeout-ms 300000] [--output PATH] [--data-root PATH] [--base URL] [--compare-image 新标准镜像ID]\n--compare-image 验收真实不同构建指纹的标准版本与CJK渲染，保留正式镜像；默认模式使用技术fixture。\n真实标准镜像派生两个无网络 LABEL 技术 fixture，验证归档导入、无 tag 默认创建、并发切换、中断恢复、HOME/Session 与跨工作区清理保护。保留现有默认镜像；只删除本次专用实例/fixture，不调用模型，不声称跨 DSH 版本业务等效。')
  process.exit(0)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const program = resolve(process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform'))
const data = resolve(values['data-root'] || process.env.HARNESS_ASSET_ROOT || join(root, 'manager-workspace/harness-engineering-platform-data'))
const runId = `runtime-uat-${Date.now().toString(36)}`, directory = resolve(values.output || join(root, '.hep-lab/evidence/image', runId))
mkdirSync(directory, { recursive: true, mode: 0o700 })
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const write = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }) }
const report: any = { at: new Date().toISOString(), run_id: runId, state: 'running', checks: [], commands: [], fixtures: [],
  scope: '真实 Docker/平台专用实例与原生空会话；LABEL 技术 fixture 仅验证 immutable ID、恢复和引用合同，不证明 DSH 跨版本业务效果；不调用模型' }
const save = () => write(join(directory, 'result.json'), report)
const check = (name: string, valid: unknown, detail?: unknown) => { report.checks.push({ name, ok: Boolean(valid), detail }); save(); assert.ok(valid, name); console.log(`通过：${name}`) }
const timeoutMs = Number(values['timeout-ms']); assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000)
async function command(executable: string, args: string[], options: { cwd?: string; allowFailure?: boolean; input?: string } = {}) {
  const started = Date.now()
  return await new Promise<string>((done, reject) => {
    const child = spawn(executable, args, { cwd: options.cwd || program, env: { ...process.env, HEP_NODE: process.execPath }, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    if (options.input !== undefined) child.stdin?.end(options.input)
    let stdout = '', stderr = ''; child.stdout!.on('data', part => { stdout += part }); child.stderr!.on('data', part => { stderr += part })
    const timer = setTimeout(() => { child.kill('SIGTERM') }, timeoutMs)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => {
      clearTimeout(timer); report.commands.push({ executable, args, code, elapsed_ms: Date.now() - started, stderr: stderr.slice(-12000) }); save()
      if (code !== 0 && !options.allowFailure) reject(new Error(`${executable} ${args[0]} exit ${code}: ${stderr.slice(-12000)}`))
      else done(stdout.trim())
    })
  })
}
const cli = async (action: string, args: string[] = [], target = data): Promise<any> => JSON.parse(await command(process.execPath,
  [join(program, 'platform/deploy/cli.mts'), `runtime-image-${action}`, '--data-root', target, ...args]))
const docker = (...args: string[]) => command('docker', args)
const inspect = async (id: string) => JSON.parse(await docker('image', 'inspect', id))[0]
const registryFile = join(data, '.local/runtime-images/registry.json')
let original: any, cookie = '', created = false, defaultChanged = false, native: ((method: string, request?: any) => Promise<any>) | undefined
const instanceDirectory = join(data, '.local/instances', runId), manifestPath = join(instanceDirectory, 'instance.json')
const serviceState = read(join(data, '.local/platform-service/state.json'))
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
async function operation(input: any) {
  const target = { operation_id: randomUUID(), name: runId, operation: input.operation }
  return await instanceOperation<any>((endpoint, payload) => platform(`instances/${endpoint}`, payload), target,
    { submit: { ...input, ...target }, intervalMs: 1000, timeoutMs })
}
const update = (image: any) => cli('update-instance', ['--instance', runId, '--image-id', image.id, '--fingerprint', image.fingerprint || original.fingerprint, '--arch', original.arch])
const receipt = () => read(join(instanceDirectory, 'runtime-image-switch.json'))
const nonce = () => read(join(instanceDirectory, 'asset-load/expected.json')).nonce
const running = async () => JSON.parse(await docker('inspect', runId))[0]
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
  const request = { operation: 'create', source: 'business:test01', name: runId, business_control: true, access_mode: 'anonymous', identity_mode: 'development' }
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

async function verifyTechnicalFixtures() {
  const evidenceFiles = readdirSync(join(data, '.local/image-build')).filter(name => name.endsWith('.json')).map(name => join(data, '.local/image-build', name))
  const sourceEvidence = evidenceFiles.map(path => ({ path, value: read(path) })).find(item => item.value.local_image_id === original.id && item.value.build_status === 'pass')
  assert.ok(sourceEvidence, '没有绑定实际默认 Image ID 的成功构建证据，停止而不虚构来源')
  report.base_build_evidence = sourceEvidence.path
  await docker('image', 'tag', original.id, fixtureBase); fixtureBaseCreated = true
  check('技术fixture本地构建别名绑定原始ID', (await inspect(fixtureBase)).Id === original.id)
  for (const label of ['b', 'c']) {
    const context = join(directory, `fixture-${label}`); mkdirSync(context, { recursive: true })
    const dockerfile = `FROM ${fixtureBase}\nLABEL hep.runtime.technical-fixture="${runId}-${label}"\n`
    writeFileSync(join(context, 'Dockerfile'), dockerfile)
    const id = (await docker('build', '--pull=false', '--network', 'none', '--quiet', context)).split('\n').at(-1)!
    const info = await inspect(id); check(`技术fixture ${label}是独立无tag镜像`, id !== original.id && !info.RepoTags?.length, { id })
    const proof = { ...sourceEvidence.value, local_image_id: id, build_network_mode: 'none', recorded_at: new Date().toISOString(),
      image_input_digests: { ...sourceEvidence.value.image_input_digests, fixture_Dockerfile: `sha256:${createHash('sha256').update(dockerfile).digest('hex')}` },
      scope: '仅在真实标准镜像上添加唯一LABEL的技术fixture；不证明DSH跨版本业务等效' }
    const evidence = join(context, 'build-evidence.json'); write(evidence, proof)
    report.fixtures.push({ label, id, evidence, scope: proof.scope }); save()
  }
  const [b, c] = report.fixtures
  const archive = join(directory, 'runtime-fixture.tar'); await docker('save', '--output', archive, b.id)
  report.archive_bytes = statSync(archive).size
  const imported = await cli('import', ['--archive', archive, '--evidence', b.evidence]); report.imported = imported
  check('真实归档导入绑定实际ID与技术来源', imported.imported.id === b.id && imported.imported.source.scope.includes('技术fixture'))
  rmSync(archive); report.archive_removed = true
  const verified = await cli('validate', ['--image', c.id, '--evidence', c.evidence]); check('另一个技术版本可独立验证', verified.image.standard)
  const registryBeforeProofs = readFileSync(registryFile, 'utf8')
  report.concurrent_proofs = await Promise.all([b, c].map(image => cli('validate', ['--image', image.id, '--evidence', image.evidence])))
  check('真实并发来源验证保留逐Image proof且不改共享registry', [b, c].every(image => read(join(data, '.local/runtime-images/proofs', `${image.id.slice(7)}.json`)).id === image.id)
    && readFileSync(registryFile, 'utf8') === registryBeforeProofs)
  defaultChanged = true
  const selection = await cli('select', ['--image', b.id, '--evidence', b.evidence])
  check('无tag技术镜像按ID成为默认值', selection.selected?.id === b.id && !selection.selected.tag)
  await createSelectedInstance(b.id)
  const initialNonce = nonce(), toA = await update(original); report.to_original = toA
  check('实际切换验证加载及HOME', toA.result?.image_verified && toA.result.home?.verified && nonce() !== initialNonce, toA.result)
  await preserveSession('切换后')
  const concurrent = await Promise.all([update(b), update(c)]); report.concurrent = concurrent
  const lastReceipt = receipt(), lastManifest = read(manifestPath), savedPrevious = read(registryFile).previousByInstance[runId]
  check('并发操作锁内回执与registry前态一致', concurrent.every(value => value.result?.image_verified)
    && savedPrevious.id === lastReceipt.previous.image_id && lastManifest.image_id === lastReceipt.image.image_id
    && lastReceipt.previous.image_id !== original.id, { savedPrevious, receipt: lastReceipt })
  await update(original); await update(b)
  const before = read(manifestPath), previous = Object.fromEntries(['image_tag', 'image_id', 'image_build_fingerprint', 'image_platform'].map(key => [key, before[key]]))
  const adapter = join(program, 'runtime/adapters/dsh-container/dsh-dev')
  const snapshot = JSON.parse(await command(process.env.HEP_PYTHON || '/usr/bin/python3.10', ['-c',
    'import json,runpy,sys;from pathlib import Path;sys.path.insert(0,str(Path(sys.argv[1]).parent));m=runpy.run_path(sys.argv[1]);print(json.dumps(m["image_switch_home_snapshot"](json.loads(sys.argv[2]))))', adapter, JSON.stringify(before)]))
  write(join(instanceDirectory, 'runtime-image-switch.json'), { name: runId, status: 'switching', previous, previous_manifest: before, home_snapshot: snapshot,
    image: { image_id: c.id, local_image_tag: c.id, build_fingerprint: original.fingerprint, platform: `linux/${original.arch}` }, started_at: new Date().toISOString(),
    test_fault: '仅本次专用实例模拟B到C容器重建前中断；容器仍运行B，registry previous仍A' })
  write(manifestPath, { ...before, image_id: c.id, image_tag: c.id })
  const interruptedNonce = nonce(), rollback = await cli('rollback', ['--instance', runId]); report.interrupted_rollback = rollback
  check('中断回退采用pending B并终结回执，重新验证加载与HOME', rollback.result?.status === 'rolled_back' && rollback.result?.image_verified
    && receipt().status === 'rolled_back' && (await running()).Image === b.id && nonce() !== interruptedNonce && rollback.result.home?.verified, rollback)
  await preserveSession('中断恢复后')
  const restoredContainer = (await running()).Id
  const repeated = await cli('rollback', ['--instance', runId]); report.repeated_rollback = repeated
  check('恢复后重复回退幂等', repeated.result?.status === 'unchanged' && (await running()).Id === restoredContainer)
  const afterRecovery = await update(c); check('已终结pending不阻止后续合法切换', afterRecovery.result?.image_verified && (await running()).Image === c.id)
  await preserveSession('后续切换后')
  await deleteOwnInstance()
  const otherInstance = join(other, '.local/instances/technical-reference')
  for (const mode of ['default', 'registered', 'pending', 'rollback']) {
    rmSync(join(other, '.local/instances'), { recursive: true, force: true })
    const state: any = { schemaVersion: 1, environment: 'lab', previousByInstance: {} }
    if (mode === 'default') state.selected = { id: b.id }
    else {
      write(join(otherInstance, 'instance.json'), { name: 'technical-reference', asset_root: other, source_id: 'business:test01', image_id: mode === 'registered' ? b.id : original.id })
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
    const candidate = join(program, '.local/deploy-assets', original.arch, 'images/dsh-runtime.tar')
    if (existsSync(candidate)) {
      const imageModule = await import('../../harness-engineering-platform/platform/deploy/image.mts')
      try { if (imageModule.inspectImageArchive(candidate, target.tag || target.id).id === target.id) archive = candidate } catch { /* 仅导入身份匹配的既有归档。 */ }
    }
  }
  defaultChanged = true
  try {
    await command('docker', ['run', '--rm', '-i', '--network', 'host', '--shm-size', '256m', '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, '--env', 'HOME=/tmp/chromium-home',
      '--mount', `type=bind,src=${driver},dst=/opt/dsh/apps/web/hep-runtime-image.mjs,readonly`, '--mount', `type=bind,src=${directory},dst=/evidence`,
      '--entrypoint', 'node', target.id, '/opt/dsh/apps/web/hep-runtime-image.mjs'], { input: JSON.stringify({ base: base.href, account: read(join(data, '.local/credentials/admin.json')), instance: runId, original, target, archive }) })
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
const other = join(directory, 'other-data-root'), otherRegistry = join(other, '.local/runtime-images/registry.json')
try {
  const auth = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual', headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(read(join(data, '.local/credentials/admin.json'))), signal: AbortSignal.timeout(30_000) })
  check('原生平台认证', auth.status === 303); cookie = auth.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  report.protected_containers = {}
  for (const name of ['security-operations-expert-22', 'test01-1']) {
    const raw = await command('docker', ['inspect', name], { allowFailure: true })
    if (raw) { const item = JSON.parse(raw)[0]; report.protected_containers[name] = { id: item.Id, image: item.Image, status: item.State.Status } }
  }
  original = read(registryFile).selected; report.original_default = original
  check('已有默认镜像具有不可变身份', /^sha256:[a-f0-9]{64}$/.test(original?.id ?? ''))
  const baseImage = await inspect(original.id)
  check('默认镜像实际架构及指纹一致', baseImage.Architecture === original.arch && baseImage.Config.Labels['org.harness-engineering-platform.dsh.image-build-fingerprint'] === original.fingerprint)
  if (values['compare-image']) await verifyStandardVersion(values['compare-image'])
  else await verifyTechnicalFixtures()
  report.state = 'pass'
} catch (error) { report.state = 'fail'; report.failure = { message: (error as Error).message, stack: (error as Error).stack }; console.error((error as Error).message) }
finally {
  try {
    if (defaultChanged && original) { const result = await cli('select', ['--image', original.id]); assert.equal(result.selected?.id, original.id); defaultChanged = false; report.cleanup_default = result }
    if (created) await deleteOwnInstance()
    if (existsSync(other)) {
      rmSync(join(other, '.local/instances'), { recursive: true, force: true }); write(otherRegistry, { schemaVersion: 1, environment: 'lab', previousByInstance: {} })
      report.cleanup_references = await cli('sync', [], other)
    }
    if (report.fixtures.length) {
      // 即使导入阶段中断，也通过已有来源验证/清理入口回收本次已创建的技术镜像。
      for (const fixture of report.fixtures) await cli('validate', ['--image', fixture.id, '--evidence', fixture.evidence])
      const cleaned = await cli('prune', ['--image-ids-json', JSON.stringify(report.fixtures.map((item: any) => item.id))]); report.cleanup_images = cleaned
      check('仅清理本次技术fixtures，默认镜像与用户实例不受影响', cleaned.failed.length === 0 && report.fixtures.every((item: any) => cleaned.deleted.includes(item.id)), cleaned)
    }
    if (fixtureBaseCreated) { await docker('image', 'rm', fixtureBase); fixtureBaseCreated = false }
    if (original) check('最终默认镜像保持原值', read(registryFile).selected?.id === original.id)
    for (const [name, before] of Object.entries(report.protected_containers ?? {}) as [string, any][]) {
      const after = JSON.parse(await docker('inspect', name))[0]
      check(`用户实例 ${name} 容器与状态保持原值`, before.id === after.Id && before.image === after.Image && before.status === after.State.Status)
    }
  } catch (error) { report.state = 'fail'; report.cleanup_error = (error as Error).message }
  rmSync(join(directory, 'runtime-fixture.tar'), { force: true }); report.finished_at = new Date().toISOString(); save()
  console.log(JSON.stringify({ state: report.state, evidence: directory, instance: runId, session_id: report.session_id, failure: report.failure, cleanup_error: report.cleanup_error }))
  process.exitCode = report.state === 'pass' ? 0 : 1
}
