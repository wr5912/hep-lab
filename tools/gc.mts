import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const worktree = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const day = 86_400_000
const releasesPath = '.hep-lab/releases'
const evidencePath = '.hep-lab/evidence'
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
  arch: string
  ended: number
  status: 'completed' | 'failed'
  pinned: boolean
  artifacts: string[]
}

function document(path: string) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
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
    return [{ dir, environment: config.environment, arch: config.arch, ended, status: receipt.status,
      pinned: receipt.pinned === true || existsSync(join(dir, '.pin')), artifacts }]
  })
}

export function planGc(root: string, now = Date.now()): Candidate[] {
  root = realpathSync(root)
  const releases = readReleases(root).sort((a, b) => b.ended - a.ended || a.dir.localeCompare(b.dir))
  const keep = new Map<string, number>()
  const selected = new Map<string, Candidate>()
  const offer = (parent: string, path: string, reason: string, notAfter: number) => {
    if (!within(parent, path) || !existsSync(path) || realpathSync(path) !== path) return
    const stats = lstatSync(path)
    if (!stats.isFile() || stats.mtimeMs > notAfter || stats.nlink !== 1 || existsSync(path + '.pin')) return
    const key = relative(root, path)
    selected.set(key, { path: key, reason, bytes: stats.size, dev: stats.dev, ino: stats.ino, modifiedAt: stats.mtimeMs })
  }

  for (const release of releases) {
    const key = JSON.stringify([release.environment, release.arch])
    const rank = keep.get(key) ?? 0
    if (release.status === 'completed') keep.set(key, rank + 1)
    if (release.pinned || release.status === 'completed' && rank < 3 || release.ended > now - (release.status === 'failed' ? day : 0)) continue
    const files = release.status === 'completed' ? release.artifacts
      : ['platform-bundle', 'agent-bundles'].flatMap(dir => realEntries(join(release.dir, dir))
          .filter(entry => entry.isFile()).map(entry => join(dir, entry.name)))
    const reason = release.status === 'completed' ? '超出此环境与架构的最近三份发布' : '已失败超过一天的打包制品'
    for (const file of files.filter(file => generatedArchive.test(file) && !isAbsolute(file))) {
      const path = resolve(release.dir, file)
      offer(release.dir, path, reason, release.ended)
      if (!file.endsWith('.sha256')) offer(release.dir, path + '.sha256', reason, release.ended)
    }
  }

  const evidence = join(root, evidencePath)
  for (const entry of realEntries(evidence)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const path = join(evidence, entry.name), report = document(path)
    if (report?.pinned || typeof report?.suite !== 'string' || !Array.isArray(report.results)) continue
    offer(evidence, path, '超过 30 天的工作区测试回执', now - 30 * day)
  }
  return [...selected.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export function applyGc(root: string) {
  root = realpathSync(root)
  const selected = planGc(root)
  const receiptDir = join(root, '.hep-lab/state/gc-runs')
  mkdirSync(receiptDir, { recursive: true, mode: 0o700 })
  if (realpathSync(receiptDir) !== receiptDir) throw new Error('清理回执目录不能通过符号链接访问')
  const receiptPath = join(receiptDir, randomUUID() + '.jsonl')
  writeFileSync(receiptPath, JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), selected }) + '\n', { flag: 'wx', mode: 0o600 })
  const deleted: string[] = [], failed: { path: string, error: string }[] = []
  let removedBytes = 0
  for (const candidate of selected) {
    const path = join(root, candidate.path)
    try {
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
  }
  return { mode: 'apply', deleted, failed, removedBytes, receipt: relative(root, receiptPath) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } } })
    if (values.help) console.log('用法：tools/hep-lab gc [--dry-run | --apply]\n默认预览工作区中过期的发布制品和测试回执。')
    else if (values.apply && values['dry-run']) throw new Error('--apply 和 --dry-run 不能同时使用')
    else if (values.apply) {
      const result = applyGc(worktree)
      console.log(JSON.stringify(result, null, 2))
      if (result.failed.length) process.exitCode = 1
    } else {
      const candidates = planGc(worktree)
      console.log(JSON.stringify({ mode: 'dry-run', candidates, candidateBytes: candidates.reduce((total, item) => total + item.bytes, 0) }, null, 2))
    }
  } catch (error) {
    console.error(`hep gc: ${(error as Error).message}`)
    process.exitCode = 2
  }
}
