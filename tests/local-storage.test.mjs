import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { localDirectoryInventory } from '../tools/local-storage.mts'
import { repositoryPaths } from '../tools/hep-lab-space.mts'
import { testScratch } from '../tools/storage.mts'

test('盘点旧布局本地目录，报告历史路径和链接，保持文件现场', t => {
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

test('七仓审计、目录盘点和清理保护使用同一来源集合', async t => {
  const { auditWorkspace } = await import('./audit.mts')
  const { gitGuard } = await import('../tools/operation-registry.mts')
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = { control: '.', platform: 'harness-engineering-platform', data: 'harness-engineering-platform-data',
    platform_manager_dsh_home: 'platform-manager-dsh-home', business_agents: 'manager-workspace/business-agents',
    platform_plugins: 'dsh-platform-plugins', business_plugins: 'manager-workspace/dsh-business-plugins' }
  for (const relative of Object.values(paths)) {
    const repo = join(root, relative)
    const git = (...args) => execFileSync('git', ['-C', repo, ...args])
    mkdirSync(join(repo, '.hep'), { recursive: true })
    git('init', '--quiet')
    writeFileSync(join(repo, '.hep/checks.json'), '{}')
    git('add', '.hep/checks.json')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', relative)
  }
  writeFileSync(join(root, '.hep/sources.json'), JSON.stringify({
    directory_layout_version: 3,
    repositories: Object.fromEntries(Object.entries(paths).filter(([name]) => name !== 'control')
      .map(([name, path]) => [name, { url: join(root, path) }])),
  }))
  assert.deepEqual(auditWorkspace(root).repositories.map(r => r.repository).sort(), Object.keys(paths).sort())
  assert.deepEqual(localDirectoryInventory(root).map(r => r.path).sort(), Object.values(paths).map(p => join(root, p)).sort())
  for (const path of [paths.data, paths.platform_plugins, paths.business_plugins]) {
    assert.throws(() => gitGuard(root, join(root, path, '.hep')), /Git 跟踪/)
  }
})
