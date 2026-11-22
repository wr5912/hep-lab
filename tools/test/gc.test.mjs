import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { applyGc, planGc } from '../gc.mts'
import { repositoryPaths } from '../hep-lab-space.mts'

test('回收按环境保留三份发布，保留锁、Run 引用与钉住制品', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-gc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ago = days => new Date(Date.now() - days * 86_400_000)
  function put(path, content, time = ago(5)) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
    utimesSync(file, time, time)
    return file
  }
  const releases = '.hep-lab/releases'
  const zip = 'platform-bundle/platform.zip'
  function release(name, days, { status = 'completed', environment = 'lab', arch = 'amd64', pinned = false } = {}) {
    const base = join(releases, name)
    put(join(base, 'release.manifest.yaml'), { id: name, finishedAt: ago(days).toISOString(), status, pinned, artifacts: [{ path: zip }] })
    put(join(base, 'config.snapshot.json'), { environment, arch })
    return put(join(base, zip), 'fixture archive', ago(days + 1))
  }
  for (const [index, name] of ['current', 'previous', 'older'].entries()) release(name, index + 1)
  const outdated = release('outdated', 6)
  const pinned = release('kept', 7, { pinned: true })
  const another = release('another-env', 11, { arch: 'arm64', environment: 'lab-arm' })
  const oldArm = release('old-arm', 12, { arch: 'arm64' })
  const failed = release('failed', 8, { status: 'failed' })
  const building = release('building', 8, { status: 'building' })
  const local = put('operator-kept.zip', 'keep')
  rmSync(outdated)
  symlinkSync(local, outdated)
  const old = put('.hep-lab/evidence/test-1.json', { suite: 'smoke', results: [] }, ago(31))
  const linked = put('.hep-lab/evidence/run-linked.json', { suite: 'smoke', results: [] }, ago(45))
  const reference = join(root, repositoryPaths.data, 'evolution/runs/run-fixture/cases/example/trial/evidence/link.json')
  mkdirSync(dirname(reference), { recursive: true })
  symlinkSync(linked, reference)
  const lockKept = release('locked', 13)
  put('.hep-lab/workspace.lock.previous.yaml', { release: '.hep-lab/releases/locked' })
  const pinnedFile = release('pinned-file', 14)
  const digest = put(join(releases, 'pinned-file', zip + '.sha256'), 'fixture digest', ago(15))
  writeFileSync(pinnedFile + '.pin', '')
  const young = put('.hep-lab/evidence/test-2.json', { suite: 'smoke', results: [] }, ago(1))
  const keptEvidence = put('.hep-lab/evidence/incident.json', { evidence: 'manual details' }, ago(60))
  assert.deepEqual(planGc(root).map(item => item.path),
    ['.hep-lab/evidence/test-1.json', join(releases, 'failed', zip), join(releases, 'old-arm', zip)])
  assert.ok(existsSync(failed) && existsSync(old))
  const applied = applyGc(root)
  assert.deepEqual(applied.failed, [])
  assert.equal(applied.removedBytes, 2 * Buffer.byteLength('fixture archive') + Buffer.byteLength('{"suite":"smoke","results":[]}'))
  assert.equal(existsSync(oldArm), false)
  assert.equal(readFileSync(join(root, applied.receipt), 'utf8').trim().split('\n').length, 4)
  for (const rest of [building, pinned, another, young, keptEvidence, local, outdated, lockKept, linked, pinnedFile, digest]) assert.ok(existsSync(rest))
})

test('已预览的结果在删除时重新验证 Run 引用和 pin', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-gc-recheck-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const old = join(root, '.hep-lab/evidence/old.json')
  mkdirSync(dirname(old), { recursive: true })
  writeFileSync(old, '{"suite":"smoke","results":[]}')
  utimesSync(old, new Date(1_000), new Date(1_000))
  const candidates = planGc(root)
  assert.equal(candidates.length, 1)
  writeFileSync(old + '.pin', '')
  const result = applyGc(root, candidates)
  assert.equal(result.failed.length, 1)
  assert.equal(result.removedBytes, 0)
  assert.ok(existsSync(old))
})
