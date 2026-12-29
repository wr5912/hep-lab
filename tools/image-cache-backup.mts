import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, createReadStream, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { baseImageSource } from '../harness-engineering-platform/packages/tooling/hep-deploy/base-image-resources.mts'
import { agentCommand } from '../harness-engineering-platform/packages/tooling/hep-deploy/agent/process.mts'
import { directory } from './storage.mts'

type Arch = 'amd64' | 'arm64'
type Package = { name: string; size: number; sha256: string }
type Manifest = { schemaVersion: 1; distribution: 'bookworm'; arch: Arch; createdAt: string; packages: Package[] }
const sha256 = /^[a-f0-9]{64}$/
const archiveName = /^[a-zA-Z0-9][a-zA-Z0-9._+~%:-]*_(?:amd64|arm64|all)\.deb$/
const byName = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const backupRoot = (root: string, arch: Arch, create = false) => directory(root, `.tmp/cache/image-dependencies/apt-bookworm-${arch}`, create)
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined

function checkedArch(value: unknown): Arch {
  if (value !== 'amd64' && value !== 'arm64') throw Error('APT 缓存架构仅支持 amd64 或 arm64')
  return value
}

function checkedDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || realpathSync(path) !== path) throw Error(`需要真实目录 ${path}`)
  return path
}

function checkedFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || realpathSync(path) !== path) throw Error(`需要真实普通文件 ${path}`)
  return stat
}

function checkedPackage(name: unknown, arch: Arch) {
  if (typeof name !== 'string' || !archiveName.test(name)
    || ![`_${arch}.deb`, '_all.deb'].some(suffix => name.endsWith(suffix))) {
    throw Error('备份包含无效的软件包名称或架构')
  }
  return name
}

async function digestPackage(path: string, name: string, signal?: AbortSignal) {
  const stat = checkedFile(path)
  if (!stat.size) throw Error(`软件包为空 ${name}`)
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, signal })) {
    size += chunk.length
    hash.update(chunk)
  }
  if (size !== stat.size) throw Error(`核验期间软件包大小发生变化 ${name}`)
  return { name, size, sha256: hash.digest('hex') }
}

function readManifest(root: string, arch: Arch): Manifest {
  const path = join(root, 'manifest.json')
  checkedFile(path)
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  if (manifest?.schemaVersion !== 1 || manifest?.distribution !== 'bookworm'
    || manifest?.arch !== arch || !Number.isFinite(Date.parse(manifest?.createdAt))) {
    throw Error('APT 备份格式、Debian 版本或架构不匹配')
  }
  if (!Array.isArray(manifest.packages) || !manifest.packages.length) throw Error('APT 备份未记录任何软件包')
  const seen = new Set<string>()
  for (const item of manifest.packages) {
    const name = checkedPackage(item?.name, arch)
    if (seen.has(name) || !Number.isSafeInteger(item.size) || item.size <= 0 || !sha256.test(item.sha256 ?? '')) {
      throw Error(`APT 备份的软件包清单无效 ${name}`)
    }
    seen.add(name)
  }
  return manifest
}

/** staging 为私有目录时，对实际交给 BuildKit 的复制品验摘要。 */
export async function readAptBackup(path: string, arch: Arch, staging?: string, signal?: AbortSignal) {
  const source = checkedDirectory(resolve(path))
  const manifest = readManifest(source, checkedArch(arch))
  const packages = checkedDirectory(join(source, 'packages'))
  const expected = new Map(manifest.packages.map(item => [item.name, item]))
  const names = readdirSync(packages).sort(byName)
  if (names.length !== expected.size || names.some(name => !expected.has(name))) {
    throw Error('APT 备份实际文件与清单不一致')
  }
  if (staging) checkedDirectory(staging)
  for (const name of names) {
    signal?.throwIfAborted()
    const file = join(packages, name), item = expected.get(name)!
    const size = checkedFile(file).size
    if (size !== item.size) throw Error(`软件包大小不匹配 ${name}`)
    const copy = staging ? join(staging, name) : file
    if (staging) copyFileSync(file, copy, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
    const actual = await digestPackage(copy, name, signal)
    if (actual.sha256 !== item.sha256 || actual.size !== item.size) throw Error(`软件包 SHA-256 不匹配 ${name}`)
  }
  return { manifest, directory: source }
}

function docker(...args: string[]) {
  try {
    return execFileSync('docker', args, { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch { throw Error(`Docker 查询失败 ${args.slice(0, 2).join(' ')}`) }
}

function contextHost(name: string) {
  return docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}', name)
}

function socketPath(host: string) {
  if (!host.startsWith('unix:///')) throw Error('APT 备份只能连接本机 Unix 套接字')
  return realpathSync(decodeURIComponent(new URL(host).pathname))
}

function activeBuilder() {
  const context = docker('context', 'show')
  const configuredHost = process.env.DOCKER_CONTEXT ? undefined : process.env.DOCKER_HOST
  const socket = socketPath(configuredHost || contextHost(context))
  const description = docker('buildx', 'inspect')
  const name = /^Name:\s+(\S+)$/m.exec(description)?.[1]
  const driver = /^Driver:\s+(\S+)$/m.exec(description)?.[1]
  const endpoints = [...description.matchAll(/^Endpoint:\s+(\S+)$/gm)].map(match => match[1])
  if (!name || driver !== 'docker') throw Error('APT 备份需要使用本机 Docker 驱动的 BuildKit builder')
  const [endpoint] = endpoints
  if (endpoints.length !== 1 || socketPath(endpoint.includes('://') ? endpoint : contextHost(endpoint)) !== socket) {
    throw Error('BuildKit builder 与当前本机 Docker 套接字不一致')
  }
  return name
}

function copyImage(program: string, arch: Arch) {
  const { reference, digest } = baseImageSource(program, arch)
  if (!digest) throw Error('APT 备份需要来源锁中的固定 Node 基础镜像摘要')
  let record: { Id: string; Os: string; Architecture: string; RepoDigests?: string[] }
  try { [record] = JSON.parse(docker('image', 'inspect', reference)) }
  catch { throw Error(`本机缺少锁定的 linux/${arch} Node 基础镜像 ${reference}`) }
  if (!record || record.Os !== 'linux' || record.Architecture !== arch || !/^sha256:[a-f0-9]{64}$/.test(record.Id)
    || !record.RepoDigests?.some(item => item.endsWith('@' + digest))) {
    throw Error('本机 Node 基础镜像与锁定摘要或构建器架构不匹配')
  }
  const tag = `hep-cache-copy-base:${digest.slice(7)}-${arch}`
  docker('image', 'tag', record.Id, tag)
  return tag
}

type Target = { builder: string; image: string; platform: string; adapter: string; arch: Arch }

function buildTarget(root: string, arch: Arch): Target {
  const builder = activeBuilder()
  const native = /^linux\/(amd64|arm64)$/.exec(docker('version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'))
  if (!native) throw Error('APT 缓存传输需要 AMD64 或 ARM64 Linux Docker 引擎')
  const program = join(root, 'harness-engineering-platform')
  const image = copyImage(program, checkedArch(native[1]))
  return { builder, image, platform: native[0], adapter: join(program, 'packages/runtime/hep-business-runtime/adapter'), arch }
}

function transfer(target: Target, action: 'export' | 'import', path: string, signal: AbortSignal) {
  const { builder, image, platform, adapter, arch } = target
  const output = action === 'export' ? ['--output', `type=local,"dest=${path.replaceAll('"', '""')}"`] :
    ['--build-context', `apt_cache_input=${path}`, '--output', 'type=cacheonly']
  return agentCommand('docker', ['buildx', 'build', '--builder', builder, '--progress', 'plain',
    '--platform', platform, '--network', 'none', '--pull=false', '--target', `${action}-cache`,
    '--build-arg', `DSH_NODE_BASE=${image}`, '--build-arg', `HEP_CACHE_ARCH=${arch}`,
    '--build-arg', `HEP_CACHE_TRANSFER_ID=${randomUUID()}`, '-f', join(adapter, 'apt-cache-transfer.Dockerfile'),
    ...output, adapter], { signal, capture: false })
}

function exportDestination(root: string, arch: Arch, path?: string) {
  const name = `backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  if (!path) return join(backupRoot(root, arch, true), name)
  const output = resolve(root, path)
  checkedDirectory(dirname(output))
  const relativePath = relative(root, output)
  const inside = !isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith('..' + sep)
  if (inside && !relativePath.startsWith(join('.tmp', 'cache') + sep)) throw Error('工作区内的缓存备份须放在 .tmp/cache 下')
  return output
}

async function exportCache(target: Target, output: string, signal: AbortSignal) {
  if (exists(output)) throw Error(`备份目录已存在 ${output}`)
  const staging = mkdtempSync(join(dirname(output), '.apt-cache-export-'))
  try {
    await transfer(target, 'export', staging, signal)
    const packages = checkedDirectory(join(staging, 'packages'))
    const names = readdirSync(packages).sort(byName)
    if (!names.length) throw Error(`当前 builder 没有 linux/${target.arch} 的 Debian Bookworm 软件包缓存`)
    const manifest: Manifest = { schemaVersion: 1, distribution: 'bookworm', arch: target.arch,
      createdAt: new Date().toISOString(), packages: [] }
    for (const file of names) {
      signal.throwIfAborted()
      manifest.packages.push(await digestPackage(join(packages, file), checkedPackage(file, target.arch), signal))
    }
    writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    execFileSync('mv', ['--no-clobber', '-T', '--', staging, output], { stdio: 'inherit' })
    if (exists(staging)) throw Error(`备份目录已存在 ${output}`)
    return manifest
  } finally { rmSync(staging, { force: true, recursive: true }) }
}

function latestBackup(root: string, arch: Arch) {
  const repository = checkedDirectory(backupRoot(root, arch))
  const paths = readdirSync(repository, { withFileTypes: true })
    .filter(item => item.isDirectory() && /^backup-\d{4}-[a-zA-Z0-9-]+$/.test(item.name))
    .map(item => item.name).sort(byName)
  const latest = paths.at(-1)
  if (!latest) throw Error(`没有可导入的 linux/${arch} APT 备份`)
  return join(repository, latest)
}

async function importCache(root: string, arch: Arch, source: string, signal: AbortSignal) {
  const staging = mkdtempSync(join(directory(root, '.tmp/cache/image-dependencies', true), '.apt-cache-import-'))
  try {
    const { manifest } = await readAptBackup(source, arch, staging, signal)
    await transfer(buildTarget(root, arch), 'import', staging, signal)
    return manifest
  } finally { rmSync(staging, { force: true, recursive: true }) }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { arch: { type: 'string' }, directory: { type: 'string' }, help: { type: 'boolean' } } })
  const usage = 'tools/hep-lab image-cache export|import [--arch amd64|arm64] [--directory <备份目录>]'
  if (values.help || !positionals.length) { console.log(usage); return }
  const [action] = positionals
  if (positionals.length !== 1 || !['export', 'import'].includes(action) || values.directory === '') throw Error(usage)
  const root = realpathSync(resolve(import.meta.dirname, '..'))
  const arch = checkedArch(values.arch ?? ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[process.arch])
  const controller = new AbortController()
  const interrupt = () => controller.abort(new Error('APT 缓存传输已中断'))
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  try {
    const path = action === 'export' ? exportDestination(root, arch, values.directory)
      : values.directory ? resolve(root, values.directory) : latestBackup(root, arch)
    const manifest = action === 'export' ? await exportCache(buildTarget(root, arch), path, controller.signal)
      : await importCache(root, arch, path, controller.signal)
    console.log(JSON.stringify({ action, arch, directory: path, packages: manifest.packages.length,
      bytes: manifest.packages.reduce((total, item) => total + item.size, 0) }))
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  main().catch(error => { process.stderr.write(`hep-lab image-cache: ${error.message}\n`); process.exitCode = 1 })
}
