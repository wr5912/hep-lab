import assert from 'node:assert/strict'
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { verifyWorkspacePluginSources } from './hep-lab-space.mts'
import { bindPluginConsumers, copyPluginPublicationEvidence, pluginPublicationIndex, selectPublishedPackages, verifyPluginPublications } from './plugin-publication.mts'
import { archiveFile, digest, domains, json, manifestFile, reportFile, type Domain } from './plugin-release-contract.mts'
import { tagObjectFile, validateTagPin, versionTag, type TagPin } from './plugin-tag.mts'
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

async function checkedOriginals(root: string, input: string, fields: Fields) {
  const sources = await verifyWorkspacePluginSources(root, fields)
  assert.ok(sources, '插件制品须与七仓源码及公开包范围对应')
  const verified = await verifyPluginPublications(root, input, fields.pluginSources, sources.packages, sources.publishedCommits)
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

async function chooseDomain(root: string, stage: string, domain: Domain,
  { tag, prior, originals, platform }: { tag: string; prior?: TagPin; originals?: string; platform?: TaggedBatch }) {
  if (prior?.tag !== tag) return { batch: await buildTagPackage(root, domain, tag, stage, platform), previous: undefined }
  assert.ok(originals && existsSync(originals), '已冻结插件原件缺失，请先用 lock --plugin-originals 恢复')
  return { batch: retainedBatch(originals, domain, prior), previous: originals }
}

function verifyUnchangedPackageVersions(batch: TaggedBatch, known: Array<{name: string; version: string; sha256: string}>) {
  for (const pkg of batch.manifest.packages) {
    const previousPackage = known.find(item => item.name === pkg.name && item.version === pkg.version)
    assert.ok(!previousPackage || previousPackage.sha256 === pkg.sha256,
      `插件 ${pkg.name}@${pkg.version} 已登记不同归档，源码或制包内容变化时请提升包版本`)
  }
}

async function retainIndex(root: string, index: string, target: string, fields: Fields) {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  if (existsSync(target)) {
    await checkedOriginals(root, target, fields)
    return
  }
  try { renameSync(index, target) }
  catch (error) {
    if (!lstatSync(target, { throwIfNoEntry: false })) throw error
    await checkedOriginals(root, target, fields)
  }
}

async function exportIndex(root: string, target: string, output: string, fields: Fields) {
  const backup = resolve(root, output)
  persistentOutput(root, backup)
  mkdirSync(dirname(backup), { recursive: true, mode: 0o700 })
  assert.ok(!existsSync(backup), '插件备份输出须为新目录')
  const pending = mkdtempSync(join(dirname(backup), '.plugin-backup-'))
  try {
    const originals = await checkedOriginals(root, target, fields)
    copyPluginPublicationEvidence(target, pending, originals)
    await checkedOriginals(root, pending, fields)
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
  const index = join(stage, 'originals')
  mkdirSync(index, { mode: 0o700 })
  try {
    for (const domain of domains) {
      const prior = oldTags?.[domain]
      const tag = requested[domain] ?? prior?.tag
      assert.ok(tag && versionTag.test(tag), '首次登记签名插件须同时指定 --platform-tag 和 --business-tag')
      const { batch, previous: retained } = await chooseDomain(root, join(stage, domain), domain, {
        tag, prior, originals: previousOriginals, platform: domain === 'business' ? batches.platform : undefined,
      })
      batches[domain] = batch
      if (domain === 'business') assert.deepEqual(batch.manifest.platform, tags.platform, '业务插件测试所用的平台批次与选用版本不同')
      const known = prior && previousOriginals && existsSync(previousOriginals)
        ? retainedBatch(previousOriginals, domain, prior).manifest.packages : (old.published ?? [])
      verifyUnchangedPackageVersions(batch, known)
      tags[domain] = batch.pin
      stageBatch(index, domain, batch, retained)
    }
    const candidate = { ...fields, pluginSources: { ...fields.pluginSources, tags } }
    const sources = await verifyWorkspacePluginSources(root, candidate)
    assert.ok(sources, '缺少插件源码和消费范围')
    candidate.pluginSources.published = selectPublishedPackages(domains.map(domain => batches[domain].manifest), sources.packages, candidate.pluginSources)
    writeFileSync(join(index, pluginPublicationIndex), json({ schemaVersion: 3, tags }), { mode: 0o600 })
    await checkedOriginals(root, index, candidate)
    if (dryRun) return candidate
    const target = pluginOriginalsPath(root, tags)
    await retainIndex(root, index, target, candidate)
    if (output) await exportIndex(root, target, output, candidate)
    return candidate
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

/** CI 缓存缺失时重建登记的原件，回读锁定清单后才允许消费。 */
export async function restorePinnedPluginOriginals(root: string, fields: Fields) {
  const tags = fields.pluginSources.tags as Record<Domain, TagPin>
  const target = pluginOriginalsPath(root, tags)
  if (existsSync(target)) return target
  const stage = mkdtempSync(join(directory(root, '.hep/operations', true), 'plugin-restore-'))
  try {
    const index = join(stage, 'originals')
    mkdirSync(index, { mode: 0o700 })
    let platform: TaggedBatch | undefined
    for (const domain of domains) {
      const pin = tags[domain]
      const batch = await buildTagPackage(root, domain, pin.tag, join(stage, domain), platform, pin.objectId)
      assert.deepEqual(batch.pin, pin, `从签名标签重建的归档与正式原件不同：${domain}`)
      stageBatch(index, domain, batch)
      if (domain === 'platform') platform = batch
    }
    writeFileSync(join(index, pluginPublicationIndex), json({ schemaVersion: 3, tags }), { mode: 0o600 })
    await checkedOriginals(root, index, fields)
    await retainIndex(root, index, target, fields)
    return target
  } finally { rmSync(stage, { recursive: true, force: true }) }
}
