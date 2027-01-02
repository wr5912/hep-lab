import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { directory, persistentOutput, testScratch, writePersistentOutput } from '../tools/storage.mts'
import { fileURLToPath } from 'node:url'

function workspace(t) {
  const root = temporaryDirectory(t, 'hep-layout-')
  for (const [dir, file] of [['.hep', 'sources.json'], ['tools', 'hep-lab']]) {
    writeFileSync(join(directory(root, dir, true), file), '{}')
  }
  return root
}

test('持久输出不能通过目录链接跨越临时边界', t => {
  const root = workspace(t)
  const work = testScratch(root)
  symlinkSync(work, join(root, 'alias'))
  assert.throws(() => persistentOutput(root, join(root, 'alias/new/out')), /持久产物/)
  assert.throws(() => persistentOutput(root, join(root, '.tmp/new')), /持久产物/)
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

test('当前工作区入口拒绝旧布局转换并保留历史文件', t => {
  const root = workspace(t)
  const original = join(directory(root, '.hep-lab/operations', true), 'old.json')
  writeFileSync(original, 'archive')
  const cli = fileURLToPath(new URL('../tools/hep-lab-space.mts', import.meta.url))
  const result = spawnSync(process.execPath, [cli, 'migrate-layout', '--root', root], { encoding: 'utf8', timeout: 10000 })
  assert.equal(result.status, 1, result.stderr || result.error?.message)
  assert.match(result.stderr, /未知命令/)
  assert.equal(readFileSync(original, 'utf8'), 'archive')
  assert.equal(existsSync(join(root, '.hep/operations')), false)
  assert.equal(existsSync(new URL('../tools/migrate-layout.mts', import.meta.url)), false)
})
