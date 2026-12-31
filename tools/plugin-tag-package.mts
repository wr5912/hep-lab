import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildPluginArchives, pluginNodeVersion, pluginPnpmVersion } from './plugin-build.mts'
import { branch, digest, hex, integer, json, manifestFile, npmName, reportFile, repositories, sha, version,
  type Archive, type Domain } from './plugin-release-contract.mts'
import { fetchPluginTag, platformDependencyPin, pluginTagBranch, tagObjectFile, validateTagPin, validateTagSource, versionTag,
  type MergeEvidence, type TagPin, type TagSource } from './plugin-tag.mts'
import { testScratch } from './storage.mts'

export const platformTagFile = '.github/platform-plugin-tag.json'
export type TaggedTestReport = ReturnType<typeof buildTestReport>
export type TaggedManifest = {
  schemaVersion: 3; repository: string; repositoryId: number; branch: string; source: TagSource
  merge: MergeEvidence; testReportSha256: string; packages: Archive[]; platform?: TagPin
}
export type TaggedBatch = { directory: string; manifest: TaggedManifest; pin: TagPin }

export function platformTagDependency(checkout: string): { tag: string; objectId: string } {
  const input = JSON.parse(readFileSync(join(checkout, platformTagFile), 'utf8'))
  assert.ok(input && versionTag.test(input.tag) && sha.test(input.objectId), '业务插件须锁定平台签名 tag 及对象 ID')
  return input
}

async function printPlatformDependency(root: string, tag: string) {
  assert.match(tag, versionTag, '正式插件标签须为 plugins-vX.Y.Z')
  const staging = testScratch(root)
  try {
    const { source } = await fetchPluginTag(root, 'platform', tag, staging)
    process.stdout.write(json({ tag: source.tag, objectId: source.objectId }))
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

function buildTestReport(source: TagSource, checkout: string, packages: Archive[]) {
  return { schemaVersion: 3, result: 'passed', source, archiveInstall: 'offline', sourceTests: 'passed', archiveTests: 'passed',
    node: pluginNodeVersion, pnpm: pluginPnpmVersion, lockSha256: digest(readFileSync(join(checkout, 'pnpm-lock.yaml'))), packages }
}

export function validateTaggedManifest(manifest: TaggedManifest, report: TaggedTestReport, domain: Domain, pin: TagPin) {
  validateTagPin(pin)
  assert.ok(manifest?.schemaVersion === 3 && manifest.repository === repositories[domain].name
    && manifest.repositoryId === repositories[domain].id && manifest.branch === pluginTagBranch(domain, pin)
    && integer(manifest.merge?.pull) && sha.test(manifest.merge?.head) && integer(manifest.merge?.check)
    && hex.test(manifest.testReportSha256), '插件归档缺少对应来源及合入检查')
  if (manifest.branch === branch) assert.ok(pin.merge?.checkout, '主线签名标签缺少归档检出证据')
  if (manifest.merge.checkout || pin.merge) assert.deepEqual(manifest.merge, pin.merge, '归档检查的检出证据与来源锁不同')
  assert.deepEqual(manifest.source, { tag: pin.tag, objectId: pin.objectId, commit: pin.commit }, '归档来源与签名标签不同')
  const names = manifest.packages.map(pkg => pkg.name)
  assert.ok(names.length && new Set(names).size === names.length && manifest.packages.every(pkg =>
    npmName.test(pkg.name) && pkg.name.startsWith(`@hep-${domain}/`) && version.test(pkg.version)
    && integer(pkg.bytes) && hex.test(pkg.sha256)), '插件归档清单无效')
  if (domain === 'business') validateTagPin(manifest.platform!)
  else assert.ok(!manifest.platform, '平台插件不能使用业务批次')
  assert.ok(report?.schemaVersion === 3 && report.result === 'passed' && report.archiveInstall === 'offline'
    && report.sourceTests === 'passed' && report.archiveTests === 'passed'
    && report.node === pluginNodeVersion && report.pnpm === pluginPnpmVersion && hex.test(report.lockSha256), '缺少对应插件的制包及离线安装回执')
  assert.deepEqual(report.source, manifest.source)
  assert.deepEqual(report.packages, manifest.packages)
}

export async function buildTagPackage(root: string, domain: Domain, tag: string, staging: string,
  platform?: TaggedBatch, expected?: Pick<TagPin, 'objectId' | 'merge'>): Promise<TaggedBatch> {
  const checkout = join(staging, 'source')
  mkdirSync(checkout, { recursive: true, mode: 0o700 })
  const tagged = await fetchPluginTag(root, domain, tag, checkout, expected)
  validateTagSource(tagged.source)
  if (domain === 'business') {
    const dependency = platformTagDependency(checkout)
    assert.ok(platform && dependency.tag === platform.pin.tag && dependency.objectId === platform.pin.objectId,
      '业务仓声明的平台插件 tag 与七仓选用版本不一致')
  }
  const directory = join(staging, 'archives')
  const packages = buildPluginArchives(domain, checkout, directory,
    platform && { directory: platform.directory, packages: platform.manifest.packages })
  const report = Buffer.from(json(buildTestReport(tagged.source, checkout, packages)))
  const manifest: TaggedManifest = { schemaVersion: 3, repository: repositories[domain].name, repositoryId: repositories[domain].id,
    branch: pluginTagBranch(domain, tagged.source), source: tagged.source, merge: tagged.merge,
    testReportSha256: digest(report), packages, ...(platform && { platform: platform.pin }) }
  const bytes = Buffer.from(json(manifest))
  const pin = { ...tagged.source, manifestSha256: digest(bytes), ...(tagged.merge.checkout && { merge: tagged.merge }) }
  for (const [file, raw] of [[tagObjectFile, tagged.raw], [manifestFile, bytes], [reportFile, report]] as const) {
    writeFileSync(join(directory, file), raw, { flag: 'wx', mode: 0o600 })
  }
  validateTaggedManifest(manifest, JSON.parse(report.toString('utf8')), domain, pin)
  return { directory, manifest, pin }
}

if (import.meta.main) {
  const [root, domain, checkout, output] = process.argv.slice(2)
  try {
    if (domain === 'platform-dependency') {
      assert.ok(process.argv.length === 5 && checkout, '使用 hep-lab plugin platform-dependency <平台标签>')
      await printPlatformDependency(root, checkout)
    } else if (domain === 'platform') buildPluginArchives(domain, checkout, output)
    else {
      assert.equal(domain, 'business', '未知插件仓')
      const dependency = platformTagDependency(checkout)
      const platform = await buildTagPackage(root, 'platform', dependency.tag, join(output, '..', 'platform'), undefined, platformDependencyPin(root, dependency))
      buildPluginArchives(domain, checkout, output, { directory: platform.directory, packages: platform.manifest.packages })
    }
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
