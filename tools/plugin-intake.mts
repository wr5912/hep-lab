import assert from 'node:assert/strict'
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { verifyWorkspacePluginSources } from './hep-lab-space.mts'
import { bindPluginConsumers, copyPluginPublicationEvidence, pluginPublicationIndex, selectPublishedPackages, verifyPluginPublications } from './plugin-publication.mts'
import { archiveFile, branch, digest, domains, json, manifestFile, reportFile, type Domain } from './plugin-release-contract.mts'
import { pluginGit, tagObjectFile, validateTagPin, versionTag, type TagPin } from './plugin-tag.mts'
import { buildTagPackage, type TaggedBatch, type TaggedManifest } from './plugin-tag-package.mts'
import { directory, persistentOutput } from './storage.mts'

type Fields = { repositories: Record<string, { path: string; commit: string; url: string; ref: string | null }>; pluginSources: any }

export function pluginOriginalsPath(root: string, tags: Record<Domain, TagPin>) {
  for (const domain of domains) validateTagPin(tags?.[domain])
  const key = digest(Buffer.from(domains.map(domain => tags[domain].objectId).join('\n')))
  return join(root, '.hep/state/plugin-originals', key)
}

function retainedBatch(directory: string, domain: Domain, pin: TagPin): TaggedBatch {
  const bytes = readFileSync(join(directory, domain, manifestFile))
  assert.equal(digest(bytes), pin.manifestSha256, '已登记的插件归档清单不同，请恢复保留的原件')
  return { directory, manifest: JSON.parse(bytes.toString('utf8')) as TaggedManifest, pin }
}

function stageBatch(output: string, domain: Domain, batch: TaggedBatch, previous?: string) {
  const target = join(output, domain)
  mkdirSync(target, { mode: 0o700 })
  for (const name of [manifestFile, reportFile, tagObjectFile]) {
    copyFileSync(join(previous ? join(batch.directory, domain) : batch.directory, name), join(target, name), constants.COPYFILE_EXCL)
  }
  for (const pkg of batch.manifest.packages) {
    const name = archiveFile(pkg.sha256)
    copyFileSync(join(batch.directory, name), join(output, name), constants.COPYFILE_EXCL)
    chmodSync(join(output, name), 0o600)
  }
}

async function checkedOriginals(root: string, input: string, fields: Fields, checkouts?: Partial<Record<Domain, string>>) {
  const sources = await verifyWorkspacePluginSources(root, fields, checkouts)
  assert.ok(sources, '插件制品须与七仓源码及公开包范围对应')
  const verified = await verifyPluginPublications(root, input, fields.pluginSources, sources.packages)
  bindPluginConsumers(verified, fields.pluginSources, sources.packages)
  return verified
}

export async function importPluginOriginals(root: string, fields: Fields, input: string) {
  const target = pluginOriginalsPath(root, fields.pluginSources.tags)
  if (target === resolve(input)) {
    await checkedOriginals(root, input, fields)
    return target
  }
  const verified = await checkedOriginals(root, input, fields)
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const pending = mkdtempSync(join(dirname(target), '.incoming-'))
    try {
      copyPluginPublicationEvidence(resolve(input), pending, verified)
      await checkedOriginals(root, pending, fields)
      renameSync(pending, target)
    } finally { rmSync(pending, { recursive: true, force: true }) }
  }
  await checkedOriginals(root, target, fields)
  return target
}

async function chooseDomain(root: string, stage: string, domain: Domain, workspace: string,
  { tag, prior, originals, platform, origin }:
    { tag: string; prior?: TagPin; originals?: string; platform?: TaggedBatch; origin: string }) {
  if (prior?.tag !== tag) return { batch: await buildTagPackage(root, domain, tag, stage, platform), previous: undefined }
  assert.ok(originals && existsSync(originals), '已冻结插件原件缺失，请先用 lock --plugin-originals 恢复')
  const batch = retainedBatch(originals, domain, prior)
  const checkout = join(stage, 'source')
  mkdirSync(checkout, { recursive: true })
  pluginGit(checkout, ['init', '--quiet'])
  pluginGit(checkout, ['fetch', '--quiet', '--no-tags', workspace, prior.commit])
  pluginGit(checkout, ['remote', 'add', 'origin', origin])
  pluginGit(checkout, ['checkout', '--quiet', '--detach', prior.commit])
  return { batch, previous: originals }
}

function verifyUnchangedPackageVersions(batch: TaggedBatch, known: Array<{name: string; version: string; sha256: string}>) {
  for (const pkg of batch.manifest.packages) {
    const previousPackage = known.find(item => item.name === pkg.name && item.version === pkg.version)
    assert.ok(!previousPackage || previousPackage.sha256 === pkg.sha256,
      `插件 ${pkg.name}@${pkg.version} 已登记不同归档，源码或制包内容变化时请提升包版本`)
  }
}

async function retainIndex(root: string, index: string, target: string, fields: Fields, checkouts: Partial<Record<Domain, string>>) {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  if (existsSync(target)) {
    await checkedOriginals(root, target, fields, checkouts)
    return
  }
  try { renameSync(index, target) }
  catch (error) {
    if (!lstatSync(target, { throwIfNoEntry: false })) throw error
    await checkedOriginals(root, target, fields, checkouts)
  }
}

async function exportIndex(root: string, target: string, output: string, fields: Fields, checkouts: Partial<Record<Domain, string>>) {
  const backup = resolve(root, output)
  persistentOutput(root, backup)
  mkdirSync(dirname(backup), { recursive: true, mode: 0o700 })
  assert.ok(!existsSync(backup), '插件备份输出须为新目录')
  const pending = mkdtempSync(join(dirname(backup), '.plugin-backup-'))
  try {
    const originals = await checkedOriginals(root, target, fields, checkouts)
    copyPluginPublicationEvidence(target, pending, originals)
    await checkedOriginals(root, pending, fields, checkouts)
    renameSync(pending, backup)
  } finally { rmSync(pending, { recursive: true, force: true }) }
}

export async function intakePluginTags(root: string, fields: Fields, previous: any, requested: Partial<Record<Domain, string>>,
  { output, dryRun }: { output?: string; dryRun?: boolean }) {
  const stage = mkdtempSync(join(directory(root, '.hep/operations', true), 'plugin-intake-'))
  const old = previous.pluginSources
  const oldTags: Record<Domain, TagPin> | undefined = old.tags
  const previousOriginals = oldTags && pluginOriginalsPath(root, oldTags)
  const batches = {} as Record<Domain, TaggedBatch>
  const tags = {} as Record<Domain, TagPin>
  const checkouts: Partial<Record<Domain, string>> = {}
  const index = join(stage, 'originals')
  mkdirSync(index, { mode: 0o700 })
  try {
    for (const domain of domains) {
      const prior = oldTags?.[domain]
      const tag = requested[domain] ?? prior?.tag
      assert.ok(tag && versionTag.test(tag), '首次登记签名插件须同时指定 --platform-tag 和 --business-tag')
      const key = `${domain}_plugins`
      const repo = fields.repositories[key]
      const workspace = join(root, repo.path)
      const { batch, previous: retained } = await chooseDomain(root, join(stage, domain), domain, workspace, {
        tag, prior, originals: previousOriginals, platform: domain === 'business' ? batches.platform : undefined, origin: repo.url,
      })
      batches[domain] = batch
      if (domain === 'business') assert.deepEqual(batch.manifest.platform, tags.platform, '业务插件测试所用的平台批次与选用版本不同')
      const known = prior && previousOriginals && existsSync(previousOriginals)
        ? retainedBatch(previousOriginals, domain, prior).manifest.packages : (old.published ?? [])
      verifyUnchangedPackageVersions(batch, known)
      tags[domain] = batch.pin
      checkouts[domain] = join(stage, domain, 'source')
      repo.commit = batch.pin.commit
      repo.ref = branch
      fields.pluginSources[domain].commit = batch.pin.commit
      stageBatch(index, domain, batch, retained)
    }
    const sources = await verifyWorkspacePluginSources(root, fields, checkouts)
    assert.ok(sources, '缺少插件源码和消费范围')
    const published = selectPublishedPackages(domains.map(domain => batches[domain].manifest), sources.packages, fields.pluginSources)
    const candidate = { ...fields, pluginSources: { ...fields.pluginSources, tags, published } }
    writeFileSync(join(index, pluginPublicationIndex), json({ schemaVersion: 3, tags }), { mode: 0o600 })
    await checkedOriginals(root, index, candidate, checkouts)
    if (dryRun) return candidate
    const target = pluginOriginalsPath(root, tags)
    await retainIndex(root, index, target, candidate, checkouts)
    if (output) await exportIndex(root, target, output, candidate, checkouts)
    return candidate
  } finally { rmSync(stage, { recursive: true, force: true }) }
}
