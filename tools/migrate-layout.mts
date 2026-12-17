import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  readdirSync, realpathSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { directory, occupiedPaths } from './storage.mts'

const collections = ['operations', 'releases', 'evidence', 'state'] as const
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
type Identity = { dev: number; ino: number; mtimeMs: number }
type Move = { from: string; to: string; identity: Identity }
type Retained = { path: string; reason: string }

function within(path: string, parent: string) {
  const rest = relative(parent, path)
  return rest !== '..' && !rest.startsWith('../') && !isAbsolute(rest)
}

function nearestDirectory(path: string): string {
  while (!existsSync(path)) path = dirname(path)
  return path
}

function legacyEntries(root: string, path: string, blockers: string[]) {
  try {
    const location = directory(root, path)
    return existsSync(location) ? readdirSync(location).sort() : []
  } catch (error) {
    blockers.push((error as Error).message)
    return []
  }
}

function pickMoves(root: string, retained: Retained[], blockers: string[]) {
  const moves: Move[] = []
  const add = (from: string, to: string, generated = false) => {
    try {
      if (dirname(from) !== '.') directory(root, dirname(from))
      const source = join(root, from), info = stat(source)
      if (!info) return
      if (info.isDirectory() && ['operation.json', 'release.manifest.yaml', '.pin'].some(name => stat(join(source, name)))) {
        retained.push({ path: from, reason: '冻结批次的回执依赖原路径' })
        return
      }
      directory(root, dirname(to))
      const target = join(root, to)
      if (stat(target)) {
        if (generated) retained.push({ path: from, reason: '现行投影已生成，历史文件按原路径保留' })
        else blockers.push(`目标已存在：${to}`)
        return
      }
      if ((!info.isDirectory() && !info.isFile()) || info.dev !== stat(nearestDirectory(dirname(target)))?.dev) {
        blockers.push(`源为链接、特殊文件或跨文件系统：${from}`)
        return
      }
      if (info.isDirectory() && execFileSync('find', [source, '-xdev', '-name', '.git', '-prune', '-type', 'f', '-print', '-quit'],
        { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()) {
        blockers.push(`Git 工作树须用 git worktree move 迁移：${from}`)
        return
      }
      const { dev, ino, mtimeMs } = info
      moves.push({ from, to, identity: { dev, ino, mtimeMs } })
    } catch (error) { blockers.push(`${from}：${(error as Error).message}`) }
  }
  for (const name of collections) {
    for (const entry of legacyEntries(root, `.hep-lab/${name}`, blockers)) {
      const from = `.hep-lab/${name}/${entry}`
      if (name === 'state') retained.push({ path: from, reason: '历史状态由原有使用方核对归属后迁移' })
      else add(from, `.hep/${name}/${entry}`)
    }
  }
  add('.hep-lab/manifest.json', '.hep/state/manifest.json', true)
  add('hep-lab.yaml', '.hep/state/hep-lab.yaml', true)
  add('.hep-lab/workspace.lock.previous.yaml', '.hep/workspace.lock.previous.yaml')
  add('.local/toolchain', '.hep/toolchain')
  const dataState = 'manager-workspace/harness-engineering-platform-data/.hep/state'
  for (const name of ['document-operations', 'variant-generations']) add(`${dataState}/${name}`, `${dataState}/artifacts/${name}`)
  for (const [repo, name] of [
    ['', 'default'], ['harness-engineering-platform', 'platform'],
    ['harness-engineering-platform/packages/tooling/hep-deploy/platform-support/mcp/lfx', 'lfx'],
    ['platform-manager-dsh-home', 'home'], ['manager-workspace/harness-engineering-platform-data', 'data'],
    ['manager-workspace/business-agents', 'business'],
  ]) add(join(repo, '.pytest_cache'), `.tmp/cache/pytest/${name}`)
  for (const [name, known] of [
    ['.hep-lab', [...collections, 'manifest.json', 'workspace.lock.previous.yaml']],
    ['.local', ['toolchain']],
  ] as const) {
    const unknown = legacyEntries(root, name, blockers).filter(entry => !(known as readonly string[]).includes(entry))
    retained.push(...unknown.map(entry => ({ path: `${name}/${entry}`, reason: '历史文件由原有使用方确认归属' })))
  }
  return moves
}

function physicalPaths(path: string) {
  const original = path.replace(/ \(deleted\)$/u, '')
  try { return [original, realpathSync(original)] }
  catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return [original]
    throw error
  }
}

function preflight(root: string, occupied: () => string[]) {
  const retained: Retained[] = [], blockers: string[] = []
  const moves = pickMoves(root, retained, blockers)
  if (moves.length) {
    try {
      const paths = occupied().filter(isAbsolute).flatMap(physicalPaths)
      const active = moves.filter(({ from }) => paths.some(path => within(path, join(root, from))))
      blockers.push(...active.map(({ from }) => `有进程或挂载占用：${from}`))
    } catch (error) { blockers.push((error as Error).message) }
  }
  return { moves, retained, blockers, valid: blockers.length === 0 }
}

function appendReceipt(fd: number, value: object) {
  writeFileSync(fd, JSON.stringify({ at: new Date().toISOString(), ...value }) + '\n')
  fsyncSync(fd)
}

function applyMove(root: string, move: Move) {
  const source = join(root, move.from), target = join(root, move.to)
  if (dirname(move.from) !== '.') directory(root, dirname(move.from))
  const before = stat(source)
  if (!before || before.dev !== move.identity.dev || before.ino !== move.identity.ino || before.mtimeMs !== move.identity.mtimeMs) {
    throw Error(`迁移源已变化：${move.from}`)
  }
  const parent = directory(root, dirname(move.to), true)
  if (before.dev !== stat(parent)?.dev || stat(target)) throw Error(`迁移目标已变化：${move.to}`)
  execFileSync('mv', ['-T', '-n', '--', source, target], { timeout: 10_000 })
  const after = stat(target)
  if (stat(source) || after?.dev !== before.dev || after.ino !== before.ino) throw Error(`无法核对迁移后的文件身份：${move.to}`)
}

function recordMove(fd: number, root: string, move: Move) {
  appendReceipt(fd, { state: 'moving', ...move })
  try { applyMove(root, move) } catch (error) {
    const failure = (error as Error).message
    appendReceipt(fd, { state: 'failed', ...move, failure })
    return failure
  }
  appendReceipt(fd, { state: 'moved', ...move })
}

function applyPlan(root: string, receipts: string, plan: ReturnType<typeof preflight>) {
  const receipt = join(receipts, `layout-${randomUUID()}.jsonl`)
  const fd = openSync(receipt, 'wx', 0o600)
  try {
    appendReceipt(fd, { state: 'planned', root, ...plan })
    for (const move of plan.moves) {
      const failure = recordMove(fd, root, move)
      if (failure) return { apply: true, ...plan, valid: false, blockers: [failure], receipt }
    }
    appendReceipt(fd, { state: 'completed' })
    return { apply: true, ...plan, receipt }
  } finally { closeSync(fd) }
}

/** 历史回执引用原目录。迁移只通过同盘改名移动通过预检的条目。 */
export function migrateLayout(root: string, apply = false, occupied = occupiedPaths) {
  root = realpathSync(root)
  if (!stat(join(directory(root, '.hep'), 'sources.json'))?.isFile() ||
      !stat(join(directory(root, 'tools'), 'hep-lab'))?.isFile()) throw Error('需要在 hep-lab 控制仓根目录迁移')
  const preview = preflight(root, occupied)
  if (!apply || !preview.valid || !preview.moves.length) return { apply, ...preview }

  const receipts = directory(root, '.hep/state/migrations', true)
  const lock = openSync(join(receipts, 'layout.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    const info = fstatSync(lock)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077) throw Error('迁移锁文件属性不符')
    const result = spawnSync('flock', ['-n', '-x', '3'], { stdio: ['ignore', 'ignore', 'pipe', lock], timeout: 5000 })
    if (result.status !== 0) throw Error('无法取得目录迁移锁')
    const plan = preflight(root, occupied)
    return plan.valid && plan.moves.length ? applyPlan(root, receipts, plan) : { apply, ...plan }
  } finally { closeSync(lock) }
}
