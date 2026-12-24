import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { testScratch } from '../tools/storage.mts'

const json = value => JSON.stringify(value, null, 2) + '\n'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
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

function packageFixture(root, domain, name, version, dependencies, nativeBundle) {
  const stage = join(root, domain), archive = join(stage, 'package.tgz')
  mkdirSync(join(stage, 'package'), { recursive: true })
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
  const configuration = { repositories: {}, pluginPublicationTrust: {} }
  const lock = { published: [] }, packages = [], proofs = []
  const indexPath = join(evidence, 'plugin-publications.json')
  mkdirSync(evidence, { recursive: true })
  for (const [domain, commit] of [['platform', platformCommit], ['business', businessCommit]]) {
    const name = `@hep-${domain}/fixture`, version = '1.0.0', origin = `git@example.invalid:hep/${domain}.git`
    const supplied = domain === 'business' ? businessArtifact : undefined
    const sharedRuntime = domain === 'business' ? businessRuntime : {}
    const dependencies = domain === 'business' && !supplied ? { '@hep-platform/fixture': version, ...sharedRuntime } : {}
    const nativeBundle = domain === 'business' ? businessBundle : platformBundle
    const archive = supplied?.path ?? packageFixture(root, domain, name, version, dependencies, nativeBundle)
    const archiveSha256 = sha256(readFileSync(archive)), bytes = statSync(archive).size, published = join(evidence, `${archiveSha256}.tgz`)
    if (supplied) copyFileSync(archive, published)
    else renameSync(archive, published)
    const report = supplied?.report ?? Buffer.from(`测试通过 ${name}@${version} ${archiveSha256}\n`)
    writeProof(join(evidence, `${sha256(report)}.test-report`), report)
    const reviewKey = generateKeyPairSync('ed25519'), publishKey = generateKeyPairSync('ed25519')
    const publicPem = key => key.export({ type: 'spki', format: 'pem' }).toString()
    configuration.repositories[`${domain}_plugins`] = { url: origin, ref: 'main' }
    configuration.pluginPublicationTrust[domain] = { review: publicPem(reviewKey.publicKey), publish: publicPem(publishKey.publicKey) }
    lock[domain] = { commit, origin, scope: `@hep-${domain}` }
    lock.published.push({ name, version, sha256: archiveSha256 })
    packages.push({ name, version, domain, dependencies, ...(Object.keys(sharedRuntime).length && { sharedRuntime }) })
    const build = { kind: 'hep-plugin-reviewed-build-v1', domain, name, version, origin, commit, sha256: archiveSha256, bytes,
      review: { status: 'approved', commit, ref: 'refs/heads/main', change: '42' },
      test: { status: 'pass', commit, run: 'fixture-ci', sha256: archiveSha256, reportSha256: sha256(report) } }
    const release = { kind: 'hep-plugin-publication-v1', domain, sha256: archiveSha256, release: 'release-42' }
    proofs.push({ name, build, release, reviewKey, publishKey })
  }
  const sources = join(root, '.hep/sources.json')
  mkdirSync(dirname(sources), { recursive: true })
  const saveTrust = () => writeProof(sources, json(configuration))
  const signed = (payload, key) => ({ payload: payload.toString('base64'), signature: sign(null, payload, key.privateKey).toString('base64') })
  const save = () => writeProof(indexPath, json({ schemaVersion: 1, packages: proofs.map(proof => {
    const build = Buffer.from(json(proof.build))
    const release = Buffer.from(json({ buildSha256: sha256(build), ...proof.release }))
    return { name: proof.name, reviewedBuild: signed(build, proof.reviewKey), publication: signed(release, proof.publishKey) }
  }) }))
  saveTrust()
  save()
  return { evidence, indexPath, configuration, lock, packages, proofs, save, saveTrust }
}

export function pluginTestWorkspace(t) {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
