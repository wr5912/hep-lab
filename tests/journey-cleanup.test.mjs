import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { standaloneInstallRoot } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/install-location.mts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { cleanupJourneyRuntime, gcJourney, journeyCleanupReceipt } from './journey-cleanup.mts'
import { journeyAgentId, journeyContractVersion } from './journey-contract.mts'
import { openJourneyProgress } from './journey-progress.mts'
import { persist } from './journey-stage.mts'
import { dockerMountFixture } from './operation-registry-fixture.mjs'

function fixture(t) {
  const root = temporaryDirectory(t, 'hep-journey-cleanup-')
  const report = join(root, '.hep/evidence/journeys.json')
  const logs = report.replace('.json', '.logs')
  const progress = openJourneyProgress(root, logs, false)
  progress.bind({ id: 'batch', archiveSha256: 'a'.repeat(64), manifestSha256: 'b'.repeat(64), environment: 'lab',
    version: journeyContractVersion })
  progress.release()
  const directory = join(logs, progress.runId)
  const run = randomUUID()
  const evidence = join(directory, 'stages/01.logs', run, 'offline-install')
  const home = join(evidence, 'home'), installation = join(home, 'hep-lab')
  const data = join(installation, 'manager-workspace/harness-engineering-platform-data')
  const program = join(installation, 'harness-engineering-platform')
  const workspaceId = 'workspace-' + randomUUID()
  const main = join(root, 'manager-workspace/harness-engineering-platform-data/workspace.json')
  persist(main, { id: 'workspace-' + randomUUID() }, root)
  persist(join(data, 'workspace.json'), { id: workspaceId }, root)
  const state = join(directory, 'stages/01.json')
  const proof = join(evidence, 'result.json')
  persist(state, { state: 'pass', runId: run }, root)
  persist(proof, { state: 'pass', paths: { home, installation, evidence, data, program },
    journey01Details: { database: { workspaceId } } }, root)
  return { root, report, logs, directory, home, installation, data, main, proof, state, workspaceId }
}

function stub(f) {
  const container = 'a'.repeat(64), network = 'b'.repeat(64), volume = 'fixture-volume'
  const labels = { 'io.hep.workspace': f.workspaceId, 'com.docker.compose.project': 'hep-' + f.workspaceId + '-core' }
  const objects = { container: { id: container, labels, binds: [{ Type: 'bind', Source: join(f.data, '.hep/state') }], running: true },
    network: { id: network, labels, endpoints: { [container]: {} } },
    volume: { id: volume, labels, created: '2026-12-16' } }
  const calls = []
  const runtime = {
    docker(args) {
      const [kind, command] = args
      calls.push(args)
      const item = objects[kind]
      if (command === 'ls' && args.includes('volume=' + volume)) return objects.container?.id ?? ''
      if (command === 'ls') return item?.id ?? ''
      if (command === 'inspect') return JSON.stringify(item)
      if (command === 'stop') { item.running = false; return item.id }
      if (command === 'rm') { delete objects[kind]; if (kind === 'container') objects.network.endpoints = {}; return args.at(-1) }
      throw Error('未预期的 Docker 命令')
    },
    stop(item) { assert.equal(item.installation, f.installation); calls.push(['stop-platform']) },
    occupied() { return false },
  }
  return { runtime, objects, calls, containers: { container, network, volume } }
}

test('按私有工作区预览并清理容器、卷和安装，保留签发原始回执', async t => {
  const f = fixture(t)
  const { runtime, calls, containers, objects } = stub(f)
  const options = { root: f.root, directory: f.directory }
  const preview = await cleanupJourneyRuntime(options, runtime)
  assert.equal(preview.mode, 'dry-run')
  assert.deepEqual(preview.candidates.map(item => item.id ?? item.path), [...Object.values(containers), f.home])
  assert.deepEqual(preview.removed, [])
  assert.ok(existsSync(f.home))
  assert.ok(calls.every(args => ['ls', 'inspect'].includes(args[1])))
  const result = await cleanupJourneyRuntime({ ...options, apply: true }, runtime)
  assert.deepEqual(result.removed, preview.candidates)
  assert.deepEqual(objects, {})
  assert.equal(existsSync(f.home), false)
  for (const path of [f.main, f.proof, f.state]) assert.ok(existsSync(path))
  assert.equal(JSON.parse(readFileSync(join(f.directory, journeyCleanupReceipt))).state, 'pass')
  const resumed = await cleanupJourneyRuntime({ ...options, apply: true }, runtime)
  assert.deepEqual(resumed.removed, [])
})

test('只解除已清理的私有安装引用，失败后可用同一回执重试', async t => {
  const f = fixture(t)
  const { runtime, objects } = stub(f)
  const id = 'sha256:' + 'f'.repeat(64)
  const reference = root => 'hep-runtime-reference:' + createHash('sha256').update(root).digest('hex').slice(0, 20) + '-' + id.slice(7)
  const own = reference(f.data), foreign = reference(dirname(f.main)), cache = 'hep-runtime-cache:' + id.slice(7)
  const tags = new Set([own, foreign])
  const originalDocker = runtime.docker
  let available = false
  runtime.docker = args => {
    const [kind, command, target] = args
    if (kind !== 'image') return originalDocker(args)
    if (command === 'ls') return [...tags].map(tag => {
      const [Repository, Tag] = tag.split(':')
      return JSON.stringify({ Repository, Tag, ID: id })
    }).join('\n')
    assert.deepEqual(objects, {})
    assert.ok(existsSync(f.home))
    if (command === 'tag') {
      assert.deepEqual(args.slice(2), [id, cache])
      tags.add(cache)
      return ''
    }
    assert.equal(target, own)
    if (command === 'inspect') return id
    assert.equal(command, 'rm')
    if (!available) throw Error('Docker 临时不可用')
    tags.delete(own)
    return ''
  }
  const options = { root: f.root, directory: f.directory }
  const preview = await cleanupJourneyRuntime(options, runtime)
  const action = { kind: 'image-reference', id: own }
  assert.deepEqual(preview.candidates.filter(row => row.kind === 'image-reference'), [action])
  assert.deepEqual([...tags], [own, foreign])
  await assert.rejects(cleanupJourneyRuntime({ ...options, apply: true }, runtime), /工作区旧引用尚未解除/)
  assert.deepEqual([...tags], [own, foreign, cache])
  assert.ok(existsSync(f.home))
  assert.equal(JSON.parse(readFileSync(join(f.directory, journeyCleanupReceipt))).state, 'running')
  available = true
  const resumed = await cleanupJourneyRuntime({ ...options, apply: true }, runtime)
  assert.deepEqual(resumed.removed, [action, { kind: 'directory', path: f.home }])
  assert.deepEqual([...tags], [foreign, cache])
  assert.deepEqual((await cleanupJourneyRuntime(options, runtime)).candidates, [])
})

test('仅清理失败安装时保留通过的 01，失败或中断的安装可单独回收', async t => {
  const f = fixture(t)
  const { runtime, calls } = stub(f)
  const options = { root: f.root, directory: f.directory, apply: true, onlyFailedInstall: true }
  assert.deepEqual((await cleanupJourneyRuntime(options, runtime)).removed, [])
  assert.deepEqual(calls, [])
  persist(f.state, { state: 'fail' }, f.root)
  assert.ok((await cleanupJourneyRuntime(options, runtime)).removed.length)
  assert.equal(existsSync(join(f.directory, journeyCleanupReceipt)), false)
  assert.ok(existsSync(f.proof))
})

test('清理拒绝正式工作区、符号链接及串用资源', async t => {
  const f = fixture(t)
  const { runtime, calls, objects } = stub(f)
  const opts = { root: f.root, directory: f.directory, apply: true }
  persist(f.main, { id: f.workspaceId }, f.root)
  await assert.rejects(cleanupJourneyRuntime(opts, runtime), /正式工作区/)
  persist(f.main, { id: 'workspace-' + randomUUID() }, f.root)
  objects.container.binds = [{ Type: 'bind', Source: dirname(f.main) }]
  await assert.rejects(cleanupJourneyRuntime(opts, runtime), /容器未绑定本次隔离安装/)
  objects.container.binds = [{ Type: 'bind', Source: f.data }]
  objects.network.endpoints['e'.repeat(64)] = {}
  await assert.rejects(cleanupJourneyRuntime(opts, runtime), /外部容器/)
  const alias = join(dirname(f.directory), randomUUID())
  symlinkSync(f.directory, alias)
  await assert.rejects(cleanupJourneyRuntime({ ...opts, directory: alias }, runtime), /身份不符/)
  assert.ok(calls.every(args => ['ls', 'inspect'].includes(args[1])))
  assert.ok(existsSync(f.home))
})

test('清理检查活动目录占用，保留可回查的失败记录', async t => {
  const f = fixture(t)
  const { runtime } = stub(f)
  runtime.occupied = path => path === f.home
  await assert.rejects(cleanupJourneyRuntime({ root: f.root, directory: f.directory, apply: true }, runtime), /仍被进程或挂载使用/)
  assert.ok(existsSync(f.home))
  assert.equal(JSON.parse(readFileSync(join(f.directory, journeyCleanupReceipt))).state, 'running')
})

test('独立入口可预览无总报表的中断任务并遵守同一个运行锁', async t => {
  const f = fixture(t)
  const archived = join(f.directory, 'report.json')
  persist(archived, { suite: 'journeys', journeyContractVersion, runId: 'bad', evidence: f.directory, options: { agent: journeyAgentId } }, f.root)
  await assert.rejects(gcJourney(f.root, f.directory, false), /不是当前合同/)
  const lock = openJourneyProgress(f.root, f.logs, false)
  try { await assert.rejects(gcJourney(f.root, f.report, false), /已有进程/) }
  finally { lock.release() }
  // 早于 01 驱动启动，没有资源可清理，也无需访问 Docker。
  const directory = join(f.logs, randomUUID())
  mkdirSync(directory, { mode: 0o700 })
  persist(f.report, { suite: 'journeys', journeyContractVersion, runId: directory.split('/').at(-1), evidence: directory }, f.root)
  assert.deepEqual((await gcJourney(f.root, f.report, false)).candidates, [])
})

test('阶段 10 续跑仅清理失败的独立安装，保留阶段 01 和操作断点', async t => {
  const f = fixture(t)
  const stage = join(f.directory, 'stages/10.logs', randomUUID())
  const standalone = join(stage, 'hep-journey-10-abcd')
  const operation = join(f.directory, 'operations/03-create.json')
  persist(join(standalone, 'home/example.json'), {}, f.root)
  persist(operation, {}, f.root)
  const runtime = {
    docker(args) { assert.equal(args[1], 'ls'); return '' },
    stop() { assert.fail('不应停止阶段 01 平台') },
    occupied() { return false },
  }
  const result = await cleanupJourneyRuntime({ root: f.root, directory: f.directory, apply: true, onlyFailedStandalone: true }, runtime)
  assert.deepEqual(result.removed, [{ kind: 'directory', path: standalone }])
  assert.ok(existsSync(f.home) && existsSync(operation))
})

test('阶段 10 按原回执回收已退出批次的独立容器和登记暂存', async t => {
  const f = fixture(t)
  dockerMountFixture(t, f.root)
  const stage = join(f.directory, 'stages/10.logs', randomUUID())
  const report = join(stage, 'standalone-operation.json')
  const operationModule = new URL('../tools/operation-registry.mts', import.meta.url).href
  const allocated = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { beginOperation } from ${JSON.stringify(operationModule)}
    const [root, report] = process.argv.slice(1)
    const operation = beginOperation(root, { kind: 'standalone-install', report })
    console.log(JSON.stringify({ operationId: operation.id, install: operation.createScratch('installation'), unpack: operation.createScratch('unpack') }))
  `, f.root, report], { encoding: 'utf8' }))
  persist(report, { operationId: allocated.operationId }, f.root)
  const target = standaloneInstallRoot(journeyAgentId, join(allocated.install, 'home'))
  const owner = createHash('sha256').update(target).digest('hex'), id = 'a'.repeat(64)
  const labels = { 'io.hep.standalone': owner, 'com.docker.compose.project': `hep-agent-${journeyAgentId}-${owner.slice(0, 12)}` }
  let running = true, removed = false
  const runtime = {
    docker([kind, command, ...args]) {
      if (command === 'ls') return kind === 'container' && !removed && args.includes(`label=io.hep.standalone=${owner}`) ? id : ''
      assert.equal(args.at(-1), id)
      if (command === 'inspect') return JSON.stringify({ id, labels, running, binds: [{ Type: 'bind', Source: target }] })
      if (command === 'stop') { running = false; return id }
      if (command === 'rm') { removed = true; return id }
      assert.fail('未预期的 Docker 命令')
    },
    stop() { assert.fail('不应停止阶段 01 平台') },
    occupied() { return false },
  }
  const foreign = join(dirname(stage), randomUUID(), 'standalone-operation.json')
  persist(foreign, { operationId: allocated.operationId }, f.root)
  const options = { root: f.root, directory: f.directory, onlyFailedStandalone: true }
  await assert.rejects(cleanupJourneyRuntime(options, runtime), /暂存登记不属于本阶段回执/)
  unlinkSync(foreign)
  const preview = await cleanupJourneyRuntime(options, runtime)
  assert.deepEqual(preview.candidates, [{ kind: 'container', id }, { kind: 'directory', path: allocated.install }, { kind: 'directory', path: allocated.unpack }])
  assert.ok(running && existsSync(allocated.install) && existsSync(allocated.unpack))
  assert.deepEqual((await cleanupJourneyRuntime({ ...options, apply: true }, runtime)).removed, preview.candidates)
  assert.ok(removed && !existsSync(allocated.install) && !existsSync(allocated.unpack) && existsSync(report) && existsSync(f.home))
  assert.deepEqual((await cleanupJourneyRuntime(options, runtime)).candidates, [])
})

test('外部解包路径需要回执和对应的独立私有所有权标记', async t => {
  const f = fixture(t)
  const { runtime } = stub(f)
  const external = join(f.root, 'hep-offline-install-abcd')
  const file = join(external, 'journey-scratch-owner.json')
  const receipt = JSON.parse(readFileSync(f.proof, 'utf8'))
  persist(f.proof, { ...receipt, id: 'deploy-fixture', paths: { ...receipt.paths, temporary: external } }, f.root)
  persist(file, { id: 'deploy-other', evidence: receipt.paths.evidence, temporary: external }, f.root)
  const options = { root: f.root, directory: f.directory }
  assert.ok(!(await cleanupJourneyRuntime(options, runtime)).candidates.some(item => item.path === external))
  persist(file, { id: 'deploy-fixture', evidence: receipt.paths.evidence, temporary: external }, f.root)
  assert.ok((await cleanupJourneyRuntime(options, runtime)).candidates.some(item => item.path === external))
})
