import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { gcDirectory } from '../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts'
import { repositoryPathsFor } from './hep-lab-space.mts'
import { directory as storageDirectory } from './storage.mts'

const batchName = /^hep-operation-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const resourceName = /^[a-z0-9][a-z0-9-]{0,39}$/
const manifestName = 'operation.json'
const operationWork = '.tmp/work'
const stateNames = ['active', 'held', 'succeeded', 'failed', 'cancelled'] as const
type State = typeof stateNames[number]
type Identity = { dev: number; ino: number }
type Lease = { pid: number; start: string; boot: string }
type Child = Lease & { name: string }
type Reference = { path: string; reason: string }
type Scratch = { name: string; base: string; baseIdentity: Identity; identity?: Identity; removedAt?: number }
type Manifest = {
  schemaVersion: 1
  id: string
  kind: string
  lease: Lease
  createdAt: number
  state: State
  archiveSha256?: string
  release?: string
  releaseIdentity?: Identity
  report?: string
  finishedAt?: number
  retainUntil?: number
  reason?: string
  progress?: unknown
  references: Reference[]
  scratch: Scratch[]
  children?: Child[]
}
type ReconcileOptions = { apply?: boolean; now?: number; isReferenced?: (path: string) => boolean }
type Entry = { operationId: string; path: string; state: State; reason: string }
export type OperationGcResult = { candidates: Entry[]; deleted: Entry[]; retained: Entry[]; failed: Entry[] }

const missing = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')
const emptyResult = (): OperationGcResult => ({ candidates: [], deleted: [], retained: [], failed: [] })
const identity = (stat: Identity): Identity => ({ dev: stat.dev, ino: stat.ino })
const sameIdentity = (stat: Identity | undefined, expected: Identity) => stat?.dev === expected.dev && stat.ino === expected.ino
const optionalStat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const uid = () => {
  if (typeof process.getuid !== 'function') throw Error('验收批次登记要求支持用户与进程身份检查')
  return process.getuid()
}

function isUnder(parent: string, child: string) {
  const rest = relative(parent, child)
  return rest !== '..' && !rest.startsWith('../') && !isAbsolute(rest)
}

const overlaps = (a: string, b: string) => isUnder(a, b) || isUnder(b, a)

function checkedDirectory(path: string, privateDirectory = false) {
  const info = lstatSync(path)
  if (!info.isDirectory() || realpathSync(path) !== path
    || (privateDirectory && (info.uid !== uid() || (info.mode & 0o077) !== 0))) throw Error('目录路径或所有者不符')
  return info
}

function operationsDirectory(root: string, create: boolean, layout = '.hep') {
  checkedDirectory(root)
  const base = join(root, layout, 'operations')
  for (const path of [dirname(base), base]) {
    if (create && !optionalStat(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
    if (!optionalStat(path)) return undefined
    checkedDirectory(path)
  }
  return base
}

function writeManifest(directory: string, manifest: Manifest) {
  const root = resolve(directory, '../../..')
  const work = storageDirectory(root, operationWork, true)
  if (checkedDirectory(directory, true).dev !== checkedDirectory(work).dev) {
    throw Error('验收登记与 .tmp/work 须在同一文件系统')
  }
  const staging = mkdtempSync(join(work, 'operation-registry-'))
  try {
    const temporary = join(staging, manifestName)
    gcDirectory(root, relative(root, staging))
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      writeFileSync(fd, JSON.stringify(manifest, null, 2) + '\n')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temporary, join(directory, manifestName))
    const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(parent) } finally { closeSync(parent) }
  } finally { rmSync(staging, { recursive: true }) }
}

function validIdentity(value: Identity | undefined) {
  return value && Number.isSafeInteger(value.dev) && Number.isSafeInteger(value.ino)
}

function readManifest(directory: string, id: string): Manifest {
  checkedDirectory(directory, true)
  const path = join(directory, manifestName)
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.uid !== uid() || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > 128 * 1024) {
    throw Error('登记文件归属或权限不符')
  }
  const value = JSON.parse(readFileSync(path, 'utf8')) as Manifest
  if (value?.schemaVersion !== 1 || value.id !== id || !resourceName.test(value.kind)) throw Error('登记文件头无效')
  if (!stateNames.includes(value.state) || !validLease(value.lease)
    || (value.state === 'held' && !Number.isFinite(value.retainUntil))) throw Error('登记的批次状态或租约无效')
  if (!Array.isArray(value.scratch) || !value.scratch.every(validScratch)
    || new Set(value.scratch.map(row => row.name)).size !== value.scratch.length) throw Error('登记的暂存对象无效')
  if (!Array.isArray(value.references) || !value.references.every(row => isAbsolute(row.path) && typeof row.reason === 'string')) {
    throw Error('登记的引用对象无效')
  }
  if (value.children !== undefined && (!Array.isArray(value.children)
    || !value.children.every(child => validLease(child) && typeof child.name === 'string' && resourceName.test(child.name)))) {
    throw Error('登记的批次子进程无效')
  }
  return value
}

function validLease(lease?: Lease) {
  return Boolean(lease && Number.isSafeInteger(lease.pid) && lease.pid > 0
    && /^\d+$/.test(lease.start) && /^[0-9a-f-]{36}$/.test(lease.boot))
}

function validScratch(row: Scratch) {
  return resourceName.test(row.name) && isAbsolute(row.base) && validIdentity(row.baseIdentity)
    && (row.identity === undefined || validIdentity(row.identity))
}

function withBatchLock<T>(directory: string, work: () => T): T {
  checkedDirectory(directory, true)
  const fd = openSync(join(directory, '.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== uid() || stat.nlink !== 1 || stat.mode & 0o077) throw Error('批次锁属性不符')
    // flock 通过继承的文件描述符锁住同一文件。父进程关闭描述符或退出即释放。
    const lock = spawnSync('flock', ['-n', '-E', '75', '-x', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd], timeout: 5000 })
    if (lock.status === 75) throw Error('批次正在由另一进程操作')
    if (lock.status !== 0) throw Error('无法核对批次锁')
    return work()
  } finally { closeSync(fd) }
}

function bootId() {
  return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
}

function processIdentity(pid: number) {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (!/^\d+$/.test(fields[19])) throw Error('进程出生标识无法核对')
    return fields[0] === 'Z' ? undefined : { start: fields[19], parent: Number(fields[1]) }
  } catch (error) {
    if (!missing(error)) throw error
    return undefined
  }
}

function processStart(pid: number) {
  return processIdentity(pid)?.start
}

function scratchPath(root: string, directory: string, manifest: Manifest, scratch: Scratch) {
  const prefix = scratch.base === join(root, operationWork) ? 'operation-' : 'hep-scratch-'
  const name = scratch.base === directory ? scratch.name : prefix + manifest.id.slice('hep-operation-'.length) + '-' + scratch.name
  return join(scratch.base, name)
}

function retainedReason(manifest: Manifest, now: number) {
  return activeReason(manifest) ?? (manifest.state === 'held' && manifest.retainUntil! > now
    ? manifest.reason || '同批交接仍在保留期' : undefined)
}

function activeReason(manifest: Manifest) {
  const boot = bootId()
  if (manifest.state === 'active' && boot === manifest.lease.boot && processStart(manifest.lease.pid) === manifest.lease.start) return '批次进程仍在运行'
  const running = manifest.children?.find(child => child.boot === boot && processStart(child.pid) === child.start)
  if (running) return `已登记子进程仍在运行：${running.name}（PID ${running.pid}）`
}

function admitOperation<T>(base: string, kind: string, exclusive: boolean, action: () => T, current?: string) {
  if (!exclusive) return action()
  return withBatchLock(base, () => {
    for (const id of readdirSync(base)) {
      const directory = join(base, id)
      if (id === current || !batchName.test(id) || !optionalStat(join(directory, manifestName))) continue
      const manifest = readManifest(directory, id)
      const reason = manifest.kind === kind ? activeReason(manifest) : undefined
      if (reason) throw Error(`同类验收批次 ${id} 正在占用资源：${reason}`)
    }
    return action()
  })
}

function checkedScratch(scratch: Scratch, named: string, tomb: string) {
  if (!sameIdentity(checkedDirectory(scratch.base), scratch.baseIdentity)) throw Error('暂存父目录身份已变化')
  const original = optionalStat(named), retired = optionalStat(tomb)
  if (!original && !retired) return undefined
  if (!scratch.identity || original && retired) throw Error('暂存身份登记不完整或路径冲突')
  const actual = original ? named : tomb
  if (!sameIdentity(checkedDirectory(actual, true), scratch.identity)) throw Error('暂存身份已变化')
  return actual
}

export function requireOperationScratch(root: string, id: string, name: string) {
  root = resolve(root)
  if (!batchName.test(id) || !resourceName.test(name)) throw Error('验收暂存标识无效')
  const base = operationsDirectory(root, false)
  if (!base) throw Error('缺少验收批次登记目录')
  const directory = join(base, id)
  const manifest = readManifest(directory, id)
  const scratch = manifest.scratch.find(row => row.name === name && row.base === join(root, operationWork) && row.removedAt === undefined)
  if (!scratch) throw Error('验收暂存未登记或已回收')
  const named = scratchPath(root, directory, manifest, scratch)
  gcDirectory(root, relative(root, named))
  if (checkedScratch(scratch, named, named + '.reclaim') !== named) throw Error('验收暂存缺失或正在回收')
  return named
}

export function storageMounts() {
  const host: string[] = []
  for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n')) {
    const target = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, digits: string) => String.fromCharCode(parseInt(digits, 8)))
    if (!target) throw Error('无法核对宿主机挂载点')
    host.push(target)
  }
  const options = { encoding: 'utf8' as const, timeout: 10000, maxBuffer: 8 * 1024 * 1024 }
  let ids: string[]
  try {
    ids = execFileSync('docker', ['container', 'ls', '--all', '--quiet', '--no-trunc'], {
      ...options, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split(/\s+/).filter(Boolean)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { host, containers: [] }
    throw Error('无法核对 Docker 挂载引用')
  }
  const containers: { Type?: string; Source?: string }[] = []
  for (let index = 0; index < ids.length; index += 64) {
    const output = execFileSync('docker', ['container', 'inspect', '--format', '{{json .Mounts}}', ...ids.slice(index, index + 64)], options)
    for (const line of output.trim().split('\n')) {
      const mounts = JSON.parse(line) as { Type?: string; Source?: string }[] | null
      containers.push(...mounts ?? [])
    }
  }
  return { host, containers }
}

export function mountGuard(path: string, registered = path, observed = storageMounts()) {
  if (observed.host.some(target => isUnder(path, target))) throw Error('目录包含宿主机挂载点')
  if (observed.containers.some(mount => mount.Source && mountUsesScratch(mount, path, registered))) throw Error('有容器配置引用此目录')
}

function mountUsesScratch(mount: { Type?: string; Source?: string }, path: string, registered: string) {
  const source = resolve(mount.Source!)
  if (overlaps(path, source) || overlaps(registered, source)) return true
  if (mount.Type !== 'bind') return false
  const actual = referencePath(source)
  return overlaps(path, actual) || overlaps(registered, actual)
}

function processLinksUse(root: string, path: string) {
  const pointers = ['cwd', 'root', 'exe']
  try { pointers.push(...readdirSync(join(root, 'fd')).map(fd => 'fd/' + fd)) } catch { /* 进程退出或受内核保护。 */ }
  for (const pointer of pointers) {
    let target: string
    try { target = readlinkSync(join(root, pointer)) } catch { continue }
    if (isAbsolute(target) && isUnder(path, target.replace(/ \(deleted\)$/, ''))) return true
  }
  return false
}

function processMetadataUses(root: string, path: string) {
  try {
    const temporary = readFileSync(join(root, 'environ'), 'utf8').split('\0').find(entry => entry.startsWith('TMPDIR='))?.slice(7)
    if (temporary && isAbsolute(temporary) && isUnder(path, temporary)) return true
  } catch { /* 进程退出或受内核保护。 */ }
  try {
    return readFileSync(join(root, 'maps'), 'utf8').split('\n').some(line => {
      const target = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/.exec(line)?.[1]
      return target && isUnder(path, target.replace(/ \(deleted\)$/, ''))
    })
  } catch { return false }
}

export function processUses(path: string) {
  for (const name of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    const root = join('/proc', name)
    if (optionalStat(root)?.uid !== uid()) continue
    if (processLinksUse(root, path) || processMetadataUses(root, path)) return true
  }
  return false
}

function registeredWorktreeWithin(repo: string, path: string) {
  const listing = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 5000 })
  return listing.split('\n').filter(line => line.startsWith('worktree ')).some(line => {
    const registered = line.slice('worktree '.length)
    return registered.startsWith('"') || isUnder(path, registered)
  })
}

export function gitGuard(root: string, path: string) {
  for (const repo of [root, ...Object.values(repositoryPathsFor(root)).map(source => join(root, source))]) {
    if (!optionalStat(join(repo, '.git'))) continue
    if (isUnder(repo, path) && execFileSync('git', ['-C', repo, '--literal-pathspecs', 'ls-files', '-z', '--', relative(repo, path)],
      { encoding: 'utf8', timeout: 5000 })) throw Error('目录包含 Git 跟踪的文件')
    if (registeredWorktreeWithin(repo, path)) throw Error('暂存目录可能含已登记的 Git 工作树')
  }
  const directories = optionalStat(path)?.isDirectory() ? [path] : []
  for (let next: string | undefined; (next = directories.pop());) {
    const entries = readdirSync(next, { withFileTypes: true })
    const names = new Set(entries.map(entry => entry.name))
    if (names.has('.git') || names.has('.pin') || ['HEAD', 'objects', 'refs'].every(name => names.has(name))) {
      throw Error('暂存目录含 Git 数据或保留标记')
    }
    for (const entry of entries.filter(entry => entry.isDirectory())) directories.push(join(next, entry.name))
  }
}

function referencePath(path: string) {
  try { return realpathSync(path) }
  catch (error) {
    if (!missing(error)) throw error
    return path
  }
}

function manifestsUse(root: string, named: string, own: Manifest) {
  const hasReference = (manifest: Manifest) => [manifest.report, manifest.release, ...manifest.references.map(row => row.path)]
    .some(path => path && (overlaps(named, path) || overlaps(named, referencePath(path))))
  if (hasReference(own)) return true
  for (const layout of ['.hep', '.hep-lab']) {
    const base = operationsDirectory(root, false, layout)
    if (!base) continue
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === own.id || !batchName.test(entry.name)) continue
      const directory = join(base, entry.name)
      if (optionalStat(join(directory, manifestName)) && hasReference(readManifest(directory, entry.name))) return true
    }
  }
  return false
}

function guardScratch(root: string, actual: string, named: string, manifest: Manifest, options: ReconcileOptions) {
  mountGuard(actual, named)
  if (processUses(actual)) throw Error('正在运行的进程仍使用暂存目录')
  gitGuard(root, actual)
  if (manifestsUse(root, named, manifest) || options.isReferenced?.(named)) throw Error('证据、发布包或运行记录仍引用暂存目录')
}

function removeCheckedScratch(scratch: Scratch, named: string, tomb: string, actual: string) {
  if (checkedScratch(scratch, named, tomb) !== actual) throw Error('暂存状态已变化')
  if (actual === named) renameSync(named, tomb)
  if (checkedScratch(scratch, named, tomb) !== tomb) throw Error('回收目标身份已变化')
  rmSync(tomb, { recursive: true })
}

function finishScratch(directory: string, manifest: Manifest, scratch: Scratch, now: number) {
  scratch.removedAt = now
  writeManifest(directory, manifest)
}

function inspectScratch(root: string, scratch: Scratch, named: string, tomb: string, currentLayout: boolean) {
  if (currentLayout) {
    gcDirectory(root, relative(root, named))
    gcDirectory(root, relative(root, tomb))
  }
  if (!optionalStat(named) && !optionalStat(tomb) && !optionalStat(scratch.base)) return undefined
  return checkedScratch(scratch, named, tomb)
}

function reconcileScratch(root: string, directory: string, manifest: Manifest, scratch: Scratch, options: ReconcileOptions, result: OperationGcResult) {
  if (scratch.removedAt !== undefined) return
  const named = scratchPath(root, directory, manifest, scratch)
  const currentLayout = scratch.base === join(root, operationWork)
  const tomb = join(scratch.base, currentLayout ? basename(named) + '.reclaim' : '.' + basename(named) + '.reclaim')
  const entry = { operationId: manifest.id, state: manifest.state, path: named, reason: '已登记且无引用的派生暂存' }
  const held = retainedReason(manifest, options.now ?? Date.now())
  if (held) { result.retained.push({ ...entry, reason: held }); return }
  try {
    const actual = inspectScratch(root, scratch, named, tomb, currentLayout)
    if (actual) {
      guardScratch(root, actual, named, manifest, options)
      result.candidates.push(entry)
    }
    if (!options.apply) return
    if (actual) {
      removeCheckedScratch(scratch, named, tomb, actual)
      result.deleted.push(entry)
    }
    finishScratch(directory, manifest, scratch, options.now ?? Date.now())
  } catch (error) {
    const target = options.apply && optionalStat(tomb) ? result.failed : result.retained
    target.push({ ...entry, reason: (error as Error).message })
  }
}

function reconcileBatch(root: string, directory: string, id: string, options: ReconcileOptions, result: OperationGcResult) {
  const inspect = () => {
    const manifest = readManifest(directory, id)
    for (const scratch of manifest.scratch) reconcileScratch(root, directory, manifest, scratch, options, result)
  }
  try { options.apply ? withBatchLock(directory, inspect) : inspect() }
  catch (error) { result.retained.push({ operationId: id, state: 'active', path: directory, reason: (error as Error).message }) }
}

function operationBatches(base: string | undefined) {
  if (!base) return []
  return readdirSync(base, { withFileTypes: true }).filter(entry => entry.isDirectory() && batchName.test(entry.name))
    .map(entry => ({ id: entry.name, path: join(base, entry.name) }))
}

function unregisteredOperations(bases: (string | undefined)[]) {
  return bases.flatMap(base => base ? readdirSync(base, { withFileTypes: true })
    .filter(entry => (entry.isDirectory() && !batchName.test(entry.name)) || entry.isSymbolicLink())
    .map(entry => ({ path: join(base, entry.name), reason: '缺少可执行的回收登记，须核对批次归属和保留证据' })) : [])
}

export function reconcileOperations(root: string, options: ReconcileOptions = {}) {
  root = resolve(root)
  const result = emptyResult()
  const current = operationsDirectory(root, false)
  const historical = operationsDirectory(root, false, '.hep-lab')
  for (const { id, path } of operationBatches(current)) {
    reconcileBatch(root, path, id, options, result)
  }
  for (const { id, path } of operationBatches(historical)) {
    try {
      const manifest = readManifest(path, id)
      result.retained.push({ operationId: id, path, state: manifest.state, reason: '历史批次按原路径保留' })
    } catch (error) {
      result.retained.push({ operationId: id, path, state: 'active', reason: (error as Error).message })
    }
  }
  return { ...result, unregistered: unregisteredOperations([current, historical]) }
}

/** 旅程续跑按阶段回执找回本轮暂存。移除容器后仍用常规回收检查处理目录。 */
export function recoverOperationForReport(root: string, id: string, report: string, kind: string, apply = false) {
  root = resolve(root)
  if (!batchName.test(id) || !isAbsolute(report) || !isUnder(root, report)) throw Error('验收批次或阶段回执标识无效')
  const registry = operationsDirectory(root, false)
  if (!registry) throw Error('缺少验收批次登记目录')
  const directory = join(registry, id)
  const recover = () => {
    const manifest = readManifest(directory, id)
    if (manifest.report !== report || manifest.kind !== kind) throw Error('暂存登记不属于本阶段回执')
    const held = retainedReason(manifest, Date.now())
    if (held) throw Error(held)
    const result = emptyResult()
    const scratch: { name: string; path: string; actual?: string }[] = []
    for (const row of manifest.scratch) {
      if (row.removedAt !== undefined) continue
      if (row.base !== join(root, operationWork)) throw Error('验收续跑暂存位于未登记的父目录')
      const path = scratchPath(root, directory, manifest, row)
      const actual = inspectScratch(root, row, path, path + '.reclaim', true)
      scratch.push({ name: row.name, path, actual })
      if (apply) reconcileScratch(root, directory, manifest, row, { apply }, result)
    }
    return { scratch, ...result }
  }
  return apply ? withBatchLock(directory, recover) : recover()
}

export function beginOperation(root: string, options: { kind: string; exclusive?: boolean; archiveSha256?: string; release?: string; report?: string }) {
  root = resolve(root)
  if (!resourceName.test(options.kind) || options.archiveSha256 && !/^[0-9a-f]{64}$/.test(options.archiveSha256)) throw Error('验收批次类型或候选摘要无效')
  const begin = processStart(process.pid)
  if (!begin) throw Error('无法登记当前进程身份')
  const id = 'hep-operation-' + randomUUID(), base = operationsDirectory(root, true)!, directory = join(base, id)
  const release = options.release && resolve(root, options.release)
  const media = release && optionalStat(release)
  const register = () => {
    mkdirSync(directory, { mode: 0o700 })
    writeManifest(directory, {
      schemaVersion: 1, id, kind: options.kind, lease: { pid: process.pid, start: begin, boot: bootId() },
      createdAt: Date.now(), state: 'active', scratch: [], references: [],
      archiveSha256: options.archiveSha256, release, releaseIdentity: media ? identity(media) : undefined,
      report: options.report && resolve(root, options.report),
    })
  }
  admitOperation(base, options.kind, Boolean(options.exclusive), register)
  return operationHandle(root, directory, id)
}

export function resumeOperation(root: string, id: string, kind: string, exclusive = false) {
  root = resolve(root)
  const base = operationsDirectory(root, false)
  if (!base || !batchName.test(id)) throw Error('待恢复批次 ID 无效')
  const directory = join(base, id)
  const start = processStart(process.pid)
  if (!start) throw Error('无法登记恢复进程身份')
  const resume = () => withBatchLock(directory, () => {
    const manifest = readManifest(directory, id)
    if (manifest.kind !== kind || retainedReason(manifest, Date.now())) throw Error('批次类型不匹配或仍由原进程持有')
    Object.assign(manifest, { state: 'active', lease: { pid: process.pid, start, boot: bootId() }, children: [] })
    delete manifest.finishedAt
    delete manifest.retainUntil
    delete manifest.reason
    writeManifest(directory, manifest)
  })
  admitOperation(base, kind, exclusive, resume, id)
  return operationHandle(root, directory, id)
}

function operationHandle(root: string, directory: string, id: string) {
  const edit = <T>(fn: (manifest: Manifest) => T) => withBatchLock(directory, () => {
    const manifest = readManifest(directory, id)
    if (manifest.state !== 'active' || manifest.lease.pid !== process.pid || manifest.lease.start !== processStart(process.pid)) {
      throw Error('验收批次已关闭或当前进程不持有租约')
    }
    return fn(manifest)
  })
  return {
    id, directory,
    assertActive() { edit(() => undefined) },
    registerChild(pid: number, name: string) {
      if (!Number.isSafeInteger(pid) || pid <= 1 || !resourceName.test(name)) throw Error('批次子进程登记无效')
      const processInfo = processIdentity(pid)
      if (!processInfo) return () => {}
      if (processInfo.parent !== process.pid) throw Error('仅登记当前批次直接创建的子进程')
      const child = { pid, name, start: processInfo.start, boot: bootId() }
      edit(manifest => {
        manifest.children = [...manifest.children ?? [], child]
        writeManifest(directory, manifest)
      })
      return () => edit(manifest => {
        manifest.children = manifest.children?.filter(row => row.pid !== pid || row.start !== child.start)
        writeManifest(directory, manifest)
      })
    },
    progress() { return edit(manifest => manifest.progress) },
    saveProgress(progress: unknown) {
      edit(manifest => {
        manifest.progress = progress
        if (Buffer.byteLength(JSON.stringify(manifest)) >= 120 * 1024) throw Error('阶段记录超过批次登记容量')
        writeManifest(directory, manifest)
      })
    },
    createScratch(name: string, base?: string) {
      return edit(manifest => {
        if (!resourceName.test(name) || manifest.scratch.some(row => row.name === name)) throw Error('暂存名称无效或已经登记')
        const target = join(root, operationWork)
        if (base !== undefined && resolve(root, base) !== target) throw Error('验收暂存根须为控制仓 .tmp/work')
        storageDirectory(root, operationWork, true)
        const row: Scratch = { name, base: target, baseIdentity: identity(checkedDirectory(target)) }
        const scratch = scratchPath(root, directory, manifest, row)
        gcDirectory(root, relative(root, scratch))
        manifest.scratch.push(row)
        writeManifest(directory, manifest)
        mkdirSync(scratch, { mode: 0o700 })
        row.identity = identity(checkedDirectory(scratch, true))
        writeManifest(directory, manifest)
        return scratch
      })
    },
    recordRetained(path: string, reason: string) {
      edit(manifest => {
        manifest.references.push({ path: resolve(root, path), reason })
        writeManifest(directory, manifest)
      })
    },
    close(state: Exclude<State, 'active'>, { retainUntil, reason }: { retainUntil?: number; reason?: string } = {}) {
      if (!stateNames.includes(state) || state === ('active' as State)
        || (state === 'held' && (!Number.isSafeInteger(retainUntil) || retainUntil! <= Date.now()))) throw Error('结束状态或保留期限无效')
      edit(manifest => {
        Object.assign(manifest, { state, retainUntil, reason, finishedAt: Date.now() })
        writeManifest(directory, manifest)
      })
      const result = emptyResult()
      reconcileBatch(root, directory, id, { apply: true }, result)
      return result
    },
  }
}
