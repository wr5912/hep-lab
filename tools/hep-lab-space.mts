import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, mkdirSync, writeFileSync, renameSync, rmSync, cpSync, symlinkSync } from 'node:fs'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { applyWorkspaceLock, readWorkspaceLock } from './workspace-lock.mts'
import { storageDirectory } from './storage.mts'

export const names = { platform: 'harness-engineering-platform', data: 'harness-engineering-platform-data', platform_manager_dsh_home: 'platform-manager-dsh-home', business_agents: 'business-agents' }
const managerWorkspaceName = 'manager-workspace'
const managerWorkspaceMarker = '.manager-workspace'
const managerWorkspaceMarkerContent = '平台管理助手业务工作区：harness-engineering-platform-data 与 business-agents。\n'
export const repositoryPaths = { ...names, data: `${managerWorkspaceName}/${names.data}`, business_agents: `${managerWorkspaceName}/${names.business_agents}` }
const version = '1.0.0'
const manifestPath = '.hep/state/manifest.json'
const runtimePath = '.hep/state/hep-lab.yaml'
export type Repo = { url: string, internal_url?: string, ref?: string, commit?: string }
type SkillTarget = 'workspace' | keyof typeof repositoryPaths
type Skill = { name: string, repository: string, path: string, scope: string, targets?: SkillTarget[] }
type Config = { schema_version: number, mode: 'symlink' | 'copy', repositories: Record<string, Repo>, skills: Skill[] }
const exists = (path: string) => { try { lstatSync(path); return true } catch { return false } }
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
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
export function originIdentity(url: string) {
  return url.replace(/^git@([^:]+):/, 'https://$1/').replace(/^ssh:\/\/git@/, 'https://').replace(/^http:\/\//, 'https://').replace(/\.git\/?$/, '').replace(/\/$/, '')
}
export function isInternalNetwork(interfaces = os.networkInterfaces()) {
  return Object.entries(interfaces).some(([name, addresses]) =>
    !/^(?:lo\d*$|docker|veth|br-|cni|virbr|lxcbr|lxdbr|podman|flannel|cali|kube)/i.test(name)
    && (addresses ?? []).some(item => item && !item.internal && item.family === 'IPv4' && item.address.startsWith('172.16.')))
}
export function configureCommitIdentity(path: string) {
  if (isInternalNetwork() && exists(join(path, '.git'))) git(path, ['config', '--local', 'user.email', 'luopeng@123.com'])
}
export function configureCheckHooks(path: string) {
  if (exists(join(path, '.hep/hooks/hep-check'))) git(path, ['config', '--local', 'core.hooksPath', '.hep/hooks'])
}
function cacheBusinessCheck(root: string) {
  const program = join(root, repositoryPaths.platform)
  const checker = join(program, 'scripts/check')
  const publisher = join(checker, 'distribute.mts')
  if (![publisher, join(checker, 'node_modules'), join(program, 'platform/plugin/node_modules/esbuild')].every(exists)) return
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
    const temporary = join(cache, `current.${randomUUID()}`)
    try {
      symlinkSync(commit, temporary, 'dir')
      renameSync(temporary, current)
    } finally { rmSync(temporary, { force: true }) }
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
function writeJson(path: string, value: unknown, mode = 0o644) {
  const content = JSON.stringify(value, null, 2) + '\n'
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return false
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, content, { mode }); renameSync(temporary, path)
  return true
}
function projectionTargets(skill: Skill): SkillTarget[] {
  const targets: SkillTarget[] = skill.targets === undefined ? ['workspace'] : skill.targets
  if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length
    || targets.some(target => target !== 'workspace' && !Object.hasOwn(names, target))) throw Error(`Skill 投影目标无效或重复：${skill.name}`)
  return targets
}

export function loadSources(root: string): Config {
  const config = applyWorkspaceLock(root, json(join(root, '.hep/sources.json')) as Config)
  if (config.schema_version !== 1 || !['symlink', 'copy'].includes(config.mode) || !Array.isArray(config.skills)) throw Error('工作区来源清单版本或格式无效')
  for (const key of Object.keys(names)) if (!config.repositories[key]?.url) throw Error(`缺少仓库来源：${key}`)
  const seen = new Set<string>()
  for (const skill of config.skills) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || seen.has(skill.name)) throw Error(`Skill 名称无效或重复：${skill.name}`)
    if (skill.repository !== 'workspace' && !(skill.repository in names)) throw Error(`Skill 来源仓库无效：${skill.repository}`)
    if (!skill.scope) throw Error(`Skill 缺少触发范围：${skill.name}`)
    projectionTargets(skill)
    seen.add(skill.name)
  }
  return config
}
const load = loadSources
function repositoryStates(root: string, config: Config) {
  return Object.fromEntries(Object.entries(repositoryPaths).map(([key, name]) => {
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
    ...Object.entries(repositoryPaths).map(([key, name]) => key === 'platform_manager_dsh_home'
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
  for (const key of ['data', 'business_agents'] as const) {
    const path = join(root, repositoryPaths[key])
    if (!exists(path)) { issues.push(`缺少管理助手业务仓库：${path}`); continue }
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory() || realpathSync(path) !== path) issues.push(`管理助手业务仓库必须是真实目录：${path}`)
    if (exists(join(root, names[key]))) issues.push(`旧根级业务仓库仍存在，请迁移后再初始化：${join(root, names[key])}`)
  }
  return issues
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
  // 固定四仓的归属检查，只读取根仓索引，不扫描子仓内容。
  const ignored = existsSync(join(root, '.gitignore')) ? readFileSync(join(root, '.gitignore'), 'utf8').split(/\r?\n/) : []
  for (const name of Object.values(repositoryPaths)) if (!ignored.includes(`/${name}/`)) issues.push(`根仓 .gitignore 缺少 /${name}/`)
  const indexed = git(root, ['ls-files', '--stage', '--', ...Object.values(repositoryPaths)])
  if (indexed) issues.push(`根仓索引包含子仓文件或 gitlink，请在根仓移出索引并保留子仓工作树：\n${indexed}`)
  if (existsSync(join(root, '.gitmodules'))) issues.push('四仓使用独立克隆，不需要根仓 .gitmodules')
  return issues
}
export function status(root: string) {
  const repositories = Object.fromEntries([['workspace', '.'], ...Object.entries(repositoryPaths)].map(([key, name]) => {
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
function projectSkill(root: string, skill: Skill, mode: Config['mode'], owner: { commit: string | null; dirty: boolean }) {
  const sourceRoot = skill.repository === 'workspace' ? root : join(root, repositoryPaths[skill.repository as keyof typeof repositoryPaths])
  const source = inside(sourceRoot, skill.path)
  const descriptor = join(source, 'SKILL.md')
  if (!existsSync(descriptor)) throw Error(`Skill 源包缺失：${source}`)
  if (lstatSync(source).isSymbolicLink()) throw Error(`Skill 来源必须是唯一源目录：${source}`)
  const text = readFileSync(descriptor, 'utf8')
  if (!new RegExp(`^name: ${skill.name}\\s*$`, 'm').test(text) || !/^description: .+/m.test(text)) throw Error(`Skill 元数据不匹配：${source}`)
  const source_hash = hashPackage(source)
  return projectionTargets(skill).map(targetRepo => {
    const base = targetRepo === 'workspace' ? root : join(root, repositoryPaths[targetRepo])
    const directory = targetRepo === 'platform_manager_dsh_home' ? '.codex/skills' : '.agents/skills'
    const target = join(base, directory, skill.name), link_target = relative(dirname(target), source)
    return { ...skill, source: relative(root, source), source_commit: owner.commit, source_dirty: owner.dirty, source_hash, target: relative(root, target), mode, target_hash: mode === 'symlink' ? `link:${link_target}` : source_hash, link_target: mode === 'symlink' ? link_target : null }
  })
}

type ProjectedSkill = ReturnType<typeof projectSkill>[number]
type PriorSkillManifest = { skills?: ProjectedSkill[] }

function matchesSourceLink(root: string, target: string, item: ProjectedSkill, actual: string | null) {
  return item.mode === 'symlink' && actual === item.target_hash
    && realpathSync(dirname(target)) === dirname(target) && realpathSync(target) === join(root, item.source)
}

function matchesProjectedTarget(target: string, item: ProjectedSkill, actual = targetHash(target)) {
  return actual === item.target_hash && (item.mode !== 'symlink' || existsSync(target))
}

function planDesiredProjections(root: string, skills: ProjectedSkill[], previous: PriorSkillManifest | null) {
  const changes: { name: string; action: 'update' | 'add'; old: ProjectedSkill | null; next: ProjectedSkill }[] = []
  const conflicts: string[] = [], recovered = new Set<string>()
  for (const item of skills) {
    const target = join(root, item.target)
    const old = previous?.skills?.find(entry => entry.target === item.target), actual = targetHash(target)
    // 工作区清单丢失时，只登记已指向唯一源包的原有链接。
    if (!previous && matchesSourceLink(root, target, item, actual)) {
      if (item.target === `.agents/skills/${item.name}`) recovered.add(item.name)
      continue
    }
    if (!old && actual !== null) conflicts.push(`目标不属于同步器，保留现有文件：${item.target}`)
    if (!equal(old, item) || !matchesProjectedTarget(target, item, actual)) {
      changes.push({ name: item.name, action: old ? 'update' : 'add', old: old ?? null, next: item })
    }
  }
  return { changes, conflicts, recovered }
}

function previousProjection(root: string) {
  const hasManifest = existsSync(join(root, manifestPath))
  const previousPath = join(root, hasManifest ? manifestPath : '.hep-lab/manifest.json')
  const previous = existsSync(previousPath) ? json(previousPath) : null
  const { generated_at: _time, ...content } = previous ?? {}
  return { previous, previousSkills: previous?.skills ?? [], previousContent: hasManifest ? content : undefined }
}

export function plan(root: string, mode?: 'symlink' | 'copy') {
  const config = load(root)
  const repositories = repositoryStates(root, config)
  const { previous, previousSkills, previousContent } = previousProjection(root)
  const previousModes = [...new Set(previousSkills.map((item: any) => item.mode))]
  const selectedMode = mode ?? (previousModes.length === 1 ? previousModes[0] as 'copy' | 'symlink' : config.mode)
  let workspace = { commit: null as string | null, dirty: true }
  try { workspace = { commit: git(root, ['rev-parse', 'HEAD']), dirty: Boolean(git(root, ['--no-optional-locks', 'status', '--porcelain'])) } } catch {}
  const skills = config.skills.flatMap(skill => projectSkill(root, skill, selectedMode,
    skill.repository === 'workspace' ? workspace : repositories[skill.repository]))
  const priorConflicts: string[] = [], removals: any[] = []
  const tracked = previousSkills.filter((item: any) => item.target === `.agents/skills/${item.name}`).map((item: any) => item.name)
  // 先检查所有目标归属和改动，再执行任何覆盖。
  for (const old of previousSkills) {
    const path = inside(root, old.target), actual = targetHash(path)
    if (actual !== null && actual !== old.target_hash) priorConflicts.push(`投影已被手工修改：${old.target}`)
    if (!skills.some(item => item.target === old.target)) removals.push({ name: old.name, action: 'remove', old })
  }
  const projectionPlan = planDesiredProjections(root, skills, previous)
  const conflicts = priorConflicts.concat(projectionPlan.conflicts)
  const changes = removals.concat(projectionPlan.changes)
  const known = new Set([...tracked, ...projectionPlan.recovered])
  const targetDir = join(root, '.agents/skills')
  for (const name of existsSync(targetDir) ? readdirSync(targetDir) : []) {
    if (known.has(name)) continue
    const location = `.agents/skills/${name}`
    if (!conflicts.some(item => item.includes(location))) conflicts.push(`未管理的 Skill 目标：${location}`)
  }
  const desired = { schema_version: 1, generator: `hep-lab-space/${version}`, workspace, repositories, skills }
  return { desired, previous, changes, conflicts, context_issues: [...contextIssues(root), ...boundaryIssues(root), ...managerWorkspaceIssues(root)], manifest_changed: !equal(desired, previousContent) }
}
export function sync(root: string, mode?: 'symlink' | 'copy') {
  ensureManagerWorkspaceMarker(root)
  const state = plan(root, mode)
  if (state.conflicts.length) throw Error(state.conflicts.join('\n'))
  if (state.context_issues.length) throw Error(state.context_issues.join('\n'))
  storageDirectory(root, '.hep/state', true)
  for (const change of state.changes) {
    if (change.action === 'remove') { rmSync(inside(root, change.old.target), { recursive: true, force: true }); continue }
    const item = change.next, target = join(root, item.target), temporary = `${target}.${randomUUID()}.tmp`
    // 来源变化但链接目标相同，无需重建链接。
    if (targetHash(target) === item.target_hash) continue
    mkdirSync(dirname(target), { recursive: true })
    if (item.mode === 'symlink') symlinkSync(item.link_target, temporary, 'dir')
    else cpSync(join(root, item.source), temporary, { recursive: true, preserveTimestamps: true })
    rmSync(target, { recursive: true, force: true }); renameSync(temporary, target)
  }
  if (state.manifest_changed) writeJson(join(root, manifestPath), { ...state.desired, generated_at: new Date().toISOString() })
  const repositories = Object.fromEntries(Object.entries(state.desired.repositories).map(([key, value]) => [key, { url: value.url, ...(value.ref ? { ref: value.ref } : {}), commit: value.commit, path: join(root, value.path) }]))
  const runtimeFile = join(root, runtimePath)
  let previousRuntime: any
  try { previousRuntime = json(existsSync(runtimeFile) ? runtimeFile : join(root, 'hep-lab.yaml')) } catch { previousRuntime = null }
  const runtime = { schema_version: 1, initializer_version: 2, created_at: previousRuntime?.created_at ?? new Date().toISOString(), repositories, paths: { dsh_home: join(root, names.platform_manager_dsh_home), business_agents_root: join(root, repositoryPaths.business_agents), manager_workspace_root: join(root, managerWorkspaceName) } }
  const runtime_changed = writeJson(runtimeFile, runtime, 0o600)
  const checkPackage = cacheBusinessCheck(root)
  return { command: 'sync', changed: state.manifest_changed || runtime_changed || state.changes.length > 0 || checkPackage?.changed === true,
    changes: state.changes, manager_workspace_root: join(root, managerWorkspaceName), repositories: state.desired.repositories,
    ...(checkPackage ? { business_check_package: checkPackage } : {}) }
}
function checkInitializationTargets(root: string, repositories: Config['repositories']) {
  const boundaries = boundaryIssues(root)
  if (boundaries.length) throw Error(boundaries.join('\n'))
  for (const key of ['data', 'business_agents'] as const) if (exists(join(root, names[key]))) throw Error(`旧根级业务仓库仍存在，请迁移后再初始化：${join(root, names[key])}`)
  const workspace = join(root, managerWorkspaceName)
  if (exists(workspace) && (lstatSync(workspace).isSymbolicLink() || !lstatSync(workspace).isDirectory() || realpathSync(workspace) !== workspace)) throw Error(`管理助手默认工作区必须是真实目录：${workspace}`)
  // 预检已有目录，禁止把其他目录或用户的工作树当成可重建目标。
  for (const [key, name] of Object.entries(repositoryPaths)) {
    const repo = repositories[key], path = join(root, name)
    if (!repo.commit || !/^[0-9a-f]{40}$/.test(repo.commit)) console.error(`hep-lab warning: ${key} 未提供固定 commit，将按 ref/远端当前值继续使用；工作树仍允许 dirty`)
    if (!exists(path)) continue
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory() || realpathSync(path) !== path || !exists(join(path, '.git')) || resolve(git(path, ['rev-parse', '--show-toplevel'])) !== path) throw Error(`已有目录不是对应的独立仓库，保持原样：${path}`)
    sourceRemote(path, repo)
  }
}

async function cloneRepository(root: string, key: string, name: string, repo: Repo, index: number) {
  const path = join(root, name)
  const temporary = join(storageDirectory(root, '.tmp/work', true), `clone-${key}-${randomUUID()}`)
  const target = repo.commit ?? `origin/${repo.ref ?? 'main'}`
  const urls = cloneUrls(repo)
  let lastError: unknown
  for (const [attempt, url] of urls.entries()) {
    try {
      console.error(`hep-lab: [${index}/4] 克隆 ${name}（来源 ${attempt + 1}/${urls.length}）：${publicGitText(url)}`)
      await gitTransfer(undefined, ['clone', '--no-checkout', '--', url, temporary])
      try { git(temporary, ['cat-file', '-e', `${target}^{commit}`]) }
      catch {
        console.error(`hep-lab: 补充获取 ${name} 目标提交 ${target}`)
        await gitTransfer(temporary, ['fetch', '--no-tags', 'origin', target])
      }
      console.error(`hep-lab: 检出 ${name}：${target}`)
      git(temporary, ['checkout', '--detach', target])
      registerMirrors(temporary, repo)
      configureCommitIdentity(temporary)
      mkdirSync(dirname(path), { recursive: true })
      renameSync(temporary, path)
      console.error(`hep-lab: [${index}/4] 仓库已就绪 ${name}（${git(path, ['rev-parse', '--short', 'HEAD'])}）`)
      return
    } catch (error) {
      if ((error as Error & { cause?: { code?: string } }).cause?.code === 'ABORT_ERR') throw error
      lastError = error
      console.error(`hep-lab: ${name} 来源失败：${publicGitText((error as Error).message)}${attempt + 1 < urls.length ? '；正在尝试下一来源' : ''}`)
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
  }
  if (lastError) throw lastError
}

export async function initialize(root: string, allowFloating = false, mode?: 'symlink' | 'copy') {
  const config = load(root)
  checkInitializationTargets(root, config.repositories)
  configureCommitIdentity(root)
  console.error(`hep-lab: 开始初始化工作区 ${root}，准备 ${Object.keys(repositoryPaths).length} 个子仓库`)
  let index = 0
  for (const [key, name] of Object.entries(repositoryPaths)) {
    const repo = config.repositories[key], path = join(root, name)
    index++
    if (exists(path)) { registerMirrors(path, repo); configureCommitIdentity(path); console.error(`hep-lab: [${index}/4] 复用已有仓库 ${name}，保留当前工作树`); continue }
    await cloneRepository(root, key, name, repo, index)
  }
  for (const path of [root, ...Object.values(repositoryPaths).map(name => join(root, name))]) configureCheckHooks(path)
  console.error('hep-lab: 正在同步共享 Skill 与工作区上下文')
  const result = sync(root, mode)
  console.error(`hep-lab: 工作区初始化完成，${Object.keys(repositoryPaths).length} 个子仓库已就绪`)
  return { ...result, command: 'init', warnings: Object.entries(result.repositories).filter(([, repo]) => repo.configured_commit && repo.commit !== repo.configured_commit).map(([key]) => `${key} 保留已有版本，与来源锁定不同；未切换工作树`) }
}
export function verify(root: string) {
  const state = plan(root)
  const projectionChanges = state.changes.filter(item => item.action === 'remove' || !item.next
    || !matchesProjectedTarget(join(root, item.next.target), item.next))
  const issues = [...state.conflicts, ...state.context_issues, ...projectionChanges.map(item => `Skill 投影需要同步：${item.name}`)]
  const warnings: string[] = []
  const actual = state.desired.repositories
  const controlLock = readWorkspaceLock(root)
  const controlHead = state.desired.workspace.commit
  const controlPin = controlLock?.repositories?.workspace?.commit
  if (controlPin && controlHead !== controlPin) {
    const report = `控制仓当前提交 ${controlHead} 与来源锁 ${controlPin} 不一致`
    if (controlLock.controlCommit === 'exact') issues.push(report)
    else {
      try { git(root, ['merge-base', '--is-ancestor', controlPin, 'HEAD']) }
      catch { issues.push(report + '，锁定提交非当前历史的基线') }
    }
  }
  for (const [key, repository] of Object.entries(actual)) {
    if (repository.configured_commit && repository.commit !== repository.configured_commit) {
      issues.push(`${key} 当前提交 ${repository.commit} 与来源锁 ${repository.configured_commit} 不一致`)
    }
  }
  if (state.manifest_changed) warnings.push('来源记录需要同步；继续使用当前工作区来源')
  return { command: 'verify', valid: issues.length === 0, issues, warnings, manager_workspace_root: join(root, managerWorkspaceName), repositories: actual, skills: [...new Set(state.desired.skills.map(item => item.name))] }
}
function managerInventory(root: string) {
  const workspace = join(root, managerWorkspaceName)
  const baseline = {
    [managerWorkspaceMarker]: 'file',
    [names.data]: 'directory',
    [names.business_agents]: 'directory',
  } as Record<string, string>
  const entries: Array<{ path: string; type: string; expected: string | null }> = []
  const collect = (directory: string) => {
    if (!lstatSync(join(workspace, directory), { throwIfNoEntry: false })?.isDirectory()) return
    for (const item of readdirSync(join(workspace, directory), { withFileTypes: true })) {
      const path = join(directory, item.name)
      const type = item.isDirectory() ? 'directory' : item.isFile() ? 'file' : item.isSymbolicLink() ? 'symlink' : 'other'
      entries.push({ path, type, expected: baseline[path] ?? null })
    }
  }
  if (lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
    collect('')
  }
  const unexpected = entries.filter(item => item.expected !== item.type)
  return { path: workspace, baseline, entries, unexpected }
}
export async function doctor(root: string, environment?: string) {
  const issues: string[] = []
  const warnings: string[] = []
  for (const [name, command] of [['git', 'git'], ['Node.js', process.env.HEP_NODE || process.execPath] as const]) {
    try { execFileSync(command, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch { issues.push(`缺少运行依赖：${name}`) }
  }
  let verification: ReturnType<typeof verify> | undefined
  try { verification = verify(root); issues.push(...verification.issues); warnings.push(...verification.warnings) }
  catch (error) { issues.push((error as Error).message) }
  const manager_workspace = managerInventory(root)
  for (const item of manager_workspace.unexpected) {
    issues.push(`${managerWorkspaceName}/${item.path} 类型为 ${item.type}，${item.expected ? `应为 ${item.expected}` : '超出工作区根布局'}`)
  }
  const repository_inventory = status(root).repositories
  for (const [name, item] of Object.entries(repository_inventory)) {
    if (item.error || item.missing || !item.commit) issues.push(`无法核对 ${name} 的 Git 元数据：${item.error ?? item.path}`)
  }
  let package_inputs
  if (environment) {
    try {
      const { inspectPackageInputs } = await import('./package.mts')
      package_inputs = await inspectPackageInputs(root, environment)
      warnings.push(...package_inputs.warnings, ...package_inputs.drift.map(key => `打包输入与工作区锁不同：${key}`))
    } catch (error) { issues.push(`无法核对打包输入：${(error as Error).message}`) }
  }
  const { localDirectoryInventory } = await import('./local-storage.mts')
  return { command: 'doctor', valid: issues.length === 0, issues, warnings, repositories: verification?.repositories,
    manager_workspace_root: manager_workspace.path, manager_workspace, repository_inventory, package_inputs,
    local_directories: localDirectoryInventory(root) }
}
function parseWorkspaceArguments() {
  return parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, mode: { type: 'string' }, fast: { type: 'boolean' }, 'allow-floating-ref': { type: 'boolean' }, help: { type: 'boolean' },
    apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    report: { type: 'string' }, 'timeout-ms': { type: 'string' }, environment: { type: 'string' }, agent: { type: 'string' }, release: { type: 'string' }, 'runtime-image': { type: 'string' }, journey: { type: 'string' }, 'journey-target': { type: 'string' }, handoff: { type: 'string' },
    chain: { type: 'boolean' }, 'resume-chain': { type: 'boolean' }, 'scratch-root': { type: 'string' }, 'feedback-review': { type: 'string' }, holdout: { type: 'string' }, 'standalone-archive': { type: 'string' },
    'assistant-behavior-report': { type: 'string' }, 'candidate-program-root': { type: 'string' }, 'resume-diagnosis': { type: 'string' },
    'regression-proof': { type: 'string' }, 'resume-regression': { type: 'string' }, 'variant-evidence': { type: 'string' },
    'component-update-evidence': { type: 'string' }, 'delivery-recovery-evidence': { type: 'string' }, 'operations-evidence': { type: 'string' },
    'iteration-evidence': { type: 'string' },
  } })
}

async function main() {
  const { values, positionals } = parseWorkspaceArguments()
  const command = positionals[0]
  if (values.help || !command) {
    const { suiteNames } = await import('./test/runner.mts')
    console.log(`hep-lab-space init|sync|diff|status|verify --fast|doctor|test <${[...suiteNames, 'core', 'journeys'].join('|')}> [--root PATH]\n配置：.hep/sources.json；init 可选 --allow-floating-ref；test 可选 --report PATH --timeout-ms N --environment NAME --agent ID --runtime-image ID或tag\n同批 01–12：test journeys --chain --release <当批发布目录或ZIP>，从私有安装开始，逐阶段交接并在首个未通过阶段停下。\n分项诊断：test journeys --release <当批发布目录或ZIP> --journey-target <隔离平台配置JSON>。\n单独验收 01：test journeys --journey 01 [--release <与当前源码一致的候选包>]，省略时构建当前源码候选包，并复用可用的镜像和依赖缓存。\n单独验收 02：test journeys --journey 02 --handoff <01通过报告JSON>，继续使用报告交接的本机私有安装。\n单独验收 03：test journeys --journey 03 --handoff <02通过报告JSON> [--agent ID]，默认验证 security-operations-expert-mock。\n单独验收 04：test journeys --journey 04 --handoff <03通过报告JSON>，在交接实例上验证 Harness 开发、重载、调试和评测准备。`)
    console.log('阶段 01 和同批验收可加 --scratch-root <目录>，指定安装时临时解包的位置。')
    console.log('单独验收 05：test journeys --journey 05 --handoff <04通过报告JSON>，冻结适用范围并执行同一候选的基线评测。')
    console.log('单独验收 06：test journeys --journey 06 --handoff <05通过报告JSON> --holdout <独立冻结目录>，自动复核固定 Mock 反馈并核对补充基线。历史人工复核可用 --feedback-review <复核JSON> 接续。')
    console.log('单独验收 07：test journeys --journey 07 --handoff <06通过报告JSON> [--candidate-program-root <准备好的本机候选程序根>] [--assistant-behavior-report <同次私有安装的管理助手复核JSON>]，核对问题归属、开发集与独立留出集。')
    console.log('接续 07 使用 --resume-diagnosis <上次的 diagnosis-pair 证据目录>，回查已通过的 Run，只补跑缺失或失败的对照组。')
    console.log('08 开发复验　test journeys --journey 08 --handoff <07通过报告或无需优化的06通过报告>。可选 --holdout <独立冻结目录> 用于核对清单。')
    console.log('接续 08 使用 --resume-regression <上次失败的 regression 证据目录>，回读已封存的开发 Run，再执行缺失的部分。')
    console.log('08 独立复核　用 tools/test/regression-independent-journey.mts run-all 在私有协调器执行三臂，再用 seal-proof 核对独立判定并封存索引。')
    console.log('同批续跑：test journeys --chain --resume-chain --release <原候选> --report <原整批报告>，校验已通过阶段后从首个未通过阶段继续。')
    console.log('08 汇总验收　在同一个 --handoff 上加 --regression-proof <复核证据索引JSON>，回读实际评测和复核结论。')
    console.log('单独验收 09：test journeys --journey 09 --handoff <08通过报告JSON> [--variant-evidence <同批生成、装载和 Run 索引JSON>]，生成或回查低算力变体及等效性证据。')
    console.log('单独验收 10：test journeys --journey 10 --handoff <08或09通过报告JSON> [--standalone-archive <离线ZIP>] [--delivery-recovery-evidence <回退证据索引JSON>]，资源就绪时自动生成同版本独立介质。')
    console.log('单独验收 11：test journeys --journey 11 --handoff <10通过报告JSON> [--component-update-evidence <同批离线更新 result.json>] [--operations-evidence <运维证据索引JSON>]，接续经过交付验收的托管与独立实例。')
    console.log('单独验收 12：test journeys --journey 12 --handoff <11通过报告JSON> [--iteration-evidence <演进证据索引JSON>]，核对反馈采纳、全量回归、重新交付及回退。')
    console.log('预检本地目录迁移：migrate-layout [--root PATH] [--dry-run | --apply]。迁移回执位于 .hep/state/migrations/。')
    return
  }
  if (command === 'migrate-layout') return runLayoutMigration(positionals, values)
  if (values.apply || values['dry-run']) throw Error('--dry-run 和 --apply 仅用于 migrate-layout')
  if (command === 'test') return runWorkspaceTests(positionals, values)
  await runWorkspaceCommand(positionals, values)
}

type WorkspaceOptions = ReturnType<typeof parseWorkspaceArguments>['values']

async function runLayoutMigration(positionals: string[], values: WorkspaceOptions) {
  if (positionals.length !== 1 || Object.keys(values).some(key => !['root', 'apply', 'dry-run'].includes(key)) ||
    values.apply && values['dry-run']) throw Error('使用 migrate-layout [--root PATH] [--dry-run | --apply]')
  const { migrateLayout } = await import('./migrate-layout.mts')
  const result = migrateLayout(resolve(values.root ?? join(import.meta.dirname, '..')), values.apply)
  console.log(JSON.stringify(result, null, 2))
  if (!result.valid) process.exitCode = 2
}

async function runWorkspaceTests(positionals: string[], values: WorkspaceOptions) {
  const { isSuite, runTests, suiteNames, writeTestProgress } = await import('./test/runner.mts')
  if (positionals.length !== 2) throw Error(`使用 test <${[...suiteNames, 'core', 'journeys'].join('|')}>`)
  if (!isSuite(positionals[1])) throw Error(`未知测试套件：${positionals[1]}`)
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
  const timeoutMs = values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms'])
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1000)) throw Error('--timeout-ms 必须是大于等于 1000 的整数')
  const result = await runTests({ root, suite: positionals[1], report: values.report, timeoutMs, environment: values.environment, agent: values.agent,
    release: values.release, runtimeImage: values['runtime-image'], journey: values.journey, journeyTarget: values['journey-target'], handoff: values.handoff,
    chain: values.chain, resumeChain: values['resume-chain'], scratchRoot: values['scratch-root'], feedbackReview: values['feedback-review'], holdout: values.holdout, standaloneArchive: values['standalone-archive'],
    assistantBehaviorReport: values['assistant-behavior-report'], candidateProgramRoot: values['candidate-program-root'],
    resumeDiagnosis: values['resume-diagnosis'],
    regressionProof: values['regression-proof'],
    resumeRegression: values['resume-regression'],
    variantEvidence: values['variant-evidence'],
    componentUpdateEvidence: values['component-update-evidence'],
    deliveryRecoveryEvidence: values['delivery-recovery-evidence'],
    operationsEvidence: values['operations-evidence'],
    iterationEvidence: values['iteration-evidence'],
    onProgress: writeTestProgress })
  console.log(JSON.stringify(result, null, 2))
  if (result.state === 'fail') process.exitCode = 1
  else if (result.state === 'blocked' || result.state === 'inconclusive') process.exitCode = 2
}

async function runWorkspaceCommand(positionals: string[], values: ReturnType<typeof parseWorkspaceArguments>['values']) {
  const command = positionals[0]
  const journeyOptions = [
    ['journey', ''],
    ['scratch-root', ' --journey 01 或 --chain'],
    ['handoff', ' --journey 02 至 12'],
    ['assistant-behavior-report', ' --journey 07'],
    ['candidate-program-root', ' --journey 07'],
    ['resume-diagnosis', ' --journey 07'],
    ['regression-proof', ' --journey 08'],
    ['resume-regression', ' --journey 08'],
    ['variant-evidence', ' --journey 09'],
    ['component-update-evidence', ' --journey 11 或 --chain'],
    ['delivery-recovery-evidence', ' --journey 10'],
    ['operations-evidence', ' --journey 11'],
    ['iteration-evidence', ' --journey 12'],
  ] as const
  for (const [name, usage] of journeyOptions) {
    if (values[name] !== undefined) throw Error(`--${name} 仅用于 test journeys${usage}`)
  }
  if (values.chain || values['resume-chain'] || values['feedback-review'] !== undefined || values.holdout !== undefined || values['standalone-archive'] !== undefined) {
    throw Error('--chain、--resume-chain、--feedback-review、--holdout 和 --standalone-archive 仅用于 test journeys')
  }
  if (positionals.length !== 1 || !['init', 'sync', 'diff', 'status', 'verify', 'doctor'].includes(command)) throw Error('未知命令，使用 --help')
  if (values.mode && !['symlink', 'copy'].includes(values.mode)) throw Error('--mode 只能是 symlink 或 copy')
  if (values.mode && !['init', 'sync', 'diff'].includes(command)) throw Error('当前命令不支持 --mode')
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..')), mode = values.mode as 'symlink' | 'copy' | undefined
  let result
  switch (command) {
    case 'status': result = status(root); break
    case 'init': result = await initialize(root, values['allow-floating-ref'], mode); break
    case 'sync': result = sync(root, mode); break
    case 'diff': result = plan(root, mode); break
    case 'verify': result = verify(root); break
    default: result = await doctor(root, values.environment)
  }
  if (command === 'init' || command === 'sync') {
    const { runLocalMaintenance } = await import('./gc.mts')
    const cleanup = await runLocalMaintenance(root)
    result = { ...result, cleanup }
  }
  console.log(JSON.stringify(result, null, 2))
  if ('valid' in result && !result.valid) process.exitCode = 1
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  console.error(`hep-lab-space: ${error.message}`)
  process.exitCode = error.cause?.code === 'ABORT_ERR' ? error.cause.signal === 'SIGINT' ? 130 : 143 : 1
})
