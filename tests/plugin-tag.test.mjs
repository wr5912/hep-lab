import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { gitTagFixture } from './signed-tag-fixture.mjs'
import { pluginCheckoutFromLog, verifiedCheckoutTree } from '../tools/plugin-checkout-proof.mts'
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

test('源码检出证据来自指定 PR 的首个 source 步骤和实际 HEAD', () => {
  const sha = 'a'.repeat(40), other = 'b'.repeat(40), action = 'c'.repeat(40)
  const checkout = `[command]/usr/bin/git checkout --progress --force refs/remotes/pull/9/merge`
  const rows = [
    `##[group]Run actions/checkout@${action}`,
    '  path: source',
    'Syncing repository: wr5912/dsh-business-plugins',
    `[command]/usr/bin/git -c protocol.version=2 fetch --depth=1 origin +${sha}:refs/remotes/pull/9/merge`,
    checkout,
    '[command]/usr/bin/git log -1 --format=%H',
    sha,
    `##[group]Run actions/checkout@${action}`,
    '  path: plugin-tool',
    'Syncing repository: wr5912/hep-lab',
    '[command]/usr/bin/git log -1 --format=%H',
    other,
  ]
  const log = values => values.map(line => '2026-12-31T04:20:49.0000000Z ' + line).join('\n')
  const read = (lines, pr = 9) => pluginCheckoutFromLog(log(lines), 'wr5912/dsh-business-plugins', pr)
  assert.equal(read(rows), sha)
  assert.equal(read(rows, 8), undefined)
  assert.equal(read(rows.map(line => line === sha ? other : line)), undefined)
  assert.equal(read(rows.map(line => line === '  path: source' ? '  path: unrelated' : line)), undefined)
  assert.equal(read(rows.filter(line => line !== checkout)), undefined)
})

test('离线复验两个 Git 原对象、PR 第二父提交及签发树', () => {
  const base = 'b'.repeat(40), head = 'c'.repeat(40), tree = 'd'.repeat(40)
  function commit(tree, parents) {
    const body = Buffer.from(`tree ${tree}\n${parents.map(p => 'parent ' + p + '\n').join('')}author Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000\n\nfixture\n`)
    return { sha: createHash('sha1').update(`commit ${body.length}\0`).update(body).digest('hex'), object: body.toString('base64') }
  }
  const checkout = commit(tree, [base, head]), source = commit(tree, [base])
  const proof = { commit: checkout.sha, object: checkout.object, sourceObject: source.object,
    run: 1, attempt: 1, step: 2, workflow: 'e'.repeat(40) }
  assert.equal(verifiedCheckoutTree(proof, head, source.sha), tree)
  assert.throws(() => verifiedCheckoutTree(proof, base, source.sha), /第二父提交/u)
  assert.throws(() => verifiedCheckoutTree(proof, head, head), /提交 ID 不符/u)
  const different = commit('f'.repeat(40), [base])
  assert.throws(() => verifiedCheckoutTree({ ...proof, sourceObject: different.object }, head, different.sha), /代码树不同/u)
})
