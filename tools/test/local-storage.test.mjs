import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { cleanLocalStorage, localDirectoryInventory } from '../local-storage.mts'
import { repositoryPaths } from '../hep-lab-space.mts'
import { testScratch } from '../storage.mts'

test('五仓预览和回收暂存与到期缓存，保留本地状态、Git 合同和正在使用的路径', async t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repos = [root, ...Object.values(repositoryPaths).map(path => join(root, path))]
  const put = (repo, path, text = 'fixture') => {
    const file = join(repo, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    return file
  }
  for (const repo of repos) {
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '--quiet', repo])
    for (const name of ['.tmp/work/expired', '.hep/cache/expired']) {
      const file = put(repo, name)
      const ago = new Date(Date.now() - 31 * 86_400_000)
      utimesSync(file, ago, ago)
    }
    put(repo, '.tmp/work/current')
    put(repo, '.hep/state/account.json')
    put(repo, '.hep/checks.json')
  }
  const data = join(root, repositoryPaths.data)
  const running = join(data, '.tmp/commands/running')
  mkdirSync(running, { recursive: true })
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'],
    { env: { ...process.env, TMPDIR: running }, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => child.kill())
  await once(child.stdout, 'data')
  const outside = put(root, '.hep/state/external')
  symlinkSync(outside, join(data, '.tmp/link'))
  const owned = put(data, '.tmp/tracked')
  execFileSync('git', ['-C', data, 'add', '--force', '--', '.tmp/tracked'])
  const preview = cleanLocalStorage(root, { tmp: true, hep: true, automatic: true })
  assert.equal(preview.candidates.length, 10)
  assert.equal(preview.deleted.length, 0)
  const auto = cleanLocalStorage(root, { tmp: true, hep: true, automatic: true, apply: true })
  assert.equal(auto.deleted.length, 10, JSON.stringify(auto.failed))
  assert.equal(existsSync(join(data, '.tmp/work/current')), true)
  const manual = cleanLocalStorage(root, { tmp: true, hep: true, apply: true, repository: 'data' })
  assert.deepEqual(manual.deleted.map(item => item.path).sort(), [join(data, '.tmp/link'), join(data, '.tmp/work/current')])
  assert.equal(manual.retained.some(item => item.path === running), true)
  assert.equal(manual.retained.some(item => item.path === owned), true)
  assert.equal(readFileSync(outside, 'utf8'), 'fixture')
  assert.equal(readFileSync(join(data, '.hep/state/account.json'), 'utf8'), 'fixture')
  assert.equal(readFileSync(join(data, '.hep/checks.json'), 'utf8'), 'fixture')
  assert.equal(localDirectoryInventory(root).length, 5)
})
