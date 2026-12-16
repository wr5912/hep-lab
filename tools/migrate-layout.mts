import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { directory, occupiedPaths } from './storage.mts'

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

const collections = ['operations', 'releases', 'evidence', 'state']
type Move = { from: string, to: string }

function planMoves(root: string, blockers: string[]) {
  const moves: Move[] = []
  const add = (from: string, to: string) => {
    const parent = dirname(from)
    if (parent !== '.') directory(root, parent)
    const source = stat(join(root, from))
    if (!source) return
    let target = directory(root, dirname(to))
    while (!existsSync(target)) target = dirname(target)
    if (source.isSymbolicLink() || source.dev !== stat(target)?.dev) blockers.push(`链接或跨文件系统：${from}`)
    if (to === '.hep/state/migrations') blockers.push(`目标为迁移日志目录：${to}`)
    if (stat(join(root, to))) blockers.push(`目标已存在：${to}`)
    moves.push({ from, to })
  }
  for (const name of collections) {
    const old = directory(root, `.hep-lab/${name}`)
    if (!existsSync(old)) continue
    for (const entry of readdirSync(old)) add(`.hep-lab/${name}/${entry}`, `.hep/${name}/${entry}`)
  }
  add('.hep-lab/workspace.lock.previous.yaml', '.hep/workspace.lock.previous.yaml')
  add('.hep-lab/manifest.json', '.hep/state/manifest.json')
  add('hep-lab.yaml', '.hep/state/hep-lab.yaml')
  add('.local/toolchain', '.hep/toolchain')
  if (stat(directory(root, '.local')) && readdirSync(join(root, '.local')).some(name => name !== 'toolchain')) {
    add('.local', '.hep/operations/legacy/local')
  }
  for (const [repo, name] of [
    ['', 'default'], ['harness-engineering-platform', 'platform'], ['harness-engineering-platform/packages/tooling/hep-deploy/platform-support/mcp/lfx', 'lfx'],
    ['platform-manager-dsh-home', 'home'], ['manager-workspace/harness-engineering-platform-data', 'data'], ['manager-workspace/business-agents', 'business'],
  ]) add(join(repo, '.pytest_cache'), `.tmp/cache/pytest/${name}`)
  if (stat(join(root, '.hep-lab'))) {
    for (const name of readdirSync(join(root, '.hep-lab'))) {
      if (!collections.includes(name) && !moves.some(item => item.from === `.hep-lab/${name}`)) blockers.push(`需确认归属：.hep-lab/${name}`)
    }
  }
  return moves
}

function checkMoves(root: string, moves: Move[], blockers: string[]) {
  const occupied = moves.length ? occupiedPaths() : []
  for (const { from, to } of moves) {
    const path = join(root, from)
    if (occupied.some(item => item === path || item.startsWith(path + '/'))) blockers.push(`有进程或挂载占用：${from}`)
    if (stat(path)?.isDirectory()) {
      const linked = execFileSync('find', [path, '-name', '.git', '-prune', '-type', 'f', '-print', '-quit'], { encoding: 'utf8' }).trim()
      if (linked) blockers.push(`请先用 git worktree move 迁移工作树：${linked}`)
    }
    for (const other of moves) {
      if (other.from !== from && (to === other.to || to.startsWith(other.to + '/'))) blockers.push(`迁移目标重叠：${to}`)
    }
  }
}

function applyMoves(root: string, moves: Move[]) {
  const log = moves.length ? join(directory(root, '.hep/state/migrations', true), 'layout.jsonl') : ''
  if (log && stat(log) && !stat(log)?.isFile()) throw Error('迁移日志必须是普通文件')
  for (const { from, to } of moves) {
    directory(root, dirname(to), true)
    if (stat(join(root, to))) throw Error(`目标已存在：${to}`)
    renameSync(join(root, from), join(root, to))
    appendFileSync(log,
      JSON.stringify({ at: new Date().toISOString(), from, to }) + '\n', { mode: 0o600 })
  }
  for (const name of ['.local', ...collections.map(name => `.hep-lab/${name}`), '.hep-lab']) {
    const path = join(root, name)
    if (existsSync(path) && !readdirSync(path).length) rmdirSync(path)
  }
}

/** 只在原文件系统内改名。注册工作树和仍有挂载的服务需要先独立切换。 */
export function migrateLayout(root: string, apply = false) {
  if (!stat(join(directory(root, '.hep'), 'sources.json'))?.isFile() || !stat(join(directory(root, 'tools'), 'hep-lab'))?.isFile()) {
    throw Error('需要在 hep-lab 控制仓根目录迁移')
  }
  const blockers: string[] = []
  const moves = planMoves(root, blockers)
  checkMoves(root, moves, blockers)
  if (apply && blockers.length) throw Error(blockers.join('\n'))
  if (apply) applyMoves(root, moves)
  return { apply, moves, blockers, valid: blockers.length === 0 }
}
