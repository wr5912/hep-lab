import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { reconcileOperations } from './operation-registry.mts'
import { contract, directoryAt, ensureDirectory, requireLayout, workspaceDirectoryLayout } from '../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts'
import { cleanTmp } from '../harness-engineering-platform/packages/tooling/hep-deploy/layout/temporary-gc.mts'

const worktree = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const day = 86_400_000
const releasesPath = '.hep/releases'
const artifactDirectories = ['platform-bundle', 'agent-bundles']
const evidencePath = '.hep/evidence'
const generatedArchive = /\.(?:zip|tar\.gz|tar\.zst)$/
type Candidate = {
  path: string
  reason: string
  bytes: number
  dev: number
  ino: number
  modifiedAt: number
}
type Release = {
  dir: string
  environment: string
  ended: number
  status: 'completed' | 'failed'
  pinned: boolean
  artifacts: string[]
}
type Progress = (message: string) => void
type ReadReferences = () => Promise<string[]>

function document(path: string) {
  try {
    if (realpathSync(path) === path && lstatSync(path).isFile()) return JSON.parse(readFileSync(path, 'utf8'))
  } catch { return undefined }
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path !== '' && path !== '..' && !path.startsWith('../') && !isAbsolute(path)
}

function realEntries(path: string) {
  if (!existsSync(path) || realpathSync(path) !== path) return []
  return readdirSync(path, { withFileTypes: true })
}

function readReleases(root: string): Release[] {
  const parent = join(root, releasesPath)
  return realEntries(parent).filter(entry => entry.isDirectory()).flatMap(entry => {
    const dir = join(parent, entry.name)
    const receipt = document(join(dir, 'release.manifest.yaml'))
    const config = document(join(dir, 'config.snapshot.json'))
    const ended = Date.parse(receipt?.finishedAt ?? '')
    if (receipt?.id !== entry.name || !Number.isFinite(ended)
      || !['completed', 'failed'].includes(receipt?.status)
      || typeof config?.environment !== 'string' || typeof config.arch !== 'string') return []
    const artifacts: string[] = Array.isArray(receipt.artifacts)
      ? receipt.artifacts.map((item: { path?: unknown }) => item.path).filter((value: unknown): value is string => typeof value === 'string') : []
    return [{ dir, environment: config.environment, ended, status: receipt.status,
      pinned: receipt.pinned === true || existsSync(join(dir, '.pin')), artifacts }]
  })
}

function recordReferences(root: string, sources: string[], fileName = /^(?:run|manifest|summary|artifacts|execution|inputs\.lock)\.(?:json|ya?ml)$/) {
  const directories = [root], visited = new Set<string>()
  for (const directory of directories) {
    const stat = lstatSync(directory, { throwIfNoEntry: false })
    if (!stat?.isDirectory()) continue
    const key = `${stat.dev}:${stat.ino}`
    if (visited.has(key)) continue
    visited.add(key)
    for (const entry of realEntries(directory)) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) sources.push(resolve(dirname(path), readlinkSync(path)))
      else if (entry.isDirectory()) directories.push(path)
      else if (entry.isFile() && fileName.test(entry.name)) sources.push(readFileSync(path, 'utf8'))
    }
  }
}

function protectedReferences(root: string) {
  const sources: string[] = []
  const data = join(root, workspaceDirectoryLayout(root).repositories.data)
  for (const name of ['workspace.lock.yaml', 'workspace.lock.previous.yaml']) {
    const path = join(root, '.hep', name)
    if (existsSync(path) && realpathSync(path) === path && lstatSync(path).isFile()) sources.push(readFileSync(path, 'utf8'))
  }
  for (const path of ['evolution/runs', '.hep/state/evaluation-staging']) recordReferences(join(data, path), sources)
  for (const [directory, segment] of [['runs', 'composition-run-file'], ['executions', 'composition-execution-file']] as const) {
    recordReferences(join(data, '.hep/state/mcp', directory), sources, new RegExp(`^${contract.segments[segment]}$`, 'u'))
  }
  return sources
}

function protects(root: string, path: string, sources: string[]) {
  const relativePath = relative(root, path)
  const legacy = relativePath.replace(/^\.hep\//, '.hep-lab/')
  return sources.some(source => [path, relativePath, legacy, join(root, legacy)].some(name => source.includes(name) || source.includes(encodeURI(name))))
}

type Offer = (parent: string, path: string, reason: string, notAfter: number) => void

function generatedFiles(release: Release) {
  if (release.status === 'completed') return release.artifacts.filter(file =>
    !isAbsolute(file) && artifactDirectories.some(directory => dirname(resolve(release.dir, file)) === join(release.dir, directory)))
  return artifactDirectories.flatMap(directory => realEntries(join(release.dir, directory))
    .filter(entry => entry.isFile()).map(entry => join(directory, entry.name)))
}

function releaseCandidates(root: string, now: number, references: string[], offer: Offer) {
  const releases = readReleases(root).sort((a, b) => b.ended - a.ended || a.dir.localeCompare(b.dir))
  const keep = new Map<string, number>()
  for (const release of releases) {
    const key = release.environment
    const rank = keep.get(key) ?? 0
    if (release.status === 'completed') keep.set(key, rank + 1)
    if (release.pinned || protects(root, release.dir, references) || release.status === 'completed' && rank < 3 || release.ended > now - (release.status === 'failed' ? day : 0)) continue
    const files = generatedFiles(release)
    const reason = release.status === 'completed' ? '超出此环境的最近三份已完成发布' : '已失败超过一天的打包制品'
    // 归档摘要是历史验收和签发证据，随回执留存。
    for (const file of files.filter(file => generatedArchive.test(file))) {
      const path = resolve(release.dir, file)
      offer(dirname(path), path, reason, release.ended)
    }
  }
}

function evidenceCandidates(root: string, now: number, offer: Offer) {
  const evidence = join(root, evidencePath)
  for (const entry of realEntries(evidence)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const path = join(evidence, entry.name), report = document(path)
    if (report?.pinned || typeof report?.suite !== 'string' || !Array.isArray(report.results)) continue
    offer(evidence, path, '超过 30 天的工作区测试回执', now - 30 * day)
  }
}

export function planGc(root: string, now = Date.now(), externalReferences: string[] = []): Candidate[] {
  root = realpathSync(root)
  const selected = new Map<string, Candidate>(), references = [...externalReferences, ...protectedReferences(root)]
  const offer: Offer = (parent, path, reason, notAfter) => {
    if (!within(parent, path) || !existsSync(path) || realpathSync(path) !== path) return
    const stats = lstatSync(path)
    const pair = path + '.sha256'
    if (!stats.isFile() || stats.mtimeMs > notAfter || stats.nlink !== 1
      || [path, pair].some(file => existsSync(file + '.pin') || protects(root, file, references))) return
    const key = relative(root, path)
    selected.set(key, { path: key, reason, bytes: stats.size, dev: stats.dev, ino: stats.ino, modifiedAt: stats.mtimeMs })
  }
  releaseCandidates(root, now, references, offer)
  evidenceCandidates(root, now, offer)
  return [...selected.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export async function applyGc(root: string, offered?: Candidate[], readReferences: ReadReferences = async () => [], progress?: Progress) {
  root = requireLayout(root)
  const selected = offered ?? planGc(root, Date.now(), await readReferences())
  const receiptDir = ensureDirectory(root, '.hep/state/gc-runs')
  const receiptPath = join(receiptDir, randomUUID() + '.jsonl')
  writeFileSync(receiptPath, JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), selected }) + '\n', { flag: 'wx', mode: 0o600 })
  const deleted: string[] = [], failed: { path: string, error: string }[] = []
  let removedBytes = 0
  let lastProgress = performance.now()
  progress?.(`已核对 ${selected.length} 个清理候选，开始逐一复核`)
  for (const candidate of selected) {
    const externalReferences = await readReferences()
    const path = join(root, candidate.path)
    try {
      if (!planGc(root, Date.now(), externalReferences).some(current => current.path === candidate.path)) throw new Error('归属、保留期或引用已经变化')
      if (!directoryAt(root, relative(root, dirname(path)))) throw new Error('制品目录已变化')
      const stats = lstatSync(path)
      if (!stats.isFile() || realpathSync(path) !== path || stats.dev !== candidate.dev || stats.ino !== candidate.ino
        || stats.size !== candidate.bytes || stats.mtimeMs !== candidate.modifiedAt || stats.nlink !== 1) throw new Error('制品已变化')
      unlinkSync(path)
      deleted.push(candidate.path)
      removedBytes += candidate.bytes
      writeFileSync(receiptPath, JSON.stringify({ deleted: candidate.path, bytes: candidate.bytes }) + '\n', { flag: 'a' })
    } catch (error) {
      failed.push({ path: candidate.path, error: (error as Error).message })
      writeFileSync(receiptPath, JSON.stringify(failed.at(-1)) + '\n', { flag: 'a' })
    }
    if (progress && performance.now() - lastProgress >= 15_000) {
      progress(`已处理 ${deleted.length + failed.length}/${selected.length} 个候选`)
      lastProgress = performance.now()
    }
  }
  return { mode: 'apply', deleted, failed, removedBytes, receipt: relative(root, receiptPath) }
}

function preview(candidates: Candidate[]) {
  return {
    mode: 'dry-run', candidates, candidateBytes: candidates.reduce((total, item) => total + item.bytes, 0), removedBytes: 0, failed: [],
  }
}

function programFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isFile() || realpathSync(path) !== path) throw new Error(`程序合同必须是所选程序根中的实体文件：${path}`)
  return path
}

function packageExports(root: string): Record<string, unknown> {
  const path = programFile(join(root, 'package.json'))
  return path ? JSON.parse(readFileSync(path, 'utf8')).exports ?? {} : {}
}

function gcContractFiles(programRoot: string) {
  const tooling = join(programRoot, 'packages/tooling/hep-deploy')
  const exports = packageExports(tooling)
  const audit = programFile(join(tooling, 'gc-audit.mts'))
  const references = programFile(join(tooling, 'gc-references.mts'))
  if (audit || references || exports['./gc-audit'] !== undefined || exports['./gc-references'] !== undefined) {
    if (!audit || !references || exports['./gc-audit'] !== './gc-audit.mts' || exports['./gc-references'] !== './gc-references.mts') {
      throw new Error('当前程序的回收审计或 Run 引用公开合同缺失')
    }
    return { audit, references }
  }
  const legacy = join(programRoot, 'packages/tooling/hep-deploy/platform-support/store')
  const persistence = join(programRoot, 'packages/host/hep-persistence-postgres')
  const persisted = packageExports(persistence)['./evaluation-references']
  if (persisted !== undefined && persisted !== './contracts/evaluation-references.ts') throw new Error('历史程序的 Run 引用公开合同无效')
  return { audit: programFile(join(legacy, 'gc-audit.mts')),
    references: programFile(persisted ? join(persistence, persisted) : join(legacy, 'gc-references.mts')) }
}

export async function executeGc(root: string, apply: boolean, progress: Progress) {
  root = requireLayout(root)
  progress('正在查找符合保留规则的制品和测试回执')
  const { repositories } = workspaceDirectoryLayout(root)
  const programRoot = join(root, repositories.program), dataRoot = join(root, repositories.data)
  const workspace = document(join(dataRoot, 'workspace.json'))
  if (!/^workspace-[a-zA-Z0-9-]+$/.test(workspace?.id ?? '') || realpathSync(dataRoot) !== dataRoot) throw Error('工作区归属无法核对')
  const { audit, references } = gcContractFiles(programRoot)
  if (!audit || !references) throw Error('无法读取程序的回收审计与 Run 引用合同')
  const { withGcAudit } = await import(pathToFileURL(audit).href) as typeof import('../harness-engineering-platform/packages/tooling/hep-deploy/gc-audit.mts')
  const { postgresRunReferences } = await import(pathToFileURL(references).href) as typeof import('../harness-engineering-platform/packages/tooling/hep-deploy/gc-references.mts')
  if (typeof withGcAudit !== 'function' || typeof postgresRunReferences !== 'function') throw Error('程序没有完整的回收审计和 PostgreSQL Run 引用入口')
  const read: ReadReferences = async () => {
    const documents = await postgresRunReferences(programRoot, dataRoot)
    if (!Array.isArray(documents) || documents.some(text => typeof text !== 'string')) throw Error('PostgreSQL Run 引用的返回值无效')
    return documents
  }
  progress('正在核对工作区和数据库中的制品引用')
  const candidates = planGc(root, Date.now(), await read())
  return withGcAudit({ programRoot, dataRoot, scope: `${workspace.id}:control-files`, apply, candidates },
    async () => apply ? applyGc(root, candidates, read, progress) : preview(candidates))
}

type DockerScope = 'docker' | 'runtime-images' | 'build-cache'

export async function executeDockerGc(root: string, scope: DockerScope, apply: boolean, cacheIds?: string[]) {
  root = requireLayout(root)
  const { repositories } = workspaceDirectoryLayout(root)
  const programRoot = join(root, repositories.program), dataRoot = join(root, repositories.data)
  const tooling = join(programRoot, 'packages/tooling/hep-deploy')
  const name = { docker: 'storage-gc', 'runtime-images': 'runtime-image', 'build-cache': 'build-cache-gc' }[scope]
  const entry = programFile(join(tooling, name + '.mts'))
  if (!entry || packageExports(tooling)['./' + name] !== './' + name + '.mts') {
    throw Error('当前程序缺少 Docker 回收公开入口：' + name)
  }
  if (scope === 'docker') {
    const { runGc } = await import(pathToFileURL(entry).href) as typeof import('../harness-engineering-platform/packages/tooling/hep-deploy/storage-gc.mts')
    return runGc({ programRoot, dataRoot, controlRoot: root, apply })
  }
  if (scope === 'build-cache') {
    const { runBuildCacheGc } = await import(pathToFileURL(entry).href) as typeof import('../harness-engineering-platform/packages/tooling/hep-deploy/build-cache-gc.mts')
    return runBuildCacheGc({ apply, ids: cacheIds })
  }
  const { pruneRuntimeImages } = await import(pathToFileURL(entry).href) as typeof import('../harness-engineering-platform/packages/tooling/hep-deploy/runtime-image.mts')
  return pruneRuntimeImages(dataRoot, 'lab', !apply, undefined, programRoot)
}

function dockerScope(values: Record<string, string | string[] | boolean | undefined>): DockerScope | undefined {
  const scopes = (['docker', 'runtime-images', 'build-cache'] as const).filter(name => values[name])
  if (values['cache-id'] && !values['build-cache']) throw Error('--cache-id 适用于 --build-cache')
  if (!scopes.length) return
  if (scopes.length > 1 || ['tmp', 'hep', 'automatic', 'operations', 'repo', 'journey'].some(name => values[name] !== undefined)) {
    throw Error('每次须单独指定一个 Docker 回收范围')
  }
  return scopes[0]
}

const repositoryScopes = { control: 'control', platform: 'program', data: 'data',
  manager: 'managerHome', business: 'business' } as const

type FileGcOptions = {
  tmp?: boolean; hep?: boolean; automatic?: boolean; operations?: boolean; repo?: string; journey?: string; apply?: boolean
}
type RepositoryScope = typeof repositoryScopes[keyof typeof repositoryScopes]

function printGc(result: unknown, failed = false) {
  console.log(JSON.stringify(result, null, 2))
  if (failed) process.exitCode = 1
}

function selectRepository(values: FileGcOptions) {
  const { repo, tmp } = values
  if (!repo) return
  if (!tmp) throw Error('--repo 适用于 --tmp')
  if (!Object.hasOwn(repositoryScopes, repo)) throw Error(`未知仓库：${repo}`)
  return repositoryScopes[repo as keyof typeof repositoryScopes]
}

async function temporaryGc(values: FileGcOptions, apply: boolean, progress: Progress, repository?: RepositoryScope) {
  if (values.operations) throw Error('--operations 须单独执行')
  const result = cleanTmp(worktree, { automatic: values.automatic, apply, repository })
  const operations = values.automatic ? reconcileOperations(worktree, { apply }) : undefined
  const artifacts = values.hep ? await executeGc(worktree, apply, progress) : undefined
  printGc({ ...result, operations, artifacts }, Boolean(('failed' in result && result.failed.length)
    || operations?.failed.length || artifacts?.failed.length))
}

async function fileGc(values: FileGcOptions, progress: Progress) {
  if (values.automatic && !values.apply) throw Error('定期应用须使用 --apply')
  const repository = selectRepository(values)
  const temporary = Boolean(values.tmp || values.automatic)
  const apply = values.apply === true
  if (values.journey !== undefined) {
    if (temporary || values.hep || values.operations || !values.journey) throw Error('--journey 须单独指定报告或运行目录')
    const { gcJourney } = await import('../tests/journey-cleanup.mts')
    printGc(await gcJourney(requireLayout(worktree), values.journey, apply, progress))
    return
  }
  if (temporary) {
    return temporaryGc(values, apply, progress, repository)
  }
  if (values.operations) {
    const result = reconcileOperations(requireLayout(worktree), { apply })
    printGc({ mode: apply ? 'apply' : 'dry-run', ...result }, result.failed.length > 0)
    return
  }
  const result = await executeGc(worktree, apply, progress)
  progress('candidates' in result
    ? `预览完成，共 ${result.candidates.length} 个候选`
    : `清理完成，共 ${result.failed.length} 个失败项`)
  printGc(result, result.failed.length > 0)
}

async function main() {
  const { values } = parseArgs({ options: { tmp: { type: 'boolean' }, hep: { type: 'boolean' },
    automatic: { type: 'boolean' }, operations: { type: 'boolean' }, repo: { type: 'string' },
    docker: { type: 'boolean' }, 'runtime-images': { type: 'boolean' },
    'build-cache': { type: 'boolean' }, 'cache-id': { type: 'string', multiple: true },
    journey: { type: 'string' }, apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('用法：tools/hep-lab gc [--tmp | --hep | --operations | --docker | --runtime-images | --build-cache | --journey <报告.json 或运行目录>]'
      + ' [--repo 仓库] [--dry-run | --apply [--automatic]]'
      + '\n--docker 回收工作区 Docker 资源。--runtime-images 回收共享 Runtime 镜像。默认预览。'
      + '\n--build-cache 回收本机构建缓存。已核定退役的缓存可重复指定 --cache-id <完整 ID>。'
      + '\n--journey 清理指定旅程的私有安装和运行资源，保留签发证据。')
    return
  }
  if (values.apply && values['dry-run']) throw new Error('--apply 和 --dry-run 不能同时使用')
  const scope = dockerScope(values)
  if (scope) {
    const apply = values.apply === true
    const result = await executeDockerGc(worktree, scope, apply, values['cache-id'])
    printGc(result, Boolean(result.failed.length || apply && 'warnings' in result && result.warnings.length))
    return
  }
  await fileGc(values, message => console.error(`hep-lab gc ${message}`))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main() } catch (error) {
    console.error(`hep gc: ${(error as Error).message}`)
    process.exitCode = 2
  }
}
