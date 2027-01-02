import assert from 'node:assert/strict'
import os from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pullRepositories } from '../tools/hep-lab-repos.mts'
import { fixture, git } from './repository-git-fixture.mjs'

test('fetch 失败保留两名开发者的本地身份', t => {
  const f = fixture(t, true)
  t.mock.method(os, 'networkInterfaces', () => ({ eth0: [{ address: '172.16.3.42', family: 'IPv4', internal: false }] }))
  const paths = [f.paths.data, f.paths.platform].map(p => join(f.root, p))
  for (const [i, path] of paths.entries()) {
    git(path, 'config', 'user.name', 'Developer ' + i)
    git(path, 'config', 'user.email', `developer-${i}@example.invalid`)
    git(path, 'config', 'remote.origin.uploadpack', 'false')
  }
  assert.equal(pullRepositories(f.root).ok, false)
  for (const [i, path] of paths.entries()) {
    assert.equal(git(path, 'config', '--local', 'user.name'), 'Developer ' + i)
    assert.equal(git(path, 'config', '--local', 'user.email'), `developer-${i}@example.invalid`)
  }
})
