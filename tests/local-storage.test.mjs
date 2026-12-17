import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { localDirectoryInventory } from '../tools/local-storage.mts'
import { repositoryPaths } from '../tools/hep-lab-space.mts'
import { testScratch } from '../tools/storage.mts'

test('盘点五仓本地目录，报告历史路径和链接，保持文件现场', t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const path of ['.', ...Object.values(repositoryPaths)]) {
    const repo = join(root, path)
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '--quiet', repo])
  }
  const data = join(root, repositoryPaths.data)
  mkdirSync(join(data, '.local'))
  const file = join(data, '.hep/state/account.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '{}')
  symlinkSync(join(data, '.local'), join(data, '.tmp'))
  const inventory = localDirectoryInventory(root)
  assert.equal(inventory.length, 5)
  const directories = inventory.find(item => item.repository === 'data').directories
  assert.ok(directories.some(item => item.name === '.local' && item.kind === 'legacy'))
  assert.ok(directories.some(item => item.name === '.tmp' && item.symlink))
})
