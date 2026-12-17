import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repositoryPaths } from './hep-lab-space.mts'

const paths = { workspace: '.', ...repositoryPaths }
type Repository = keyof typeof paths
type DirectoryRule = { id: string; repository: Repository }
type SourceScope = {
  workspaceRoot: string
  commits: Readonly<Record<string, string>>
  contractSha256: string
  checkerVersion: string
  createdAt: string
  finishedAt: number
}

export const workspaceDirectoryReport = 'workspace-directory-layout'
export const candidateDirectoryRules: DirectoryRule[] = [
  ...(Object.keys(paths) as Repository[]).map(repository => ({ id: 'C-SSOT-06', repository })),
  { id: 'C-LFX-01', repository: 'data' },
]
export const directoryRuleReport = ({ id, repository }: DirectoryRule) => `${id}.${repository}`
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export function verifySourceDirectoryReport(bytes: Buffer, rule: DirectoryRule, scope: SourceScope, keepFailure = false) {
  const label = directoryRuleReport(rule)
  const report = JSON.parse(bytes.toString('utf8'))
  const checker = report?.checker
  assert.ok(checker?.version === scope.checkerVersion
    && [checker.nodeVersion, checker.platform, checker.arch].every(value => typeof value === 'string' && value), `${label} 的检查器版本或环境不符`)
  const repo = report.repositories?.[0], result = repo?.checks?.[0]
  assert.ok(report?.schema_version === 1 && typeof report.ok === 'boolean' && Array.isArray(report.repositories) && report.repositories.length === 1
    && repo?.root === resolve(scope.workspaceRoot, paths[rule.repository]) && report.ok === repo.ok && repo.point === 'L' && repo.grace === false,
  `${label} 须来自候选仓库的严格 L 点检查`)
  const source = repo.source
  assert.ok(source?.commit === scope.commits[rule.repository] && source.dirty === false && source.changedOnly === false
    && /^[0-9a-f]{64}$/.test(source.worktreeSha256), `${label} 的提交或干净工作树身份与候选不一致`)
  const started = Date.parse(repo.startedAt), finished = Date.parse(repo.finishedAt)
  assert.ok(started >= Date.parse(scope.createdAt) && finished >= started && finished <= scope.finishedAt, `${label} 未在打包批次内检查`)
  assert.ok(Array.isArray(repo.checks) && repo.checks.length === 1 && result.id === rule.id && result.mode === 'block' && Array.isArray(result.findings)
    && Array.isArray(result.accepted), `${label} 缺少该规则的原始结果`)
  assert.ok(report.ok ? result.status === 'pass' && result.findings.length === 0 && result.accepted.length === 0
    : keepFailure && rule.id === 'C-LFX-01' && result.status === 'fail' && result.findings.length > 0, `${label} 未通过`)
  return { checker, ok: report.ok as boolean, worktreeSha256: source.worktreeSha256 as string }
}

export function verifyWorkspaceDirectoryReport(bytes: Buffer, scope: SourceScope) {
  const report = JSON.parse(bytes.toString('utf8'))
  assert.ok(report.schemaVersion === 1 && report.layout === 'workspace' && report.root === scope.workspaceRoot && report.ok === true
    && report.contractSha256 === scope.contractSha256 && Array.isArray(report.issues) && report.issues.length === 0
    && Array.isArray(report.delegated), '候选五仓实体目录报告缺失、合同摘要不符或存在违规路径')
  assert.deepEqual(report.commits, scope.commits, '五仓实体目录报告的来源与候选不符')
  const measured = Date.parse(report.checkedAt)
  assert.ok(measured >= Date.parse(scope.createdAt) && measured <= scope.finishedAt, '五仓实体目录报告不在打包批次内')
}

export async function captureCandidateDirectories(root: string, out: string, commits: SourceScope['commits'], createdAt: string,
  { runner, checkerVersion }: { runner: string; checkerVersion: string }) {
  const workspaceRoot = realpathSync(root)
  const platform = join(workspaceRoot, paths.platform)
  const layoutFile = join(platform, 'packages/host/hep-context/contracts/directory-layout.ts')
  const contractFile = join(platform, 'packages/host/hep-context/resources/directory-layout.json')
  const contractSha256 = sha256(readFileSync(contractFile))
  const scope = () => ({ commits, workspaceRoot, contractSha256, checkerVersion, createdAt, finishedAt: Date.now() })
  const save = (label: string, bytes: Buffer) => {
    writeFileSync(join(out, 'evidence', `${label}.json`), bytes, { mode: 0o600, flag: 'wx' })
    return sha256(bytes)
  }
  const { inspectLayout } = await import(pathToFileURL(layoutFile).href)
  const scan = Buffer.from(JSON.stringify({ ...inspectLayout(workspaceRoot, 'workspace'), schemaVersion: 1,
    checkedAt: new Date().toISOString(), contractSha256, commits }, null, 2) + '\n')
  const reports: Record<string, string> = { [workspaceDirectoryReport]: save(workspaceDirectoryReport, scan) }
  verifyWorkspaceDirectoryReport(scan, scope())

  for (const rule of candidateDirectoryRules) {
    const label = directoryRuleReport(rule)
    const repo = resolve(workspaceRoot, paths[rule.repository])
    assert.equal(realpathSync(repo), repo, `${label} 的仓库必须在候选五仓实体路径上`)
    const result = spawnSync(process.execPath, [runner, '--root', repo, '--point', 'L', '--id', rule.id, '--strict', '--inventory', '--json'],
      { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024, timeout: 180_000 })
    if (result.stdout?.length) reports[label] = save(label, result.stdout)
    if (result.error || !result.stdout?.length) throw Error(`${label} 缺少检查原件`, { cause: result.error })
    const checked = verifySourceDirectoryReport(result.stdout, rule, scope(), true)
    assert.equal(result.status, checked.ok ? 0 : 1, `${label} 的退出码与原始结果不符`)
    if (!checked.ok) console.error(`${label} 未通过，保留诊断候选和检查原件；正式签发须通过该检查`)
  }
  assert.equal(sha256(readFileSync(contractFile)), contractSha256, '采集期间五仓目录合同发生变化')
  return { schemaVersion: 1, workspaceRoot, contractSha256, reports }
}
