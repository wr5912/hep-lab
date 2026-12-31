import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, copyFileSync, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pluginSigningKeys, tagObjectFile, verifyPluginTag, type TagPin } from './plugin-tag.mts'
import { validateTaggedManifest, type TaggedManifest } from './plugin-tag-package.mts'
import { originIdentity } from './workspace-lock.mts'
import {
  archiveFile, branch, bundleFile, digest, domains, hex, manifestFile, npmName, reportFile, repositories,
  sha, validateManifest, validateReleasePin, validateReport, verifyAttestation, version, type Domain, type Manifest, type ReleasePin,
} from './plugin-release-contract.mts'

export const pluginPublicationIndex = 'plugin-publications.json'
type Pin = { name: string; version: string; sha256: string; domain: Domain }
export type SourcePackage = { name: string; version: string; domain: Domain; dependencies?: Record<string, string>;
  sharedRuntime?: Record<string, string> }
type SourceLock = { commit: string; origin: string; scope: string }
type Identities = Array<[string, number[]]>
type PluginSourceLocks = Record<Domain, SourceLock> & { published?: unknown; releases?: Partial<Record<Domain, ReleasePin>>; tags?: Record<Domain, TagPin> }

export const pluginGithubCli = '.hep/toolchain/gh/2.108.0/gh'
export const pluginTrustedRoot = '.hep/toolchain/gh/trusted-root.jsonl'
const reference = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const bytesOf = (stat: Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]

export type VerifiedPublication = Awaited<ReturnType<typeof verifyPluginPublications>>
type PublicationPlan = { consumers?: unknown; publicPlatformPackages?: unknown }

function consumerDependencies(target: string, roots: string[], packages: Map<string, SourcePackage>, allowed: (item: SourcePackage) => boolean) {
  const selected = new Set<string>(), visiting = new Set<string>()
  const visit = (name: string) => {
    if (selected.has(name)) return
    const item = packages.get(name)
    assert.ok(item && allowed(item), `插件 ${name} 超出 ${target} 的发布范围`)
    assert.ok(!visiting.has(name), `插件 ${name} 的装配依赖形成循环`)
    visiting.add(name)
    for (const dependency of Object.keys(item.dependencies ?? {})) {
      if (packages.has(dependency)) visit(dependency)
    }
    visiting.delete(name)
    selected.add(name)
  }
  for (const name of roots) visit(name)
  return [...selected]
}

export function bindPluginConsumers({ binding, nativeBundles }: Pick<VerifiedPublication, 'binding' | 'nativeBundles'>,
  lock: PublicationPlan, source: SourcePackage[]) {
  assert.ok(lock.consumers && typeof lock.consumers === 'object' && !Array.isArray(lock.consumers), '七仓工作区锁缺少插件消费声明')
  assert.ok(Array.isArray(lock.publicPlatformPackages), '七仓工作区锁缺少平台公开包范围')
  const entries = Object.entries(lock.consumers).sort(([left], [right]) => left.localeCompare(right, 'en'))
  const declared = new Map(entries)
  assert.ok(declared.has('platform') && declared.has('management'), '插件消费声明须包含平台和管理 Profile')
  const names = new Set(binding.packages.map(item => item.name))
  const packages = new Map(source.map(item => [item.name, item]))
  const publicPackages = new Set(lock.publicPlatformPackages)
  assert.ok(publicPackages.size === lock.publicPlatformPackages.length
    && [...publicPackages].every(name => typeof name === 'string' && packages.get(name)?.domain === 'platform'),
  '平台公开包范围须由平台插件仓的唯一包名组成')
  const consumers = Object.fromEntries(entries.map(([target, selected]) => {
    const business = /^business:[a-z0-9][a-z0-9-]*$/u.test(target)
    assert.ok(business || target === 'platform' || target === 'management', `无效的插件消费目标：${target}`)
    assert.ok(Array.isArray(selected) && selected.every(name => typeof name === 'string') && new Set(selected).size === selected.length,
      `无效或重复的选装包声明：${target}`)
    const allowed = (item: SourcePackage) => names.has(item.name)
      && (business ? item.domain === 'business' || publicPackages.has(item.name) : item.domain === 'platform')
    const installed = consumerDependencies(target, selected, packages, allowed)
    const roots = selected.filter(name => nativeBundles.has(name))
    assert.ok(business || !installed.length || roots.length, `宿主插件选装须包含原生 DSH Bundle：${target}`)
    return [target, { roots, packages: installed }] as const
  }))
  assert.deepEqual(new Set(Object.values(consumers).flatMap(target => target.packages)), names, '工作区锁中的发布包须有对应消费目标')
  return { ...binding, consumers, publicPlatformPackages: binding.packages.filter(item => publicPackages.has(item.name)).map(item => item.name) }
}

function physicalFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  assert.ok(stat?.isFile() && realpathSync(path) === path, `插件发布材料须为现有实体文件：${path}`)
  return stat
}

function readFixedFile(path: string, identities: Identities) {
  const stat = physicalFile(path), identity = bytesOf(stat)
  assert.equal(stat.mode & 0o022, 0, `插件发布材料不得由其他用户写入：${path}`)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const data = readOpenedFile(fd, identity, path)
  identities.push([path, identity])
  return data
}

function readOpenedFile(fd: number, identity: number[], path: string) {
  try {
    assert.deepEqual(bytesOf(fstatSync(fd)), identity, `插件发布材料打开期间发生变化：${path}`)
    const data = readFileSync(fd)
    assert.deepEqual(bytesOf(physicalFile(path)), identity, `插件发布材料核验期间发生变化：${path}`)
    return data
  } finally { closeSync(fd) }
}

function readHistoricalTrust(root: string, published: unknown, identities: Identities) {
  const sources = JSON.parse(readFixedFile(join(root, '.hep/sources.json'), identities).toString('utf8'))
  const { workflowCommits: signers, historicalReleases } = sources.pluginPublicationTrust ?? {}
  assert.deepEqual(published, historicalReleases, '历史 Release 仅受理已保留的两份签发原件')
  for (const domain of domains) {
    assert.ok(typeof signers?.[domain] === 'string' && sha.test(signers[domain]), `插件发布须登记受控工作流的完整提交：${domain}`)
    const source = sources.repositories?.[`${domain}_plugins`]
    assert.ok(reference(source?.url) && originIdentity(source.url) === `https://github.com/${repositories[domain].name}`
      && source.ref === branch, `插件仓源或受保护分支不同：${domain}`)
  }
  return signers as Record<Domain, string>
}

function pinnedPackages(value: unknown, sourcePackages: SourcePackage[]) {
  assert.ok(Array.isArray(value) && value.length > 0, '七仓工作区锁缺少选定插件制品摘要')
  const sources = new Map(sourcePackages.map(item => [item.name, item]))
  assert.equal(sources.size, sourcePackages.length, '插件来源报告含重复包名')
  const pins = new Map<string, Pin>()
  for (const item of value) {
    assert.ok(item && npmName.test(item.name) && version.test(item.version) && hex.test(item.sha256), '锁定的插件名、版本或制品摘要无效')
    assert.ok(!pins.has(item.name), `候选含重复的插件制品锁：${item.name}`)
    const source = sources.get(item.name)
    assert.ok(source && source.version === item.version && domains.includes(source.domain), `锁定插件不属于冻结源码报告：${item.name}@${item.version}`)
    pins.set(item.name, { name: item.name, version: item.version, sha256: item.sha256, domain: source.domain })
  }
  assert.equal(new Set([...pins.values()].map(pin => pin.domain)).size, domains.length, '七仓候选必须包含平台和业务的已选装插件制品')
  for (const pin of pins.values()) {
    for (const name of Object.keys(sources.get(pin.name)?.dependencies ?? {})) {
      if (sources.has(name)) assert.ok(pins.has(name), `锁定插件遗漏选装的插件依赖：${pin.name} → ${name}`)
    }
  }
  return pins
}

function archiveDependencies(manifest: Record<string, any>, source: SourcePackage) {
  const actual = new Map<string, string>()
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, range] of Object.entries(manifest[section] ?? {})) {
      assert.ok(typeof range === 'string' && (actual.get(name) ?? range) === range, `发布归档的依赖声明不一致：${source.name} ${name}`)
      actual.set(name, range)
    }
  }
  const expected = Object.entries(source.dependencies ?? {})
  assert.deepEqual([...actual.keys()].sort(), expected.map(([name]) => name).sort(), `发布归档的依赖集合与已审源码不同：${source.name}`)
  for (const [name, range] of expected) {
    const published = actual.get(name)!
    if (range.startsWith('workspace:')) assert.ok(!/^(?:workspace|link|file|portal):/iu.test(published), `发布归档依赖须有可独立装配的版本：${source.name} ${name}`)
    else assert.equal(published, range, `发布归档的依赖范围与已审源码不同：${source.name} ${name}`)
  }
}

async function verifyNpmArchive(path: string, pin: Pin, size: number, identities: Identities, source: SourcePackage) {
  const stat = physicalFile(path), original = bytesOf(stat)
  assert.equal(stat.mode & 0o022, 0, `插件归档不得由其他用户写入：${pin.name}`)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    assert.deepEqual(bytesOf(fstatSync(fd)), original, `插件制品打开期间发生变化：${pin.name}`)
    assert.equal(original[2], size, `插件制品大小与已测归档不符：${pin.name}`)
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(path, { fd, autoClose: false, start: 0 })) hash.update(bytes)
    assert.equal(hash.digest('hex'), pin.sha256, `插件归档字节与已测 SHA-256 不符：${pin.name}`)
    // 仅读取 npm 归档内的清单，校验实际身份并保留原始打包字节。
    const result = spawnSync('tar', ['-xOzf', '-', '--', 'package/package.json'], {
      stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 120_000,
      env: { PATH: process.env.PATH, LC_ALL: 'C' },
    })
    assert.ok(result.status === 0 && result.stdout.length > 0, `插件归档缺少可读 npm 包清单：${pin.name}`)
    const manifest = JSON.parse(result.stdout)
    assert.ok(manifest?.name === pin.name && manifest.version === pin.version, `插件归档内的包名或版本与锁不符：${pin.name}`)
    archiveDependencies(manifest, source)
    const bundle = manifest.dsh?.bundle
    assert.ok(bundle === undefined || reference(bundle?.patch), `发布归档的原生 DSH Bundle 补丁声明无效：${pin.name}`)
    assert.deepEqual(bytesOf(physicalFile(path)), original, `插件归档核验期间发生变化：${pin.name}`)
    identities.push([path, original])
    return bundle !== undefined
  } finally { closeSync(fd) }
}

export function selectPublishedPackages(manifests: Array<{ packages: Manifest['packages'] }>, source: SourcePackage[], lock: PublicationPlan) {
  const catalog = new Map(source.map(item => [item.name, item]))
  const selected = new Set(Object.entries(lock.consumers ?? {}).flatMap(([target, roots]) => {
    assert.ok(Array.isArray(roots), `缺少插件选装声明：${target}`)
    return consumerDependencies(target, roots, catalog, () => true)
  }))
  return manifests.flatMap(manifest => manifest.packages.filter(item => selected.has(item.name))
    .map(({ name, version, sha256 }) => ({ name, version, sha256 })))
}

function verifiedManifest(directory: string, domain: Domain, release: ReleasePin,
  { identities, gh, trustedRoot, signer }: { identities: Identities; gh: string; trustedRoot: string; signer: string }) {
  const manifestPath = join(directory, manifestFile)
  const manifestBytes = readFixedFile(manifestPath, identities)
  assert.equal(digest(manifestBytes), release.manifestSha256, `发布清单摘要与工作区锁不一致：${domain}`)
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as Manifest
  validateManifest(manifest, domain)
  assert.equal(manifest.commit, release.commit, `发布清单与冻结提交不同：${domain}`)
  const bundle = join(directory, bundleFile)
  readFixedFile(bundle, identities)
  const report = readFixedFile(join(directory, reportFile), identities)
  assert.equal(digest(report), manifest.testReportSha256, `插件测试报告摘要不同：${domain}`)
  validateReport(JSON.parse(report.toString('utf8')), manifest)
  assert.equal(verifyAttestation(gh, manifestPath, manifest, signer, { bundle, root: trustedRoot }), release.id,
    `发布证明的 Release ID 与锁不同：${domain}`)
  return manifest
}

function verifiedTaggedManifest(root: string, directory: string, domain: Domain, pin: TagPin, identities: Identities) {
  const manifestBytes = readFixedFile(join(directory, manifestFile), identities)
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as TaggedManifest
  assert.equal(digest(manifestBytes), pin.manifestSha256, `插件归档清单摘要与工作区锁不一致：${domain}`)
  const report = readFixedFile(join(directory, reportFile), identities)
  assert.equal(digest(report), manifest.testReportSha256, `插件制包回执摘要不同：${domain}`)
  validateTaggedManifest(manifest, JSON.parse(report.toString('utf8')), domain, pin)
  verifyPluginTag(domain, pin, readFixedFile(join(directory, tagObjectFile), identities), pluginSigningKeys(root, domain))
  return manifest
}

async function verifyArchives(directory: string, manifest: Pick<Manifest, 'commit' | 'packages'>, sources: Map<string, SourcePackage>,
  pins: Map<string, Pin>, identities: Identities, nativeBundles: Set<string>) {
  const packages = [], archives = []
  for (const item of manifest.packages) {
    const source = sources.get(item.name)!
    const pin = { name: item.name, version: item.version, sha256: item.sha256, domain: source.domain }
    assert.equal(item.version, source.version, `发布包版本与冻结源码不同：${item.name}`)
    const path = join(directory, archiveFile(item.sha256))
    const native = await verifyNpmArchive(path, pin, item.bytes, identities, source)
    archives.push({ ...pin, commit: manifest.commit, bytes: item.bytes, path })
    if (!pins.has(item.name)) continue
    assert.deepEqual(pin, pins.get(item.name), `选装包与正式发布不同：${item.name}`)
    pins.delete(item.name)
    if (native) nativeBundles.add(item.name)
    packages.push({ ...pin, commit: manifest.commit, bytes: item.bytes, ...(source.sharedRuntime && { sharedRuntime: source.sharedRuntime }) })
  }
  return { packages, archives }
}

function publicationReader(root: string, data: any, lock: PluginSourceLocks, identities: Identities) {
  assert.ok(Boolean(lock.tags) !== Boolean(lock.releases), '插件锁须使用唯一的签发来源合同')
  const tagged = Boolean(lock.tags)
  const publications = tagged ? data.tags : data.releases
  assert.ok(data.schemaVersion === (tagged ? 3 : 2) && publications
    && Object.keys(publications).length === domains.length, '插件原件索引版本或来源无效')
  assert.deepEqual(publications, tagged ? lock.tags : lock.releases, '插件原件索引与工作区锁不同')
  if (tagged) {
    readFixedFile(join(root, '.hep/sources.json'), identities)
    return { publications, manifest: (dir: string, domain: Domain) =>
      verifiedTaggedManifest(root, dir, domain, publications[domain], identities) }
  }
  const signers = readHistoricalTrust(root, publications, identities)
  const gh = join(root, pluginGithubCli), trustedRoot = join(root, pluginTrustedRoot)
  for (const path of [gh, trustedRoot]) {
    const stat = physicalFile(path)
    assert.equal(stat.mode & 0o022, 0, `历史验签工具和可信根不得由其他用户写入：${path}`)
    identities.push([path, bytesOf(stat)])
  }
  return { publications, manifest: (dir: string, domain: Domain) => {
    const pin = publications[domain]
    validateReleasePin(pin)
    return verifiedManifest(dir, domain, pin, { identities, gh, trustedRoot, signer: signers[domain] })
  } }
}

function checkLockedSource(lock: PluginSourceLocks, domain: Domain, commit: string, publishedCommit?: string) {
  const source = lock[domain]
  assert.ok(sha.test(commit) && sha.test(source?.commit) && (source.commit === commit || (lock.tags && publishedCommit === commit))
    && reference(source.origin)
    && originIdentity(source.origin) === `https://github.com/${repositories[domain].name}`
    && source.scope === `@hep-${domain}`, `插件制品须对应冻结源仓、命名空间及提交：${domain}`)
}

export async function verifyPluginPublications(root: string, directory: string, lock: PluginSourceLocks, sourcePackages: SourcePackage[],
  publishedCommits?: Record<Domain, string>) {
  const identities: Identities = []
  const pins = pinnedPackages(lock.published, sourcePackages)
  const sources = new Map(sourcePackages.map(item => [item.name, item]))
  const dir = resolve(directory), index = readFixedFile(join(dir, pluginPublicationIndex), identities)
  const reader = publicationReader(root, JSON.parse(index.toString('utf8')), lock, identities)
  const packages = [], archives = [], nativeBundles = new Set<string>()
  for (const domain of domains) {
    const pin = reader.publications[domain]
    checkLockedSource(lock, domain, pin?.commit, publishedCommits?.[domain])
    const manifest = reader.manifest(join(dir, domain), domain)
    if (domain === 'business') assert.deepEqual(manifest.platform, reader.publications.platform, '业务插件测试所用的平台批次与锁不同')
    assert.deepEqual(manifest.packages.map(item => item.name).sort(),
      sourcePackages.filter(item => item.domain === domain).map(item => item.name).sort(), `归档包集合与冻结源码不同：${domain}`)
    const checked = await verifyArchives(dir, { packages: manifest.packages, commit: pin.commit }, sources, pins, identities, nativeBundles)
    packages.push(...checked.packages)
    archives.push(...checked.archives)
  }
  assert.equal(pins.size, 0, '选装包须出自已验证的发布')
  for (const [path, identity] of identities) {
    assert.deepEqual(bytesOf(physicalFile(path)), identity, `插件发布材料核验期间发生变化：${path}`)
  }
  return { binding: { schemaVersion: 1, indexSha256: digest(index), packages: packages.sort((a, b) => a.name.localeCompare(b.name)) },
    identities: identities.filter(([path]) => path.startsWith(dir + '/')), archives, nativeBundles }
}

export function copyPluginPublicationEvidence(input: string, output: string, verified: VerifiedPublication) {
  for (const [source, identity] of verified.identities) {
    assert.deepEqual(bytesOf(physicalFile(source)), identity, `待保留插件原件发生变化：${source}`)
    const target = join(output, relative(input, source))
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    copyFileSync(source, target, constants.COPYFILE_EXCL)
  }
}
