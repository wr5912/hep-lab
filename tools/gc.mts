import { cleanTmp } from './storage.mts'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { repositoryPaths } from './hep-lab-space.mts'

const worktree = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const day = 86_400_000
const releasesPath = '.hep/releases'
const evidencePath = '.hep/evidence'
const generatedArchive = /\.(?:zip|tar\.gz|tar\.zst)(?:\.sha256)?$/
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

function recordReferences(root: string, sources: string[]) {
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
      else if (entry.isFile() && /^(?:run|manifest|summary|artifacts|execution|inputs\.lock)\.(?:json|ya?ml)$/.test(entry.name)) sources.push(readFileSync(path, 'utf8'))
    }
  }
}

function protectedReferences(root: string) {
  const sources: string[] = []
  const data = join(root, repositoryPaths.data)
  for (const name of ['workspace.lock.yaml', 'workspace.lock.previous.yaml']) {
    const path = join(root, '.hep', name)
    if (existsSync(path) && realpathSync(path) === path && lstatSync(path).isFile()) sources.push(readFileSync(path, 'utf8'))
  }
  for (const path of ['evolution/runs', '.hep/state/evaluation-staging', '.hep/state/mcp/runs']) recordReferences(join(data, path), sources)
  return sources
}

function protects(root: string, path: string, sources: string[]) {
  const relativePath = relative(root, path)
  const legacy = relativePath.replace(/^\.hep\//, '.hep-lab/')
  return sources.some(source => [path, relativePath, legacy, join(root, legacy)].some(name => source.includes(name) || source.includes(encodeURI(name))))
}

type Offer = (parent: string, path: string, reason: string, notAfter: number) => void

function generatedFiles(release: Release) {
  if (release.status === 'completed') return release.artifacts
  return ['platform-bundle', 'agent-bundles'].flatMap(directory => realEntries(join(release.dir, directory))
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
    for (const file of files.filter(file => generatedArchive.test(file) && !isAbsolute(file))) {
      const path = resolve(release.dir, file)
      offer(release.dir, path, reason, release.ended)
      if (!file.endsWith('.sha256')) offer(release.dir, path + '.sha256', reason, release.ended)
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
    const pair = path.endsWith('.sha256') ? path.slice(0, -7) : path + '.sha256'
    if (!stats.isFile() || stats.mtimeMs > notAfter || stats.nlink !== 1
      || [path, pair].some(file => existsSync(file + '.pin') || protects(root, file, references))) return
    const key = relative(root, path)
    selected.set(key, { path: key, reason, bytes: stats.size, dev: stats.dev, ino: stats.ino, modifiedAt: stats.mtimeMs })
  }
  releaseCandidates(root, now, references, offer)
  evidenceCandidates(root, now, offer)
  return [...selected.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export function applyGc(root: string, offered?: Candidate[], externalReferences: string[] = [], progress?: Progress) {
  root = realpathSync(root)
  const selected = offered ?? planGc(root, Date.now(), externalReferences)
  const receiptDir = join(root, '.hep/state/gc-runs')
  for (const path of [join(root, '.hep'), dirname(receiptDir), receiptDir]) {
    if (existsSync(path) && realpathSync(path) !== path) throw new Error('清理回执目录不能通过符号链接访问')
  }
  mkdirSync(receiptDir, { recursive: true, mode: 0o700 })
  if (realpathSync(receiptDir) !== receiptDir) throw new Error('清理回执目录不能通过符号链接访问')
  const receiptPath = join(receiptDir, randomUUID() + '.jsonl')
  writeFileSync(receiptPath, JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), selected }) + '\n', { flag: 'wx', mode: 0o600 })
  const deleted: string[] = [], failed: { path: string, error: string }[] = []
  let removedBytes = 0
  let lastProgress = performance.now()
  progress?.(`已核对 ${selected.length} 个清理候选，开始逐一复核`)
  for (const candidate of selected) {
    const path = join(root, candidate.path)
    try {
      if (!planGc(root, Date.now(), externalReferences).some(current => current.path === candidate.path)) throw new Error('归属、保留期或引用已经变化')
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

async function executeGc(root: string, apply: boolean, progress: Progress) {
  progress('正在查找符合保留规则的制品和测试回执')
  const programRoot = join(root, repositoryPaths.platform), dataRoot = join(root, repositoryPaths.data)
  const module = join(programRoot, 'platform/store/gc-audit.mts')
  if (!existsSync(module) || !existsSync(join(dataRoot, 'workspace.json'))) return apply ? applyGc(root, undefined, [], progress) : preview(planGc(root))
  const { withGcAudit } = await import(pathToFileURL(module).href) as typeof import('../harness-engineering-platform/platform/store/gc-audit.mts')
  const workspace = document(join(dataRoot, 'workspace.json'))
  if (!/^workspace-[a-zA-Z0-9-]+$/.test(workspace?.id ?? '') || realpathSync(dataRoot) !== dataRoot) throw Error('工作区归属无法核对')
  const source = join(programRoot, 'platform/store/gc-references.mts')
  const references = existsSync(source) ? (await import(pathToFileURL(source).href)).postgresRunReferences : undefined
  const read = async (): Promise<string[]> => references ? references(programRoot, dataRoot) : []
  progress('正在核对工作区和数据库中的制品引用')
  const candidates = planGc(root, Date.now(), await read())
  return withGcAudit({ programRoot, dataRoot, scope: `${workspace.id}:control-files`, apply, candidates },
    async () => apply ? applyGc(root, candidates, await read(), progress) : preview(candidates))
}

async function main() {
  const { values } = parseArgs({ options: { tmp: { type: 'boolean' }, journey: { type: 'string' }, apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('用法：tools/hep-lab gc [--tmp | --journey <报告.json 或运行目录>] [--dry-run | --apply]\n--journey 清理指定旅程的私有安装和运行资源，保留签发证据。默认预览。')
    return
  }
  if (values.apply && values['dry-run']) throw new Error('--apply 和 --dry-run 不能同时使用')
  if (values.journey !== undefined) {
    if (values.tmp || !values.journey) throw new Error('--journey 须提供路径且不能与 --tmp 同用')
    const { gcJourney } = await import('../tests/journey-cleanup.mts')
    const result = await gcJourney(worktree, values.journey, values.apply === true, message => console.error(`hep-lab gc ${message}`))
    console.log(JSON.stringify(result, null, 2))
    return
  }
  if (values.tmp) {
    const result = cleanTmp(worktree, values.apply)
    console.log(JSON.stringify(result, null, 2))
    if (result?.failed.length) process.exitCode = 1
    return
  }
  const progress = (message: string) => console.error(`hep-lab gc ${message}`)
  const result = await executeGc(worktree, values.apply === true, progress)
  progress('candidates' in result
    ? `预览完成，共 ${result.candidates.length} 个候选`
    : `清理完成，共 ${result.failed.length} 个失败项`)
  console.log(JSON.stringify(result, null, 2))
  if (result.failed.length) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main() } catch (error) {
    console.error(`hep gc: ${(error as Error).message}`)
    process.exitCode = 2
  }
}
