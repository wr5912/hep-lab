import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { names, repositoryPaths, sourceRemotes, originIdentity, configureCommitIdentity, gitCommandArgs, type Repo } from './hep-lab-space.mts'
import { applyWorkspaceLock } from './workspace-lock.mts'

type RepoConfig = Repo
type Config = { repositories: Record<string, RepoConfig> }
type Repository = { key: string, name: string, path: string, url: string, internal_url?: string, ref: string | null, remote?: string, configuredCommit?: string }
type RepositoryChange = { status: string, path: string }
type RepositoryState = Repository & { branch: string | null, commit: string | null, dirty: boolean, changes: RepositoryChange[], upstreamCommit?: string | null, ahead?: number, behind?: number, error?: string }
type Progress = (message: string) => void
const gitTimeoutMs = 120_000

const commandGit = (path: string, args: string[], timeout = gitTimeoutMs) => execFileSync(
  'git',
  gitCommandArgs(path, args),
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
).trim()
const commandGitRaw = (path: string, args: string[]) => execFileSync(
  'git',
  gitCommandArgs(path, args),
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: gitTimeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  },
).replace(/\s+$/, '')

function readConfig(root: string): Config {
  const path = join(root, '.hep/sources.json')
  if (!existsSync(path)) throw Error(`缺少来源清单：${path}`)
  const config = applyWorkspaceLock(root, JSON.parse(readFileSync(path, 'utf8')))
  for (const key of Object.keys(names)) if (!config.repositories?.[key]?.url) throw Error(`来源清单缺少仓库：${key}`)
  return config
}

function rootRepository(root: string): Repository {
  let ref: string | null = null
  try { ref = commandGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || null } catch {}
  return { key: 'workspace', name: 'hep-lab', path: root, url: commandGit(root, ['remote', 'get-url', 'origin']), ref }
}

function childRepositories(root: string, config: Config): Repository[] {
  return Object.entries(names).map(([key, name]) => {
    const item = config.repositories[key]
    return { key, name, path: join(root, repositoryPaths[key as keyof typeof repositoryPaths]), url: item.url, internal_url: item.internal_url, ref: item.ref ?? 'main', configuredCommit: item.commit }
  })
}

function repositories(root: string): Repository[] {
  const config = readConfig(root)
  return [rootRepository(root), ...childRepositories(root, config)]
}

function matchingRemote(repository: Repository) {
  const source = sourceRemotes(repository.path, repository).find(item => item.remote)
  if (source?.remote) return { remote: source.remote, url: source.url }
  throw Error(`没有匹配来源的远端：${repository.url}`)
}

function inspect(repository: Repository, untrackedFiles: 'all' | 'normal' = 'all'): RepositoryState {
  try {
    if (!existsSync(join(repository.path, '.git')) || lstatSync(repository.path).isSymbolicLink() || realpathSync(repository.path) !== repository.path || commandGit(repository.path, ['rev-parse', '--show-toplevel']) !== repository.path) throw Error(`目录不是独立真实仓库：${repository.path}`)
    const source = repository.remote ? { remote: repository.remote, url: commandGit(repository.path, ['remote', 'get-url', repository.remote]) } : matchingRemote(repository)
    let branch: string | null = null
    try { branch = commandGit(repository.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || null } catch {}
    let upstreamCommit: string | null = null
    try { upstreamCommit = commandGit(repository.path, ['rev-parse', '--verify', `${source.remote}/${branch ?? repository.ref ?? 'main'}`]) || null } catch {}
    const porcelain = commandGitRaw(repository.path, ['--no-optional-locks', 'status', '--porcelain=v1', `--untracked-files=${untrackedFiles}`])
    const changes = porcelain ? porcelain.split('\n').map(line => ({ status: line.slice(0, 2), path: line.slice(3) })) : []
    const commit = commandGit(repository.path, ['rev-parse', 'HEAD'])
    const [ahead, behind] = upstreamCommit && upstreamCommit !== commit
      ? commandGit(repository.path, ['rev-list', '--left-right', '--count', `${commit}...${upstreamCommit}`]).split(/\s+/).map(Number)
      : upstreamCommit ? [0, 0] : []
    return { ...repository, ...source, branch, commit, dirty: changes.length > 0, changes, upstreamCommit, ahead, behind }
  } catch (error) {
    return { ...repository, branch: null, commit: null, dirty: false, changes: [], error: (error as Error).message }
  }
}

export function listRepositories(root: string, untrackedFiles: 'all' | 'normal' = 'all'): RepositoryState[] {
  return repositories(resolve(root)).map(repository => inspect(repository, untrackedFiles))
}

function fetchSource(repository: Repository, sources: ReturnType<typeof sourceRemotes>, ref: string, progress?: Progress) {
  let lastError: unknown
  for (const [index, source] of sources.entries()) {
    progress?.(`正在获取来源 ${index + 1}/${sources.length}，单次超时 ${gitTimeoutMs / 1000} 秒`)
    try {
      commandGit(repository.path, ['fetch', '--prune', source.remote ?? source.url, ref])
      return source
    } catch (error) { lastError = error }
  }
  throw lastError
}

function checkDelivery(state: RepositoryState, ref?: string) {
  const checkedRef = ref ?? (state.key === 'workspace' ? 'main' : state.ref ?? 'main')
  const checkIssues: string[] = []
  let remoteCommit: string | null = null
  if (state.error) return { ...state, checkedRef, remoteCommit, checkIssues: [state.error] }
  if (state.dirty) checkIssues.push(`原工作树有 ${state.changes.length} 项未提交差异`)
  const location = /^(git@github\.com:|ssh:\/\/git@github\.com\/)/.test(state.url)
    ? `${originIdentity(state.url)}.git`
    : state.remote ?? state.url
  try {
    const ref = `refs/heads/${checkedRef}`
    const [commit, actualRef] = commandGit(state.path, ['ls-remote', '--exit-code', '--refs', '--', location, ref], 15000).split(/\s+/)
    if (actualRef !== ref || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw Error('无有效分支提交')
    remoteCommit = commit
    if (state.commit !== remoteCommit) checkIssues.push(`原工作树提交 ${state.commit} 与远端 ${checkedRef} ${remoteCommit} 不一致`)
  } catch {
    checkIssues.push(`无法核验远端 ${state.remote ? `${state.remote}/` : ''}${checkedRef}`)
  }
  return { ...state, checkedRef, remoteCommit, checkIssues }
}


function fetchDirtyRepository(repository: Repository, state: RepositoryState, fetchRef: string, dryRun: boolean, progress?: Progress) {
  const sources = sourceRemotes(repository.path, repository)
  const preferred = sources[0]
  if (dryRun) return { ...state, url: preferred?.url, remote: preferred?.remote ?? undefined, action: 'would-fetch-warning', message: '工作树有未提交改动；只预览 fetch，不覆盖当前工作树', ok: true, warning: true }
  try {
    const fetched = fetchSource(repository, sources, fetchRef, progress)
    const next = inspect(repository)
    return { ...next, url: fetched.url, remote: fetched.remote ?? undefined, action: 'fetched-not-applied', message: '工作树有未提交改动；已获取远端更新但未合并或覆盖当前工作树', ok: true, warning: true }
  } catch (error) {
    return { ...state, action: 'fetch-warning', message: `工作树有未提交改动，远端获取失败：${(error as Error).message}`, ok: true, warning: true }
  }
}

function fastForwardRepository(repository: Repository, state: RepositoryState, sources: ReturnType<typeof sourceRemotes>, fetchRef: string, progress?: Progress) {
  try {
    configureCommitIdentity(repository.path)
    const fetched = fetchSource(repository, sources, fetchRef, progress)
    // 已连通来源发生分歧时直接报告，不通过切换镜像掩盖非快进冲突。
    progress?.('已获取远端提交，正在核对并尝试快进')
    const fetchedCommit = commandGit(repository.path, ['rev-parse', '--verify', 'FETCH_HEAD'])
    const beforeMerge = inspect(repository)
    if (beforeMerge.error || beforeMerge.branch !== state.branch || beforeMerge.commit !== state.commit || beforeMerge.dirty) {
      throw Error('远端获取期间当前分支、提交或工作树发生变化，请重新拉取')
    }
    commandGit(repository.path, ['merge', '--ff-only', fetchedCommit])
    const next = inspect(repository)
    const source = { ...next, url: fetched.url, remote: fetched.remote ?? undefined, target_commit: fetchedCommit }
    if (next.branch !== state.branch || !next.commit) throw Error('拉取后当前分支或提交无法核对')
    if (next.commit === fetchedCommit) return { ...source, action: 'pulled', message: `已同步到 ${fetched.remote ?? fetched.url} 的 ${next.commit}`, ok: true }
    if (next.commit !== state.commit) throw Error(`拉取后提交校验失败：期望 ${fetchedCommit}，实际 ${next.commit}`)
    commandGit(repository.path, ['merge-base', '--is-ancestor', fetchedCommit, next.commit])
    return { ...source, action: 'already-current', message: `已包含远端提交 ${fetchedCommit}，保留本地提交 ${next.commit}`, ok: true }
  } catch (error) {
    const next = inspect(repository)
    return { ...next, action: 'error', message: (error as Error).message, ok: false }
  }
}

function pullOne(repository: Repository, dryRun: boolean, progress?: Progress, expectedBranch?: string) {
  const state = inspect(repository)
  if (state.error) return { ...state, action: 'error', message: state.error, ok: false }
  if (expectedBranch && state.branch !== expectedBranch) {
    return { ...state, action: 'error', message: `当前分支为 ${state.branch ?? 'detached HEAD'}，目标为 ${expectedBranch}，工作树未变更`, ok: false }
  }
  const fetchRef = expectedBranch ? `refs/heads/${expectedBranch}` : (repository.ref ?? 'main')
  if (state.dirty) return fetchDirtyRepository(repository, state, fetchRef, dryRun, progress)
  if (!repository.ref) return { ...state, action: 'skip', message: '未配置更新分支，保留当前提交', ok: true, warning: true }
  if (state.branch && state.branch !== repository.ref) return { ...state, action: 'skip', message: `当前分支为 ${state.branch}，目标为 ${repository.ref}，未切换分支`, ok: true, warning: true }
  const sources = sourceRemotes(repository.path, repository)
  const preferred = sources[0]
  if (dryRun) return { ...state, url: preferred.url, remote: preferred.remote ?? undefined, action: 'would-pull', message: `将快进到 ${preferred.remote ?? preferred.url}/${repository.ref}`, ok: true }
  return fastForwardRepository(repository, state, sources, fetchRef, progress)
}

export function pullRepositories(root: string, dryRun = false, progress?: Progress, branch?: string) {
  const resolvedRoot = resolve(root)
  if (branch !== undefined) {
    let literalBranch: string | undefined
    try { literalBranch = commandGit(resolvedRoot, ['check-ref-format', '--branch', branch]) } catch {}
    if (literalBranch !== branch) throw Error(`拉取分支无效：${branch}`)
  }
  const first = repositories(resolvedRoot)
  const pull = (repository: Repository, index: number) => {
    const prefix = `[${index + 1}/${first.length}] ${repository.name}`
    const notify = progress && ((message: string) => progress(`${prefix} ${message}`))
    notify?.(dryRun ? '正在预览拉取' : '正在检查拉取条件')
    const result = pullOne(branch ? { ...repository, ref: branch } : repository, dryRun, notify, branch)
    notify?.('warning' in result && result.warning ? '完成，详情见结果中的提醒' : result.ok ? '完成' : '失败，详情见命令结果')
    return result
  }
  const rootResult = pull(first[0], 0)
  // 根仓更新后重新读取清单，使子仓 URL/ref 跟随最新控制仓配置。
  let next = first
  if (rootResult.ok) next = repositories(resolvedRoot)
  const results = [rootResult, ...next.slice(1).map((repository, index) => pull(repository, index + 1))]
  return { ok: results.every(result => result.ok), results }
}

function printState(state: RepositoryState) {
  console.log(`${state.name}`)
  console.log(`  path: ${state.path}`)
  console.log(`  remote: ${state.url}`)
  if (state.remote) console.log(`  remote_name: ${state.remote}`)
  console.log(`  branch: ${state.branch ?? 'detached/missing'}`)
  console.log(`  commit: ${state.commit ?? 'unknown'}`)
  if (state.upstreamCommit) {
    console.log(`  upstream_commit: ${state.upstreamCommit}`)
    if (state.ahead || state.behind) console.log(`  tracking: ahead ${state.ahead}, behind ${state.behind} (本地远端跟踪引用)`)
  }
  console.log(`  dirty: ${state.dirty ? 'yes' : 'no'}`)
  if (state.changes.length) {
    console.log(`  changed_files: ${state.changes.length}`)
    for (const change of state.changes) console.log(`    ${change.status} ${change.path}`)
  }
  if (state.configuredCommit && state.configuredCommit !== state.commit) console.log(`  configured_commit: ${state.configuredCommit}`)
  if (state.error) console.log(`  error: ${state.error}`)
}

function reportDelivery(result: RepositoryState[], json = false, ref?: string) {
  const checked = result.map(state => checkDelivery(state, ref))
  if (json) console.log(JSON.stringify(checked, null, 2))
  else for (const state of checked) {
    printState(state)
    console.log(`  remote_commit: ${state.remoteCommit ?? 'unknown'} (${state.checkedRef} 实时查询)`)
    console.log(`  delivery_check: ${state.checkIssues.length ? 'pending' : 'ok'}`)
    for (const issue of state.checkIssues) console.log(`    ${issue}`)
  }
  if (checked.some(state => state.checkIssues.length)) process.exitCode = 1
}

function showStatus(root: string, json = false, check = false, ref?: string) {
  const result = listRepositories(root)
  if (check) return reportDelivery(result, json, ref)
  if (json) console.log(JSON.stringify(result, null, 2))
  else result.forEach(printState)
  if (result.some(state => state.error)) process.exitCode = 1
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { root: { type: 'string' }, ref: { type: 'string' }, json: { type: 'boolean' }, check: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } },
  })
  const command = positionals[0] ?? 'status'
  if (values.help || command === 'help') {
    console.log('hep-lab-repos status|show [--root PATH] [--json] [--check [--ref BRANCH]]\nhep-lab-repos pull [--root PATH] [--ref BRANCH] [--json] [--dry-run]')
    return
  }
  if (positionals.length > 1 || !['status', 'show', 'pull'].includes(command)) throw Error('未知命令，使用 status、show 或 pull')
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
  if (command !== 'pull') {
    if (values.ref !== undefined) {
      if (!values.check) throw Error('状态检查指定 --ref 时须同时使用 --check')
      const branch = commandGit(root, ['check-ref-format', '--branch', values.ref])
      if (branch !== values.ref) throw Error('请提供完整的分支名称')
    }
    return showStatus(root, values.json, values.check, values.ref)
  }
  if (values.check) throw Error('--check 适用于 status 和 show')
  const result = pullRepositories(root, values['dry-run'], message => console.error(`hep-lab pull ${message}`), values.ref)
  if (values.json) console.log(JSON.stringify(result, null, 2))
  else result.results.forEach(item => console.log(`${item.name}: ${item.message}`))
  if (!result.ok) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (error) { console.error(`hep-lab-repos: ${(error as Error).message}`); process.exitCode = 1 }
}
