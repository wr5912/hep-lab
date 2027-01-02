import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { bindPluginConsumers, copyPluginPublicationEvidence, verifyPluginPublications } from '../tools/plugin-publication.mts'
import { archiveFile, reportFile } from '../tools/plugin-release-contract.mts'
import { pluginTestWorkspace, publicationFixture } from './plugin-publication-fixture.mjs'

function fixture(t, options) {
  const root = pluginTestWorkspace(t), materials = publicationFixture(root, options)
  const verify = (evidence = materials.evidence) => verifyPluginPublications(root, evidence, materials.lock, materials.packages)
  return { ...materials, root, verify }
}

test('同批插件发布保留已测归档、报告和两域签名原件', async t => {
  const f = fixture(t)
  const proof = await f.verify()
  assert.deepEqual(proof.binding.packages.map(item => [item.name, item.commit, item.sha256]), f.proofs
    .map(({ manifest }) => [manifest.packages[0].name, manifest.commit, manifest.packages[0].sha256])
    .sort((a, b) => a[0].localeCompare(b[0])))
  const retained = join(f.root, 'retained')
  mkdirSync(retained)
  copyPluginPublicationEvidence(f.evidence, retained, proof)
  assert.deepEqual((await f.verify(retained)).binding, proof.binding)
  assert.throws(() => copyPluginPublicationEvidence(f.evidence, retained, proof), { code: 'EEXIST' })
})

test('发布介质携带公共 Runtime 锁，真实归档的依赖声明须与已审源码一致', async t => {
  const root = pluginTestWorkspace(t)
  const { evidence, lock, packages } = publicationFixture(root, { businessRuntime: { zod: '4.6.6' } })
  const verify = () => verifyPluginPublications(root, evidence, lock, packages)
  const { binding } = await verify()
  assert.deepEqual(binding.packages.find(item => item.domain === 'business').sharedRuntime, { zod: '4.6.6' })
  const business = packages.find(item => item.domain === 'business')
  business.dependencies.zod = '^4.0.0'
  await assert.rejects(verify(), /发布归档的依赖范围与已审源码不同.*zod/)
})

test('重签仍须匹配测试归档、仓库审批人和运行批次', async t => {
  const f = fixture(t), { manifest, report, receipt } = f.proofs[0]
  report.commit = 'd'.repeat(40)
  f.save()
  await assert.rejects(f.verify(), /缺少当前批次的通过测试报告/)
  report.commit = manifest.commit
  report.archiveTests = 'failed'
  f.save()
  await assert.rejects(f.verify(), /缺少当前批次的通过测试报告/)
  report.archiveTests = 'passed'
  const archive = report.packages[0]
  archive.sha256 = 'd'.repeat(64)
  f.save()
  await assert.rejects(f.verify(), /测试报告与归档清单不同/)
  archive.sha256 = manifest.packages[0].sha256
  receipt.approval.reviewerId++
  f.save()
  await assert.rejects(f.verify(), /缺少对应仓库、批次和审批人/)
  receipt.approval.reviewerId--
  receipt.runId++
  f.save()
  await assert.rejects(f.verify(), /缺少对应仓库、批次和审批人/)
})

test('发布证明须来自登记的仓库和工作流提交', async t => {
  const f = fixture(t), [platform, business] = f.proofs
  const id = platform.certificateId
  platform.certificateId = business.certificateId
  f.save()
  await assert.rejects(f.verify(), /缺少对应仓库、批次和审批人/)
  platform.certificateId = id
  f.save()
  f.configuration.pluginPublicationTrust.workflowCommits.platform = business.signer
  f.saveTrust()
  await assert.rejects(f.verify(), /缺少对应仓库、批次和审批人/)
})

test('同名版本不同字节、测试原件变更及链接路径均拒绝', async t => {
  const f = fixture(t), { directory, manifest } = f.proofs[0]
  const archive = join(f.evidence, archiveFile(manifest.packages[0].sha256))
  const original = readFileSync(archive), changed = Buffer.from(original)
  changed[0] ^= 1
  writeFileSync(archive, changed)
  await assert.rejects(f.verify(), /归档字节与已测 SHA-256 不符/)
  writeFileSync(archive, original)
  const report = join(directory, reportFile), reportBytes = readFileSync(report)
  writeFileSync(report, '测试输出被改动')
  await assert.rejects(f.verify(), /测试报告摘要不同/)
  writeFileSync(report, reportBytes)
  renameSync(archive, `${archive}.original`)
  symlinkSync(`${archive}.original`, archive)
  await assert.rejects(f.verify(), /须为现有实体文件/)
  chmodSync(join(f.root, '.hep/sources.json'), 0o666)
  await assert.rejects(f.verify(), /不得由其他用户写入/)
})

test('锁定的插件必须属于权威来源和选装依赖闭包', async t => {
  const f = fixture(t)
  const [platform, business] = f.lock.published
  f.lock.platform.scope = '@other'
  await assert.rejects(f.verify(), /命名空间及提交/)
  f.lock.platform.scope = '@hep-platform'
  f.lock.published.push(platform)
  await assert.rejects(f.verify(), /重复的插件制品锁/)
  f.lock.published.pop()
  f.packages.push({ name: '@hep-platform/utility', version: platform.version, domain: 'platform' })
  f.packages.find(item => item.name === business.name).dependencies['@hep-platform/utility'] = platform.version
  await assert.rejects(f.verify(), /遗漏选装的插件依赖/)
})

test('逐目标核对原顺序和公开依赖，拒绝跨域选装', async t => {
  const f = fixture(t)
  const proof = await f.verify()
  const [platform, business] = f.lock.published.map(item => item.name)
  f.lock.publicPlatformPackages = [platform]
  f.lock.consumers = { platform: [platform], management: [platform], 'business:fixture': [business] }
  const selection = bindPluginConsumers(proof, f.lock, f.packages)
  assert.deepEqual(selection.consumers['business:fixture'], { roots: [business], packages: [platform, business] })
  assert.deepEqual(selection.publicPlatformPackages, [platform])
  f.lock.consumers.management = [business]
  assert.throws(() => bindPluginConsumers(proof, f.lock, f.packages), /超出 management 的发布范围/)
  f.lock.consumers.management = [platform]
  f.lock.publicPlatformPackages = []
  assert.throws(() => bindPluginConsumers(proof, f.lock, f.packages), /超出 business:fixture 的发布范围/)
  f.lock.publicPlatformPackages = [business]
  assert.throws(() => bindPluginConsumers(proof, f.lock, f.packages), /平台公开包范围须由平台插件仓/u)
})

test('业务 Profile 安装直接选中的库，仅把声明原生 Bundle 的包加入装载顺序', async t => {
  const f = fixture(t, { businessBundle: false })
  const [platform, library] = f.lock.published.map(item => item.name)
  f.lock.publicPlatformPackages = [platform]
  f.lock.consumers = { platform: [platform], management: [], 'business:fixture': [library, platform], 'business:library': [library] }
  const selection = bindPluginConsumers(await f.verify(), f.lock, f.packages)
  assert.deepEqual(selection.consumers['business:fixture'], { roots: [platform], packages: [platform, library] })
  assert.deepEqual(selection.consumers['business:library'], { roots: [], packages: [platform, library] })
})

test('宿主选装仅含库时在打包预检报告缺少原生 Bundle', async t => {
  const f = fixture(t, { platformBundle: false })
  const [library, business] = f.lock.published.map(item => item.name)
  f.lock.publicPlatformPackages = [library]
  f.lock.consumers = { platform: [library], management: [], 'business:fixture': [business] }
  const proof = await f.verify()
  assert.throws(() => bindPluginConsumers(proof, f.lock, f.packages), /宿主插件选装须包含原生 DSH Bundle：platform/)
})

function buildAndTestCommit(root, source, revision, git) {
  const directory = join(root, revision)
  mkdirSync(directory)
  const archive = join(directory, 'plugin.tgz')
  const commit = git('rev-parse', 'HEAD')
  execFileSync('git', ['-C', source, 'archive', '--format=tar.gz', `--output=${archive}`, commit])
  execFileSync('tar', ['-xzf', archive, '-C', directory])
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--test', join(directory, 'package/label.test.mjs')], { env })
  return { path: archive, commit, status: result.status, report: result.stdout }
}

test('从修复前失败的 Git 提交复现，发布通过测试的同一份归档', async t => {
  const root = pluginTestWorkspace(t), source = join(root, 'business-source')
  mkdirSync(join(source, 'package'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Plugin Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'core.hooksPath', '/dev/null')
  writeFileSync(join(source, 'package/package.json'), JSON.stringify({ name: '@hep-business/fixture', version: '1.0.0', type: 'module' }))
  writeFileSync(join(source, 'package/label.test.mjs'), `import assert from 'node:assert/strict'
import { label } from './label.js'
assert.equal(label('  ready  '), 'ready')\n`)
  const update = code => {
    writeFileSync(join(source, 'package/label.js'), `export const label = value => ${code}\n`)
    git('add', '.')
    git('commit', '-qm', '业务标签规范化')
  }
  update('value')
  const failing = buildAndTestCommit(root, source, 'before', git)
  assert.equal(failing.status, 1)
  assert.match(failing.report.toString(), /AssertionError/)
  update('value.trim()')
  const fixed = buildAndTestCommit(root, source, 'fixed', git)
  assert.equal(fixed.status, 0)
  assert.notEqual(failing.commit, fixed.commit)
  const f = publicationFixture(root, { businessCommit: fixed.commit, businessArtifact: fixed })
  const verified = await verifyPluginPublications(root, f.evidence, f.lock, f.packages)
  const published = verified.binding.packages.find(item => item.domain === 'business')
  assert.equal(published.commit, fixed.commit)
  assert.deepEqual(readFileSync(join(f.evidence, archiveFile(published.sha256))), readFileSync(fixed.path))
  const report = JSON.parse(readFileSync(join(f.evidence, 'business', reportFile), 'utf8'))
  assert.equal(report.output, fixed.report.toString())
})
