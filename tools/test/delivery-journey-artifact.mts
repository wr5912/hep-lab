import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, lstatSync, readFileSync, realpathSync, rmSync, statSync, statfsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { testScratch } from '../storage.mts'
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseEnv, promisify } from 'node:util'
import { sha256File, type FileEntry } from '../../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'
import { deployToolRoot } from './deploy-tool-path.mts'

const require = createRequire(new URL('../../harness-engineering-platform/platform/plugin/package.json', import.meta.url))
const digest = /^[a-f0-9]{64}$/
const identity = /^sha256:[a-f0-9]{64}$/
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const runtimeFiles = ['dsh-dev', 'runtime/dsh-dev.mjs', '.hep/toolchain/installed/node/bin/node', 'runtime/bootstrap-docker.sh'] as const
const configurationFiles = ['config/deployment.env', 'config/seed/standalone.json', 'config/seed/environment.llm-api-key'] as const
const metadataFiles = ['manifest.json', 'runtime-dependencies.validation.json', ...configurationFiles.slice(0, 2)]
const files = [
  'manifest.json', ...runtimeFiles, 'runtime-dependencies.validation.json', ...configurationFiles,
] as const
type File = typeof files[number]
type MediaSource = { agentId: string; sourceId: string; sourceCommit: string; candidateSha256: string; arch: 'amd64' | 'arm64' }
type ExportPreview = { files: Array<{ path: string; sha256: string }>; image?: { id: string; fingerprint: string } }
type StandaloneExport = {
  programRoot: string; assetRoot: string; agentId: string; experimentId: string; arch: MediaSource['arch']; mode: 'offline';
  out: string; expectedCandidateSha256: string; expectedImageId: string
}

export async function buildStandaloneMedia(input: StandaloneExport) {
  const { selectAgentRuntime } = await import(pathToFileURL(join(deployToolRoot(input.programRoot), 'agent/prepare.mts')).href)
  const runtime = selectAgentRuntime(input)
  assert.equal(runtime.image.id, input.expectedImageId, '打包镜像与固定预览不一致')
  const imageBytes = runtime.archive ? statSync(runtime.archive).size : runtime.image.size
  assert.ok(Number.isSafeInteger(imageBytes) && imageBytes > 0, '无法核对离线镜像的实际体积')
  // 镜像 TAR 原样写入 ZIP。没有缓存时还需同时保存现场导出的 TAR。
  const minimumBytes = imageBytes * (runtime.archive ? 1 : 2)
  const capacity = statfsSync(input.out)
  assert.ok(capacity.bavail * capacity.bsize > minimumBytes, `独立包空间不足，镜像预计至少占用 ${minimumBytes} 字节`)
  const { stdout } = await promisify(execFile)(join(input.programRoot, 'platform/dsh-deploy'), [
    'agent-pack', '--program-root', input.programRoot, '--data-root', input.assetRoot,
    '--agent-id', input.agentId, '--source', input.experimentId, '--arch', input.arch, '--mode', input.mode,
    '--expected-candidate-sha256', input.expectedCandidateSha256, '--expected-image-id', input.expectedImageId,
    '--out', input.out, '--evidence-dir', join(input.out, 'export-evidence'),
  ], { cwd: input.programRoot, encoding: 'utf8', timeout: 720_000, maxBuffer: 4 * 1024 * 1024 })
  const result = JSON.parse(stdout)
  const { archive, sha256, size } = result
  assert.ok(typeof archive === 'string' && isAbsolute(archive) && dirname(archive) === input.out && archive.endsWith('.zip')
    && digest.test(sha256) && Number.isSafeInteger(size) && size > 0
    && fileStamp(archive)[2] === size && result.agentId === input.agentId && result.experimentId === input.experimentId
    && result.arch === input.arch && result.mode === input.mode, '自动生成的独立包不属于本次交付')
  return { archive: archive as string, sha256: sha256 as string, size: size as number }
}

/** 独立包在冻结 Git 来源上补齐制品，两个摘要分别锚定来源和实际导出内容。 */
export async function verifyStandaloneExportSource(input: {
  programRoot: string; assetRoot: string; agentId: string; experimentId: string; arch: 'amd64' | 'arm64'; mode: 'offline';
}, expected: { sourceCommit: string; candidateSha256: string }, preview: ExportPreview & { candidateSha256: string }) {
  const [{ inspectAgentSnapshot }, { candidateDigest }] = await Promise.all([
    import(pathToFileURL(join(deployToolRoot(input.programRoot), 'agent/snapshot.mts')).href),
    import(pathToFileURL(join(input.programRoot, 'platform/plugin/src/tasks/files.ts')).href),
  ])
  const snapshot = inspectAgentSnapshot(input)
  assert.deepEqual(snapshot.git, { commit: expected.sourceCommit, dirty: false }, '独立导出器未使用评测所在的固定 Git 提交')
  const sourceSha256 = candidateDigest(snapshot.candidate)
  assert.equal(sourceSha256, expected.candidateSha256, '独立导出的 Git 源码与实际评测不同')
  assert.match(preview.candidateSha256, digest)
  assert.equal(preview.candidateSha256, snapshot.candidateSha256, '独立导出预览的完整资产发生变化')
  assert.deepEqual(preview.files, snapshot.files.map((file: { sourcePath: string; sha256: string }) => ({
    path: `harness/${file.sourcePath}`, sha256: file.sha256,
  })), '独立导出预览的文件范围与实际来源不符')
  return { sourceSha256, exportSha256: snapshot.candidateSha256, fileCount: snapshot.files.length }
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

/** 只读取已有介质；回执保留同一正式来源、运行时和配置的摘要。 */
export async function inspectStandaloneMedia(path: string, expected: MediaSource, preview: ExportPreview) {
  const archive = resolve(path)
  assert.ok(archive.endsWith('.zip'), '独立交付介质须为 ZIP')
  assert.ok(identity.test(preview.image?.id ?? '') && identity.test(preview.image?.fingerprint ?? ''), '缺少正式独立 Runtime 身份')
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
  let imageFound = false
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
      if (!asset && !files.includes(target)) {
        if (name === 'images/dsh-runtime.tar') {
          assert.ok((!type || type === constants.S_IFREG) && entry.uncompressedSize > 0, '随包 Runtime 镜像不是有效文件')
          imageFound = true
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
        if (type === constants.S_IFLNK) {
          assert.ok(asset, '独立离线介质入口和配置须为普通文件')
          const link = bytes.toString('utf8')
          const resolved = posix.normalize(posix.join(posix.dirname(asset), link))
          assert.ok(link && !isAbsolute(link) && !link.includes('\0') && resolved !== '..' && !resolved.startsWith('../'), '独立离线 Harness 链接越界')
          harness.push({ path: asset, type: 'symlink', target: link })
        } else metadata[target] = bytes
        recorded.set(name, sha256(bytes))
      } else {
        const hash = await streamDigest(await zip.openReadStreamPromise(entry), signal)
        recorded.set(name, hash)
        if (asset) harness.push({ path: asset, type: 'file', sha256: hash, mode: mode & 0o777 })
      }
    }
  } finally { zip.close() }
  assert.ok(files.every(name => recorded.has(name)) && imageFound && hostResourcesFound,
    '独立离线介质缺少运行入口、配置、依赖验证、主机资源或随包镜像')
  const manifestBytes = metadata['manifest.json']!
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  const { source, image } = manifest
  assert.ok(manifest.schemaVersion === 3 && manifest.kind === 'standalone-agent' && manifest.package?.mode === 'offline'
    && manifest.package?.arch === expected.arch && manifest.package?.name === basename(archive, '.zip')
    && image?.arch === expected.arch && image.archive === 'images/dsh-runtime.tar'
    && image.id === preview.image!.id && image.fingerprint === preview.image!.fingerprint, '独立离线介质架构、模式或 Runtime 与正式预览不一致')
  assert.ok(source?.agentId === expected.agentId && source.experimentId === expected.sourceId
    && source.commit === expected.sourceCommit && source.candidateSha256 === expected.candidateSha256
    && source.dirty === false && digest.test(source.harnessSha256), '独立离线介质来源、提交或候选摘要与已评测版本不一致')
  const profile = source.profile ?? 'web'
  const seed = readConfigurationObject(metadata['config/seed/standalone.json']!, 'config/seed/standalone.json')
  assert.ok(seed.agentId === source.agentId && seed.experimentId === source.experimentId && seed.sourceDigest === source.candidateSha256
    && seed.profile === profile && typeof seed.profilePatch === 'string' && seed.profilePatch.length > 0
    && source.paths?.profilePatch === `harness/dsh/managed/${seed.profilePatch}` && recorded.has(source.paths.profilePatch),
  '独立离线介质配置种子的固定来源、Profile 或补丁与包内清单不一致')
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
    && harness.every(({ path: name }) => previewFiles.has(`harness/${name}`) || name.startsWith('dsh/workspace/knowledge/offline/')),
  '独立离线介质 Harness 文件与正式冻结来源预览不一致')
  const audit = JSON.parse(metadata['runtime-dependencies.validation.json']!.toString('utf8'))
  assert.ok(audit.status === 'passed' && audit.role === 'standalone' && audit.scope === 'selected'
    && audit.image === image.id && audit.fingerprint === image.fingerprint
    && Array.isArray(audit.agents) && audit.agents.includes(expected.agentId), '独立离线介质缺少同镜像、同智能体的 Runtime 依赖验证')

  assert.deepEqual([archive, installer, sidecar].map(fileStamp), stamps, '核对期间独立离线介质发生变化')
  const identities = (paths: readonly File[]) => Object.fromEntries(paths.map(name => [name, recorded.get(name)]))
  return {
    kind: 'standalone-agent' as const, mode: 'offline' as const, arch: expected.arch, archive, installer, archiveSha256,
    installerSha256, manifestSha256: sha256(manifestBytes), harnessSha256, image: { id: image.id, fingerprint: image.fingerprint },
    dependenciesSha256: recorded.get('runtime-dependencies.validation.json'),
    configurationSha256: sha256(JSON.stringify(identities(configurationFiles))),
    programFiles: identities(runtimeFiles),
  }
}

/** 用同批安装程序原有打包逻辑复现入口。仅临时生成启动文件，无需重新归档镜像。 */
export async function verifyStandaloneProgram(program: string, medium: Awaited<ReturnType<typeof inspectStandaloneMedia>>) {
  const tooling = deployToolRoot(program)
  const [{ writeRuntimeEntrypoint }, { writeZipInstaller }] = await Promise.all([
    import(pathToFileURL(join(tooling, 'agent/runtime/compact.mts')).href),
    import(pathToFileURL(join(tooling, 'fsutil.mts')).href),
  ])
  const scratch = testScratch()
  try {
    writeRuntimeEntrypoint(scratch, program, medium.arch)
    writeZipInstaller(scratch, 'agent', program)
    for (const name of runtimeFiles) {
      const path = name === 'runtime/bootstrap-docker.sh' ? join(tooling, 'bootstrap-docker.sh') : join(scratch, name)
      assert.equal(sha256File(path), medium.programFiles[name], `独立离线介质的 ${name} 源于不同程序或运行解释器`)
    }
    assert.equal(sha256File(join(scratch, 'install.sh')), medium.installerSha256, '独立离线介质安装器与同批程序不一致')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return { verifiedAgainst: 'installed-program' as const, files: medium.programFiles, installerSha256: medium.installerSha256 }
}
