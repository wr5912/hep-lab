import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { testScratch } from '../tools/storage.mts'
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseEnv, promisify } from 'node:util'
import { sha256File, type FileEntry } from '../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'
import { standaloneAdapterFiles } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/runtime-role.mts'
import { standaloneRuntimeAdapterPath } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/standalone-runtime-adapter.mts'
import { nativeHarnessHome } from '../harness-engineering-platform/packages/host/hep-assets/contracts/harness-runtime-config.ts'
import { businessAssetRootExclusions, businessIdentity } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { nativeStandalonePaths } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/standalone/source.mts'
import { deployToolRoot } from './deploy-tool-path.mts'

const require = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const digest = /^[a-f0-9]{64}$/
const identity = /^sha256:[a-f0-9]{64}$/
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const runtimeFiles = ['dsh-dev', 'runtime/dsh-dev.mjs', 'runtime/node/bin/node', 'runtime/bootstrap-docker.sh'] as const
const legacyAdapterFiles = standaloneAdapterFiles.map(file => `runtime/standalone-adapter/${file}` as const)
const configurationFiles = ['config/deployment.env', 'config/seed/standalone.json', 'config/seed/environment.llm-api-key'] as const
const harnessDefinition = 'harness/harness.yaml'
const metadataFiles = ['manifest.json', harnessDefinition, 'runtime-dependencies.validation.json', ...configurationFiles.slice(0, 2)]
const files = [
  'manifest.json', harnessDefinition, ...runtimeFiles, 'runtime-dependencies.validation.json', ...configurationFiles,
] as const
type File = typeof files[number]
type ImageArchiveIdentity = { id: string; fingerprint: string; archiveSha256: string }
type MediaSource = { agentId: string; sourceId: string; sourceCommit: string; candidateSha256: string; arch: 'amd64' | 'arm64'; image: ImageArchiveIdentity }
type ExportPreview = { files: Array<{ path: string; sha256: string }>; image?: ImageArchiveIdentity & { role?: 'managed' | 'standalone' } }
type ExportSource = { programRoot: string; assetRoot: string; agentId: string; experimentId: string; arch: 'amd64' | 'arm64'; mode: 'offline' }

/** 独立包在冻结 Git 来源上补齐制品，两个摘要分别锚定来源和实际导出内容。 */
export async function verifyStandaloneExportSource(input: ExportSource, expected: { sourceCommit: string; candidateSha256: string },
  preview: ExportPreview & { candidateSha256: string }) {
  const [{ inspectAgentSnapshot }, { candidateDigest }] = await Promise.all([
    import(pathToFileURL(join(deployToolRoot(input.programRoot), 'agent/snapshot.mts')).href),
    import(pathToFileURL(join(input.programRoot, 'packages/host/hep-assets/contracts/candidate-files.ts')).href),
  ])
  const snapshot = inspectAgentSnapshot(input)
  assert.deepEqual(snapshot.git, { commit: expected.sourceCommit, dirty: false }, '独立导出器未使用评测所在的固定 Git 提交')
  const sourceSha256 = candidateDigest(snapshot.candidate, businessAssetRootExclusions(businessIdentity(input.experimentId).variantId))
  assert.equal(sourceSha256, expected.candidateSha256, '独立导出的 Git 源码与实际评测不同')
  assert.match(preview.candidateSha256, digest)
  assert.equal(preview.candidateSha256, snapshot.candidateSha256, '独立导出预览的完整资产发生变化')
  assert.deepEqual(preview.files, snapshot.files.map((file: { sourcePath: string; sha256: string }) => ({
    path: `harness/${file.sourcePath}`, sha256: file.sha256,
  })), '独立导出预览的文件范围与实际来源不符')
  return { sourceSha256, exportSha256: snapshot.candidateSha256, fileCount: snapshot.files.length }
}

export async function buildStandaloneMedia(input: ExportSource & {
  out: string; seedFile: string; expectedCandidateSha256: string; image: ImageArchiveIdentity;
}) {
  const { programRoot, assetRoot, agentId, experimentId, arch, mode, out, seedFile, expectedCandidateSha256, image } = input
  assert.ok(digest.test(expectedCandidateSha256) && identity.test(image.id) && digest.test(image.archiveSha256), '独立打包缺少冻结资产或 Runtime 原件摘要')
  const launcher = join(deployToolRoot(programRoot), 'platform-support', 'dsh-deploy')
  const { stdout } = await promisify(execFile)(launcher, ['agent-pack', '--program-root', programRoot, '--data-root', assetRoot,
    '--agent-id', agentId, '--source', experimentId, '--arch', arch, '--mode', mode, '--out', out, '--seed-file', seedFile,
    '--expected-candidate-sha256', expectedCandidateSha256, '--expected-image-id', image.id, '--expected-archive-sha256', image.archiveSha256],
  { cwd: programRoot, encoding: 'utf8', timeout: 1_800_000, maxBuffer: 4 * 1024 * 1024 })
  const artifact = JSON.parse(stdout)
  assert.ok(artifact.agentId === agentId && artifact.experimentId === experimentId && artifact.arch === arch && artifact.mode === mode
    && typeof artifact.archive === 'string' && artifact.archive.endsWith('.zip') && dirname(artifact.archive) === out
    && Number.isSafeInteger(artifact.size) && artifact.size > 0 && digest.test(artifact.sha256), '独立打包回执的候选、输出或摘要不符')
  assert.equal(fileStamp(artifact.archive)[2], artifact.size, '独立打包回执与 ZIP 文件大小不符')
  return { archive: artifact.archive as string, sha256: artifact.sha256 as string, size: artifact.size as number }
}

function fileStamp(path: string) {
  const info = lstatSync(path)
  assert.ok(info.isFile() && realpathSync(path) === path, '独立交付介质、摘要与安装器须为真实路径上的普通文件')
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]
}

async function streamDigest(stream: AsyncIterable<Buffer>, signal: AbortSignal) {
  const hash = createHash('sha256')
  for await (const chunk of stream) {
    signal.throwIfAborted()
    hash.update(chunk)
  }
  return hash.digest('hex')
}

function readConfigurationObject(bytes: Buffer, name: string) {
  try {
    const result = JSON.parse(bytes.toString('utf8'))
    if (result && typeof result === 'object' && !Array.isArray(result)) return result
  } catch { /* 解析错误不得披露包内连接配置。 */ }
  throw new Error(`独立离线介质 ${name} 不是有效的 JSON 对象`)
}

function verifyProfileLayout(definition: Buffer, source: any, seed: any, profile: string, recorded: Map<string, string>) {
  const declaration = require('js-yaml').load(definition.toString('utf8'))
  assert.ok(['web', 'sdk'].includes(profile), '独立离线介质缺少有效 Profile')
  const home = nativeHarnessHome(declaration?.schema_version)
  if (home) {
    const assets = declaration.loadable_assets
    const paths = nativeStandalonePaths(profile, home)
    const root = `harness/${paths.profileDirectory}`, bundle = `harness/${paths.bundle}`
    const preset = `${bundle}/presets/${assets?.preset_file ?? `${assets?.preset_id}/agent.cordis.yml`}`
    assert.ok(assets?.home === home && assets.profile === profile && assets.preset_id === seed.presetId
      && seed.profilePatch === 'cordis.patch.yml' && source.paths?.home === `harness/${home}`
      && source.paths.profileManifest === `${root}/package.json` && source.paths.profilePatch === `${bundle}/cordis.patch.yml`
      && source.paths.managed === `${bundle}/plugins` && source.paths.presets === `${bundle}/presets` && source.paths.preset === preset
      && [`harness/${home}/AGENTS.md`, source.paths.profileManifest, `${root}/cordis.patch.yml`,
        `${bundle}/package.json`, source.paths.profilePatch, preset].every(file => recorded.has(file)),
    '独立离线介质配置种子的原生 HOME、Profile 或 Bundle 与冻结源码不一致')
    return { nativeHome: true, knowledgeDirectory: 'knowledge/offline' }
  }
  assert.ok(source.paths?.home === undefined && typeof seed.profilePatch === 'string' && seed.profilePatch.length > 0
    && source.paths?.profilePatch === `harness/dsh/managed/${seed.profilePatch}` && recorded.has(source.paths.profilePatch),
  '独立离线介质配置种子的固定来源、Profile 或补丁与包内清单不一致')
  return { nativeHome: false, knowledgeDirectory: 'dsh/workspace/knowledge/offline' }
}

/** 只读取已有介质；回执保留同一正式来源、运行时和配置的摘要。 */
export async function inspectStandaloneMedia(path: string, expected: MediaSource, preview: ExportPreview) {
  const archive = resolve(path)
  assert.ok(archive.endsWith('.zip'), '独立交付介质须为 ZIP')
  assert.ok(identity.test(expected.image.id) && identity.test(expected.image.fingerprint) && digest.test(expected.image.archiveSha256)
    && preview.image?.id === expected.image.id && preview.image.fingerprint === expected.image.fingerprint
    && preview.image.archiveSha256 === expected.image.archiveSha256, '导出预览须复用平台实际评测的标准 Runtime 和原始归档')
  const installer = join(dirname(archive), 'install.sh')
  const sidecar = archive + '.sha256'
  const stamps = [archive, installer, sidecar].map(fileStamp)
  assert.ok(stamps[2][2] <= 8192, '独立离线介质摘要文件体积异常')
  const checksum = /^([a-f0-9]{64}) [ *](.+)$/.exec(readFileSync(sidecar, 'utf8').trimEnd())
  assert.ok(checksum && checksum[2] === basename(archive), '独立离线介质随包 SHA-256 或文件名不符')
  const signal = AbortSignal.timeout(180_000)
  const archiveSha256 = await streamDigest(createReadStream(archive, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, signal }), signal)
  assert.equal(archiveSha256, checksum[1], '独立离线介质 ZIP 字节与随包 SHA-256 不符')
  const installerSha256 = await streamDigest(createReadStream(installer, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, signal }), signal)

  const zip = await require('yauzl').openPromise(archive, { strictFileNames: true })
  const names = new Set<string>(), recorded = new Map<string, string>()
  const metadata: Partial<Record<File, Buffer>> = {}
  const harness: FileEntry[] = []
  let imageArchiveSha256: string | undefined
  let hostResourcesFound = false
  try {
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted()
      const name = entry.fileName.replace(/\/$/, '')
      assert.ok(!names.has(name) && !isAbsolute(name) && !name.includes('\\')
        && name.split('/').every((part: string) => part && part !== '.' && part !== '..'), '独立离线介质含重复或越界路径')
      names.add(name)
      if (entry.fileName.endsWith('/')) continue
      const mode: number = entry.externalFileAttributes >>> 16
      const type = mode & constants.S_IFMT
      assert.ok(!type || type === constants.S_IFREG || type === constants.S_IFLNK, '独立离线介质含特殊文件')
      const target = name as File
      const asset = name.startsWith('harness/') ? name.slice('harness/'.length) : undefined
      const adapterFile = name.startsWith(standaloneRuntimeAdapterPath + '/')
      if (!asset && !files.includes(target) && !adapterFile && !legacyAdapterFiles.some(path => path === name)) {
        if (name === 'images/dsh-runtime.tar') {
          assert.ok((!type || type === constants.S_IFREG) && entry.uncompressedSize > 0, '随包 Runtime 镜像不是有效文件')
          imageArchiveSha256 = await streamDigest(await zip.openReadStreamPromise(entry), signal)
        }
        if (name.startsWith('host-resources/') && (!type || type === constants.S_IFREG) && entry.uncompressedSize > 0) hostResourcesFound = true
        continue
      }
      if (type === constants.S_IFLNK || metadataFiles.includes(target)) {
        const maximum = type === constants.S_IFLNK ? 4096 : 4 * 1024 * 1024
        assert.ok(entry.uncompressedSize <= maximum, '独立离线介质元数据尺寸异常')
        const chunks: Buffer[] = []
        for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk)
        const bytes = Buffer.concat(chunks)
        const hash = sha256(bytes)
        if (type === constants.S_IFLNK) {
          assert.ok(asset && !metadataFiles.includes(target), '独立离线介质入口和配置须为普通文件')
          const link = bytes.toString('utf8')
          const resolved = posix.normalize(posix.join(posix.dirname(asset), link))
          assert.ok(link && !isAbsolute(link) && !link.includes('\0') && resolved !== '..' && !resolved.startsWith('../'), '独立离线 Harness 链接越界')
          harness.push({ path: asset, type: 'symlink', target: link })
        } else {
          metadata[target] = bytes
          if (asset) harness.push({ path: asset, type: 'file', sha256: hash, mode: mode & 0o777 })
        }
        recorded.set(name, hash)
      } else {
        const hash = await streamDigest(await zip.openReadStreamPromise(entry), signal)
        recorded.set(name, hash)
        if (asset) harness.push({ path: asset, type: 'file', sha256: hash, mode: mode & 0o777 })
      }
    }
  } finally { zip.close() }
  assert.ok(files.every(name => recorded.has(name)) && imageArchiveSha256 && hostResourcesFound,
    '独立离线介质缺少运行入口、配置、依赖验证、主机资源或随包镜像')
  assert.equal(imageArchiveSha256, expected.image.archiveSha256, '随包镜像归档与平台原始归档的实际字节不同')
  const manifestBytes = metadata['manifest.json']!
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  const { source, image } = manifest
  const currentAdapter = typeof manifest.runtimeAdapterSha256 === 'string'
  const adapterFiles = [...recorded.keys()].filter(path => path.startsWith(standaloneRuntimeAdapterPath + '/')).sort()
  if (currentAdapter) {
    assert.match(manifest.runtimeAdapterSha256, identity)
    assert.ok(!legacyAdapterFiles.some(path => recorded.has(path)) &&
      [...standaloneAdapterFiles, 'package.json', 'runtime-environment.mts', 'web/build.outputs.json']
        .every(file => recorded.has(join(standaloneRuntimeAdapterPath, file))), '独立离线介质的运行适配器不完整')
  } else {
    assert.ok(adapterFiles.length === 0 && legacyAdapterFiles.every(path => recorded.has(path)),
      '独立离线介质缺少运行适配器或固定摘要')
  }
  assert.ok(manifest.schemaVersion === 3 && manifest.kind === 'standalone-agent' && manifest.package?.mode === 'offline'
    && manifest.package?.arch === expected.arch && manifest.package?.name === basename(archive, '.zip')
    && image?.arch === expected.arch && image.archive === 'images/dsh-runtime.tar'
    && image.id === expected.image.id && image.fingerprint === expected.image.fingerprint
    && image.archiveSha256 === imageArchiveSha256 && image.role === preview.image!.role, '独立离线介质清单与平台标准 Runtime 不一致')
  assert.ok(source?.agentId === expected.agentId && source.experimentId === expected.sourceId
    && source.commit === expected.sourceCommit && source.candidateSha256 === expected.candidateSha256
    && source.dirty === false && digest.test(source.harnessSha256), '独立离线介质来源、提交或候选摘要与已评测版本不一致')
  const profile = source.profile ?? 'web'
  const seed = readConfigurationObject(metadata['config/seed/standalone.json']!, 'config/seed/standalone.json')
  assert.ok(seed.agentId === source.agentId && seed.experimentId === source.experimentId && seed.sourceDigest === source.candidateSha256
    && seed.profile === profile,
  '独立离线介质配置种子的固定来源、Profile 或补丁与包内清单不一致')
  const { nativeHome, knowledgeDirectory } = verifyProfileLayout(metadata[harnessDefinition]!, source, seed, profile, recorded)
  const launch = parseEnv(metadata['config/deployment.env']!.toString('utf8'))
  assert.ok(['web', 'sdk'].includes(profile) && launch.AGENT_ID === source.agentId && launch.AGENT_ARCH === expected.arch
    && launch.AGENT_PROFILE === profile && launch.IMAGE_ID === image.id && launch.IMAGE_FINGERPRINT === image.fingerprint,
  '独立离线介质部署配置的智能体、架构、Profile 或镜像与包内清单不一致')
  assert.ok(!launch.AGENT_HARNESS_ROOT || posix.normalize(launch.AGENT_HARNESS_ROOT) === 'harness',
    '独立离线介质部署配置指向包内冻结 Harness 以外的来源')
  const harnessSha256 = sha256(JSON.stringify(harness.sort((left, right) => left.path.localeCompare(right.path))))
  assert.equal(harnessSha256, source.harnessSha256, '独立离线介质 Harness 实际内容与包内清单不一致')
  const previewFiles = new Map(preview.files.map(file => [file.path, file.sha256]))
  assert.ok(previewFiles.size > 0 && previewFiles.size === preview.files.length
    && [...previewFiles].every(([name, hash]) => name.startsWith('harness/') && digest.test(hash) && recorded.get(name) === hash)
    && harness.every(({ path: name }) => previewFiles.has(`harness/${name}`) || name.startsWith(knowledgeDirectory + '/')),
  '独立离线介质 Harness 文件与正式冻结来源预览不一致')
  const audit = JSON.parse(metadata['runtime-dependencies.validation.json']!.toString('utf8'))
  assert.ok(audit.status === 'passed' && audit.role === image.role && audit.scope === 'selected'
    && audit.image === image.id && audit.fingerprint === image.fingerprint
    && Array.isArray(audit.agents) && audit.agents.includes(expected.agentId), '独立离线介质缺少同镜像、同智能体的 Runtime 依赖验证')

  assert.deepEqual([archive, installer, sidecar].map(fileStamp), stamps, '核对期间独立离线介质发生变化')
  const identities = (paths: readonly string[]) => Object.fromEntries(paths.map(name => [name, recorded.get(name)]))
  return {
    kind: 'standalone-agent' as const, mode: 'offline' as const, arch: expected.arch, archive, installer, archiveSha256,
    installerSha256, manifestSha256: sha256(manifestBytes), harnessSha256, nativeHome, profile,
    homeDirectory: source.paths?.home === 'harness/dsh-home' ? 'harness/dsh-home' : 'state/home',
    runtimeAdapterSha256: currentAdapter ? manifest.runtimeAdapterSha256 as string : undefined,
    image: { id: image.id, fingerprint: image.fingerprint, archiveSha256: imageArchiveSha256, role: image.role },
    dependenciesSha256: recorded.get('runtime-dependencies.validation.json'),
    configurationSha256: sha256(JSON.stringify(identities(configurationFiles))),
    programFiles: identities([...runtimeFiles, ...(currentAdapter ? adapterFiles : legacyAdapterFiles)]),
  }
}

/** 用同批安装程序原有打包逻辑复现入口。仅临时生成启动文件，无需重新归档镜像。 */
export async function verifyStandaloneProgram(program: string, medium: Awaited<ReturnType<typeof inspectStandaloneMedia>>) {
  const tooling = deployToolRoot(program)
  const [runtime, { writeZipInstaller }] = await Promise.all([
    import(pathToFileURL(join(tooling, 'agent/runtime/compact.mts')).href),
    import(pathToFileURL(join(tooling, 'fsutil.mts')).href),
  ])
  const scratch = testScratch()
  try {
    runtime.writeRuntimeEntrypoint(scratch, program, medium.arch, medium.profile)
    if (medium.runtimeAdapterSha256) {
      const adapter = 'packages/runtime/hep-business-runtime/adapter'
      const [{ stageStandalone }, { standaloneRuntimeAdapterDigest }] = await Promise.all([
        import(pathToFileURL(join(program, adapter, 'stage-standalone.mts')).href),
        import(pathToFileURL(join(program, adapter, 'standalone-runtime-adapter.mts')).href),
      ])
      const target = join(scratch, standaloneRuntimeAdapterPath)
      stageStandalone(target, program)
      assert.equal(standaloneRuntimeAdapterDigest(target), medium.runtimeAdapterSha256, '独立适配器与同批安装程序不一致')
    } else {
      assert.equal(typeof runtime.copyStandaloneAdapter, 'function', '旧版独立适配器需要对应的安装程序')
      runtime.copyStandaloneAdapter(scratch, program)
    }
    writeZipInstaller(scratch, 'agent', program)
    for (const name of Object.keys(medium.programFiles)) {
      const path = name === 'runtime/bootstrap-docker.sh' ? join(tooling, 'bootstrap-docker.sh') : join(scratch, name)
      assert.equal(sha256File(path), medium.programFiles[name], `独立离线介质的 ${name} 源于不同程序或运行解释器`)
    }
    assert.equal(sha256File(join(scratch, 'install.sh')), medium.installerSha256, '独立离线介质安装器与同批程序不一致')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return { verifiedAgainst: 'installed-program' as const, files: medium.programFiles, installerSha256: medium.installerSha256 }
}
