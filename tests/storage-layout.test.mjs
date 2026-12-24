import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { migrateLayout } from '../tools/migrate-layout.mts'
import { testScratch } from '../tools/storage.mts'

const idle = () => () => false
const occupiedBy = file => directory => file.startsWith(directory + '/')

function fixture(t) {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, value = path) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, value)
    return file
  }
  put('.hep/sources.json', '{}')
  put('.hep/workspace.lock.yaml', '{"schemaVersion":1}')
  put('tools/hep-lab', 'fixture')
  return { root, put }
}

test('目录迁移预检只读，同盘迁移保留文件身份并留存完整回执', t => {
  const { root, put } = fixture(t)
  const source = put('.hep-lab/operations/legacy-output/report.txt')
  const inode = statSync(source).ino
  put('.local/toolchain/node/cache')
  put('.pytest_cache/content')
  put('.hep/operations/current/report.json')
  put('manager-workspace/.local/tasks/task/out/a.txt', 'task')
  put('.hep-lab/releases/frozen/release.manifest.yaml', '{}')
  put('.hep-lab/operations/registry/operation.json', '{}')
  const unknown = put('.hep-lab/state/unknown/runtime.json')
  const preview = migrateLayout(root, false, idle)
  assert.equal(preview.valid, true)
  assert.deepEqual(preview.moves.map(item => item.to), [
    '.hep/operations/legacy-output', '.hep/toolchain', '.tmp/cache/pytest/default',
  ])
  assert.deepEqual(preview.retained.map(item => item.path), [
    '.hep-lab/operations/registry', '.hep-lab/releases/frozen', '.hep-lab/state/unknown',
  ])
  assert.equal(existsSync(join(root, '.tmp')), false)
  assert.equal(existsSync(join(root, '.hep/state')), false)

  const result = migrateLayout(root, true, idle)
  assert.equal(result.valid, true)
  assert.ok(result.receipt.startsWith(join(root, '.hep/state/migrations/')))
  assert.equal(statSync(result.receipt).mode & 0o777, 0o600)
  const records = readFileSync(result.receipt, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(records.map(row => row.state), ['planned', 'moving', 'moved', 'moving', 'moved', 'moving', 'moved', 'completed'])
  assert.equal(records[2].identity.ino, statSync(dirname(join(root, '.hep/operations/legacy-output/report.txt'))).ino)
  assert.equal(statSync(join(root, '.hep/operations/legacy-output/report.txt')).ino, inode)
  assert.equal(existsSync(source), false)
  assert.ok(existsSync(unknown))
  assert.equal(existsSync(join(root, '.hep/state/unknown')), false)
  assert.deepEqual(migrateLayout(root, true, idle).moves, [])
  assert.equal(readFileSync(join(root, 'manager-workspace/.local/tasks/task/out/a.txt'), 'utf8'), 'task')
  assert.equal(readFileSync(join(root, '.hep/workspace.lock.yaml'), 'utf8'), '{"schemaVersion":1}')
})

test('目录迁移列出占用、目标冲突和 Git worktree，源和既有目标原位保全', t => {
  const { root, put } = fixture(t)
  const source = put('.hep-lab/evidence/open/held.txt')
  const conflicting = put('.hep-lab/evidence/conflict/source.txt')
  const target = put('.hep/evidence/conflict/target.txt')
  put('.hep-lab/operations/linked/tree/.git', 'gitdir: /registration')
  const result = migrateLayout(root, true, () => occupiedBy(source))
  assert.equal(result.valid, false)
  assert.match(result.blockers.join('\n'), /目标已存在.*\.hep\/evidence\/conflict/)
  assert.match(result.blockers.join('\n'), /git worktree move.*\.hep-lab\/operations\/linked/)
  assert.match(result.blockers.join('\n'), /有进程或挂载占用.*\.hep-lab\/evidence\/open/)
  for (const file of [source, conflicting, target]) assert.ok(existsSync(file))
  assert.equal(existsSync(join(root, '.hep/state')), false)
})

test('目录迁移保留现行投影，拒绝通过旧目录或目标链接写入', t => {
  const { root, put } = fixture(t)
  const old = put('.hep-lab/manifest.json', 'legacy')
  const current = put('.hep/state/manifest.json', 'current')
  const output = put('.hep-lab/evidence/raw.txt')
  symlinkSync(dirname(current), join(root, '.hep/evidence'), 'dir')
  const result = migrateLayout(root, true, idle)
  assert.equal(result.valid, false)
  assert.match(result.blockers.join('\n'), /目录不能是链接或文件.*\.hep\/evidence/)
  assert.deepEqual(result.retained.map(item => item.path), ['.hep-lab/manifest.json'])
  assert.equal(readFileSync(current, 'utf8'), 'current')
  assert.equal(readFileSync(old, 'utf8'), 'legacy')
  assert.ok(existsSync(output))
})

test('目录迁移取得锁后重新检查新占用并保留源文件', t => {
  const { root, put } = fixture(t)
  const source = put('.hep-lab/evidence/pending/report.txt')
  let scans = 0
  const result = migrateLayout(root, true, () => ++scans === 1 ? () => false : occupiedBy(source))
  assert.equal(scans, 2)
  assert.equal(result.valid, false)
  assert.match(result.blockers.join('\n'), /有进程或挂载占用.*\.hep-lab\/evidence\/pending/)
  assert.ok(existsSync(source))
  assert.equal(existsSync(join(root, '.hep/evidence/pending')), false)
  assert.equal(result.receipt, undefined)
})

test('数据仓文档和变体回执迁入文件制品目录时保留原身份', t => {
  const { root, put } = fixture(t)
  const state = 'manager-workspace/harness-engineering-platform-data/.hep/state'
  const paths = ['document-operations/old/operation.json', 'variant-generations/request.json']
  const records = paths.map(path => put(`${state}/${path}`, path))
  const before = records.map(path => statSync(path).ino)
  const result = migrateLayout(root, true, idle)
  assert.equal(result.valid, true)
  assert.deepEqual(result.moves.map(move => move.to), [`${state}/artifacts/document-operations`, `${state}/artifacts/variant-generations`])
  for (const [index, path] of paths.entries()) {
    assert.equal(existsSync(records[index]), false)
    const moved = join(root, state, 'artifacts', path)
    assert.equal(readFileSync(moved, 'utf8'), path)
    assert.equal(statSync(moved).ino, before[index])
  }
})

test('分离布局在当前数据根迁移历史回执和测试缓存', t => {
  const { root, put } = fixture(t)
  const repositories = Object.fromEntries(Object.entries(repositoryPathsForLayout(3, true))
    .map(([role, path]) => [role, { url: join(root, path) }]))
  put('.hep/sources.json', JSON.stringify({ directory_layout_version: 3, repositories }))
  const data = 'harness-engineering-platform-data'
  const oldRoot = join(root, 'manager-workspace', data)
  const record = put(`${data}/.hep/state/variant-generations/request.json`, 'variant')
  const cache = put(`${data}/.pytest_cache/cache`, 'cache')
  const inode = statSync(record).ino
  const preview = migrateLayout(root, false, idle)
  assert.equal(preview.valid, true)
  assert.deepEqual(preview.moves.map(move => move.from), [`${data}/.hep/state/variant-generations`, `${data}/.pytest_cache`])
  assert.ok(existsSync(record) && existsSync(cache))
  const result = migrateLayout(root, true, idle)
  assert.equal(result.valid, true)
  assert.equal(statSync(join(root, data, '.hep/state/artifacts/variant-generations/request.json')).ino, inode)
  assert.equal(readFileSync(join(root, '.tmp/cache/pytest/data/cache'), 'utf8'), 'cache')
  assert.equal(existsSync(oldRoot), false)
})
