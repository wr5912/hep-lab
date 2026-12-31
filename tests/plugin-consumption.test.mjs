import assert from 'node:assert/strict'
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pluginGit } from '../tools/plugin-tag.mts'
import { verifyBusinessPluginConsumption, businessPluginGitSource } from '../tools/plugin-consumption.mts'
import { verifyPluginPublications } from '../tools/plugin-publication.mts'
import { digest } from '../tools/plugin-release-contract.mts'
import { makeTaggedFixture, pluginTestWorkspace, publicationFixture, writeBusinessCopies, writePluginSource } from './plugin-publication-fixture.mjs'

async function fixture(t) {
  const root = pluginTestWorkspace(t)
  const repositories = {}, commits = {}
  for (const domain of ['platform', 'business']) {
    const source = join(root, domain)
    repositories[domain] = source
    writePluginSource(source, domain)
    pluginGit(source, ['init', '--quiet'])
    pluginGit(source, ['add', '.'])
    pluginGit(source, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', '插件来源'])
    commits[domain] = pluginGit(source, ['rev-parse', 'HEAD']).toString().trim()
  }
  const originals = publicationFixture(root, { platformCommit: commits.platform, businessCommit: commits.business })
  const signed = makeTaggedFixture(root, originals, repositories)
  originals.configuration.pluginPublicationTrust.sshSigningKeys = signed.keys
  originals.saveTrust()
  const verifyPublications = () => verifyPluginPublications(root, originals.evidence, signed.lock, originals.packages)
  const publication = await verifyPublications()
  const archive = publication.archives.find(item => item.domain === 'business')
  const business = join(root, 'agents-source')
  const copies = writeBusinessCopies(business, 'fixture', archive)
  originals.configuration.pluginPublicationTrust.businessCopies = copies.rules
  originals.saveTrust()
  pluginGit(business, ['init', '--quiet'])
  const commit = () => {
    pluginGit(business, ['add', '-A'])
    pluginGit(business, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', '业务制品声明'])
    return pluginGit(business, ['rev-parse', 'HEAD']).toString().trim()
  }
  const good = commit()
  const verify = (head = good) => verifyBusinessPluginConsumption(root, businessPluginGitSource(business, head), publication)
  return { root, archive, verifyPublications, copies, commit, verify, originals, signed }
}

test('读取正式签名归档和业务提交的实际消费，拒绝被篡改的工作树登记与字节', async t => {
  const f = await fixture(t)
  assert.equal(f.verify().length, 2)
  const copy = join(f.copies.directory, 'index.js')
  const raw = readFileSync(copy), checksums = readFileSync(f.copies.sums)
  writeFileSync(copy, 'export const domain = "临时构建"\n')
  assert.throws(() => f.verify(f.commit()), /实际文件与签名归档不同/)
  writeFileSync(f.copies.sums, checksums.toString().replace(digest(raw), digest(readFileSync(copy))))
  assert.throws(() => f.verify(f.commit()), /声明摘要与签名归档不同/)
  assert.equal(f.verify().length, 2)
})

test('拒绝缺少签发来源、删除部分消费文件声明及归档缺失', async t => {
  const f = await fixture(t)
  f.copies.rules.fixture['fixture.SHA256SUMS'].package = '@hep-business/unsigned'
  f.originals.saveTrust()
  assert.throws(() => f.verify(), /尚未签发的插件/)
  f.copies.rules.fixture['fixture.SHA256SUMS'].package = f.archive.name
  f.originals.saveTrust()
  const manifest = JSON.parse(readFileSync(f.copies.manifest))
  manifest.groups[0].files.pop()
  writeFileSync(f.copies.manifest, JSON.stringify(manifest))
  assert.throws(() => f.verify(f.commit()), /文件集合与签名归档不同/)
  rmSync(f.archive.path)
  await assert.rejects(f.verifyPublications(), /须为现有实体文件/)
})

test('以本地临时归档替换正式原件会被阻断', async t => {
  const f = await fixture(t)
  writeFileSync(f.archive.path, Buffer.alloc(f.archive.bytes, 0x61))
  await assert.rejects(f.verifyPublications(), /归档字节与已测 SHA-256 不符/)
  assert.throws(() => f.verify(), /已核验插件归档发生变化/)
})

test('直接核对正式归档时从当前提交确认来源清单并收紧权限', async t => {
  const f = await fixture(t)
  const path = join(f.root, '.hep/sources.json')
  pluginGit(f.root, ['init', '--quiet'])
  pluginGit(f.root, ['add', '.hep/sources.json'])
  pluginGit(f.root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', '可信配置'])
  chmodSync(path, 0o664)
  assert.equal((await f.verifyPublications()).archives.length, 2)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('离线归档即使重新冻结清单摘要，也不能省略主线检出证明', async t => {
  const f = await fixture(t)
  const pin = f.signed.lock.tags.business
  const dir = join(f.originals.evidence, 'business')
  const path = join(dir, 'plugin-manifest.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  delete pin.merge
  delete manifest.merge.checkout
  const bytes = JSON.stringify(manifest)
  pin.manifestSha256 = digest(bytes)
  writeFileSync(path, bytes)
  writeFileSync(f.originals.indexPath, JSON.stringify({ schemaVersion: 3, tags: f.signed.lock.tags }))
  await assert.rejects(f.verifyPublications(), /主线签名标签缺少归档检出证据/u)
})
