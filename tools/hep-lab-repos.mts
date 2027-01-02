import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createRequire } from 'node:module'
import { names, repositoryPathsFor, repositoryPathsForLayout, sourceRemotes, gitCommandArgs, type Repo } from './hep-lab-space.mts'
import { applyWorkspaceLock, originIdentity, readWorkspaceLock } from './workspace-lock.mts'

type RepoConfig = Repo
type Config = { directory_layout_version?: number; repositories: Record<string, RepoConfig> }
type Repository = { key: string, name: string, path: string, url: string, internal_url?: string, ref: string | null, remote?: string,
  configuredCommit?: string, attachedBusinessPlugin?: boolean }
type RepositoryChange = { status: string, path: string }
type RepositoryState = Repository & { branch: string | null, commit: string | null, dirty: boolean, changes: RepositoryChange[], upstreamCommit?: string | null, ahead?: number, behind?: number, error?: string }
type Progress = (message: string) => void
type ConfirmedPull = Pick<RepositoryState, 'path' | 'branch' | 'commit' | 'url' | 'remote'> & { target_commit: string }
const gitTimeoutMs = 120_000

const commandGit = (path: string, args: string[], timeout = gitTimeoutMs, preserveSsh = false) => execFileSync(
  'git',
  gitCommandArgs(path, args, process.env, preserveSsh),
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
  const ref = readWorkspaceLock(root)?.repositories?.workspace?.ref ?? 'main'
  return { key: 'workspace', name: 'hep-lab', path: root, url: commandGit(root, ['remote', 'get-url', 'origin']), ref }
}

function childRepositories(root: string, config: Config): Repository[] {
  const paths = repositoryPathsFor(root, config)
  return Object.entries(paths).map(([key, path]) => {
    const item = config.repositories[key]
    return { key, name: path.split('/').at(-1)!, path: join(root, path), url: item.url, internal_url: item.internal_url, ref: item.ref ?? 'main', configuredCommit: item.commit }
  })
}

function repositories(root: string): Repository[] {
  const config = readConfig(root)
  return [rootRepository(root), ...childRepositories(root, config)]
}

function attachedPluginRepository(root: string): Repository {
  const { businessPluginRepositoryId, declaredBusinessPluginSource } = createRequire(import.meta.url)(
    '../harness-engineering-platform/packages/host/hep-context/contracts/business-plugin-source.ts',
  ) as typeof import('../harness-engineering-platform/packages/host/hep-context/contracts/business-plugin-source.ts')
  const binding = declaredBusinessPluginSource(join(root, repositoryPathsFor(root).data), root)
  if (!binding) throw Error('业务插件源码仓库尚未接入')
  return { key: 'business_plugins', name: businessPluginRepositoryId, path: binding.target, url: binding.url,
    ref: binding.baseBranch, attachedBusinessPlugin: true }
}

function verifyAttachedPluginRevision(git: (args: string[]) => string, commit: string) {
  const { verifyBusinessPluginTree } = createRequire(import.meta.url)(
    '../harness-engineering-platform/packages/host/hep-assets/contracts/business-plugin-checkout.ts',
  ) as typeof import('../harness-engineering-platform/packages/host/hep-assets/contracts/business-plugin-checkout.ts')
  verifyBusinessPluginTree(git(['ls-tree', '-rz', '--full-tree', commit]), file => git(['show', `${commit}:${file}`]))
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

export function repositorySnapshot(root: string, requireClean = false) {
  return Object.fromEntries(listRepositories(root, 'normal').map(repo => {
    if (repo.error || !repo.commit) throw Error(repo.error ?? `${repo.name} 缺少提交`)
    if (requireClean && repo.dirty) throw Error(`正式候选要求仓库工作树干净：${repo.name} 有未提交改动`)
    const source = { path: relative(root, repo.path) || '.', url: repo.url, ref: repo.branch, commit: repo.commit }
    const tree = requireClean ? commandGit(repo.path, ['rev-parse', `${repo.commit}^{tree}`], 5000) : undefined
    return [repo.key, tree === undefined ? source : { ...source, tree }]
  }))
}

function hasCommit(path: string, commit: string) {
  try { return commandGit(path, ['--no-replace-objects', 'cat-file', '-t', commit]) === 'commit' }
  catch { return false }
}

function referenceRepository(repository: Repository, commit: string, fetch: boolean) {
  const current = inspect(repository, 'normal')
  const result = { key: repository.key, path: repository.path, commit, head: current.commit, dirty: current.dirty }
  if (current.error) return { ...result, available: false, error: current.error }
  if (hasCommit(repository.path, commit)) return { ...result, available: true, fetched: false }
  if (!fetch) return { ...result, available: false, error: '本地缺少指定提交，可加 --fetch 获取' }
  for (const source of sourceRemotes(repository.path, repository)) {
    if (!source.remote) continue
    try {
      commandGit(repository.path, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', '--', source.remote, commit])
      if (hasCommit(repository.path, commit)) return { ...result, available: true, fetched: true }
    } catch { /* 继续核对已登记的其他远端。 */ }
  }
  return { ...result, available: false, error: '登记的远端未能提供指定提交' }
}

function referenceCommand(root: string, options: RepositoryOptions) {
  if (!options.ref || options.check || options['dry-run'] || options['from-preview'] || options['business-plugins']) {
    throw Error('使用 reference --ref 控制仓版本 [--fetch] [--json]')
  }
  const control = commandGit(root, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', options.ref + '^{commit}'])
  const lock = JSON.parse(commandGit(root, ['--no-replace-objects', 'show', control + ':.hep/workspace.lock.yaml']))
  if (![1, 2].includes(lock?.schemaVersion) || !lock.repositories?.workspace) throw Error('参考版本缺少有效的工作区来源锁')
  const paths = repositoryPathsForLayout(lock.directoryLayoutVersion, lock.directoryLayoutVersion === 3)
  if (Object.keys(lock.repositories).some(key => key !== 'workspace' && !Object.hasOwn(paths, key))) throw Error('参考版本包含未知仓库')
  const registered = childRepositories(root, readConfig(root))
  const targets = Object.entries(paths).map(([key, path]) => {
    const repository = registered.find(item => item.key === key), pin = lock.repositories[key]
    if (!repository || pin?.path !== path || typeof pin.url !== 'string' || typeof pin.commit !== 'string'
      || ![repository.url, repository.internal_url].some(url => url && originIdentity(url) === originIdentity(pin.url))
      || !/^[a-f0-9]{40}$/u.test(pin.commit)) throw Error(`参考版本的 ${key} 路径、来源或锁定提交无效`)
    return { repository, commit: pin.commit as string }
  })
  const results = targets.map(({ repository, commit }) => referenceRepository(repository, commit, !!options.fetch))
  const ok = results.every(item => item.available)
  if (options.json) console.log(JSON.stringify({ control, ok, results }, null, 2))
  else {
    console.log(`控制仓 ${control}，按锁定提交查阅，工作树保持原样`)
    for (const item of results) console.log(`${item.path}  ${item.commit}  ${item.error ?? (item.fetched ? '已获取' : '本地可读')}  HEAD=${item.head}${item.dirty ? '（有改动）' : ''}`)
  }
  if (!ok) process.exitCode = 1
}

function fetchSource(repository: Repository, sources: ReturnType<typeof sourceRemotes>, ref: string, progress?: Progress, preview = false) {
  let lastError: unknown
  for (const [index, source] of sources.entries()) {
    progress?.(`正在获取来源 ${index + 1}/${sources.length}，单次超时 ${gitTimeoutMs / 1000} 秒`)
    try {
      const endpoint = source.remote ?? source.url
      const [target, reference] = commandGit(repository.path, ['ls-remote', '--exit-code', '--refs', '--', endpoint, ref]).split(/\s+/)
      if (reference !== ref || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target)) throw Error('远端分支身份不匹配')
      const flags = preview ? ['--no-write-fetch-head', '--refmap='] : []
      commandGit(repository.path, ['fetch', '--no-tags', '--no-recurse-submodules', ...flags, '--', endpoint, preview ? target : ref])
      if (!preview && commandGit(repository.path, ['rev-parse', '--verify', 'FETCH_HEAD']) !== target) {
        throw Error('远端分支在获取时发生变化，请重新预览')
      }
      return { ...source, target }
    } catch (error) { lastError = error }
  }
  throw lastError
}

function checkDelivery(state: RepositoryState, ref?: string) {
  const checkedRef = ref ?? state.ref ?? 'main'
  const checkIssues: string[] = []
  let remoteCommit: string | null = null
  if (state.error) return { ...state, checkedRef, remoteCommit, checkIssues: [state.error] }
  if (state.dirty) checkIssues.push(`原工作树有 ${state.changes.length} 项未提交差异`)
  const location = state.remote ?? state.url
  try {
    const ref = `refs/heads/${checkedRef}`
    const [commit, actualRef] = commandGit(state.path, ['ls-remote', '--exit-code', '--refs', '--', location, ref], 15000, true).split(/\s+/)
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

function loadSyncContract(): typeof import('../harness-engineering-platform/packages/host/hep-context/contracts/repository-fast-forward.ts') {
  return createRequire(import.meta.url)('../harness-engineering-platform/packages/host/hep-context/contracts/repository-fast-forward.ts')
}

function unchangedPullState(repository: Repository, original: RepositoryState) {
  const current = inspect(repository)
  loadSyncContract().requireUnchangedWorktree(original, current)
  return current
}

function fastForwardRepository(repository: Repository, state: RepositoryState, sources: ReturnType<typeof sourceRemotes>,
  fetchRef: string, dryRun: boolean, progress?: Progress, confirmed?: ConfirmedPull) {
  let change: { target_commit: string; paths: string[]; conflicts: string[] } | undefined
  try {
    const { acquireRepositoryUpdateLock, fastForwardArguments, requireRepositoryTracking, compareRepositoryRevisions, requireSafeRepositoryUpdate } = loadSyncContract()
    const git = (args: string[]) => commandGitRaw(repository.path, args)
    requireRepositoryTracking(git, state.branch!, sources)
    const fetched = fetchSource(repository, sources, fetchRef, progress, dryRun)
    const fetchedCommit = fetched.target
    if (confirmed && (confirmed.target_commit !== fetchedCommit || confirmed.remote !== (fetched.remote ?? undefined)
      || confirmed.url !== fetched.url)) throw Error('预览后远端来源或目标提交已变化，请重新预览')
    if (repository.attachedBusinessPlugin) verifyAttachedPluginRevision(git, fetchedCommit)
    const before = state.commit!
    const comparison = compareRepositoryRevisions(git, before, fetchedCommit)
    const { paths } = comparison
    change = { target_commit: fetchedCommit, paths, conflicts: comparison.ignoredConflicts }
    requireSafeRepositoryUpdate(comparison)
    const source = { remote: fetched.remote ?? undefined, url: fetched.url, ...change }
    if (comparison.relation === 'current' || comparison.relation === 'ahead') {
      const current = dryRun ? state : unchangedPullState(repository, state)
      return { ...current, ...source, paths: [], action: 'already-current',
        message: `已包含远端提交 ${fetchedCommit}，保留本地提交 ${current.commit}`, ok: true }
    }
    const destination = fetched.remote ?? fetched.url
    if (dryRun) return { ...state, ...source, paths, action: 'would-pull', message: `将快进到 ${destination}/${repository.ref}`, ok: true }
    progress?.('已获取远端提交，正在核对并尝试快进')
    const release = acquireRepositoryUpdateLock(git)
    try {
      const beforeMerge = unchangedPullState(repository, state)
      requireRepositoryTracking(git, beforeMerge.branch!, sourceRemotes(repository.path, repository))
      if (paths.length) requireSafeRepositoryUpdate(compareRepositoryRevisions(git, before, fetchedCommit))
      commandGit(repository.path, fastForwardArguments(fetchedCommit))
      const next = inspect(repository)
      if (next.branch !== state.branch || next.commit !== fetchedCommit) throw Error(`拉取后提交校验失败：期望 ${fetchedCommit}，实际 ${next.commit}`)
      return { ...next, ...source, paths, action: 'pulled', message: `已同步到 ${destination} 的 ${next.commit}`, ok: true }
    } finally { release() }
  } catch (error) {
    const next = inspect(repository)
    return { ...next, ...change, action: 'error', message: (error as Error).message, ok: false }
  }
}

function pullOne(repository: Repository, dryRun: boolean, progress?: Progress, expectedBranch?: string,
  confirmation?: Map<string, ConfirmedPull>) {
  const state = inspect(repository)
  if (state.error) return { ...state, action: 'error', message: state.error, ok: false }
  const confirmed = confirmation?.get(repository.key)
  if (confirmation && !confirmed) return { ...state, action: 'skip', message: '预览中没有待同步的提交', ok: true }
  if (confirmed && (state.path !== confirmed.path || state.branch !== confirmed.branch || state.commit !== confirmed.commit
    || state.dirty || repository.ref !== confirmed.branch)) {
    return { ...state, action: 'error', message: '预览后工作树、分支或当前提交已变化，请重新预览', ok: false }
  }
  if (expectedBranch && state.branch !== expectedBranch) {
    return { ...state, action: 'error', message: `当前分支为 ${state.branch ?? 'detached HEAD'}，目标为 ${expectedBranch}，工作树未变更`, ok: false }
  }
  if (!state.branch || !repository.ref) return { ...state, action: 'skip', message: '保留固定提交，需先切换到跟踪分支', ok: true, warning: true }
  if (state.branch !== repository.ref) return { ...state, action: 'skip', message: `当前分支为 ${state.branch}，目标为 ${repository.ref}，未切换分支`, ok: true, warning: true }
  const fetchRef = 'refs/heads/' + repository.ref
  if (state.dirty) return fetchDirtyRepository(repository, state, fetchRef, dryRun, progress)
  return fastForwardRepository(repository, state, sourceRemotes(repository.path, repository), fetchRef, dryRun, progress, confirmed)
}

export function pullRepositories(root: string, dryRun = false, progress?: Progress, branch?: string, confirmation?: Map<string, ConfirmedPull>) {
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
    const result = pullOne(branch ? { ...repository, ref: branch } : repository, dryRun, notify, branch, confirmation)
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

function readPullPreview(root: string, path: string, selected = repositories(root)) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (parsed?.ok !== true || !Array.isArray(parsed.results)) throw Error('需要通过的拉取预览 JSON')
  const rows = new Map<string, ConfirmedPull>()
  const expected = new Map(selected.map(repository => [repository.key, repository.path]))
  const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
  for (const item of parsed.results) {
    if (!item || item.ok !== true || item.path !== expected.get(item.key) || !expected.delete(item.key)) {
      throw Error('拉取预览的仓库或路径与当前来源清单不符')
    }
    if (item.action !== 'would-pull') continue
    if (typeof item.branch !== 'string' || typeof item.url !== 'string'
      || !commit.test(item.commit ?? '') || !commit.test(item.target_commit ?? '')) throw Error('拉取预览缺少来源、分支或提交')
    rows.set(item.key, item)
  }
  if (expected.size) throw Error(`拉取预览缺少来源仓结果：${[...expected.keys()].join('、')}`)
  return rows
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

function showStatus(root: string, json = false, check = false, ref?: string, businessPlugins = false) {
  const result = businessPlugins ? [inspect(attachedPluginRepository(root))] : listRepositories(root)
  if (check) return reportDelivery(result, json, ref)
  if (json) console.log(JSON.stringify(result, null, 2))
  else result.forEach(printState)
  if (result.some(state => state.error)) process.exitCode = 1
}

function parseRepositoryArgs() {
  return parseArgs({
    allowPositionals: true,
    options: { root: { type: 'string' }, ref: { type: 'string' }, json: { type: 'boolean' }, check: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      'from-preview': { type: 'string' }, 'business-plugins': { type: 'boolean' }, fetch: { type: 'boolean' }, help: { type: 'boolean' } },
  })
}

type RepositoryOptions = ReturnType<typeof parseRepositoryArgs>['values']

function statusCommand(root: string, options: RepositoryOptions) {
  if (options['from-preview'] !== undefined) throw Error('--from-preview 适用于 pull')
  if (options.ref !== undefined) {
    if (!options.check) throw Error('状态检查指定 --ref 时须同时使用 --check')
    const branch = commandGit(root, ['check-ref-format', '--branch', options.ref])
    if (branch !== options.ref) throw Error('请提供完整的分支名称')
  }
  showStatus(root, options.json, options.check, options.ref, options['business-plugins'])
}

function pullBusinessPlugins(root: string, options: RepositoryOptions) {
  if (!options['dry-run'] && !options['from-preview']) throw Error('业务插件仓同步须先预览，再用 --from-preview 确认')
  if (options.ref !== undefined) throw Error('业务插件仓同步使用接入时登记的远端基线分支')
  const repository = attachedPluginRepository(root)
  const confirmation = options['from-preview'] === undefined ? undefined : readPullPreview(root, options['from-preview'], [repository])
  const result = pullOne(repository, Boolean(options['dry-run']), undefined, undefined, confirmation)
  return { ok: result.ok, results: [result] }
}

function pullCommand(root: string, options: RepositoryOptions) {
  if (options.check) throw Error('--check 适用于 status 和 show')
  if (options['from-preview'] !== undefined && options['dry-run']) throw Error('--from-preview 和 --dry-run 须择一使用')
  const confirmation = options['business-plugins'] || options['from-preview'] === undefined ? undefined : readPullPreview(root, options['from-preview'])
  const result = options['business-plugins'] ? pullBusinessPlugins(root, options)
    : pullRepositories(root, options['dry-run'], message => console.error(`hep-lab pull ${message}`), options.ref, confirmation)
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else result.results.forEach(item => console.log(`${item.name}: ${item.message}`))
  if (!result.ok) process.exitCode = 1
}

function main() {
  const { values, positionals } = parseRepositoryArgs()
  const command = positionals[0] ?? 'status'
  if (values.help || command === 'help') {
    console.log('hep-lab-repos reference --ref REV [--root PATH] [--fetch] [--json]')
    console.log('hep-lab-repos status|show [--root PATH] [--business-plugins] [--json] [--check [--ref BRANCH]]\nhep-lab-repos pull [--root PATH] [--business-plugins | --ref BRANCH] [--json] [--dry-run | --from-preview FILE]')
    return
  }
  if (positionals.length > 1 || !['status', 'show', 'pull', 'reference'].includes(command)) throw Error('未知命令，使用 status、show、pull 或 reference')
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
  if (command === 'reference') return referenceCommand(root, values)
  if (values.fetch) throw Error('--fetch 适用于 reference')
  if (command === 'pull') pullCommand(root, values)
  else statusCommand(root, values)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (error) { console.error(`hep-lab-repos: ${(error as Error).message}`); process.exitCode = 1 }
}
