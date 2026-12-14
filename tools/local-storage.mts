import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, renameSync, rmSync, type Stats } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { repositoryPaths } from './hep-lab-space.mts'
import { storageDirectory } from './storage.mts'
import { gitGuard, mountGuard, processUses, reconcileOperations, storageMounts } from './test/operation-registry.mts'

const repositories = { control: '.', platform: repositoryPaths.platform, data: repositoryPaths.data,
  manager: repositoryPaths.platform_manager_dsh_home, business: repositoryPaths.business_agents } as const
const day = 86_400_000
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
type Item = { repository: string; path: string; reason: string }
type Options = { tmp: boolean; hep: boolean; apply?: boolean; automatic?: boolean; repository?: string; now?: number }

type Result = { candidates: Item[]; deleted: Item[]; retained: Item[]; failed: Item[] }
type Collection = { repo: string; repository: string; area: string; lifetime: number; now: number; options: Options }

function entries(path: string) {
  return stat(path)?.isDirectory() ? readdirSync(path).sort().map(name => join(path, name)) : []
}

function newestWrite(path: string): number {
  const info = lstatSync(path)
  return entries(path).reduce((latest, child) => Math.max(latest, newestWrite(child)), info.mtimeMs)
}

function checkCandidate(root: string, path: string, tasks: boolean, mounted?: ReturnType<typeof storageMounts>, registered = path) {
  mountGuard(path, registered, mounted)
  if (processUses(path) || registered !== path && processUses(registered)) throw Error('有进程使用此路径')
  if (tasks) {
    const record = join(root, '.hep/state/tasks', relative(join(root, '.tmp/tasks'), path), '.task.json')
    if (stat(record) && processUses(dirname(record))) throw Error('管理任务仍在使用')
  }
  gitGuard(root, path)
}

function removalPaths(parent: string, { area, repository }: Collection) {
  return entries(parent).flatMap(path => {
    const name = relative(parent, path)
    if (area !== '.tmp') return [path]
    if (repository === 'control' && name === 'operations') return []
    return ['commands', 'work', 'tasks'].includes(name) ? entries(path) : [path]
  })
}

function offerCandidate(collection: Collection, parent: string, row: Item, mounted: ReturnType<typeof storageMounts>) {
  const info = stat(row.path)
  if (!info) return
  const tasks = relative(parent, row.path).startsWith('tasks/')
  const lifetime = collection.options.automatic && tasks ? 30 * day : collection.lifetime
  const cutoff = collection.now - lifetime
  if (lifetime && info.mtimeMs > cutoff) return
  // 核对挂载后再遍历目录。
  checkCandidate(collection.repo, row.path, tasks, mounted)
  if (lifetime && newestWrite(row.path) > cutoff) return
  return info
}

function removeCandidate(repo: string, path: string, info: Stats) {
  const current = lstatSync(path)
  if (current.dev !== info.dev || current.ino !== info.ino || current.ctimeMs !== info.ctimeMs) throw Error('清理对象已变化')
  const retired = join(dirname(path), '.reclaim-' + randomUUID())
  renameSync(path, retired)
  try {
    const moved = lstatSync(retired)
    if (moved.dev !== info.dev || moved.ino !== info.ino) throw Error('清理对象已变化')
    checkCandidate(repo, retired, false, undefined, path)
    rmSync(retired, { recursive: moved.isDirectory() })
  } catch (error) {
    if (!stat(path)) renameSync(retired, path)
    throw error
  }
}

function cleanItem(collection: Collection, parent: string, path: string, mounted: ReturnType<typeof storageMounts>, result: Result) {
  const row = { repository: collection.repository, path,
    reason: collection.area === '.tmp' ? '可丢弃暂存' : '到期可回收的本地文件' }
  let info
  try { info = offerCandidate(collection, parent, row, mounted) }
  catch (error) { result.retained.push({ ...row, reason: (error as Error).message }); return }
  if (!info) return
  result.candidates.push(row)
  if (!collection.options.apply) return
  try { removeCandidate(collection.repo, path, info); result.deleted.push(row) }
  catch (error) { result.failed.push({ ...row, reason: (error as Error).message }) }
}

function collect(collection: Collection, result: Result) {
  const { repo, repository, area, options } = collection
  const parent = storageDirectory(repo, area)
  const paths = removalPaths(parent, collection)
  if (!paths.length) return
  let mounted
  try { mounted = storageMounts() }
  catch (error) {
    result.retained.push({ repository, path: parent, reason: (error as Error).message })
    return
  }
  const limit = result.candidates.length + (options.automatic ? 64 : paths.length)
  for (const path of paths) {
    if (result.candidates.length >= limit) break
    cleanItem(collection, parent, path, mounted, result)
  }
}

function collectRepository(root: string, repository: string, prefix: string, options: Options, now: number, result: Result) {
  const repo = join(root, prefix)
  if (!stat(join(repo, '.git'))) return
  if (realpathSync(repo) !== repo) throw Error(`仓库根必须是实体目录：${repo}`)
  const base = { repo, repository, now, options }
  if (options.tmp) collect({ ...base, area: '.tmp', lifetime: options.automatic ? day : 0 }, result)
  if (options.hep) collect({ ...base, area: '.hep/cache', lifetime: options.automatic ? 30 * day : 0 }, result)
  if (options.hep && repository === 'platform') collect({ ...base, area: '.hep/state/sdk-control', lifetime: day }, result)
}

export function cleanLocalStorage(root: string, options: Options) {
  root = realpathSync(root)
  const now = options.now ?? Date.now()
  const result: Result = { candidates: [], deleted: [], retained: [], failed: [] }
  const selected = Object.entries(repositories).filter(([name]) => !options.repository || options.repository === name)
  if (!selected.length) throw Error(`未知仓库：${options.repository}`)
  if (options.tmp && selected.some(([name]) => name === 'control')) {
    const operations = reconcileOperations(root, { apply: options.apply, now })
    for (const field of Object.keys(result) as (keyof Result)[]) {
      result[field].push(...operations[field].map(({ path, reason }) => ({ repository: 'control', path, reason })))
    }
  }
  for (const [repository, prefix] of selected) collectRepository(root, repository, prefix, options, now, result)
  return result
}

export function localDirectoryInventory(root: string) {
  let observed
  try { observed = storageMounts() } catch { /* 目录仍可盘点；引用状态在报告中标为未知。 */ }
  return Object.entries(repositories).flatMap(([repository, prefix]) => {
    const repo = join(root, prefix)
    if (!stat(join(repo, '.git')) || realpathSync(repo) !== repo) return []
    return [{ repository, path: repo, directories: entries(repo).filter(path => {
      const name = relative(repo, path)
      return name.startsWith('.') && name !== '.git' && Boolean(stat(path)?.isDirectory() || stat(path)?.isSymbolicLink())
    }).map(path => {
      const name = relative(repo, path)
      const kind = name === '.tmp' ? 'temporary' : name === '.hep' ? 'state-and-configuration'
        : ['.local', '.hep-lab', '.pytest_cache', '.ruff_cache', '.code-review-graph', '.venv'].includes(name) ? 'legacy' : 'repository-tooling'
      let reference: string | null = null
      if (kind !== 'repository-tooling') {
        if (processUses(path)) reference = '有进程使用'
        else if (!observed) reference = '未能读取挂载引用'
        else {
          try { mountGuard(path, path, observed) }
          catch (error) { reference = (error as Error).message }
        }
      }
      return { name, kind, reference, symlink: stat(path)?.isSymbolicLink() === true }
    }) }]
  })
}
