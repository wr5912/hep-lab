import { autoClean, directory, storageInventory } from './storage.mts'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, mkdirSync, mkdtempSync, writeFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { applyWorkspaceLock, originIdentity, readWorkspaceLock, workspaceLockIssues } from './workspace-lock.mts'
export { originIdentity } from './workspace-lock.mts'

export const names = { platform: 'harness-engineering-platform', data: 'harness-engineering-platform-data', platform_manager_dsh_home: 'platform-manager-dsh-home', business_agents: 'business-agents' }
const managerWorkspaceName = 'manager-workspace'
const managerWorkspaceMarker = '.manager-workspace'
const managerWorkspaceMarkerContent = '平台管理助手业务工作区。\n'
export const repositoryPaths = { ...names, data: `${managerWorkspaceName}/${names.data}`, business_agents: `${managerWorkspaceName}/${names.business_agents}` }
const pluginRepositoryPaths = { platform_plugins: 'dsh-platform-plugins', business_plugins: 'manager-workspace/dsh-business-plugins' }
const require = createRequire(import.meta.url)
const version = '1.0.0'
export type Repo = { url: string, internal_url?: string, ref?: string, commit?: string }
type Skill = { name: string, repository: 'workspace' | 'platform', path: string, scope: string }
type Config = { schema_version: number, directory_layout_version?: number, repositories: Record<string, Repo>, skills: Skill[] }
const exists = (path: string) => { try { lstatSync(path); return true } catch { return false } }
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export function repositoryPathsFor(root: string, config?: Pick<Config, 'directory_layout_version' | 'repositories'>) {
  return repositoryLayoutFor(root, config).paths
}

export function repositoryLayoutFor(root: string, config?: Pick<Config, 'directory_layout_version' | 'repositories'>) {
  const file = join(root, '.hep/sources.json')
  const source = config ?? (exists(file) && json(file))
  const version = source ? source.directory_layout_version : undefined
  const platform = source?.repositories?.platform_plugins, business = source?.repositories?.business_plugins
  const pluginSourcesDeclared = platform !== undefined || business !== undefined
  if (pluginSourcesDeclared && (!platform?.url || !business?.url)) throw Error('两个插件仓需要在分离布局中一并登记来源')
  const site = resolve(root)
  const installation = join(site, repositoryPaths.platform, '.hep/state/installation.json')
  if (exists(installation)) {
    const layout = layoutContract(site).workspaceDirectoryLayout(site)
    return { version: layout.version, paths: repositoryPathsForLayout(layout.version, layout.plugins), installed: true }
  }
  if (version === 3 || pluginSourcesDeclared || readWorkspaceLock(root)?.directoryLayoutVersion === 3) {
    if (version !== 3) throw Error('完整研发工作区需要分离目录合同版本 3')
    const required = repositoryPathsForLayout(3, true)
    const missing = Object.keys(required).filter(key => !source || !source.repositories?.[key]?.url)
    if (missing.length) throw Error(`七仓研发工作区缺少来源：${missing.join('、')}`)
    const extra = Object.keys(source ? source.repositories : {}).filter(key => !Object.hasOwn(required, key))
    if (extra.length) throw Error(`七仓研发工作区含未登记角色：${extra.join('、')}`)
    return { version, paths: required, installed: false }
  }
  return { version, paths: repositoryPathsForLayout(version), installed: false }
}

export function repositoryPathsForLayout(version: unknown, plugins = false): typeof repositoryPaths & Partial<typeof pluginRepositoryPaths> {
  if (plugins) {
    if (version !== 3) throw Error('两个插件仓需要在分离布局中一并登记来源')
    return { ...repositoryPaths, data: names.data, ...pluginRepositoryPaths }
  }
  if (version === 3) return { ...repositoryPaths, data: names.data }
  if (version !== undefined && version !== 2) throw Error('工作区来源清单声明了不受支持的目录合同')
  return repositoryPaths
}

function layoutContract(root: string) {
  const program = join(root, repositoryPaths.platform)
  const entry = join(program, 'packages/host/hep-context/contracts/directory-layout.ts')
  if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile() || realpathSync(entry) !== entry) {
    throw Error(`工作区目录合同未就位：${entry}`)
  }
  return require(entry) as typeof import('../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts')
}
const publicGitText = (text: string) => text.replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[redacted]@')
  .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, '[redacted]')
  .replace(/([?&](?:access_token|token|password)=)[^&\s]+/gi, '$1[redacted]')
async function gitTransfer(path: string | undefined, args: string[]) {
  const operation = args[0], timeout = 30 * 60_000
  return new Promise<string>((resolve, reject) => {
    const child = spawn('git', gitCommandArgs(path, [operation, '--progress', ...args.slice(1)], process.env, true),
      { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new' } })
    let stdout = '', stderr = '', pending = '', timedOut = false, interrupted: string | undefined
    let escalation: ReturnType<typeof setTimeout> | undefined
    const terminate = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    const stop = () => {
      terminate('SIGTERM')
      escalation ??= setTimeout(() => terminate('SIGKILL'), 2000)
    }
    const interrupt = () => { interrupted = 'SIGINT'; stop() }
    const end = () => { interrupted = 'SIGTERM'; stop() }
    process.once('SIGINT', interrupt); process.once('SIGTERM', end)
    const decoder = new StringDecoder('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    const progress = (text: string) => {
      pending += text
      const rows = pending.split(/([\r\n]+)/); pending = rows.pop() || ''
      for (let i = 0; i < rows.length; i += 2) process.stderr.write(publicGitText(rows[i]) + rows[i + 1])
    }
    child.stderr.on('data', chunk => { const text = decoder.write(chunk); stderr += text; progress(text) })
    const timer = setTimeout(() => { timedOut = true; stop() }, timeout)
    const release = () => {
      clearTimeout(timer)
      if (escalation && child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 0) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') clearTimeout(escalation) }
      } else clearTimeout(escalation)
      process.off('SIGINT', interrupt); process.off('SIGTERM', end)
    }
    child.on('error', error => { release(); reject(error) })
    child.on('close', (code, signal) => {
      release(); progress(decoder.end()); if (pending) process.stderr.write(publicGitText(pending) + '\n')
      if (code === 0 && !timedOut && !interrupted) { resolve(stdout.trim()); return }
      const stage = interrupted ? `Git ${operation} 已中断（${interrupted}）` : timedOut ? `Git ${operation} 阶段超时（${timeout}ms）` : `Git ${operation} 执行失败${code === null ? `（信号 ${signal}）` : `（退出码 ${code}）`}`
      reject(new Error(`${stage}：${publicGitText(stderr).trimEnd()}`, { cause: Object.assign(new Error(stage), { code: interrupted ? 'ABORT_ERR' : timedOut ? 'ETIMEDOUT' : code, signal: interrupted || signal }) }))
    })
  })
}
export function gitCommandArgs(path: string | undefined, args: string[], env: NodeJS.ProcessEnv = process.env, preserveSsh = false): string[] {
  const proxy = env.HEP_DOWNLOAD_PROXY
  return ['-c', 'core.hooksPath=/dev/null', ...(proxy ? [
    '-c', `http.https://github.com/.proxy=${proxy}`,
    ...(!preserveSsh ? ['-c', 'url.https://github.com/.insteadOf=git@github.com:',
      '-c', 'url.https://github.com/.insteadOf=ssh://git@github.com/'] : []),
  ] : []), ...(path ? ['-C', path] : []), ...args]
}
function git(path: string | undefined, args: string[]) {
  const operation = args[0], timeout = ['clone', 'fetch'].includes(operation) ? 30 * 60_000 : 120_000
  try {
    return execFileSync('git', gitCommandArgs(path, args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim()
  } catch (error) {
    const failure = error as Error & { code?: string; status?: number | null; stderr?: Buffer | string }
    const stage = failure.code === 'ETIMEDOUT' ? `Git ${operation} 阶段超时（${timeout}ms）`
      : `Git ${operation} 执行失败${typeof failure.status === 'number' ? `（退出码 ${failure.status}）` : ''}`
    throw new Error(`${stage}：${String(failure.stderr || failure.message).trimEnd()}`, { cause: error })
  }
}
export function isInternalNetwork(interfaces = os.networkInterfaces()) {
  return Object.entries(interfaces).some(([name, addresses]) =>
    !/^(?:lo\d*$|docker|veth|br-|cni|virbr|lxcbr|lxdbr|podman|flannel|cali|kube)/i.test(name)
    && (addresses ?? []).some(item => item && !item.internal && item.family === 'IPv4' && item.address.startsWith('172.16.')))
}
export function configureCheckHooks(path: string) {
  if (exists(join(path, '.hep/hooks/hep-check'))) git(path, ['config', '--local', 'core.hooksPath', '.hep/hooks'])
}
function cacheBusinessCheck(root: string) {
  const program = join(root, repositoryPaths.platform)
  const publisher = join(program, 'scripts/check/distribute.mts')
  if (![publisher, join(program, 'scripts/check/node_modules'), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/esbuild')].every(exists)) return
  const commit = git(program, ['rev-parse', 'HEAD'])
  const cache = join(root, repositoryPaths.business_agents, '.hep/state/hep-check')
  const destination = join(cache, commit)
  if (!exists(join(destination, 'release.json'))) {
    execFileSync(process.execPath, [publisher, '--out-dir', destination], { encoding: 'utf8', timeout: 120_000 })
  }
  const receipt = json(join(destination, 'release.json'))
  if (receipt.kind !== 'hep-check' || receipt.schemaVersion !== 1 || receipt.sourceCommit !== commit) throw Error('业务查验包的版本来源与平台检出不一致')
  const current = join(cache, 'current')
  const alreadyCurrent = exists(current) && lstatSync(current).isSymbolicLink() && readlinkSync(current) === commit
  if (!alreadyCurrent) {
    const staging = mkdtempSync(join(directory(root, '.tmp/work', true), 'operation-checker-link-'))
    const temporary = join(staging, 'current')
    try {
      symlinkSync(commit, temporary, 'dir')
      renameSync(temporary, current)
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  return { version: receipt.version, source_commit: commit, changed: !alreadyCurrent }
}
export function sourceUrls(repo: Pick<Repo, 'url' | 'internal_url'>, interfaces = os.networkInterfaces()): string[] {
  if (!repo.internal_url) return [repo.url]
  return [...new Set(isInternalNetwork(interfaces) ? [repo.internal_url, repo.url] : [repo.url, repo.internal_url])]
}
export function cloneUrls(repo: Pick<Repo, 'url' | 'internal_url'>): string[] {
  const configured = sourceUrls(repo)
  const ssh = configured.flatMap(value => {
    if (/^(?:git@|ssh:\/\/)/.test(value)) return [value]
    try {
      const url = new URL(value)
      if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password || url.search || url.hash) return []
      return [`git@${url.hostname}:${url.pathname.replace(/^\//, '')}`]
    } catch { return [] }
  })
  const httpsFallbacks = ssh.flatMap(value => {
    const scp = /^git@([^:]+):(.+)$/.exec(value)
    return scp ? [`https://${scp[1]}/${scp[2]}`] : []
  })
  return [...new Set([...ssh, ...configured, ...httpsFallbacks])]
}
export function sourceRemotes(path: string, repo: Pick<Repo, 'url' | 'internal_url'>) {
  const remotes = git(path, ['remote']).split('\n').filter(Boolean).map(remote => ({ remote, url: git(path, ['remote', 'get-url', remote]) }))
  return sourceUrls(repo).map(url => remotes.find(item => originIdentity(item.url) === originIdentity(url)) ?? { remote: null, url })
}
function registerMirrors(path: string, repo: Repo) {
  if (!repo.internal_url) return
  for (const source of sourceRemotes(path, repo)) {
    if (source.remote) continue
    const base = source.url === repo.internal_url ? 'gitlab' : 'github'
    const remotes = git(path, ['remote']).split('\n')
    let name = base
    for (let suffix = 2; remotes.includes(name); suffix++) name = `${base}-${suffix}`
    git(path, ['remote', 'add', name, source.url])
  }
}
function sourceRemote(path: string, repo: Repo) {
  for (const source of sourceRemotes(path, repo)) {
    if (source.remote) return source
  }
  throw Error(`仓库来源不同，保持原样：${path}`)
}
function inside(root: string, path: string) {
  const result = resolve(root, path), rel = relative(root, result)
  if (isAbsolute(path) || rel === '..' || rel.startsWith('../')) throw Error(`路径超出来源仓库：${path}`)
  return result
}
export function hashPackage(path: string): string {
  const hash = createHash('sha256')
  function visit(current: string, name: string) {
    const stat = lstatSync(current)
    if (stat.isSymbolicLink()) throw Error(`Skill 包内不支持符号链接，请将资源放入包内：${current}`)
    if (stat.isDirectory()) {
      hash.update(JSON.stringify(['directory', name]))
      for (const item of readdirSync(current).sort()) visit(join(current, item), `${name}/${item}`)
    } else if (stat.isFile()) {
      hash.update(JSON.stringify(['file', name, stat.mode & 0o111, stat.size])); hash.update(readFileSync(current))
    } else throw Error(`不支持的包资源：${current}`)
  }
  visit(path, '')
  return hash.digest('hex')
}
function targetHash(path: string) {
  if (!exists(path)) return null
  if (lstatSync(path).isSymbolicLink()) return `link:${readlinkSync(path)}`
  return hashPackage(path)
}
function writeJson(root: string, path: string, value: unknown, mode = 0o644) {
  const content = JSON.stringify(value, null, 2) + '\n'
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return false
  mkdirSync(dirname(path), { recursive: true })
  const staging = mkdtempSync(join(directory(root, '.tmp/work', true), 'operation-workspace-'))
  const temporary = join(staging, 'manifest.json')
  try { writeFileSync(temporary, content, { mode, flag: 'wx' }); renameSync(temporary, path) }
  finally { rmSync(staging, { recursive: true, force: true }) }
  return true
}
export function loadSources(root: string): Config {
  const config = applyWorkspaceLock(root, json(join(root, '.hep/sources.json')) as Config)
  if (config.schema_version !== 1 || !Array.isArray(config.skills)) throw Error('工作区来源清单版本或格式无效')
  for (const key of Object.keys(names)) if (!config.repositories[key]?.url) throw Error(`缺少仓库来源：${key}`)
  const seen = new Set<string>()
  for (const skill of config.skills) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || seen.has(skill.name)) throw Error(`Skill 名称无效或重复：${skill.name}`)
    if (skill.repository !== 'workspace' && skill.repository !== 'platform') throw Error(`Skill 来源仓库无效：${skill.repository}`)
    if (skill.path !== `.agents/skills/${skill.name}`) throw Error(`Skill 源包须登记在所属仓的 .agents/skills/：${skill.path}`)
    if (!skill.scope) throw Error(`Skill 缺少触发范围：${skill.name}`)
    seen.add(skill.name)
  }
  return config
}
const load = loadSources
function repositoryStates(root: string, config: Config) {
  return Object.fromEntries(Object.entries(repositoryPathsFor(root, config)).map(([key, name]) => {
    const path = join(root, name)
    if (!exists(join(path, '.git'))) throw Error(`仓库尚未准备：${path}，先运行 init`)
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory() || realpathSync(path) !== path || resolve(git(path, ['rev-parse', '--show-toplevel'])) !== path) throw Error(`目录不是独立仓库：${path}`)
    const source = sourceRemote(path, config.repositories[key])
    return [key, { path: name, ...source, ref: config.repositories[key].ref ?? null, configured_commit: config.repositories[key].commit ?? null, commit: git(path, ['rev-parse', 'HEAD']), dirty: Boolean(git(path, ['--no-optional-locks', 'status', '--porcelain'])) }]
  }))
}
function contextIssues(root: string) {
  const entries = [
    { label: 'AGENTS.md', candidates: ['AGENTS.md'] },
    ...Object.entries(repositoryPathsFor(root)).map(([key, name]) => key === 'platform_manager_dsh_home'
      ? { label: `${name}/AGENTS.override.md`, candidates: [`${name}/AGENTS.override.md`, `${name}/README.md`] }
      : { label: `${name}/AGENTS.md`, candidates: [`${name}/AGENTS.md`] }),
  ]
  return entries.filter(({ candidates }) => !candidates.some(path => existsSync(join(root, path)))).map(({ label }) => `缺少研发上下文：${label}`)
}
function managerWorkspaceIssues(root: string) {
  const workspace = join(root, managerWorkspaceName), issues: string[] = []
  if (!exists(workspace)) return [`缺少管理助手默认工作区：${managerWorkspaceName}/`]
  if (lstatSync(workspace).isSymbolicLink() || !lstatSync(workspace).isDirectory() || realpathSync(workspace) !== workspace) return [`管理助手默认工作区必须是真实目录：${workspace}`]
  const marker = join(workspace, managerWorkspaceMarker)
  if (!exists(marker) || !lstatSync(marker).isFile() || lstatSync(marker).isSymbolicLink() || !readFileSync(marker, 'utf8').trim()) issues.push(`管理助手工作区标记缺失或无效：${marker}`)
  const paths = repositoryPathsFor(root)
  for (const key of ['data', 'business_agents'] as const) {
    const path = join(root, paths[key])
    if (!exists(path)) { issues.push(`缺少仓库 ${key}：${path}`); continue }
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory() || realpathSync(path) !== path) issues.push(`仓库 ${key} 必须是真实目录：${path}`)
  }
  for (const alternate of conflictingRepositoryPaths(paths)) if (exists(join(root, alternate))) issues.push(`发现其他布局的仓库位置：${join(root, alternate)}`)
  return issues
}

function conflictingRepositoryPaths(paths: typeof repositoryPaths) {
  return [paths.data === names.data ? repositoryPaths.data : names.data, names.business_agents]
}

function requireRepositoryLocations(root: string, paths: typeof repositoryPaths) {
  const conflicting = conflictingRepositoryPaths(paths).find(path => exists(join(root, path)))
  if (!conflicting) return
  if (conflicting.includes('/')) throw Error(`发现尚未迁出管理工作区的数据仓：${join(root, conflicting)}`)
  throw Error(`旧根级业务仓库仍存在，请迁移后再初始化：${join(root, conflicting)}`)
}
function ensureManagerWorkspaceMarker(root: string) {
  const workspace = join(root, managerWorkspaceName)
  if (!exists(workspace) || lstatSync(workspace).isSymbolicLink() || !lstatSync(workspace).isDirectory() || realpathSync(workspace) !== workspace) throw Error(`管理助手默认工作区必须是真实目录：${workspace}`)
  const marker = join(workspace, managerWorkspaceMarker)
  if (exists(marker)) {
    if (!lstatSync(marker).isFile() || lstatSync(marker).isSymbolicLink() || !readFileSync(marker, 'utf8').trim()) throw Error(`管理助手工作区标记无效，保持原样：${marker}`)
    return
  }
  writeFileSync(marker, managerWorkspaceMarkerContent, { flag: 'wx', mode: 0o644 })
}
export function boundaryIssues(root: string) {
  if (!exists(join(root, '.git'))) return []
  const issues: string[] = []
  // 仅检查根仓索引，子仓独立管理。
  const ignored = existsSync(join(root, '.gitignore')) ? readFileSync(join(root, '.gitignore'), 'utf8').split(/\r?\n/) : []
  const paths = Object.values(repositoryPathsFor(root))
  for (const name of paths) if (!ignored.includes(`/${name}/`)) issues.push(`根仓 .gitignore 缺少 /${name}/`)
  const indexed = git(root, ['ls-files', '--stage', '--', ...paths])
  if (indexed) issues.push(`根仓索引包含子仓文件或 gitlink，请在根仓移出索引并保留子仓工作树：\n${indexed}`)
  if (existsSync(join(root, '.gitmodules'))) issues.push('子仓使用独立克隆，不需要根仓 .gitmodules')
  return issues
}
export function status(root: string) {
  const repositories = Object.fromEntries([['workspace', '.'], ...Object.entries(repositoryPathsFor(root))].map(([key, name]) => {
    const path = resolve(root, name)
    if (!exists(join(path, '.git'))) return [key, { path, missing: true }]
    try {
      if (realpathSync(path) !== path || git(path, ['rev-parse', '--show-toplevel']) !== path) throw Error(`目录不是独立仓库：${path}`)
      let commit: string | null = null
      let branch: string | null = null
      try { commit = git(path, ['rev-parse', '--verify', 'HEAD']) } catch {}
      try { branch = git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || null } catch {}
      return [key, { path, branch, commit, dirty: Boolean(git(path, ['--no-optional-locks', 'status', '--porcelain'])) }]
    } catch (error) { return [key, { path, error: (error as Error).message }] }
  }))
  return { command: 'status', repositories, boundary_issues: boundaryIssues(root) }
}
export function plan(root: string) {
  const config = load(root)
  const paths = repositoryPathsFor(root, config)
  const repositories = repositoryStates(root, config)
  const previous = existsSync(join(root, '.hep/state/manifest.json')) ? json(join(root, '.hep/state/manifest.json')) : null
  let workspace = { commit: null as string | null, dirty: true }
  try { workspace = { commit: git(root, ['rev-parse', 'HEAD']), dirty: Boolean(git(root, ['--no-optional-locks', 'status', '--porcelain'])) } } catch {}
  const skills = config.skills.map(skill => {
    const sourceRoot = skill.repository === 'workspace' ? root : join(root, repositoryPaths[skill.repository as keyof typeof repositoryPaths])
    const source = inside(sourceRoot, skill.path)
    if (!existsSync(join(source, 'SKILL.md'))) throw Error(`Skill 源包缺失：${source}`)
    if (realpathSync(source) !== source) throw Error(`Skill 来源必须是唯一源目录：${source}`)
    const text = readFileSync(join(source, 'SKILL.md'), 'utf8')
    if (!new RegExp(`^name: ${skill.name}\\s*$`, 'm').test(text) || !/^description: .+/m.test(text)) throw Error(`Skill 元数据不匹配：${source}`)
    const source_hash = hashPackage(source)
    const owner = skill.repository === 'workspace' ? workspace : repositories[skill.repository]
    return { ...skill, source: relative(root, source), source_commit: owner.commit, source_dirty: owner.dirty, source_hash }
  })
  const conflicts: string[] = []
  const changes: { name: string; action: 'remove'; target: string; digest: string }[] = []
  for (const old of previous?.skills ?? []) {
    if (!['copy', 'symlink'].includes(old.mode) || skills.some(item => item.source === old.target)) continue
    const repo = ['', ...Object.values(paths)].find(repo =>
      old.target === join(repo, repo === names.platform_manager_dsh_home ? '.codex/skills' : '.agents/skills', old.name))
    if (repo === undefined || !/^[a-z0-9-]+$/.test(old.name)) throw Error(`历史 Skill 路径无效：${old.target}`)
    const path = inside(root, old.target)
    if (!exists(path)) continue
    if (realpathSync(dirname(path)) !== dirname(path)) throw Error(`历史 Skill 父目录须为实体目录：${old.target}`)
    const repository = join(root, repo)
    if (git(repository, ['--literal-pathspecs', 'ls-files', '--', relative(repository, path)])) continue
    if (targetHash(path) !== old.target_hash) {
      conflicts.push(`历史 Skill 副本已被修改：${old.target}`)
      continue
    }
    changes.push({ name: old.name, action: 'remove', target: old.target, digest: old.target_hash })
  }
  const desired = { schema_version: 1, generator: `hep-lab-space/${version}`, workspace, repositories, skills }
  const { generated_at: _time, ...previousContent } = previous ?? {}
  return { desired, previous, changes, conflicts, context_issues: [...contextIssues(root), ...boundaryIssues(root), ...managerWorkspaceIssues(root)], manifest_changed: !equal(desired, previousContent) }
}
export function sync(root: string) {
  directory(root, '.hep/state', true)
  ensureManagerWorkspaceMarker(root)
  const state = plan(root)
  if (state.conflicts.length) throw Error(state.conflicts.join('\n'))
  if (state.context_issues.length) throw Error(state.context_issues.join('\n'))
  for (const change of state.changes) {
    const target = inside(root, change.target)
    if (realpathSync(dirname(target)) !== dirname(target) || targetHash(target) !== change.digest) throw Error(`历史 Skill 副本发生变化：${change.target}`)
    rmSync(target, { recursive: true })
  }
  if (state.manifest_changed) writeJson(root, join(root, '.hep/state/manifest.json'), { ...state.desired, generated_at: new Date().toISOString() })
  const repositories = Object.fromEntries(Object.entries(state.desired.repositories).map(([key, value]) => [key, { url: value.url, ...(value.ref ? { ref: value.ref } : {}), commit: value.commit, path: join(root, value.path) }]))
  const runtimePath = join(root, '.hep/state/hep-lab.yaml')
  let previousRuntime: any
  try { previousRuntime = json(runtimePath) } catch { previousRuntime = null }
  const runtime = { schema_version: 1, initializer_version: 2, created_at: previousRuntime?.created_at ?? new Date().toISOString(), repositories, paths: { dsh_home: join(root, names.platform_manager_dsh_home), business_agents_root: join(root, repositoryPaths.business_agents), manager_workspace_root: join(root, managerWorkspaceName) } }
  const runtime_changed = writeJson(root, runtimePath, runtime, 0o600)
  const checkPackage = cacheBusinessCheck(root)
  return { command: 'sync', changed: state.manifest_changed || runtime_changed || state.changes.length > 0 || checkPackage?.changed === true,
    changes: state.changes, manager_workspace_root: join(root, managerWorkspaceName), repositories: state.desired.repositories,
    ...(checkPackage ? { business_check_package: checkPackage } : {}) }
}
async function cloneRepository(root: string, key: string, name: string, repo: Repo, path: string, progress: string) {
  const temporary = join(directory(root, '.tmp/work', true), `clone-${key}-${randomUUID()}.tmp`)
  let lastError: unknown
  const urls = cloneUrls(repo)
  for (const [attempt, url] of urls.entries()) {
    try {
      console.error(`hep-lab: [${progress}] 克隆 ${name}（来源 ${attempt + 1}/${urls.length}）：${publicGitText(url)}`)
      await gitTransfer(undefined, ['clone', '--no-checkout', '--', url, temporary])
      const target = repo.commit ?? `origin/${repo.ref ?? 'main'}`
      try { git(temporary, ['cat-file', '-e', `${target}^{commit}`]) } catch { console.error(`hep-lab: 补充获取 ${name} 目标提交 ${target}`); await gitTransfer(temporary, ['fetch', '--no-tags', 'origin', target]) }
      console.error(`hep-lab: 检出 ${name}：${target}`)
      git(temporary, ['checkout', '--detach', target])
      registerMirrors(temporary, repo)
      mkdirSync(dirname(path), { recursive: true })
      renameSync(temporary, path)
      console.error(`hep-lab: [${progress}] 仓库已就绪 ${name}（${git(path, ['rev-parse', '--short', 'HEAD'])}）`)
      lastError = undefined
      break
    } catch (error) {
      if ((error as Error & { cause?: { code?: string } }).cause?.code === 'ABORT_ERR') throw error
      lastError = error; console.error(`hep-lab: ${name} 来源失败：${publicGitText((error as Error).message)}${attempt + 1 < urls.length ? '；正在尝试下一来源' : ''}`)
    }
    finally { rmSync(temporary, { recursive: true, force: true }) }
  }
  if (lastError) throw lastError
}

export async function initialize(root: string, allowFloating = false) {
  const config = load(root)
  const paths = repositoryPathsFor(root, config)
  const boundaries = boundaryIssues(root)
  if (boundaries.length) throw Error(boundaries.join('\n'))
  requireRepositoryLocations(root, paths)
  const workspace = join(root, managerWorkspaceName)
  if (exists(workspace) && (lstatSync(workspace).isSymbolicLink() || !lstatSync(workspace).isDirectory() || realpathSync(workspace) !== workspace)) throw Error(`管理助手默认工作区必须是真实目录：${workspace}`)
  // 预检已有目录，禁止把其他目录或用户的工作树当成可重建目标。
  for (const [key, name] of Object.entries(paths)) {
    const repo = config.repositories[key], path = join(root, name)
    if (!repo.commit || !/^[0-9a-f]{40}$/.test(repo.commit)) console.error(`hep-lab warning: ${key} 未提供固定 commit，将按 ref/远端当前值继续使用；工作树仍允许 dirty`)
    if (exists(path)) {
      if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory() || realpathSync(path) !== path || !exists(join(path, '.git')) || resolve(git(path, ['rev-parse', '--show-toplevel'])) !== path) throw Error(`已有目录不是对应的独立仓库，保持原样：${path}`)
      sourceRemote(path, repo)
    }
  }
  const total = Object.keys(paths).length
  console.error(`hep-lab: 开始初始化工作区 ${root}，准备 ${total} 个子仓库`)
  let index = 0
  for (const [key, name] of Object.entries(paths)) {
    const repo = config.repositories[key], path = join(root, name)
    index++
    const progress = `${index}/${total}`
    if (exists(path)) { registerMirrors(path, repo); console.error(`hep-lab: [${progress}] 复用已有仓库 ${name}，保留当前工作树`); continue }
    await cloneRepository(root, key, name, repo, path, progress)
  }
  for (const path of [root, ...Object.values(paths).map(name => join(root, name))]) configureCheckHooks(path)
  console.error('hep-lab: 正在核对 Skill 来源与工作区上下文')
  const result = sync(root)
  console.error(`hep-lab: 工作区初始化完成，${Object.keys(paths).length} 个子仓库已就绪`)
  return { ...result, command: 'init', warnings: Object.entries(result.repositories).filter(([, repo]) => repo.configured_commit && repo.commit !== repo.configured_commit).map(([key]) => `${key} 保留已有版本，与来源锁定不同；未切换工作树`) }
}
export function verify(root: string) {
  const state = plan(root)
  const issues = [...state.conflicts, ...state.context_issues, ...state.changes.map(item => `历史 Skill 副本需同步退役：${item.target}`)]
  const scope = repositoryLayoutFor(root)
  const warnings: string[] = []
  const actual = state.desired.repositories
  const controlLock = readWorkspaceLock(root)
  const controlHead = state.desired.workspace.commit
  const controlPin = controlLock?.repositories?.workspace?.commit
  if (scope.version === 3 && !scope.installed) {
    const repositories = load(root).repositories
    const actualSources = Object.fromEntries(Object.entries(actual).map(([key, { path, commit }]) =>
      [key, { path, commit, urls: sourceUrls(repositories[key]) }]))
    actualSources.workspace = { path: '.', commit: controlHead, urls: [git(root, ['remote', 'get-url', 'origin'])] }
    issues.push(...workspaceLockIssues(root, scope.version, actualSources))
  }
  if (scope.version !== 3 && controlPin && controlHead !== controlPin) {
    const report = `控制仓当前提交 ${controlHead} 与来源锁 ${controlPin} 不一致`
    if (controlLock.controlCommit === 'exact') issues.push(report)
    else {
      try { git(root, ['merge-base', '--is-ancestor', controlPin, 'HEAD']) }
      catch { issues.push(report + '，锁定提交非当前历史的基线') }
    }
  }
  for (const [key, repository] of Object.entries(actual)) {
    if (scope.version !== 3 && repository.configured_commit && repository.commit !== repository.configured_commit) {
      issues.push(`${key} 当前提交 ${repository.commit} 与来源锁 ${repository.configured_commit} 不一致`)
    }
  }
  if (state.manifest_changed) warnings.push('来源记录需要同步；继续使用当前工作区来源')
  return { command: 'verify', valid: issues.length === 0, issues, warnings, manager_workspace_root: join(root, managerWorkspaceName), repositories: actual, skills: [...new Set(state.desired.skills.map(item => item.name))] }
}
function inventoryRepositoryPaths(root: string) {
  try { return Object.values(layoutContract(root).workspaceDirectoryLayout(root).repositories) }
  catch { return Object.values(repositoryPathsFor(root)) }
}

function managerInventory(root: string) {
  const workspace = join(root, managerWorkspaceName)
  const paths = inventoryRepositoryPaths(root).filter(path => dirname(path) === managerWorkspaceName)
  const baseline = {
    [managerWorkspaceMarker]: 'file',
    ...Object.fromEntries(paths.map(path => [path.slice(managerWorkspaceName.length + 1), 'directory'])),
    '.tmp': 'directory',
  } as Record<string, string>
  const entries: Array<{ path: string; type: string; expected: string | null }> = []
  if (lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
    for (const item of readdirSync(workspace, { withFileTypes: true })) {
      const path = item.name
      const type = item.isDirectory() ? 'directory' : item.isFile() ? 'file' : item.isSymbolicLink() ? 'symlink' : 'other'
      entries.push({ path, type, expected: baseline[path] ?? null })
    }
  }
  const unexpected = entries.filter(item => item.expected !== item.type)
  return { path: workspace, baseline, entries, unexpected }
}

export async function verifyWorkspacePluginSources(root: string, workspaceLock = readWorkspaceLock(root),
  checkouts?: Partial<Record<'platform' | 'business', string>>) {
  if (!Object.hasOwn(repositoryPathsFor(root), 'platform_plugins')) return
  const plugins = workspaceLock?.pluginSources
  if (!plugins) throw Error('七仓核验需要两个插件仓的冻结来源和包发布范围')
  const sources = load(root)
  for (const [kind, key] of [['platform', 'platform_plugins'], ['business', 'business_plugins']] as const) {
    const source = sources.repositories[key], pinned = workspaceLock.repositories?.[key], checked = plugins?.[kind]
    if (!pinned || !checked || typeof pinned.url !== 'string' || typeof checked.origin !== 'string'
      || checked.path !== pinned.path || checked.commit !== pinned.commit
      || originIdentity(source.url) !== originIdentity(checked.origin) || originIdentity(pinned.url) !== originIdentity(checked.origin)) {
      throw Error(`插件仓声明、工作区来源锁和包发布范围不一致：${key}`)
    }
  }
  const module = join(root, repositoryPaths.platform, 'scripts/check/plugin-sources.mts')
  const { verifyPluginSources } = await import(pathToFileURL(module).href) as typeof import('../harness-engineering-platform/scripts/check/plugin-sources.mts')
  return verifyPluginSources(root, plugins, checkouts)
}
export async function doctor(root: string, environment?: string, historical = false) {
  const issues: string[] = []
  const warnings: string[] = []
  for (const [name, command] of [['git', 'git'], ['Node.js', process.env.HEP_NODE || process.execPath] as const]) {
    try { execFileSync(command, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch { issues.push(`缺少运行依赖：${name}`) }
  }
  let verification: Awaited<ReturnType<typeof verifyWorkspaceLayout>> | undefined
  try { verification = await verifyWorkspaceLayout(root, true, historical); issues.push(...verification.issues); warnings.push(...verification.warnings) }
  catch (error) { issues.push((error as Error).message) }
  const layout = verification?.layout
  let storage
  try {
    const unexpected = layout?.issues.filter(issue => !issue.path.includes('/')).map(issue => issue.path) ?? []
    storage = storageInventory(root, [...new Set(unexpected)])
  } catch (error) { issues.push((error as Error).message) }
  const manager_workspace = managerInventory(root)
  const unexpectedFiles = manager_workspace.unexpected.filter(item => item.type === 'file' && item.expected === null)
  issues.push(...unexpectedFiles.map(item => `${managerWorkspaceName}/${item.path} 超出工作区根布局`))
  let repository_inventory: ReturnType<typeof status>['repositories'] = {}
  try { repository_inventory = status(root).repositories }
  catch (error) { issues.push((error as Error).message) }
  const missingMetadata = Object.entries(repository_inventory).filter(([, item]) => item.error || item.missing || !item.commit)
  issues.push(...missingMetadata.map(([name, item]) => `无法核对 ${name} 的 Git 元数据：${item.error ?? item.path}`))
  let package_inputs
  if (environment) {
    try {
      const { inspectPackageInputs } = await import('./package.mts')
      package_inputs = await inspectPackageInputs(root, environment)
      warnings.push(...package_inputs.warnings, ...package_inputs.drift.map(key => `打包输入与工作区锁不同：${key}`))
    } catch (error) { issues.push(`无法核对打包输入：${(error as Error).message}`) }
  }
  return { command: 'doctor', valid: issues.length === 0, issues, warnings, repositories: verification?.repositories,
    manager_workspace_root: manager_workspace.path, manager_workspace, layout, checks: verification?.checks,
    plugin_sources: verification?.plugin_sources, storage, repository_inventory, package_inputs }
}
function printUsage(suiteNames: Iterable<string>) {
  console.log(`hep-lab-space init|sync|diff|status|verify --fast|doctor|test <${[...suiteNames, 'core', 'journeys'].join('|')}> [--root PATH]\n配置：.hep/sources.json；init 可选 --allow-floating-ref；test 可选 --report PATH --timeout-ms N --environment NAME --agent ID --runtime-image ID或tag\n同批 01–12：test journeys --chain --release <当批发布目录或ZIP>，复用已备平台与独立离线包，默认续跑，添加 --restart 启动新一轮。--timeout-ms 设置单步无进展等待。\n分项诊断：test journeys --release <当批发布目录或ZIP> --journey-target <隔离平台配置JSON>。\n单项深度诊断 01：test journeys --journey 01 --release <与当前源码一致的候选包>。\n单独验收 02：test journeys --journey 02 --handoff <01通过报告JSON>，继续使用报告交接的本机私有安装。\n单独验收 03：test journeys --journey 03 --handoff <02通过报告JSON>，固定验证 security-operations-expert。\n单独验收 04：test journeys --journey 04 --handoff <03通过报告JSON>，在交接实例上验证 Harness 开发、重载、调试和评测准备。`)
  console.log('workspace migrate-layout [--dry-run | --apply] 预览或迁移旧工作区的本地文件')
  console.log('阶段 01 和同批验收在控制仓 .tmp/work 登记解包暂存，可显式传入 --scratch-root .tmp/work。')
  console.log('单独验收 05：test journeys --journey 05 --handoff <04通过报告JSON>，冻结适用范围并执行同一候选的基线评测。')
  console.log('单独验收 06：test journeys --journey 06 --handoff <05通过报告JSON> [--feedback-review <业务复核JSON> --holdout <独立冻结目录>]，核对原生反馈、用例复核与补充基线。')
  console.log('单独验收 07：test journeys --journey 07 --handoff <06通过报告JSON> [--candidate-program-root <准备好的本机候选程序根>] [--assistant-behavior-report <同次私有安装的管理助手复核JSON>]，核对问题归属、开发集与独立留出集。')
  console.log('同批 07 续跑自动回查已有对照 Run。单独接续可用 --resume-diagnosis <上次的 diagnosis-pair 证据目录>。')
  console.log('08 开发复验　test journeys --journey 08 --handoff <07通过报告或无需优化的06通过报告>。可选 --holdout <独立冻结目录> 用于核对清单。')
  console.log('同批 08 续跑自动回读已有开发 Run。单独接续可用 --resume-regression <上次失败的 regression 证据目录>。')
  console.log('08 独立复核　使用 07 冻结的程序，在隔离工作区用 tests/regression-independent-journey.mts prepare-assets 准备用例，再分别执行基线、候选和留出。')
  console.log('08 汇总验收　在同一个 --handoff 上加 --regression-proof <复核证据索引JSON>，回读实际评测和复核结论。')
  console.log('单独验收 09：test journeys --journey 09 --handoff <08通过报告JSON> [--variant-evidence <同批生成、装载和 Run 索引JSON>]，回查固定低算力变体和等效性证据。')
  console.log('单独验收 10：test journeys --journey 10 --handoff <08或09通过报告JSON> [--standalone-archive <离线ZIP>] [--rollback-archive <08父版离线ZIP>] [--delivery-recovery-evidence <回退证据索引JSON>]，核对同一冻结版本的托管与独立交付。')
  console.log('单独验收 11：test journeys --journey 11 --handoff <10通过报告JSON> [--component-update-evidence <同批离线更新 result.json>] [--operations-evidence <运维证据索引JSON>]，接续经过交付验收的托管与独立实例。')
  console.log('单独验收 12：test journeys --journey 12 --handoff <11通过报告JSON> [--iteration-evidence <演进证据索引JSON>]，核对反馈采纳、全量回归、重新交付及回退。')
}

function parseWorkspaceArgs() {
  return parseArgs({ allowPositionals: true, options: {
    apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, root: { type: 'string' }, fast: { type: 'boolean' },
    historical: { type: 'boolean' }, 'allow-floating-ref': { type: 'boolean' }, help: { type: 'boolean' },
    report: { type: 'string' }, 'timeout-ms': { type: 'string' }, environment: { type: 'string' }, agent: { type: 'string' }, release: { type: 'string' }, 'runtime-image': { type: 'string' }, journey: { type: 'string' }, 'journey-target': { type: 'string' }, handoff: { type: 'string' },
    chain: { type: 'boolean' }, restart: { type: 'boolean' }, 'scratch-root': { type: 'string' }, 'feedback-review': { type: 'string' }, holdout: { type: 'string' }, 'standalone-archive': { type: 'string' },
    'rollback-archive': { type: 'string' },
    'assistant-behavior-report': { type: 'string' }, 'candidate-program-root': { type: 'string' }, 'resume-diagnosis': { type: 'string' },
    'regression-proof': { type: 'string' }, 'resume-regression': { type: 'string' }, 'variant-evidence': { type: 'string' },
    'component-update-evidence': { type: 'string' }, 'delivery-recovery-evidence': { type: 'string' }, 'operations-evidence': { type: 'string' },
    'iteration-evidence': { type: 'string' },
  } })
}

async function runWorkspaceTests({ values, positionals }: ReturnType<typeof parseWorkspaceArgs>) {
  const { isSuite, runTests, suiteNames, writeTestProgress } = await import('../tests/runner.mts')
  if (positionals.length !== 2) throw Error(`使用 test <${[...suiteNames, 'core', 'journeys'].join('|')}>`)
  if (!isSuite(positionals[1])) throw Error(`未知测试套件：${positionals[1]}`)
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
  const timeoutMs = values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms'])
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1000)) throw Error('--timeout-ms 必须是大于等于 1000 的整数')
  await autoClean(root)
  const result = await runTests({ root, suite: positionals[1], report: values.report, timeoutMs, environment: values.environment, agent: values.agent,
    release: values.release, runtimeImage: values['runtime-image'], journey: values.journey, journeyTarget: values['journey-target'], handoff: values.handoff,
    chain: values.chain, restart: values.restart, scratchRoot: values['scratch-root'], feedbackReview: values['feedback-review'], holdout: values.holdout, standaloneArchive: values['standalone-archive'],
    assistantBehaviorReport: values['assistant-behavior-report'], candidateProgramRoot: values['candidate-program-root'],
    resumeDiagnosis: values['resume-diagnosis'],
    regressionProof: values['regression-proof'],
    resumeRegression: values['resume-regression'],
    variantEvidence: values['variant-evidence'],
    rollbackArchive: values['rollback-archive'],
    componentUpdateEvidence: values['component-update-evidence'],
    deliveryRecoveryEvidence: values['delivery-recovery-evidence'],
    operationsEvidence: values['operations-evidence'],
    iterationEvidence: values['iteration-evidence'],
    onProgress: writeTestProgress })
  console.log(JSON.stringify(result, null, 2))
  if (result.state === 'fail') process.exitCode = 1
  else if (result.state === 'blocked' || result.state === 'inconclusive') process.exitCode = 2
}

function assertWorkspaceFlags(values: ReturnType<typeof parseWorkspaceArgs>['values']) {
  const journeyFlags = {
    journey: '', 'scratch-root': ' --journey 01 或 --chain', handoff: ' --journey 02 至 12',
    'assistant-behavior-report': ' --journey 07', 'candidate-program-root': ' --journey 07',
    'resume-diagnosis': '', 'resume-regression': '', 'regression-proof': '', 'variant-evidence': '', 'standalone-archive': '', 'rollback-archive': ' --journey 10',
    'component-update-evidence': ' --journey 11 或 --chain', 'operations-evidence': ' --journey 11 或 --chain',
    'delivery-recovery-evidence': ' --journey 10 或 --chain', 'iteration-evidence': ' --journey 12 或 --chain',
  } as const
  for (const flag of Object.keys(journeyFlags) as (keyof typeof journeyFlags)[]) {
    if (values[flag] !== undefined) throw Error(`--${flag} 仅用于 test journeys${journeyFlags[flag]}`)
  }
  if (values.chain || values['feedback-review'] !== undefined || values.holdout !== undefined || values['standalone-archive'] !== undefined) {
    throw Error('--chain、--feedback-review、--holdout 和 --standalone-archive 仅用于 test journeys')
  }
}

async function runLayoutMigration({ values, positionals }: ReturnType<typeof parseWorkspaceArgs>) {
  if (positionals.length !== 1 || Object.keys(values).some(key => !['root', 'dry-run', 'apply'].includes(key)) || (values.apply && values['dry-run'])) throw Error('使用 migrate-layout [--dry-run | --apply]')
  const { migrateLayout } = await import('./migrate-layout.mts')
  const result = migrateLayout(resolve(values.root ?? join(import.meta.dirname, '..')), values.apply)
  console.log(JSON.stringify(result, null, 2))
  if (!result.valid) process.exitCode = 1
}

async function runWorkspaceCommand(command: string, { values, positionals }: ReturnType<typeof parseWorkspaceArgs>) {
  assertWorkspaceFlags(values)
  if (values.historical && !['verify', 'doctor'].includes(command)) throw Error('--historical 仅用于历史布局的只读核验')
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
  const commands = {
    init: () => initialize(root, values['allow-floating-ref']), sync: () => sync(root), diff: () => plan(root),
    status: () => status(root), verify: () => verifyWorkspaceLayout(root, Boolean(values.fast), values.historical),
    doctor: () => doctor(root, values.environment, values.historical),
  }
  if (positionals.length !== 1 || !Object.hasOwn(commands, command)) throw Error('未知命令，使用 --help')
  const result = await commands[command as keyof typeof commands]()
  if (command === 'init' || command === 'sync') await autoClean(root)
  console.log(JSON.stringify(result, null, 2))
  if ('valid' in result && !result.valid) process.exitCode = 1
}

type WorkspaceCheckRow = { id: string; path: string; status: 'passed' | 'failed' | 'not_run' | 'not_applicable'; reason?: string }

function workspaceVerification(root: string, historical: boolean): ReturnType<typeof verify> {
  try {
    const scope = repositoryLayoutFor(root)
    if (!historical && !scope.installed && scope.version !== 3) throw Error('当前研发核验要求七仓分离布局，历史布局请显式传 --historical')
    return verify(root)
  } catch (error) {
    return { command: 'verify', valid: false, issues: [(error as Error).message], warnings: [],
      manager_workspace_root: join(root, managerWorkspaceName), repositories: {}, skills: [] }
  }
}

function workspaceCheckRecorder(checks: WorkspaceCheckRow[], issues: string[]) {
  return async <T>(id: string, path: string, run: () => T | Promise<T>) => {
    try {
      const value = await run()
      checks.push({ id, path, status: 'passed' })
      return value
    } catch (error) {
      const reason = (error as Error).message
      checks.push({ id, path, status: 'failed', reason })
      issues.push(reason)
    }
  }
}

async function verifyStaticWorkspace(root: string, checks: WorkspaceCheckRow[], issues: string[]) {
  const { inventoryWorkspaceChecks } = await import('./check.mts')
  const inventory = inventoryWorkspaceChecks(root)
  for (const report of inventory.repositories) {
    const path = relative(root, report.root) || '.'
    checks.push({ id: 'hep-check', path, status: report.ok ? 'passed' : 'failed', reason: report.error })
    if (!report.ok) issues.push(`仓库检查失败：${path}`)
  }
  const check = workspaceCheckRecorder(checks, issues)
  const paths = repositoryPathsFor(root)
  const business = join(root, paths.business_agents)
  await check('business-assets', paths.business_agents, () => execFileSync('bash',
    [join(root, 'tests/python.sh'), '--run', 'python3', 'tools/check_agents.py'], { cwd: business, encoding: 'utf8', timeout: 120_000 }))
  await check('repository-governance', paths.platform, () => execFileSync(process.execPath,
    [join(root, paths.platform, 'scripts/check/validate-repository.mts'), join(root, paths.data)], { encoding: 'utf8', timeout: 30_000 }))
  await check('frozen-lfx-sources', paths.data, async () => {
    const entry = join(root, paths.platform, 'packages/host/hep-mcp/contracts/lfx-frozen-assets.ts')
    const { verifyFrozenLfxDirectories } = await import(pathToFileURL(entry).href)
    return verifyFrozenLfxDirectories(join(root, paths.data))
  })
}

function disabledWorkspaceCheck(id: string, applicable: boolean, reason: string): WorkspaceCheckRow {
  return { id, path: '.', status: applicable ? 'not_run' : 'not_applicable', reason }
}

async function inspectWorkspacePlugins(root: string, verification: ReturnType<typeof verify>, checks: WorkspaceCheckRow[], issues: string[]) {
  if ('platform_plugins' in verification.repositories) {
    return workspaceCheckRecorder(checks, issues)('plugin-sources', '.', () => verifyWorkspacePluginSources(root))
  }
  checks.push(disabledWorkspaceCheck('plugin-sources', !verification.valid,
    verification.valid ? '安装或历史工作区按原范围核对' : '仓库来源未通过'))
}

export async function verifyWorkspaceLayout(root: string, fast = false, historical = false) {
  const result = workspaceVerification(root, historical)
  const layout = layoutContract(root).inspectLayout(root)
  const issues = [...result.issues, ...layout.issues.map(entry => `${entry.path}：${entry.message}`)]
  const checks: WorkspaceCheckRow[] = [
    { id: 'repository-sources', path: '.', status: result.valid ? 'passed' : 'failed' },
    { id: 'directory-layout', path: '.', status: layout.ok ? 'passed' : 'failed' },
  ]
  const plugins = await inspectWorkspacePlugins(root, result, checks, issues)
  if (!fast && result.valid) await verifyStaticWorkspace(root, checks, issues)
  else for (const id of ['hep-check', 'business-assets', 'repository-governance', 'frozen-lfx-sources']) {
    checks.push(disabledWorkspaceCheck(id, true, fast ? '快速模式' : '仓库来源未通过'))
  }
  return { ...result, scope: fast ? 'fast' : 'static', issues, layout, checks, plugin_sources: plugins, valid: issues.length === 0 }
}

async function main() {
  const parsed = parseWorkspaceArgs()
  const { values, positionals } = parsed
  const command = positionals[0]
  if (values.restart && command !== 'test') throw Error('--restart 仅用于 test journeys --chain')
  if (values.help || !command) {
    const { suiteNames } = await import('../tests/runner.mts')
    printUsage(suiteNames)
    return
  }
  if (command === 'migrate-layout') return runLayoutMigration(parsed)
  if (values.apply || values['dry-run']) throw Error('--apply 和 --dry-run 仅用于 migrate-layout')
  if (command === 'test') return runWorkspaceTests(parsed)
  return runWorkspaceCommand(command, parsed)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  console.error(`hep-lab-space: ${error.message}`)
  process.exitCode = error.cause?.code === 'ABORT_ERR' ? error.cause.signal === 'SIGINT' ? 130 : 143 : 1
})
