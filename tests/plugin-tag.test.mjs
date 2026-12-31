import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gitTagFixture } from './signed-tag-fixture.mjs'
import { repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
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

test('签发入口在访问远端前拒绝遗漏仓库绑定和使用未登记密钥的签名标签', t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = repositoryPathsForLayout(3, true)
  const repo = join(root, paths.business_plugins)
  mkdirSync(repo, { recursive: true })
  const git = (directory, ...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid']
  git(repo, 'init', '--quiet')
  git(repo, ...identity, 'commit', '--quiet', '--allow-empty', '-m', '插件源码')
  const url = 'https://github.com/wr5912/dsh-business-plugins.git'
  git(repo, 'remote', 'add', 'origin', url)
  const accepted = gitTagFixture(root, repo, 'business')
  const unregistered = join(root, 'unregistered')
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', unregistered])
  const sign = (tag, signer, message) => git(repo, ...identity, '-c', 'gpg.format=ssh', '-c',
    `user.signingkey=${signer}`, 'tag', '-s', tag, '-m', message)
  sign('plugins-v1.1.0', accepted.signingKeyPath, '业务插件签发')
  sign('plugins-v1.1.1', unregistered, 'repository=wr5912/dsh-business-plugins')
  const sources = Object.fromEntries(Object.keys(paths).map(name => [name, { url }]))
  mkdirSync(join(root, '.hep'))
  const policyPath = join(root, '.hep/sources.json')
  const policy = JSON.stringify({ directory_layout_version: 3, repositories: sources,
    pluginPublicationTrust: { sshSigningKeys: { business: [accepted.key] } } })
  writeFileSync(policyPath, policy, { mode: 0o600 })
  git(root, 'init', '--quiet')
  git(root, 'add', '.hep/sources.json')
  git(root, ...identity, 'commit', '--quiet', '-m', '登记受信签发公钥')

  const bin = join(root, 'bin'), marker = join(root, 'remote-reached')
  mkdirSync(bin)
  const original = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'git'), '#!' + process.execPath + '\n' + `
const { spawnSync } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
const remote = args.find(arg => ['fetch', 'push', 'ls-remote'].includes(arg))
if (remote) {
  writeFileSync(${JSON.stringify(marker)}, remote)
  process.exit(37)
}
process.exit(spawnSync(${JSON.stringify(original)}, args, { stdio: 'inherit' }).status ?? 1)
`, { mode: 0o700 })
  const cli = fileURLToPath(new URL('../tools/plugin-tag-publish.mts', import.meta.url))
  const publish = tag => spawnSync(process.execPath, [cli, root, 'business', tag],
    { env: { ...process.env, PATH: bin + ':' + process.env.PATH }, encoding: 'utf8' })
  for (const [tag, reason] of [['plugins-v1.1.0', /附注首行应为 repository=/u], ['plugins-v1.1.1', /签名不受信/u]]) {
    const result = publish(tag)
    assert.equal(result.status, 1)
    assert.match(result.stderr, reason)
    assert.equal(existsSync(marker), false)
  }
  writeFileSync(policyPath, policy + '\n')
  assert.match(publish(accepted.source.tag).stderr, /签发须使用控制仓已提交的信任登记/u)
  assert.equal(existsSync(marker), false)
  writeFileSync(policyPath, policy)
  assert.equal(publish(accepted.source.tag).status, 1)
  assert.equal(readFileSync(marker, 'utf8'), 'fetch', '有效标签继续进入主线归档检查')
})

test('签发推送和回读使用受控 Git 环境并固定已验标签对象', t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo'), remote = join(root, 'remote'), other = join(root, 'other')
  for (const directory of [repo, remote, other]) mkdirSync(directory)
  const git = (directory, ...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid']
  git(repo, 'init', '--quiet')
  git(repo, ...identity, 'commit', '--quiet', '--allow-empty', '-m', '已核验的源码')
  git(remote, 'init', '--quiet', '--bare')
  git(other, 'init', '--quiet', '--bare')
  git(repo, 'config', `url.${pathToFileURL(other).href}.pushInsteadOf`, 'hep-plugin-tag-')
  const fixture = gitTagFixture(root, repo, 'business')
  const { source } = fixture
  git(repo, 'update-ref', `refs/heads/${source.objectId}`, source.commit)
  const entry = new URL('../tools/plugin-tag-publish.mts', import.meta.url)
  const publish = tag => spawnSync(process.execPath, ['--input-type=module', '-e', `
import { pushVerifiedTag } from ${JSON.stringify(entry.href)}
pushVerifiedTag(process.argv[1], process.argv[2], JSON.parse(process.argv[3]))
`, repo, pathToFileURL(remote).href, JSON.stringify(tag)], { encoding: 'utf8', env: {
    ...process.env, GIT_DIR: other, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow',
    GIT_CONFIG_VALUE_0: 'never',
  } })
  const refs = directory => git(directory, 'for-each-ref', '--format=%(objectname) %(refname)')
  const original = publish(source)
  assert.equal(original.status, 0, original.stderr)
  assert.equal(refs(remote), `${source.objectId} refs/tags/${source.tag}`)
  assert.equal(refs(other), '')
  git(repo, ...identity, '-c', 'gpg.format=ssh', '-c', `user.signingkey=${fixture.signingKeyPath}`, 'tag', '-fs',
    source.tag, '-m', 'repository=wr5912/dsh-business-plugins\n\n第二份签名', source.commit)
  const next = { ...source, objectId: git(repo, 'rev-parse', `refs/tags/${source.tag}^{tag}`) }
  assert.notEqual(source.objectId, next.objectId)
  const rejected = publish(next)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /already exists|would clobber/u)
  assert.equal(refs(remote), `${source.objectId} refs/tags/${source.tag}`)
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
