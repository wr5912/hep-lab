import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { applyGc, executeDockerGc, executeGc, planGc } from '../tools/gc.mts'
import { repositoryPaths } from '../tools/hep-lab-space.mts'
import { contract } from '../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts'
import { createGitWorkspaceFixture, temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'

function gcLayout(t, prefix) {
  const root = temporaryDirectory(t, prefix)
  createGitWorkspaceFixture(root)
  return root
}

test('回收按环境保留三份发布，保留锁、Run 引用与钉住制品', async t => {
  const root = gcLayout(t, 'hep-gc-')
  const ago = days => new Date(Date.now() - days * 86_400_000)
  function put(path, content, time = ago(5)) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
    utimesSync(file, time, time)
    return file
  }
  const releases = '.hep/releases'
  const zip = 'platform-bundle/platform.zip'
  function release(name, days, { status = 'completed', environment = 'lab', arch = 'amd64', pinned = false, otherArtifacts = [] } = {}) {
    const base = join(releases, name)
    const artifacts = [zip, ...otherArtifacts].map(path => ({ path }))
    put(join(base, 'release.manifest.yaml'), { id: name, finishedAt: ago(days).toISOString(), status, pinned, artifacts })
    put(join(base, 'config.snapshot.json'), { environment, arch })
    return put(join(base, zip), 'fixture archive', ago(days + 1))
  }
  for (const [index, name] of ['current', 'previous', 'older'].entries()) release(name, index + 1)
  const outdated = release('outdated', 6)
  const pinned = release('kept', 7, { pinned: true })
  const another = release('another-env', 11, { arch: 'arm64', environment: 'lab-arm' })
  const receiptArchive = 'evidence/acceptance.zip'
  const oldArm = release('old-arm', 12, { arch: 'arm64', otherArtifacts: [receiptArchive] })
  const archivedEvidence = put(join(releases, 'old-arm', receiptArchive), 'retain acceptance evidence', ago(14))
  const failed = release('failed', 8, { status: 'failed' })
  const failedDigest = put(join(releases, 'failed', zip + '.sha256'), 'fixture digest', ago(9))
  const oldReceipt = release('archived', 9, { status: 'failed' })
  rmSync(oldReceipt)
  const archivedDigest = put(join(releases, 'archived', zip + '.sha256'), 'fixture digest', ago(10))
  const building = release('building', 8, { status: 'building' })
  const local = put('operator-kept.zip', 'keep')
  rmSync(outdated)
  symlinkSync(local, outdated)
  const old = put('.hep/evidence/test-1.json', { suite: 'smoke', results: [] }, ago(31))
  const linked = put('.hep/evidence/run-linked.json', { suite: 'smoke', results: [] }, ago(45))
  const reference = join(root, repositoryPaths.data, 'evolution/runs/run-fixture/cases/example/trial/evidence/link.json')
  mkdirSync(dirname(reference), { recursive: true })
  symlinkSync(linked, reference)
  const lockKept = release('locked', 13)
  put('.hep/workspace.lock.previous.yaml', { release: '.hep/releases/locked' })
  const pinnedFile = release('pinned-file', 14)
  const digest = put(join(releases, 'pinned-file', zip + '.sha256'), 'fixture digest', ago(15))
  writeFileSync(pinnedFile + '.pin', '')
  const young = put('.hep/evidence/test-2.json', { suite: 'smoke', results: [] }, ago(1))
  const keptEvidence = put('.hep/evidence/incident.json', { evidence: 'manual details' }, ago(60))
  assert.deepEqual(planGc(root).map(item => item.path),
    ['.hep/evidence/test-1.json', join(releases, 'failed', zip), join(releases, 'old-arm', zip)])
  assert.ok(existsSync(failed) && existsSync(old))
  const applied = await applyGc(root)
  assert.deepEqual(applied.failed, [])
  assert.equal(applied.removedBytes, 2 * Buffer.byteLength('fixture archive') + Buffer.byteLength('{"suite":"smoke","results":[]}'))
  assert.equal(existsSync(oldArm), false)
  assert.equal(readFileSync(join(root, applied.receipt), 'utf8').trim().split('\n').length, 4)
  for (const rest of [building, pinned, another, young, keptEvidence, local, outdated, lockKept, linked, pinnedFile, digest,
    archivedEvidence, failedDigest, archivedDigest]) {
    assert.ok(existsSync(rest))
  }
})

test('已预览的结果在删除时重新验证 Run 引用和 pin', async t => {
  const root = gcLayout(t, 'hep-gc-recheck-')
  const old = join(root, '.hep/evidence/old.json')
  mkdirSync(dirname(old), { recursive: true })
  writeFileSync(old, '{"suite":"smoke","results":[]}')
  utimesSync(old, new Date(1_000), new Date(1_000))
  const candidates = planGc(root)
  assert.equal(candidates.length, 1)
  writeFileSync(old + '.pin', '')
  const result = await applyGc(root, candidates)
  assert.equal(result.failed.length, 1)
  assert.equal(result.removedBytes, 0)
  assert.ok(existsSync(old))
})

function fixtureFile(root, name, contents) {
  const path = join(root, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
  return path
}

function expiredEvidence(root, name) {
  const path = fixtureFile(root, `.hep/evidence/${name}.json`, '{"suite":"smoke","results":[]}')
  utimesSync(path, new Date(1_000), new Date(1_000))
  return path
}

function gcWorkspace(t, layout) {
  const root = gcLayout(t, 'zz-test-control-gc-')
  const program = join(root, repositoryPaths.platform)
  fixtureFile(root, join(repositoryPaths.data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-gc-fixture"}')
  const protectedEvidence = expiredEvidence(root, 'protected')
  const expiring = expiredEvidence(root, 'expiring')
  const audited = 'export async function withGcAudit(context, execute) { return { ...await execute(), scope: context.scope } }\n'
  const read = `export async function postgresRunReferences() { return [${JSON.stringify(protectedEvidence)}] }\n`
  const legacy = 'packages/tooling/hep-deploy/platform-support/store/'
  let references
  if (layout === 'current') {
    const tooling = 'packages/tooling/hep-deploy/'
    fixtureFile(program, tooling + 'package.json', JSON.stringify({ exports: { './gc-audit': './gc-audit.mts', './gc-references': './gc-references.mts' } }))
    fixtureFile(program, tooling + 'gc-audit.mts', audited)
    references = fixtureFile(program, tooling + 'gc-references.mts', read)
  } else {
    fixtureFile(program, legacy + 'gc-audit.mts', audited)
    if (layout === 'historical') references = fixtureFile(program, legacy + 'gc-references.mts', read)
    else {
      fixtureFile(program, legacy + 'gc-references.mts', 'export const releaseLocks = () => []\n')
      const persistence = 'packages/host/hep-persistence-postgres/'
      fixtureFile(program, persistence + 'package.json', JSON.stringify({ name: '@harness-engineering-platform/hep-persistence-postgres', type: 'module',
        exports: { './evaluation-references': './contracts/evaluation-references.ts' } }))
      references = fixtureFile(program, persistence + 'contracts/evaluation-references.ts', read)
    }
  }
  return { root, protectedEvidence, expiring, references }
}

test('控制仓 Docker GC 使用分离数据根，复用容器、Runtime 和构建缓存的各自入口', async t => {
  const { root } = gcWorkspace(t, 'current')
  const dataRoot = join(root, contract.splitWorkspace.data)
  renameSync(join(root, repositoryPaths.data), dataRoot)
  fixtureFile(root, '.hep/sources.json', JSON.stringify({ directory_layout_version: 3 }))
  const programRoot = join(root, repositoryPaths.platform), tooling = join(programRoot, 'packages/tooling/hep-deploy')
  fixtureFile(tooling, 'package.json', JSON.stringify({ exports: {
    './storage-gc': './storage-gc.mts', './runtime-image': './runtime-image.mts', './build-cache-gc': './build-cache-gc.mts',
  } }))
  fixtureFile(tooling, 'storage-gc.mts', 'export const runGc = options => options\n')
  fixtureFile(tooling, 'runtime-image.mts', 'export const pruneRuntimeImages = (...args) => args\n')
  fixtureFile(tooling, 'build-cache-gc.mts', 'export const runBuildCacheGc = options => options\n')

  assert.deepEqual(await executeDockerGc(root, 'docker', false), { controlRoot: root, programRoot, dataRoot, apply: false })
  assert.deepEqual(await executeDockerGc(root, 'docker', true), { controlRoot: root, programRoot, dataRoot, apply: true })
  assert.deepEqual(await executeDockerGc(root, 'runtime-images', false), [dataRoot, 'lab', true, undefined, programRoot])
  assert.deepEqual(await executeDockerGc(root, 'runtime-images', true), [dataRoot, 'lab', false, undefined, programRoot])
  const ids = ['a'.repeat(25)]
  assert.deepEqual(await executeDockerGc(root, 'build-cache', false, ids), { apply: false, ids })
})

test('旧布局缺失或包含未登记目录时，GC 停在查询和写回执之前', async t => {
  const { root, expiring, references } = gcWorkspace(t, 'current')
  const receipts = join(root, '.hep/state/gc-runs')
  writeFileSync(references, 'export async function postgresRunReferences() { throw Error("不应读取数据库") }\n')
  mkdirSync(join(root, 'unexpected'))
  await assert.rejects(executeGc(root, false, () => {}), /unexpected.*目录未在合同登记/)
  await assert.rejects(applyGc(root), /unexpected.*目录未在合同登记/)
  rmSync(join(root, 'unexpected'), { recursive: true })
  rmSync(join(root, contract.repositories.managerHome), { recursive: true })
  await assert.rejects(executeGc(root, true, () => {}), /platform-manager-dsh-home.*缺少仓库根/)
  assert.ok(existsSync(expiring))
  assert.equal(existsSync(receipts), false)
})

for (const layout of ['current', 'transition', 'historical']) {
  test(`控制仓回收从 ${layout} 程序根读取 PostgreSQL Run 引用`, async t => {
    const { root, protectedEvidence, expiring } = gcWorkspace(t, layout)
    const plan = await executeGc(root, false, () => {})
    assert.deepEqual(plan.candidates.map(candidate => candidate.path), ['.hep/evidence/expiring.json'])
    const report = await executeGc(root, true, () => {})
    assert.deepEqual(report.deleted, ['.hep/evidence/expiring.json'])
    assert.equal(report.scope, 'workspace-gc-fixture:control-files')
    assert.equal(existsSync(protectedEvidence), true)
    assert.equal(existsSync(expiring), false)
  })
}

test('分离数据根的 GC 核对数据库和持久 MCP Run 引用后才清理', async t => {
  const { root, protectedEvidence, expiring, references } = gcWorkspace(t, 'current')
  const dataRoot = join(root, contract.splitWorkspace.data)
  renameSync(join(root, repositoryPaths.data), dataRoot)
  fixtureFile(root, '.hep/sources.json', JSON.stringify({ directory_layout_version: 3 }))
  const linked = expiredEvidence(root, 'mcp-linked')
  fixtureFile(dataRoot, '.hep/state/mcp/runs/run-11111111-2222-4333-8444-555555555555.json', JSON.stringify({ artifact: linked }))
  writeFileSync(references, `export function postgresRunReferences(_, data) {
    if (data !== ${JSON.stringify(dataRoot)}) throw Error('回收读取了旧数据根')
    return [${JSON.stringify(protectedEvidence)}]
  }`)
  const report = await executeGc(root, true, () => {})
  assert.deepEqual(report.deleted, ['.hep/evidence/expiring.json'])
  assert.equal(existsSync(linked), true)
  assert.equal(existsSync(protectedEvidence), true)
  assert.equal(existsSync(expiring), false)
})

test('当前回收入口缺少 Run 引用契约或读取失败时保留本地文件', async t => {
  const { root, protectedEvidence, expiring, references } = gcWorkspace(t, 'current')
  const legacy = join(root, repositoryPaths.platform, 'packages/tooling/hep-deploy/platform-support/store')
  fixtureFile(legacy, 'gc-audit.mts', 'export async function withGcAudit(context, execute) { return execute() }\n')
  fixtureFile(legacy, 'gc-references.mts', 'export async function postgresRunReferences() { return [] }\n')
  writeFileSync(references, 'export async function postgresRunReferences() { throw Error("数据库暂时不可读") }\n')
  await assert.rejects(executeGc(root, true, () => {}), /数据库暂时不可读/)
  unlinkSync(references)
  await assert.rejects(executeGc(root, true, () => {}), /回收审计或 Run 引用公开合同缺失/)
  assert.equal(existsSync(protectedEvidence), true)
  assert.equal(existsSync(expiring), true)
})

test('每次删除前重新读取 PostgreSQL Run 引用，失效时停止后续回收', async t => {
  const root = gcLayout(t, 'zz-test-control-gc-race-')
  const before = expiredEvidence(root, 'a'), middle = expiredEvidence(root, 'b'), after = expiredEvidence(root, 'c')
  const candidates = planGc(root)
  let reads = 0
  await assert.rejects(applyGc(root, candidates, async () => {
    reads++
    if (reads === 3) throw Error('运行引用读取中断')
    return reads === 2 ? [middle] : []
  }), /运行引用读取中断/)
  assert.equal(existsSync(before), false)
  assert.equal(existsSync(middle), true)
  assert.equal(existsSync(after), true)
})
