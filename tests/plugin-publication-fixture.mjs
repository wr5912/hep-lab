import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { archiveFile, branch, bundleFile, digest, environment, json, manifestFile, predicateType, ref,
  releaseTag, reportFile, repositories, reviewerId, signerWorkflow } from '../tools/plugin-release-contract.mts'
import { pluginGithubCli, pluginTrustedRoot } from '../tools/plugin-publication.mts'
import { gitTagFixture } from './signed-tag-fixture.mjs'
import { pluginNodeVersion, pluginPnpmVersion } from '../tools/plugin-build.mts'
import { testScratch } from '../tools/storage.mts'

const writeProof = (path, value) => writeFileSync(path, value, { mode: 0o600 })

export function writePluginSource(root, domain) {
  const directory = 'packages/bundle/fixture'
  const name = `@hep-${domain}/fixture`
  const dependencies = domain === 'business' ? { '@hep-platform/fixture': '1.0.0' } : {}
  const locked = Object.fromEntries(Object.entries(dependencies).map(([key, version]) => [key, { specifier: version, version }]))
  mkdirSync(join(root, directory), { recursive: true })
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*/*"]\n')
  writeFileSync(join(root, 'pnpm-lock.yaml'), json({ lockfileVersion: '9.0', importers: { [directory]: { dependencies: locked } } }))
  writeFileSync(join(root, directory, 'package.json'), json({
    name, version: '1.0.0', exports: './index.js', dependencies, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(root, directory, 'index.js'), `export const domain = '${domain}'\n`)
  writeFileSync(join(root, directory, 'cordis.patch.yml'), '[]\n')
}

function packageFixture(stage, domain, name, version, dependencies, nativeBundle) {
  const archive = join(stage, 'package.tgz')
  mkdirSync(join(stage, 'package'))
  const manifest = { name, version, exports: './index.js', dependencies }
  if (nativeBundle) {
    manifest.dsh = { bundle: { patch: './cordis.patch.yml' } }
    writeFileSync(join(stage, 'package/cordis.patch.yml'), '[]\n')
  }
  writeFileSync(join(stage, 'package/package.json'), json(manifest))
  writeFileSync(join(stage, 'package/index.js'), `export const domain = '${domain}'\n`)
  execFileSync('tar', ['-czf', archive, '-C', stage, 'package'])
  return archive
}

export function publicationFixture(root, { evidence = join(root, 'plugin-evidence'), platformCommit = 'a'.repeat(40),
  businessCommit = 'b'.repeat(40), businessArtifact, businessRuntime = {}, businessBundle = true, platformBundle = true } = {}) {
  const workflowCommits = { platform: 'a'.repeat(40), business: 'b'.repeat(40) }
  const configuration = { repositories: {}, pluginPublicationTrust: { workflowCommits } }
  const lock = { published: [], releases: {} }, packages = [], proofs = []
  configuration.pluginPublicationTrust.historicalReleases = lock.releases
  const indexPath = join(evidence, 'plugin-publications.json')
  for (const [domain, commit] of [['platform', platformCommit], ['business', businessCommit]]) {
    const name = `@hep-${domain}/fixture`, version = '1.0.0', repository = repositories[domain]
    const origin = `https://github.com/${repository.name}.git`
    const supplied = domain === 'business' ? businessArtifact : undefined
    const sharedRuntime = domain === 'business' ? businessRuntime : {}
    const dependencies = domain === 'business' && !supplied ? { '@hep-platform/fixture': version, ...sharedRuntime } : {}
    const nativeBundle = domain === 'business' ? businessBundle : platformBundle
    const directory = join(evidence, domain)
    mkdirSync(directory, { recursive: true })
    const stage = supplied ? undefined : testScratch(root)
    let sha256, bytes
    try {
      const archive = supplied?.path ?? packageFixture(stage, domain, name, version, dependencies, nativeBundle)
      sha256 = digest(readFileSync(archive))
      bytes = statSync(archive).size
      const published = join(evidence, archiveFile(sha256))
      if (supplied) copyFileSync(archive, published)
      else renameSync(archive, published)
      chmodSync(published, 0o600)
    } finally {
      if (stage) rmSync(stage, { recursive: true, force: true })
    }
    configuration.repositories[`${domain}_plugins`] = { url: origin, ref: branch }
    lock[domain] = { commit, origin, scope: `@hep-${domain}` }
    lock.published.push({ name, version, sha256 })
    packages.push({ name, version, domain, dependencies, ...(Object.keys(sharedRuntime).length && { sharedRuntime }) })
    const tag = releaseTag(commit), repositoryId = repository.id, runId = proofs.length + 1, attempt = 1
    const manifest = { schemaVersion: 2, repository: repository.name, repositoryId, ref, commit, tag, runId, attempt,
      changes: [], packages: [{ name, version, sha256, bytes }] }
    const report = { schemaVersion: 2, repositoryId, commit, runId, attempt, packages: structuredClone(manifest.packages),
      result: 'passed', archiveInstall: 'offline', sourceTests: 'passed', archiveTests: 'passed', output: supplied?.report.toString() }
    const receipt = { repositoryId, commit, tag, runId, attempt, releaseId: runId,
      approval: { reviewerId, environment, environmentId: runId },
      artifact: { id: runId, sha256: 'c'.repeat(64) }, releaseAttestation: 'verified' }
    proofs.push({ domain, directory, manifest, report, receipt, signer: workflowCommits[domain], certificateId: repositoryId })
  }
  const sources = join(root, '.hep/sources.json')
  mkdirSync(dirname(sources), { recursive: true })
  const saveTrust = () => writeProof(sources, json(configuration))
  const save = () => {
    for (const { domain, directory, manifest, report, receipt, signer, certificateId } of proofs) {
      if (domain === 'business') manifest.platform ??= lock.releases.platform
      const reportText = json(report)
      manifest.testReportSha256 = digest(Buffer.from(reportText))
      const manifestText = json(manifest), manifestSha256 = digest(Buffer.from(manifestText))
      lock.releases[domain] = { id: receipt.releaseId, commit: manifest.commit, tag: manifest.tag, manifestSha256 }
      writeProof(join(directory, manifestFile), manifestText)
      writeProof(join(directory, reportFile), reportText)
      writeProof(join(directory, bundleFile), json({ manifestSha256, repository: manifest.repository, commit: manifest.commit,
        signer, certificateId, receipt }))
    }
    writeProof(indexPath, json({ schemaVersion: 2, releases: lock.releases }))
    saveTrust()
  }
  const cli = join(root, pluginGithubCli), trustedRoot = join(root, pluginTrustedRoot)
  mkdirSync(dirname(cli), { recursive: true })
  writeProof(trustedRoot, '测试可信根\n')
  // 这里只替换 GitHub CLI 的验签进程边界，冻结归档及其检查使用真实数据。
  writeFileSync(cli, '#!' + process.execPath + '\n' + `
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createHash } = require('node:crypto')
const [command, action, file, ...flags] = process.argv.slice(2)
const at = flag => flags[flags.indexOf(flag) + 1]
assert.deepEqual([command, action], ['attestation', 'verify'])
assert.equal(at('--custom-trusted-root'), ${JSON.stringify(trustedRoot)})
assert.equal(at('--source-ref'), ${JSON.stringify(ref)})
assert.equal(at('--signer-workflow'), ${JSON.stringify(signerWorkflow)})
assert.equal(at('--predicate-type'), ${JSON.stringify(predicateType)})
assert.equal(at('--format'), 'json')
assert.ok(flags.includes('--deny-self-hosted-runners'))
const proof = JSON.parse(readFileSync(at('--bundle'), 'utf8'))
const subject = createHash('sha256').update(readFileSync(file)).digest('hex')
if (proof.manifestSha256 !== subject || proof.repository !== at('--repo')
    || proof.commit !== at('--source-digest') || proof.signer !== at('--signer-digest')) {
  console.log('[]')
} else {
  console.log(JSON.stringify([{ verificationResult: {
    signature: { certificate: { sourceRepositoryIdentifier: String(proof.certificateId) } },
    statement: { predicate: proof.receipt },
  } }]))
}
`, { mode: 0o700 })
  saveTrust()
  save()
  return { evidence, indexPath, configuration, lock, packages, proofs, save, saveTrust }
}

export function pluginTestWorkspace(t) {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function checkoutProof(repository, commit) {
  const git = (...args) => execFileSync('git', ['-C', repository, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    ...args], { encoding: 'utf8' }).trim()
  const tree = git('rev-parse', commit + '^{tree}')
  const head = git('commit-tree', tree, '-m', 'PR 来源')
  const checkout = git('commit-tree', tree, '-p', commit, '-p', head, '-m', 'PR 归档检出')
  const raw = revision => execFileSync('git', ['-C', repository, 'cat-file', 'commit', revision]).toString('base64')
  return { pull: 1, head, check: 1, checkout: { run: 1, attempt: 1, step: 2, workflow: 'a'.repeat(40),
    commit: checkout, object: raw(checkout), sourceObject: raw(commit) } }
}

export function makeTaggedFixture(root, fixture, repositories) {
  const tags = {}
  const keys = {}
  const scratch = testScratch(root)
  try {
    for (const { domain, directory, manifest: legacy } of fixture.proofs) {
      const signed = gitTagFixture(scratch, repositories[domain], domain, legacy.commit)
      const report = { schemaVersion: 3, result: 'passed', source: signed.source, sourceTests: 'passed',
        archiveTests: 'passed', archiveInstall: 'offline', node: pluginNodeVersion, pnpm: pluginPnpmVersion,
        lockSha256: digest(readFileSync(join(repositories[domain], 'pnpm-lock.yaml'))), packages: legacy.packages }
      const manifest = { schemaVersion: 3, repository: legacy.repository, repositoryId: legacy.repositoryId, branch,
        source: signed.source, merge: checkoutProof(repositories[domain], signed.source.commit), packages: legacy.packages,
        testReportSha256: digest(Buffer.from(json(report))), ...(domain === 'business' && { platform: tags.platform }) }
      tags[domain] = { ...signed.source, manifestSha256: digest(Buffer.from(json(manifest))), merge: manifest.merge }
      keys[domain] = [signed.key]
      writeProof(join(directory, manifestFile), json(manifest))
      writeProof(join(directory, reportFile), json(report))
      writeProof(join(directory, 'plugin-tag.git'), signed.raw)
      rmSync(join(directory, bundleFile))
    }
    writeProof(join(fixture.evidence, 'plugin-publications.json'), json({ schemaVersion: 3, tags }))
    const { releases: _releases, ...lock } = fixture.lock
    return { tags, lock: { ...lock, tags }, keys }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

export function writeBusinessCopies(root, agent, publication) {
  const plugin = 'dsh-home/profiles/web/harness-bundle/plugins', base = join(root, 'agents', agent)
  const directory = join(base, plugin)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(base, 'harness.yaml'), 'schema_version: "3.0"\nloadable_assets: {home: dsh-home, profile: web}\n')
  const names = ['cordis.patch.yml', 'index.js'], checksums = []
  for (const name of names) {
    const bytes = execFileSync('tar', ['-xOzf', publication.path, '--', 'package/' + name])
    writeFileSync(join(directory, name), bytes)
    checksums.push(`${digest(bytes)}  ${name}`)
  }
  const manifest = join(directory, 'artifacts.json')
  const sums = join(directory, 'fixture.SHA256SUMS')
  const generator = 'tools/build-client.mjs'
  const script = `import { execFileSync } from 'node:child_process'
if (process.env.HEP_PLUGIN_TEST_CONTEXT) throw new Error('继承了调用方环境')
process.stdout.write('// 浏览器入口\\n')
process.stdout.write(execFileSync('tar', ['-xOzf', process.argv[2], '--', 'package/index.js']))
`
  mkdirSync(join(root, 'tools'), { recursive: true })
  writeFileSync(join(root, generator), script)
  const client = Buffer.concat([Buffer.from('// 浏览器入口\n'), readFileSync(join(directory, 'index.js'))])
  writeFileSync(join(directory, 'client.js'), client)
  writeFileSync(join(directory, 'client.SHA256SUMS'), `${digest(client)}  client.js\n`)
  writeFileSync(manifest, json({ schemaVersion: 1, groups: [
    { checksums: `${plugin}/fixture.SHA256SUMS`, files: names },
    { checksums: `${plugin}/client.SHA256SUMS`, files: ['client.js'] },
  ] }))
  writeFileSync(sums, checksums.join('\n') + '\n')
  return { directory, manifest, sums, plugin, generator, files: [...names, 'client.js'], rules: { [agent]: {
    'fixture.SHA256SUMS': { package: publication.name, directory: '.' },
    'client.SHA256SUMS': { package: publication.name, member: 'index.js', output: 'client.js',
      generator: { path: generator, sha256: digest(script) } },
  } } }
}
