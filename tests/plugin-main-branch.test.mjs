import assert from 'node:assert/strict'
import test from 'node:test'
import { branch, historicalReleaseBranch } from '../tools/plugin-release-contract.mts'
import { pluginGit, pluginTagBranch, preparePluginSigningTrust, verifyTagWorkspaceSource } from '../tools/plugin-tag.mts'
import fs, { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

test('新签发只接收 main，固定原件仍可回读其原合入分支', () => {
  const lock = JSON.parse(readFileSync(new URL('../.hep/workspace.lock.yaml', import.meta.url), 'utf8'))
  assert.equal(branch, 'main')
  for (const domain of ['platform', 'business']) {
    const prior = lock.pluginSources.tags[domain]
    if (prior.tag === 'plugins-v1.0.0') assert.equal(pluginTagBranch(domain, prior), historicalReleaseBranch)
    assert.equal(pluginTagBranch(domain, { ...prior, objectId: 'a'.repeat(40) }), 'main')
  }
})

test('插件来源提交可前进到文档和签发流程，制包变化仍需新签名', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-plugin-source-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => pluginGit(root, args).toString().trim()
  git('init', '--quiet', '--initial-branch=main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  const commit = (path, data) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), data)
    git('add', '--', path)
    git('commit', '--quiet', '-m', path)
    return git('rev-parse', 'HEAD')
  }
  const base = commit('pnpm-lock.yaml', 'base\n')
  const pin = { tag: 'plugins-v1.0.0', commit: commit('packages/test/signed/package.json', '{}\n'),
    objectId: 'a'.repeat(40), manifestSha256: 'b'.repeat(64) }
  commit('README.md', 'documentation\n')
  const advanced = commit('.github/workflows/plugins.yml', 'workflow\n')
  assert.equal(verifyTagWorkspaceSource(root, advanced, pin), pin.commit)
  const changed = commit('pnpm-lock.yaml', 'changed\n')
  assert.throws(() => verifyTagWorkspaceSource(root, changed, pin), /制包输入已改变.*pnpm-lock.yaml/u)
  git('checkout', '--quiet', '--detach', base)
  const diverged = commit('README.md', 'documentation\n')
  assert.throws(() => verifyTagWorkspaceSource(root, diverged, pin), /提交须包含于当前插件来源/u)
})

test('可信检出收紧来源清单权限，拒绝把未提交的可写内容转为信任配置', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-plugin-trust-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.hep'))
  const path = join(root, '.hep/sources.json')
  const content = '{"pluginPublicationTrust":{}}\n'
  writeFileSync(path, content)
  pluginGit(root, ['init', '--quiet', '--initial-branch=main'])
  pluginGit(root, ['add', '.hep/sources.json'])
  pluginGit(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', '可信配置'])
  chmodSync(path, 0o664)
  writeFileSync(path, '{}\n')
  assert.throws(() => preparePluginSigningTrust(root), /与当前提交不同/u)
  assert.equal(readFileSync(path, 'utf8'), '{}\n')
  writeFileSync(path, content)
  assert.equal(preparePluginSigningTrust(root), true)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(readFileSync(path, 'utf8'), content)
  assert.equal(preparePluginSigningTrust(root), false)

  const next = join(root, '.hep/sources.pending.json')
  const edit = '{"pluginPublicationTrust":{"changed":true}}\n'
  writeFileSync(next, edit)
  chmodSync(path, 0o664)
  const fchmod = fs.fchmodSync
  t.mock.method(fs, 'fchmodSync', (...args) => {
    renameSync(next, path)
    return fchmod(...args)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => preparePluginSigningTrust(root), /准备期间发生变化/u) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
  assert.equal(readFileSync(path, 'utf8'), edit)

  writeFileSync(path, content)
  chmodSync(path, 0o664)
  linkSync(path, next)
  assert.throws(() => preparePluginSigningTrust(root), /必须是独立文件/u)
  assert.equal(statSync(next).mode & 0o777, 0o664)
})
