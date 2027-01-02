import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repositoryPaths, repositoryPathsForLayout, verifyWorkspaceLayout, type verifyWorkspacePluginSources } from './hep-lab-space.mts'
import { lfxFrozenDirectory } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/lfx-python-path.ts'

const basePaths = { workspace: '.', ...repositoryPaths }
export type CandidatePaths = typeof basePaths & Partial<Record<'platform_plugins' | 'business_plugins', string>>
type Repository = keyof CandidatePaths
type DirectoryRule = { id: string; repository: Repository }
type SourceScope = {
  workspaceRoot: string
  commits: Readonly<Record<string, string>>
  paths: CandidatePaths
  directoryLayoutVersion?: number
  contractSha256: string
  checkerVersion: string
  createdAt: string
  finishedAt: number
}

export const workspaceDirectoryReport = 'workspace-directory-layout'

export function requireFrozenLfxDirectoryList(value: unknown): string[] {
  assert.ok(Array.isArray(value) && value.every(path => typeof path === 'string' && lfxFrozenDirectory.test(path))
    && new Set(value).size === value.length, '候选缺少有效的冻结组合预期目录清单')
  return [...value].sort()
}
export function candidateRepositoryPaths(repositories: Record<string, { path?: string }>, version: unknown, includesPluginSources = false): CandidatePaths {
  const paths = { workspace: '.', ...repositoryPathsForLayout(version, includesPluginSources) }
  assert.deepEqual(Object.keys(repositories).sort(), Object.keys(paths).sort(), '候选仓库集合与目录合同不符')
  for (const [name, path] of Object.entries(paths)) {
    const declared = repositories[name]?.path
    // 早期五仓候选只保存提交；两种新布局的检查原件都需要精确路径。
    if (version !== undefined || declared !== undefined) assert.equal(declared, path, `候选仓库路径与目录合同不符：${name}`)
  }
  return paths
}

export function candidateDirectoryRulesFor(paths: CandidatePaths): DirectoryRule[] {
  return [
    ...(Object.keys(paths) as Repository[]).map(repository => ({ id: 'C-SSOT-06', repository })),
    { id: 'C-LFX-01', repository: 'data' },
    ...(['platform_plugins', 'business_plugins'] as const).filter(key => paths[key])
      .map(repository => ({ id: 'C-EXT-01', repository })),
  ]
}

export const candidateDirectoryRules = candidateDirectoryRulesFor(basePaths)
export const directoryRuleReport = ({ id, repository }: DirectoryRule) => `${id}.${repository}`
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export function recordCandidateWorktree(worktrees: Map<Repository, string>, repository: Repository, digest: string, label: string) {
  const previous = worktrees.get(repository)
  if (previous !== undefined) assert.equal(digest, previous, `${label} 的 ${repository} 工作树与本批其他检查不一致`)
  worktrees.set(repository, digest)
}

export function verifySourceDirectoryReport(bytes: Buffer, rule: DirectoryRule, scope: SourceScope, keepFailure = false) {
  const label = directoryRuleReport(rule)
  const report = JSON.parse(bytes.toString('utf8'))
  const checker = report?.checker
  assert.ok(checker?.version === scope.checkerVersion
    && [checker.nodeVersion, checker.platform, checker.arch].every(value => typeof value === 'string' && value), `${label} 的检查器版本或环境不符`)
  const repo = report.repositories?.[0], result = repo?.checks?.[0]
  assert.ok(report?.schema_version === 1 && typeof report.ok === 'boolean' && Array.isArray(report.repositories) && report.repositories.length === 1
    && repo?.root === resolve(scope.workspaceRoot, scope.paths[rule.repository]!) && report.ok === repo.ok && repo.point === 'L' && repo.grace === false
    && !report.skipped?.length && !report.deferred?.length && !repo.skipped?.length && !repo.deferred?.length,
  `${label} 须来自候选仓库的严格 L 点检查`)
  const source = repo.source
  assert.ok(source?.commit === scope.commits[rule.repository] && source.dirty === false && source.changedOnly === false
    && /^[0-9a-f]{64}$/.test(source.worktreeSha256), `${label} 的提交或干净工作树身份与候选不一致`)
  const started = Date.parse(repo.startedAt), finished = Date.parse(repo.finishedAt)
  assert.ok(started >= Date.parse(scope.createdAt) && finished >= started && finished <= scope.finishedAt, `${label} 未在打包批次内检查`)
  assert.ok(Array.isArray(repo.checks) && repo.checks.length === 1 && result.id === rule.id && result.mode === 'block' && Array.isArray(result.findings)
    && Array.isArray(result.accepted) && !result.skipped && !result.deferred, `${label} 缺少该规则的原始结果`)
  assert.ok(report.ok ? result.status === 'pass' && result.findings.length === 0 && result.accepted.length === 0
    : keepFailure && rule.id === 'C-LFX-01' && result.status === 'fail' && result.findings.length > 0, `${label} 未通过`)
  return { checker, ok: report.ok as boolean, worktreeSha256: source.worktreeSha256 as string }
}

export function verifyWorkspaceDirectoryReport(bytes: Buffer, scope: SourceScope) {
  const report = JSON.parse(bytes.toString('utf8'))
  assert.ok(report.schemaVersion === 1 && report.layout === 'workspace' && report.root === scope.workspaceRoot && report.ok === true
    && report.contractSha256 === scope.contractSha256 && Array.isArray(report.issues) && report.issues.length === 0
    && Array.isArray(report.delegated), '候选工作区实体目录报告缺失、合同摘要不符或存在违规路径')
  assert.deepEqual(report.commits, scope.commits, '工作区实体目录报告的来源与候选不符')
  assert.equal(report.directoryLayoutVersion, scope.directoryLayoutVersion, '实体目录报告使用了不同版本的目录合同')
  if (scope.paths.platform_plugins) {
    const plugins = report.pluginSources
    assert.ok(plugins?.platform === scope.commits.platform_plugins && plugins?.business === scope.commits.business_plugins
      && Array.isArray(plugins.packages) && ['platform', 'business'].every(domain => plugins.packages.some((entry: any) => entry.domain === domain)),
    '七仓实体目录报告缺少两插件仓的包及来源原件')
  }
  const measured = Date.parse(report.checkedAt)
  assert.ok(measured >= Date.parse(scope.createdAt) && measured <= scope.finishedAt, '工作区实体目录报告不在打包批次内')
  return report.pluginSources as Awaited<ReturnType<typeof verifyWorkspacePluginSources>>
}

async function verifyCandidateFrozenDirectories(root: string, paths: Pick<CandidatePaths, 'platform' | 'data'>,
  delegated: readonly { ownerId: string; path: string }[]) {
  const frozenCheck = join(root, paths.platform, 'packages/host/hep-mcp/contracts/lfx-frozen-assets.ts')
  const { verifyFrozenLfxDirectories } = await import(pathToFileURL(frozenCheck).href)
  const expected = requireFrozenLfxDirectoryList(verifyFrozenLfxDirectories(join(root, paths.data)))
  const actual = delegated.filter(row => row.ownerId === 'frozen-lfx-sources').map(row => row.path).sort()
  assert.deepEqual(actual, expected.map(path => paths.data + '/' + path), '候选冻结组合登记与实体目录不一致')
  return expected
}

async function workspaceDirectoryScan({ workspaceRoot, paths, commits, directoryLayoutVersion, contractSha256 }:
  Pick<SourceScope, 'workspaceRoot' | 'paths' | 'commits' | 'directoryLayoutVersion' | 'contractSha256'>) {
  const { valid, layout, issues, checks, plugin_sources: pluginSources } = await verifyWorkspaceLayout(workspaceRoot, true)
  let frozenLfxDirectories: string[] | undefined
  let frozenFailure: Error | undefined
  if (valid) {
    try { frozenLfxDirectories = await verifyCandidateFrozenDirectories(workspaceRoot, paths, layout.delegated) }
    catch (error) {
      frozenFailure = error instanceof Error ? error : new Error(String(error))
    }
  }
  const results = checks.map(check => check.id === 'frozen-lfx-sources' && valid
    ? { id: check.id, path: paths.data, status: frozenFailure ? 'failed' : 'passed', reason: frozenFailure?.message }
    : check)
  const scan = Buffer.from(JSON.stringify({ ...layout, ok: valid && !frozenFailure, schemaVersion: 1, frozenLfxDirectories,
    checks: results, workspaceIssues: frozenFailure ? [...issues, frozenFailure.message] : issues,
    checkedAt: new Date().toISOString(), contractSha256, commits, directoryLayoutVersion, ...(pluginSources && { pluginSources }) }, null, 2) + '\n')
  return { scan, frozenLfxDirectories, frozenFailure }
}

export async function captureCandidateDirectories(root: string, out: string,
  candidate: Pick<SourceScope, 'commits' | 'paths' | 'directoryLayoutVersion' | 'createdAt'>,
  { runner, checkerVersion }: { runner: string; checkerVersion: string }, worktrees: Map<Repository, string>) {
  const { paths } = candidate
  const workspaceRoot = realpathSync(root)
  const contractFile = join(workspaceRoot, paths.platform, 'packages/host/hep-context/resources/directory-layout.json')
  const contractSha256 = sha256(readFileSync(contractFile))
  const scope = () => ({ ...candidate, workspaceRoot, contractSha256, checkerVersion, finishedAt: Date.now() })
  const save = (label: string, bytes: Buffer) => {
    writeFileSync(join(out, 'evidence', `${label}.json`), bytes, { mode: 0o600, flag: 'wx' })
    return sha256(bytes)
  }
  const { scan, frozenLfxDirectories, frozenFailure } = await workspaceDirectoryScan(scope())
  const reports: Record<string, string> = { [workspaceDirectoryReport]: save(workspaceDirectoryReport, scan) }
  if (frozenFailure) throw frozenFailure
  verifyWorkspaceDirectoryReport(scan, scope())

  for (const rule of candidateDirectoryRulesFor(paths)) {
    const label = directoryRuleReport(rule)
    const repo = resolve(workspaceRoot, paths[rule.repository]!)
    assert.equal(realpathSync(repo), repo, `${label} 的仓库必须在候选实体路径上`)
    const result = spawnSync(process.execPath, [runner, '--root', repo, '--point', 'L', '--id', rule.id, '--strict', '--inventory', '--json'],
      { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024, timeout: 180_000 })
    if (result.stdout?.length) reports[label] = save(label, result.stdout)
    if (result.error || !result.stdout?.length) throw Error(`${label} 缺少检查原件`, { cause: result.error })
    const checked = verifySourceDirectoryReport(result.stdout, rule, scope(), true)
    assert.equal(result.status, checked.ok ? 0 : 1, `${label} 的退出码与原始结果不符`)
    recordCandidateWorktree(worktrees, rule.repository, checked.worktreeSha256, label)
    if (!checked.ok) console.error(`${label} 未通过，保留诊断候选和检查原件；正式签发须通过该检查`)
  }
  assert.equal(sha256(readFileSync(contractFile)), contractSha256, '采集期间工作区目录合同发生变化')
  return { schemaVersion: 1, workspaceRoot, contractSha256, frozenLfxDirectories, reports }
}
