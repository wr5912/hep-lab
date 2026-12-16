import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { temporaryDirectory } from '../harness-engineering-platform/platform/testkit/index.mts'
import { cleanTmp, directory, persistentOutput, testScratch, writePersistentOutput } from '../tools/storage.mts'
import { migrateLayout } from '../tools/migrate-layout.mts'

function workspace(t) {
  const root = temporaryDirectory(t, 'hep-layout-')
  for (const [dir, file] of [['.hep', 'sources.json'], ['tools', 'hep-lab']]) {
    writeFileSync(join(directory(root, dir, true), file), '{}')
  }
  return root
}

test('临时清理按最新写入时间和用途预览，跳过未管理目录、链接、工作树及占用文件，每天自动运行一次', t => {
  const root = workspace(t)
  const now = Date.now(), day = 86400000
  function make(name, age, file = 'data') {
    const path = directory(root, '.tmp/' + name, true), data = join(path, file)
    writeFileSync(data, 'test')
    const old = new Date(now - age * day)
    utimesSync(data, old, old)
    utimesSync(path, old, old)
    return data
  }
  make('work/test-old', 8)
  make('cache/pytest/platform', 31)
  make('cache/pytest/data', 8)
  make('work/unmanaged', 9)
  make('work/clone-git', 10, '.git')
  const recent = make('work/test-recent', 8)
  writeFileSync(recent, 'new')
  symlinkSync(join(root, '.hep'), join(root, '.tmp/work/test-link'))
  const fd = openSync(make('work/test-open', 10), 'r')
  t.after(() => closeSync(fd))
  const expected = ['.tmp/work/test-old', '.tmp/cache/pytest/platform']
  assert.deepEqual(cleanTmp(root).candidates.map(item => item.path), expected)
  assert.deepEqual(cleanTmp(root, true, true, now).removed, expected)
  make('work/bootstrap-later', 9)
  assert.equal(cleanTmp(root, true, true, now), undefined)
  assert.deepEqual(cleanTmp(root, true, true, now + day).removed, ['.tmp/work/bootstrap-later'])
  rmSync(join(root, '.tmp'), { recursive: true })
  assert.ok(existsSync(testScratch(root)))
  assert.ok(existsSync(join(root, '.hep/sources.json')))
})

test('持久输出和清理都不能通过目录链接跨越临时边界', t => {
  const root = workspace(t)
  const work = testScratch(root)
  symlinkSync(work, join(root, 'alias'))
  assert.throws(() => persistentOutput(root, join(root, 'alias/new/out')), /持久产物/)
  assert.throws(() => persistentOutput(root, join(root, '.tmp/new')), /持久产物/)
  symlinkSync(join(root, '.hep'), join(root, '.tmp/cache'))
  assert.throws(() => cleanTmp(root, true), /链接/)
})

test('回执在工作区暂存后发布，签发冲突保留原文件并清理本次暂存', t => {
  const root = workspace(t)
  const target = join(root, '.hep', 'acceptance.json')
  writePersistentOutput(root, target, 'first')
  writePersistentOutput(root, target, 'updated')
  assert.throws(() => writePersistentOutput(root, target, 'racing', true), { code: 'EEXIST' })
  assert.equal(readFileSync(target, 'utf8'), 'updated')
  assert.deepEqual(readdirSync(join(root, '.tmp', 'work')), [])
  assert.deepEqual(readdirSync(join(root, '.hep')).sort(), ['acceptance.json', 'sources.json'])
})

test('迁移拒绝非控制仓和冲突，预览不创建目标，保留未知历史数据且支持重入', t => {
  const root = workspace(t)
  assert.throws(() => migrateLayout(join(root, 'tools'), true), /控制仓/)
  for (const path of ['.hep-lab/operations/old', '.local/toolchain', '.local/plans', '.pytest_cache', '.hep/operations/current']) {
    writeFileSync(join(directory(root, path, true), 'data'), path)
  }
  const target = join(root, '.hep/operations/old')
  mkdirSync(target)
  assert.throws(() => migrateLayout(root, true), /目标已存在/)
  assert.ok(existsSync(join(root, '.local/plans')))
  rmSync(target, { recursive: true })
  assert.equal(migrateLayout(root).moves.length, 4)
  assert.equal(existsSync(join(root, '.tmp')), false)
  assert.equal(migrateLayout(root, true).valid, true)
  assert.equal(readFileSync(join(target, 'data'), 'utf8'), '.hep-lab/operations/old')
  assert.ok(existsSync(join(root, '.hep/operations/legacy/local/plans/data')))
  assert.ok(existsSync(join(root, '.tmp/cache/pytest/default/data')))
  assert.ok(existsSync(join(root, '.hep/toolchain/data')))
  assert.deepEqual(migrateLayout(root, true).moves, [])
  directory(root, '.local/tree', true)
  writeFileSync(join(root, '.local/tree/.git'), 'gitdir: elsewhere')
  assert.throws(() => migrateLayout(root, true), /git worktree move/)
})
