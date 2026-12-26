import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { gitTagFixture } from './signed-tag-fixture.mjs'
import { verifyPluginTag } from '../tools/plugin-tag.mts'
import { testScratch } from '../tools/storage.mts'

test('插件签名对象离线核对版本、提交、仓库和允许的 SSH 公钥', t => {
  const scratch = testScratch()
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const repo = join(scratch, 'repo')
  mkdirSync(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  git('init', '--quiet')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'plugin')
  const fixture = gitTagFixture(scratch, repo, 'platform')
  assert.doesNotThrow(() => verifyPluginTag('platform', fixture.source, fixture.raw, [fixture.key]))
  assert.throws(() => verifyPluginTag('business', fixture.source, fixture.raw, [fixture.key]), /登记仓库/)
  assert.throws(() => verifyPluginTag('platform', { ...fixture.source, commit: 'a'.repeat(40) }, fixture.raw, [fixture.key]), /登记仓库/)
  assert.throws(() => verifyPluginTag('platform', { ...fixture.source, tag: 'plugins-v9.9.9' }, fixture.raw, [fixture.key]), /登记仓库/)
  assert.throws(() => verifyPluginTag('platform', { ...fixture.source, objectId: 'b'.repeat(40) }, fixture.raw, [fixture.key]), /锁定身份/)
  const different = join(scratch, 'different')
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', different])
  const key = readFileSync(different + '.pub', 'utf8').trim().split(' ').slice(0, 2).join(' ')
  assert.throws(() => verifyPluginTag('platform', fixture.source, fixture.raw, [key]), /不受信/)
  assert.throws(() => verifyPluginTag('platform', fixture.source, Buffer.from(fixture.source.commit), [fixture.key]), /签名附注标签/)
})
