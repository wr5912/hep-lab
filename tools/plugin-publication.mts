import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto'
import { closeSync, constants, copyFileSync, createReadStream, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { join, resolve } from 'node:path'
import { originIdentity } from './hep-lab-space.mts'

export const pluginPublicationIndex = 'plugin-publications.json'
const domains = ['platform', 'business'] as const
type Domain = typeof domains[number]
type Pin = { name: string; version: string; sha256: string; domain: Domain }
type SourcePackage = { name: string; version: string; domain: Domain; dependencies?: Record<string, string>;
  sharedRuntime?: Record<string, string> }
type SourceLock = { commit: string; origin: string; scope: string }
type SignedRecord = { payload?: unknown; signature?: unknown }
type ReviewedBuild = { kind: string; domain: Domain; name: string; version: string; origin: string; commit: string; sha256: string; bytes: number;
  review: { status: string; commit: string; ref: string; change: string };
  test: { status: string; commit: string; run: string; sha256: string; reportSha256: string } }
type Publication = { kind: string; domain: Domain; buildSha256: string; sha256: string; release: string }
type ReleaseEntry = { name: string; reviewedBuild: SignedRecord; publication: SignedRecord }
type Identities = Array<[string, number[]]>
const hex = /^[a-f0-9]{64}$/u
const commit = /^[a-f0-9]{40}$/u
const npmName = /^@[a-z0-9-]+\/[a-z0-9-]+$/u
const version = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const reference = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const bytesOf = (stat: Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]

type VerifiedPublication = Awaited<ReturnType<typeof verifyPluginPublications>>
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

function verificationKey(pem: unknown) {
  assert.ok(reference(pem) && pem.startsWith('-----BEGIN PUBLIC KEY-----'), '插件审批和发布身份须登记公钥')
  const key = createPublicKey(pem)
  assert.equal(key.asymmetricKeyType, 'ed25519', '插件发布验证使用 Ed25519 公钥')
  return { key, fingerprint: digest(key.export({ type: 'spki', format: 'der' })) }
}

function readTrust(root: string, identities: Identities) {
  const sources = JSON.parse(readFixedFile(join(root, '.hep/sources.json'), identities).toString('utf8'))
  const verified = Object.fromEntries(domains.map(domain => {
    const repository = sources.repositories?.[`${domain}_plugins`]
    const role = sources.pluginPublicationTrust?.[domain]
    assert.ok(reference(repository?.url) && reference(repository?.ref) && role, `缺少 ${domain} 插件仓的来源、受保护分支或发布信任配置`)
    const ref = repository.ref.startsWith('refs/heads/') ? repository.ref : `refs/heads/${repository.ref}`
    return [domain, { origin: originIdentity(repository.url), ref, review: verificationKey(role.review), publish: verificationKey(role.publish) }]
  })) as Record<Domain, { origin: string; ref: string; review: ReturnType<typeof verificationKey>; publish: ReturnType<typeof verificationKey> }>
  const keys = domains.flatMap(domain => [verified[domain].review.fingerprint, verified[domain].publish.fingerprint])
  assert.equal(new Set(keys).size, keys.length, '平台和业务的插件审批与发布必须使用各自的独立身份')
  return verified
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

function decoded(value: unknown) {
  assert.equal(typeof value, 'string', '插件发布签名材料格式无效')
  const bytes = Buffer.from(value as string, 'base64')
  assert.ok(bytes.length > 0 && bytes.toString('base64') === value, '插件发布签名材料编码无效')
  return bytes
}

function verifiedRecord<T>(record: SignedRecord | undefined, key: KeyObject, label: string) {
  const bytes = decoded(record?.payload), signature = decoded(record?.signature)
  assert.ok(signature.length === 64 && verify(null, bytes, key, signature), `${label} 签名与登记身份不符`)
  const body = JSON.parse(bytes.toString('utf8')) as T
  assert.ok(body && typeof body === 'object', `${label} 格式无效`)
  return { body, sha256: digest(bytes) }
}

function verifiedBuild(build: ReviewedBuild, pin: Pin, source: SourceLock, authority: ReturnType<typeof readTrust>[Domain]) {
  assert.ok(build.kind === 'hep-plugin-reviewed-build-v1' && build.domain === pin.domain && build.name === pin.name && build.version === pin.version,
    `已审构建与锁定的插件身份不符：${pin.name}`)
  assert.ok(commit.test(source.commit) && source.origin && originIdentity(source.origin) === authority.origin
    && reference(build.origin) && originIdentity(build.origin) === authority.origin && build.commit === source.commit
    && pin.name.startsWith(source.scope + '/'), `插件构建不属于锁定的源仓、命名空间或提交：${pin.name}`)
  assert.ok(build.review?.status === 'approved' && build.review.commit === build.commit && build.review.ref === authority.ref && reference(build.review.change),
    `插件缺少受保护分支最终提交的审批：${pin.name}`)
  assert.ok(build.sha256 === pin.sha256 && Number.isSafeInteger(build.bytes) && build.bytes > 0, `已测插件制品与工作区锁不符：${pin.name}`)
}

function verifyTestEvidence(build: ReviewedBuild, directory: string, identities: Identities) {
  const test = build.test
  assert.ok(test?.status === 'pass' && test.commit === build.commit && test.sha256 === build.sha256
    && reference(test.run) && hex.test(test.reportSha256), `插件缺少对应提交和制品的通过测试：${build.name}`)
  const report = readFixedFile(join(directory, `${test.reportSha256}.test-report`), identities)
  assert.ok(report.length > 0 && digest(report) === test.reportSha256, `插件测试原件与已审构建的摘要不符：${build.name}`)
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
  const original = bytesOf(physicalFile(path))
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

export async function verifyPluginPublications(root: string, directory: string, lock: Record<Domain, SourceLock> & { published?: unknown },
  sourcePackages: SourcePackage[]) {
  const identities: Identities = []
  const trust = readTrust(root, identities), pins = pinnedPackages(lock.published, sourcePackages)
  const sources = new Map(sourcePackages.map(source => [source.name, source]))
  const dir = resolve(directory), index = readFixedFile(join(dir, pluginPublicationIndex), identities)
  const data = JSON.parse(index.toString('utf8')) as { schemaVersion: number; packages: ReleaseEntry[] }
  assert.ok(data?.schemaVersion === 1 && Array.isArray(data.packages) && data.packages.length === pins.size, '插件发布原件集合与选装锁不一致')
  const packages = [], nativeBundles = new Set<string>()
  for (const record of data.packages) {
    const pin = pins.get(record?.name)
    assert.ok(pin, `插件发布原件含未知或重复包：${record?.name ?? ''}`)
    pins.delete(pin.name)
    const authority = trust[pin.domain]
    const { body: build, sha256: buildSha256 } = verifiedRecord<ReviewedBuild>(record.reviewedBuild, authority.review.key, '已审构建')
    verifiedBuild(build, pin, lock[pin.domain], authority)
    verifyTestEvidence(build, dir, identities)
    const { body: publication, sha256: publicationSha256 } = verifiedRecord<Publication>(record.publication, authority.publish.key, '插件发布')
    assert.ok(publication.kind === 'hep-plugin-publication-v1' && publication.domain === pin.domain && publication.buildSha256 === buildSha256
      && publication.sha256 === build.sha256 && reference(publication.release), `发布件未提升已审已测的同一制品：${pin.name}`)
    const source = sources.get(pin.name)!
    if (await verifyNpmArchive(join(dir, `${pin.sha256}.tgz`), pin, build.bytes, identities, source)) nativeBundles.add(pin.name)
    packages.push({ ...pin, commit: build.commit, origin: authority.origin, change: build.review.change, run: build.test.run,
      testReportSha256: build.test.reportSha256, buildSha256, publicationSha256, release: publication.release, bytes: build.bytes,
      reviewer: authority.review.fingerprint, publisher: authority.publish.fingerprint,
      ...(source.sharedRuntime && { sharedRuntime: source.sharedRuntime }) })
  }
  return { binding: { schemaVersion: 1, indexSha256: digest(index), packages: packages.sort((a, b) => a.name.localeCompare(b.name)) },
    identities, nativeBundles }
}

export function copyPluginPublicationEvidence(input: string, output: string, verified: Awaited<ReturnType<typeof verifyPluginPublications>>) {
  const artifacts = verified.binding.packages.flatMap(item => [`${item.sha256}.tgz`, `${item.testReportSha256}.test-report`])
  for (const name of new Set([pluginPublicationIndex, ...artifacts])) {
    copyFileSync(join(input, name), join(output, name), constants.COPYFILE_EXCL)
  }
}
