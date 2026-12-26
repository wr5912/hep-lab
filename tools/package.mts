import assert from 'node:assert/strict'
import { autoClean, directory, persistentOutput, testScratch, writePersistentOutput } from './storage.mts'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { loadSources, repositoryLayoutFor, repositoryPathsFor, sourceUrls, verifyWorkspacePluginSources } from './hep-lab-space.mts'
import { listRepositories } from './hep-lab-repos.mts'
import { assetContractLock, readWorkspaceLock, workspaceLockIssues } from './workspace-lock.mts'
import { candidateDirectoryRulesFor, candidateRepositoryPaths, captureCandidateDirectories, directoryRuleReport, recordCandidateWorktree,
  type CandidatePaths } from './release-directory-evidence.mts'
import { bindPluginConsumers, copyPluginPublicationEvidence, verifyPluginPublications } from './plugin-publication.mts'
import { branch as pluginBranch, domains, json, type Domain, type ReleasePin } from './plugin-release-contract.mts'
import { importPluginOriginals, intakePluginTags, pluginOriginalsPath } from './plugin-intake.mts'
import type { TagPin } from './plugin-tag.mts'
import { runtimeBundlePath, workspaceRuntime } from './runtime.mts'
import { openConfigLock, tryConfigLock } from '../harness-engineering-platform/packages/host/hep-context/contracts/config-lock.ts'
import { journeyAgentId } from '../tests/journey-contract.mts'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
const git = (root: string, args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const sha256Pattern = /^[0-9a-f]{64}$/
const packageInputKeys = ['environment', 'arch', 'image', 'runtime', 'config', 'assetContract'] as const
export const candidateBuildChecks = ['C-CFG-02', 'C-CFG-03', 'C-CFG-04', 'C-CON-02', 'C-DEP-07', 'C-DOC-04', 'data-C-DEP-07'] as const
type CandidateBuildCheck = typeof candidateBuildChecks[number]
const resilienceCases = ['module-start', 'async-reject', 'mcp-upstream', 'optional-plugin', 'model-429', 'supervisor-restart', 'evidence-disk', 'postgres-offline']
export const releaseResilienceReport = 'evidence/platform-resilience.json'
type Resilience = { status: 'verified' | 'required' | 'risk-accepted'; commit: string; reason?: string; report?: string; sha256?: string }

function platformSource(root: string) {
  const path = join(root, 'harness-engineering-platform')
  return { commit: git(path, ['rev-parse', 'HEAD']), dirty: Boolean(git(path, ['--no-optional-locks', 'status', '--porcelain'])) }
}

export function resilienceReportIssue(report: any, commit: string, runtimeImage?: string) {
  if (report?.schemaVersion !== 1) return '报告版本无效'
  if (report.commit !== commit) return `报告提交与打包程序 ${commit} 不一致`
  if (runtimeImage && report.runtimeImage !== runtimeImage) return `韧性报告的 Runtime Image ID 与候选镜像 ${runtimeImage} 不一致`
  if (report.dirty !== false || report.complete !== true || !Array.isArray(report.results)) return '报告须来自干净工作树并完整通过'
  const passed = report.results.filter((row: any) => row?.status === 'passed' && Number.isSafeInteger(row.passed) && row.passed > 0)
  const ids = new Set(passed.map((row: any) => row.id))
  if (report.results.length !== resilienceCases.length || !resilienceCases.every(id => ids.has(id))) return '报告须包含八个完整通过的故障场景'
}

function resilienceEvidence(root: string, file: string | undefined, acceptRisk = false, runtimeImage?: string): { result: Resilience; bytes?: Buffer } {
  const { commit, dirty } = platformSource(root)
  let reason = dirty ? '程序仓包含未提交改动' : file ? undefined : '缺少当前程序的 resilience 报告'
  if (!reason && file) {
    try {
      const bytes = readFileSync(resolve(root, file))
      reason = resilienceReportIssue(JSON.parse(bytes.toString('utf8')), commit, runtimeImage)
      if (!reason) return { result: { status: 'verified', commit, report: releaseResilienceReport, sha256: createHash('sha256').update(bytes).digest('hex') }, bytes }
    } catch { reason = 'resilience 报告无法读取或不是有效 JSON' }
  }
  return { result: { status: acceptRisk ? 'risk-accepted' : 'required', commit, reason } }
}

function verifyPackageSource(root: string, result: Resilience) {
  if (result.status !== 'verified') return
  const current = platformSource(root)
  if (current.dirty || current.commit !== result.commit) throw Error('C-ISO-03 打包期间程序提交或工作树发生变化，已有报告失效')
}

export function repositorySnapshot(root: string, requireClean = false) {
  return Object.fromEntries(listRepositories(root, 'normal').map(repo => {
    if (repo.error || !repo.commit) throw Error(repo.error ?? `${repo.name} 缺少提交`)
    if (requireClean && repo.dirty) throw Error(`正式候选要求仓库工作树干净：${repo.name} 有未提交改动`)
    return [repo.key, { path: relative(root, repo.path) || '.', url: repo.url, ref: repo.branch, commit: repo.commit }]
  }))
}

async function readPackagePlan(root: string, environment: string, strictImage = false, bundle?: string, lockedImage?: any) {
  const program = join(root, 'harness-engineering-platform')
  const current = join(program, 'packages/tooling/hep-deploy/release-config.mts')
  const entry = existsSync(current) ? current : join(program, 'platform/deploy/release-config.mts')
  const { releasePlan } = await import(pathToFileURL(entry).href)
  return releasePlan(program, join(root, repositoryPathsFor(root).data), environment, { strictImage, runtimeBundle: bundle, lockedImage })
}

function packageInputDrift(lock: any, plan: any, keys: readonly string[] = packageInputKeys) {
  return keys.filter(key => !isDeepStrictEqual(lock?.[key], plan[key]))
}

export async function inspectPackageInputs(root: string, environment: string) {
  const lock = readWorkspaceLock(root), repositories = repositorySnapshot(root)
  const bundle = lock?.schemaVersion === 2 && lock.environment === environment ? runtimeBundlePath(root, lock.image) : undefined
  const plan = { ...await readPackagePlan(root, environment, false, bundle, bundle && lock.image),
    assetContract: assetContractLock(root, repositories, true) }
  const keys = lock?.schemaVersion === 1 ? [...packageInputKeys, 'agentImage'] : packageInputKeys
  const inputs = Object.fromEntries(keys.map(key => [key, plan[key]]))
  return { inputs, expected: Object.fromEntries(keys.map(key => [key, lock?.[key]])), drift: packageInputDrift(lock, plan, keys), warnings: plan.warnings ?? [] }
}

export function frozenSourceDigest(repositories: unknown, configSnapshotSha256: string) {
  return digest(JSON.stringify({ repositories, configSnapshotSha256 }))
}

/** 已完成的平台构建可单独生成候选。原合包及独立包结果继续留在原批次。 */
export async function reusePlatformBundle(directory: string, out: string, expected: {
  sourceSha256: string; configSnapshotSha256: string; resilience: Resilience
}) {
  const regular = (path: string) => {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path) {
      throw Error('复用平台包需要批次内的普通文件')
    }
    return path
  }
  const originalBytes = readFileSync(regular(join(directory, 'release.manifest.yaml')))
  const original = JSON.parse(originalBytes.toString('utf8'))
  const snapshotSha256 = digest(readFileSync(regular(join(directory, 'config.snapshot.json'))))
  const platformCompleted = original.status === 'completed'
    || (original.kind === 'all' && original.status === 'failed' && /^平台打包失败：agent-pack（/u.test(original.error ?? ''))
  if (!platformCompleted || original.schemaVersion !== 1 || original.id !== basename(directory)
    || original.sourceMode !== 'committed' || original.sourceSha256 !== expected.sourceSha256
    || snapshotSha256 !== original.configSnapshotSha256 || snapshotSha256 !== expected.configSnapshotSha256
    || frozenSourceDigest(original.repositories, snapshotSha256) !== expected.sourceSha256
    || !isDeepStrictEqual(original.resilience, expected.resilience)) {
    throw Error('原批次的平台构建与本次冻结来源、配置或故障验收不一致')
  }
  const archives = (Array.isArray(original.artifacts) ? original.artifacts : [])
    .filter(artifact => typeof artifact?.path === 'string' && /^platform-bundle\/[^/\\]+\.zip$/u.test(artifact.path))
  if (archives.length !== 1) throw Error('原批次须有唯一的已完成平台 ZIP')
  const artifact = archives[0]
  const input = regular(join(directory, artifact.path))
  const checksum = regular(input + '.sha256')
  const installer = regular(join(dirname(input), 'install.sh'))
  if (!sha256Pattern.test(artifact.sha256) || statSync(input).size !== artifact.size
    || readFileSync(checksum, 'utf8').trim().split(/\s+/u)[0] !== artifact.sha256) {
    throw Error('原批次的平台 ZIP 大小或随包摘要不一致')
  }
  const output = join(out, artifact.path)
  mkdirSync(dirname(output), { mode: 0o700 })
  for (const file of [input, checksum, installer]) {
    copyFileSync(file, join(dirname(output), basename(file)), constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(output, { highWaterMark: 1_048_576 })) hash.update(chunk)
  if (hash.digest('hex') !== artifact.sha256) throw Error('复用的平台 ZIP 实际摘要不一致')
  return { artifact: { path: artifact.path, size: artifact.size, sha256: artifact.sha256 },
    origin: { id: original.id, manifestSha256: digest(originalBytes), archiveSha256: artifact.sha256 } }
}

function candidateLock(root: string, repositories: ReturnType<typeof repositorySnapshot>) {
  const lock = readWorkspaceLock(root)
  if (lock?.schemaVersion !== 2 || !lock.pluginSources?.tags || Object.hasOwn(lock, 'agentImage')) {
    throw Error('正式候选需要使用签名插件 tag 和唯一 Runtime 原件的新版工作区锁')
  }
  if (readFileSync(join(root, '.hep/workspace.lock.yaml'), 'utf8').trim() !== git(root, ['show', `${repositories.workspace.commit}:.hep/workspace.lock.yaml`])) {
    throw Error('正式候选的工作区锁与控制仓提交不同')
  }
  const declared = loadSources(root).repositories
  const actual = Object.fromEntries(Object.entries(repositories).map(([key, source]) =>
    [key, { ...source, urls: key === 'workspace' ? [source.url] : sourceUrls(declared[key]) }]))
  const issues = workspaceLockIssues(root, 3, actual, lock)
  if (issues.length) throw Error(issues.join('\n'))
  return lock
}

function releaseSourceLayout(root: string) {
  const layout = repositoryLayoutFor(root)
  if (layout.installed || layout.version !== 3 || !layout.paths.platform_plugins || !layout.paths.business_plugins) {
    throw Error('七仓来源锁和正式候选须在包含两个插件源仓的研发工作区生成')
  }
  return layout
}

async function freezeCandidateSources(root: string, publicationInput?: string) {
  const declared = releaseSourceLayout(root)
  const repositories = repositorySnapshot(root, true)
  const directoryLayoutVersion = declared.version
  const paths = candidateRepositoryPaths(repositories, directoryLayoutVersion, Boolean(declared.paths.platform_plugins))
  const lock = candidateLock(root, repositories)
  const originals = publicationInput ?? pluginOriginalsPath(root, lock.pluginSources.tags)
  if (!existsSync(resolve(root, originals))) throw Error('缺少七仓插件原件；请恢复原件或提供 --plugin-publications')
  const publication = await freezePluginPublication(root, originals, lock.pluginSources)
  return { repositories, lock, paths, directoryLayoutVersion, publication }
}

async function freezePluginPublication(root: string, input: string,
  lock: Parameters<typeof verifyPluginPublications>[2] & Parameters<typeof bindPluginConsumers>[1]) {
  const sources = await verifyWorkspacePluginSources(root)
  assert.ok(sources, '七仓正式候选缺少插件仓冻结来源')
  const directory = resolve(root, input)
  const verified = await verifyPluginPublications(root, directory, lock, sources.packages)
  const binding = bindPluginConsumers(verified, lock, sources.packages)
  return { directory, sources, verified, binding }
}

async function candidatePlan(root: string, environment: string, repositories: ReturnType<typeof repositorySnapshot>, lock: any, combined: boolean) {
  const assetContract = assetContractLock(root, repositories)
  const currentContract = assetContractLock(root, repositories, true)
  if (!assetContract || !isDeepStrictEqual(assetContract, currentContract)) throw Error('正式候选的业务资产合同必须与业务仓提交一致')
  if (lock.environment !== environment) throw Error(`尚未冻结环境 ${environment} 的标准 Runtime 归档`)
  const runtimeBundle = runtimeBundlePath(root, lock.image)
  const plan = { ...await readPackagePlan(root, environment, true, runtimeBundle, lock.image), runtimeBundle, schemaVersion: 2, assetContract }
  const drift = packageInputDrift(lock, plan)
  if (drift.length) throw Error(`正式候选的打包输入与工作区锁不同：${drift.join('、')}`)
  assertCandidateIdentity(plan, combined)
  return plan
}

export function assertCandidateIdentity(plan: any, combined = false) {
  if (!/^sha256:[0-9a-f]{64}$/.test(plan.image?.id ?? '') || !/^sha256:[0-9a-f]{64}$/.test(plan.image?.fingerprint ?? '')
      || !['amd64', 'arm64'].includes(plan.arch) || plan.image.arch !== plan.arch
      || !sha256Pattern.test(plan.runtime?.sha256 ?? '') || !sha256Pattern.test(plan.config?.sha256 ?? '')
      || !Array.isArray(plan.config?.references) || plan.config.references.some((item: any) => !sha256Pattern.test(item.sha256 ?? ''))) {
    throw Error('正式候选必须具备可核对的 Runtime 镜像、运行来源与部署配置引用摘要')
  }
  const asset = plan.assetContract
  if (!asset?.range || !asset.schemaId || !asset.path || !sha256Pattern.test(asset.sha256 ?? '')) {
    throw Error('正式候选必须具备业务资产合同摘要')
  }
  if (plan.schemaVersion === 2 || plan.runtimeBundle) {
    if (Object.hasOwn(plan, 'agentImage') || plan.image.role
      || !sha256Pattern.test(plan.image.archiveSha256) || !sha256Pattern.test(plan.image.buildEvidenceSha256)) {
      throw Error('新版正式候选须使用唯一的标准 Runtime 原件和构建证据')
    }
  } else if (combined) assertSharedRuntime(plan)
  else if (plan.image.role) throw Error('正式候选须使用共享标准 Runtime')
}

function assertSharedRuntime(plan: any) {
  if (plan.image?.role || plan.agentImage?.role || plan.agentImage?.arch !== plan.arch
    || !/^sha256:[a-f0-9]{64}$/.test(plan.image?.id ?? '') || plan.agentImage?.id !== plan.image.id
    || !/^sha256:[a-f0-9]{64}$/.test(plan.image?.fingerprint ?? '') || plan.agentImage?.fingerprint !== plan.image.fingerprint) {
    throw Error('平台与独立交付须共用同一架构、Image ID 和构建指纹的标准 Runtime')
  }
}

type BuildScope = {
  workspaceRoot: string; commits: Record<string, string>; paths: CandidatePaths; checkerVersion: string
  createdAt: string; finishedAt: number
}

function buildTarget(root: string, paths: CandidatePaths, label: CandidateBuildCheck) {
  const repository = label === 'data-C-DEP-07' ? 'data' : 'platform'
  return { path: resolve(root, paths[repository]), id: label.replace(/^data-/, ''), repository } as const
}

export function verifyBuildCheck(bytes: Buffer, label: CandidateBuildCheck, scope: BuildScope) {
  const { checkerVersion, createdAt, finishedAt } = scope
  const { id, path, repository: key } = buildTarget(scope.workspaceRoot, scope.paths, label)
  const report = JSON.parse(bytes.toString('utf8'))
  const checker = report?.checker
  assert.equal(checker?.version, checkerVersion, `候选构建前检查 ${id} 的检查器版本与候选不一致`)
  assert.ok(report?.schema_version === 1
    && [checker.nodeVersion, checker.platform, checker.arch].every(value => typeof value === 'string' && value), `候选构建前检查 ${id} 的检查器版本或环境缺失`)
  assert.ok(report.ok === true && Array.isArray(report.repositories) && report.repositories.length === 1
    && !report.skipped?.length && !report.deferred?.length, `候选构建前检查 ${label} 未通过`)
  const repository = report.repositories[0]
  assert.equal(repository?.root, path, `构建前检查 ${label} 仓根不符`)
  assert.equal(repository?.source?.commit, scope.commits[key], `候选构建前检查 ${id} 的${key === 'data' ? '数据' : '程序'}提交与候选不一致`)
  assert.ok(repository?.source?.dirty === false && repository.source.changedOnly === false && repository.point === 'B'
    && !repository.skipped?.length && !repository.deferred?.length && repository.grace === false, `候选构建前检查 ${label} 须在干净${key === 'data' ? '数据' : '程序'}仓执行 B 点全量检查`)
  const worktreeSha256: unknown = repository.source.worktreeSha256
  assert.ok((!scope.paths.platform_plugins && worktreeSha256 === undefined)
    || (typeof worktreeSha256 === 'string' && sha256Pattern.test(worktreeSha256)), `构建前检查 ${label} 缺少有效的工作树摘要`)
  const check = repository.checks?.[0]
  assert.ok(repository.ok === true && Array.isArray(repository.checks) && repository.checks.length === 1 && check?.id === id
    && check.mode === 'block' && check.status === 'pass' && Array.isArray(check.findings) && !check.findings.length
    && !check.deferred && !check.skipped && Array.isArray(check.accepted) && !check.accepted.length,
    `候选构建前检查 ${label} 缺少通过原件`)
  const start = Date.parse(repository.startedAt), finish = Date.parse(repository.finishedAt)
  assert.ok(start >= Date.parse(createdAt) && finish >= start && finish <= finishedAt, `候选构建前检查 ${label} 的执行时间不在候选批次内`)
  return { checker, repository: key, worktreeSha256 }
}

export function candidateChecker(program: string, platformCommit: string) {
  const entries = ['scripts/check/runner.mts', 'platform/check/runner.mts']
  const committed = new Set(git(program, ['ls-tree', '-r', '--name-only', platformCommit, '--', ...entries]).split('\n'))
  const entry = entries.find(path => committed.has(path))
  if (!entry || !existsSync(join(program, entry))) throw Error('正式候选缺少该提交的程序仓检查入口')
  const manifest = dirname(entry) + '/package.json'
  const { version: checkerVersion } = JSON.parse(git(program, ['show', `${platformCommit}:${manifest}`]))
  assert.ok(typeof checkerVersion === 'string' && checkerVersion, '正式候选缺少已提交的检查器版本')
  return { runner: join(program, entry), checkerVersion }
}

function checkCandidateBuild(root: string, out: string, candidate: Pick<BuildScope, 'commits' | 'paths' | 'createdAt'>,
  { runner, checkerVersion }: ReturnType<typeof candidateChecker>) {
  const workspaceRoot = realpathSync(root)
  const exitCodes: Record<string, number> = {}
  const worktrees = new Map<keyof CandidatePaths, string>()
  const reports = Object.fromEntries(candidateBuildChecks.map(label => {
    const { path, id } = buildTarget(workspaceRoot, candidate.paths, label)
    assert.equal(realpathSync(path), path, `构建检查 ${label} 需要实体仓库`)
    const report = join(out, 'evidence', `${label}.json`)
    const result = spawnSync(process.execPath, [runner, '--root', path, '--point', 'B', '--id', id, '--strict', '--json'], { stdio: ['ignore', 'pipe', 'inherit'] })
    if (result.stdout?.length) writeFileSync(report, result.stdout, { mode: 0o600, flag: 'wx' })
    if (result.status !== 0 || result.error || !result.stdout?.length) throw new Error(`正式候选构建前检查 ${id} 未通过，检查原件 ${report}`, { cause: result.error })
    exitCodes[label] = result.status
    const checked = verifyBuildCheck(result.stdout, label, { ...candidate, workspaceRoot, checkerVersion, finishedAt: Date.now() })
    if (checked.worktreeSha256) recordCandidateWorktree(worktrees, checked.repository, checked.worktreeSha256, label)
    return [label, digest(result.stdout)]
  }))
  return { evidence: { checkerVersion, workspaceRoot, reports, exitCodes }, worktrees }
}

async function platformPlan(root: string, environment: string, kind?: string) {
  const program = join(root, 'harness-engineering-platform'), data = join(root, repositoryPathsFor(root).data)
  console.error('hep-lab: 正在解析打包计划并准备构建环境')
  return JSON.parse(await runPackageCommand(root, ['release-plan', '--program-root', program, '--data-root', data, '--environment', environment,
    ...(kind === 'agent' ? ['--kind', 'agent'] : [])], { capture: true }))
}

export function assertLocked(root: string, lock: any, plan: any) {
  const warnings: string[] = []
  if (![1, 2].includes(lock?.schemaVersion)) warnings.push('工作区锁缺失或版本未知；继续使用当前工作区并记录 warning')
  for (const repo of listRepositories(root, 'normal')) {
    if (repo.error) throw Error(`无法读取仓库 ${repo.name}（${repo.path}）：${repo.error}`)
    if (repo.dirty) warnings.push(`${repo.name} 尚有未提交改动（${repo.path}）；继续打包并记录 dirty`)
    const pinned = lock?.repositories?.[repo.key]?.commit
    if (repo.key === 'workspace' && pinned) {
      // 入库锁记录控制仓基线；发布快照另记实际 HEAD，避免自引用提交哈希。
      try { git(root, ['merge-base', '--is-ancestor', pinned, 'HEAD']) }
      catch { warnings.push(`workspace 当前提交不包含锁定基线 ${pinned}；继续使用当前 HEAD`) }
    } else if (pinned !== repo.commit) warnings.push(`${repo.name} 与工作区锁不符：期望提交 ${pinned ?? '缺失'}，实际 ${repo.commit}；继续使用当前工作树`)
  }
  for (const key of packageInputDrift(lock, plan, packageInputKeys.slice(0, -1))) {
    warnings.push(`${key} 与工作区锁不符：期望 ${JSON.stringify(lock?.[key]) ?? '缺失'}，实际 ${JSON.stringify(plan[key]) ?? '缺失'}；继续使用当前计划`)
  }
  for (const warning of warnings) console.error(`hep-lab warning: ${warning}`)
  return warnings
}

function registeredImageArgs(plan: any) {
  const { image, agent } = plan
  if (!/^sha256:[0-9a-f]{64}$/.test(image?.id ?? '') || !sha256Pattern.test(image?.archiveSha256 ?? '')
    || image.arch !== plan.arch || !isAbsolute(agent?.imageArchive ?? '')) throw Error('独立包缺少默认 Runtime 原包、完整 Image ID 或归档摘要')
  return ['--expected-image-id', image.id, '--expected-archive-sha256', image.archiveSha256]
}

function assertRegisteredImage(expected: any, observed: any) {
  for (const key of ['id', 'arch', 'fingerprint', 'archiveSha256']) {
    if (!expected?.[key] || expected[key] !== observed?.[key]) throw Error('独立包默认 Runtime 原包已变更')
  }
}

function lockedArchiveArgs(plan: any) {
  return plan.runtimeBundle ? ['--expected-image-id', plan.image.id, '--expected-archive-sha256', plan.image.archiveSha256] : []
}

function prepareArguments(plan: any, program: string, data: string, kind: string, agent?: string) {
  const archive = plan.runtimeBundle ? ['--runtime-bundle', plan.runtimeBundle, ...lockedArchiveArgs(plan)]
    : kind === 'agent' ? registeredImageArgs(plan) : []
  return ['release-prepare', '--program-root', program, '--data-root', data, '--environment', plan.environment,
    '--kind', kind, ...(agent ? ['--agent-id', agent] : []), ...archive]
}

function platformPackageArguments(plan: any, common: string[], out: string, frozen: boolean) {
  const image = frozen || plan.runtimeBundle ? ['--image-id', plan.image.id, '--image-fingerprint', plan.image.fingerprint,
    ...lockedArchiveArgs(plan).slice(2)] : []
  return ['pack', ...common, '--assets-dir', plan.platform.assetsDir, '--image-archive', plan.platform.imageArchive, ...image,
    ...(!frozen ? ['--include-working-tree'] : []), '--out', join(out, 'platform-bundle')]
}

function agentPackageArguments(plan: any, common: string[], out: string, kind: string, agent: string | undefined, businessCommit?: string) {
  if (!agent) throw Error('独立包需要 --agent <智能体ID>')
  const source = `business:${agent}${businessCommit ? `@${businessCommit}` : ''}`
  const archive = kind === 'all' ? ['--current-runtime', '--resources-dir', plan.agent.resourcesDir,
    '--image-archive', plan.platform.imageArchive, ...lockedArchiveArgs(plan)]
    : [...registeredImageArgs(plan), '--image-archive', plan.agent.imageArchive]
  return ['agent-pack', ...common, '--agent-id', agent, '--source', source, '--mode', plan.agent.mode,
    ...(plan.agent.platformUrl ? ['--target-platform-url', plan.agent.platformUrl] : []),
    ...archive, '--out', join(out, 'agent-bundles'), '--evidence-dir', join(out, 'evidence')]
}

function commands(root: string, plan: any, out: string, kind: string, agent?: string, frozen?: ReturnType<typeof repositorySnapshot>) {
  const program = join(root, 'harness-engineering-platform'), data = join(root, repositoryPathsFor(root).data)
  const common = ['--program-root', program, '--data-root', data, '--arch', plan.arch]
  const steps = [{ name: 'prepare', args: prepareArguments(plan, program, data, kind, agent) }]
  if (kind !== 'agent') steps.push({ name: 'platform', args: platformPackageArguments(plan, common, out, Boolean(frozen)) })
  if (kind !== 'platform') steps.push({ name: 'agent', args: agentPackageArguments(plan, common, out, kind, agent, frozen?.business_agents.commit) })
  return steps
}

export const publicOutput = (value: string) => value
  .replace(/((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:Basic|Bearer)\s+)[^\s"'\\,&}]+/gi, '$1[REDACTED]')
  .replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[REDACTED]@')
  .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, '[REDACTED]')
  .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
  .replace(/Bearer\s+[^\s"'&\\]+/gi, 'Bearer [REDACTED]')
  .replace(/((?:api[_-]?key|password|passwd|secret|authorization|cookie|(?:access[_-]?|refresh[_-]?)?token)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,"'&}]+)/gi, '$1"[REDACTED]"')

/** stdout 可保留机器可读结果；所有过程输出同时进入终端与私有日志。 */
export async function runPackageCommand(root: string, args: string[], options: { log?: string; capture?: boolean; heartbeatMs?: number } = {}) {
  const fd = options.log ? openSync(options.log, 'wx', 0o600) : undefined
  try {
    return await new Promise<string>((done, fail) => {
      const child = spawn(join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/dsh-deploy'), args, { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
      const started = Date.now()
      const captured = new StringDecoder('utf8')
      let lastOutput = started, stdout = '', failure: Error | undefined, interrupted: NodeJS.Signals | undefined
      let force: ReturnType<typeof setTimeout> | undefined
      const publish = (value: string) => {
        const text = publicOutput(value)
        process.stderr.write(text)
        if (fd !== undefined) writeSync(fd, text)
        lastOutput = Date.now()
      }
      const stream = () => {
        const decoder = new StringDecoder('utf8')
        let pending = ''
        const append = (value: string) => {
          pending += value
          const lines = pending.split(/([\r\n]+)/)
          pending = lines.pop() || ''
          for (let i = 0; i < lines.length; i += 2) publish(lines[i] + lines[i + 1])
        }
        return { write: (chunk: Buffer) => append(decoder.write(chunk)), end: () => { append(decoder.end()); if (pending) publish(pending + '\n') } }
      }
      const output = stream(), errors = stream()
      const terminate = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
          else child.kill(signal)
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
      const stop = () => { terminate('SIGTERM'); force ??= setTimeout(() => terminate('SIGKILL'), 2000) }
      const interrupt = () => { interrupted = 'SIGINT'; stop() }
      const end = () => { interrupted = 'SIGTERM'; stop() }
      process.once('SIGINT', interrupt); process.once('SIGTERM', end)
      child.stdout.on('data', (chunk: Buffer) => {
        if (!options.capture) output.write(chunk)
        else {
          stdout += captured.write(chunk)
          if (Buffer.byteLength(stdout) > 4 * 1024 * 1024 && !failure) { failure = new Error('打包计划输出超过 4 MiB'); stop() }
        }
      })
      child.stderr.on('data', (chunk: Buffer) => errors.write(chunk))
      const heartbeatMs = options.heartbeatMs ?? 15_000
      const timer = setInterval(() => {
        if (Date.now() - lastOutput >= heartbeatMs) publish(`hep-lab: ${args[0]} 仍在执行，已用时 ${Math.floor((Date.now() - started) / 1000)} 秒；等待子命令输出${options.log ? `，日志 ${relative(root, options.log)}` : ''}\n`)
      }, heartbeatMs)
      child.once('error', error => { failure = error })
      child.once('close', (code, signal) => {
        clearInterval(timer)
        // 父命令可能先退出并关闭 pipe；忽略 TERM 的孙进程仍属于本次进程组。
        if (force && child.pid && process.platform !== 'win32') {
          try { process.kill(-child.pid, 0) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') clearTimeout(force) }
        } else clearTimeout(force)
        process.off('SIGINT', interrupt); process.off('SIGTERM', end)
        output.end(); errors.end()
        stdout += captured.end()
        if (interrupted) fail(new Error(`打包已中断（${interrupted}）`, { cause: { code: 'ABORT_ERR', signal: interrupted } }))
        else if (failure) fail(failure)
        else if (code === 0) done(stdout)
        else fail(Error(`平台打包失败：${args[0]}（${code ?? signal}）${options.log ? `，详见 ${options.log}` : '，请查看上方原始输出'}`))
      })
    })
  } finally { if (fd !== undefined) closeSync(fd) }
}

function validatePlatformReuse(path: string | undefined, candidate: boolean, kind: string) {
  if (path !== undefined && (!path || !candidate || kind !== 'platform')) {
    throw Error('--reuse-platform 仅用于 package --release-candidate --kind platform')
  }
}

function packageKind(command: string, values: {
  kind?: string; agent?: string; 'reuse-platform'?: string; 'release-candidate'?: boolean
  'journey-standalone'?: boolean; 'resilience-report'?: string; 'accept-risk'?: boolean; 'plugin-publications'?: string
}) {
  const kind = values.kind ?? (values.agent ? 'agent' : 'platform')
  const releaseCandidate = command === 'package' && values['release-candidate'] === true
  validatePlatformReuse(values['reuse-platform'], releaseCandidate, kind)
  if (values['journey-standalone'] && (!releaseCandidate || kind !== 'all' || values.agent !== journeyAgentId)) {
    throw Error('--journey-standalone 需要 package --release-candidate --kind all --agent security-operations-expert')
  }
  if (values['plugin-publications'] !== undefined && (!releaseCandidate || !values['plugin-publications'])) throw Error('--plugin-publications 仅用于七仓正式候选')
  if (command !== 'package' && (values['resilience-report'] !== undefined || values['accept-risk'] || values['release-candidate'])) throw Error('resilience 报告、风险参数与 --release-candidate 仅用于 package')
  return kind
}

function saveLock(root: string, lock: object, dryRun?: boolean, expected?: unknown) {
  if (dryRun) {
    console.log(JSON.stringify(lock, null, 2))
    return
  }
  const descriptor = openConfigLock(join(directory(root, '.hep/state/config-locks', true), 'workspace.lock'))
  try {
    assert.ok(tryConfigLock(descriptor), '另一项操作正在更新工作区锁，请重试')
    if (expected !== undefined) assert.deepEqual(readWorkspaceLock(root), expected, '工作区锁已更新，请用最新状态重试')
    writePersistentOutput(root, join(root, '.hep/workspace.lock.yaml'), json(lock))
    console.log('.hep/workspace.lock.yaml')
  } finally { closeSync(descriptor) }
}

type PluginSourcePolicy = { platform?: { scope?: string }; business?: { scope?: string }; publicPlatformPackages?: string[];
  consumers?: Record<string, string[]>; releases?: Record<Domain, ReleasePin>; tags?: Record<Domain, TagPin>; published?: unknown }

function workspaceSourceFields(root: string, pluginPolicy?: PluginSourcePolicy) {
  const { paths, version: directoryLayoutVersion } = releaseSourceLayout(root)
  const repositories = repositorySnapshot(root)
  const fields = { repositories, directoryLayoutVersion, assetContract: assetContractLock(root, repositories), controlCommit: 'base; release snapshot records exact HEAD' }
  if (!paths.platform_plugins) return fields

  const platformScope = pluginPolicy?.platform?.scope, businessScope = pluginPolicy?.business?.scope
  if (typeof platformScope !== 'string' || !platformScope || typeof businessScope !== 'string' || !businessScope
    || platformScope === businessScope || !Array.isArray(pluginPolicy?.publicPlatformPackages)) {
    throw Error('七仓锁需要登记两个独立的插件包命名空间与公共平台包范围')
  }
  for (const domain of domains) {
    const source = pluginPolicy.tags?.[domain]
    if (source) {
      const key = `${domain}_plugins`
      repositories[key] = { ...repositories[key], commit: source.commit, ref: pluginBranch }
    }
  }
  const pin = (key: string, scope: string) => {
    const { path, url: origin, commit } = repositories[key]
    return { path, origin, commit, scope }
  }
  const pluginSources = { ...pluginPolicy,
    platform: pin('platform_plugins', platformScope), business: pin('business_plugins', businessScope) }
  for (const domain of domains) {
    if (pluginPolicy.releases && pluginPolicy.releases[domain]?.commit !== pluginSources[domain].commit) {
      throw Error(`插件仓 ${domain} 的提交已变化，历史锁只读，请通过签名 tag 登记插件版本`)
    }
  }
  return { ...fields, pluginSources }
}

function lockFromSources(root: string, previous = readWorkspaceLock(root)) {
  if (![1, 2].includes(previous?.schemaVersion)) throw Error('更新来源前须具备有效的 .hep/workspace.lock.yaml')
  const { pluginSources, ...existing } = previous
  return { ...existing, ...workspaceSourceFields(root, pluginSources) }
}

async function lockRuntime(root: string, environment: string, bundle: string, dryRun?: boolean) {
  const previous = readWorkspaceLock(root)
  assert.ok(previous, '登记 Runtime 前须具备七仓来源锁')
  if (previous.schemaVersion === 1 && previous.image?.id && previous.agentImage?.id) {
    assert.equal(previous.image.id, previous.agentImage.id, '历史锁中平台和独立 Runtime 矛盾，请核对原始证据')
  }
  const api = await workspaceRuntime(root, environment)
  const { program, data, arch } = api
  const source = resolve(root, bundle)
  const { image } = dryRun ? api.verifyRuntimeBundle(program, arch, source)
    : api.probeRuntimeBundle(program, data, arch, source)
  const stored = runtimeBundlePath(root, image)
  if (!dryRun) api.copyRuntimeBundle(program, arch, source, stored, image)
  const plan = await readPackagePlan(root, environment, false, dryRun ? source : stored, image)
  const { platform: _platform, agent: _agent, ...lockedPlan } = plan
  const fields = workspaceSourceFields(root, previous.pluginSources)
  saveLock(root, { schemaVersion: 2, ...lockedPlan, ...fields }, dryRun, previous)
}

function validateSourceLockCommand(command: string, count: number, values: {
  environment?: string; kind?: string; agent?: string; output?: string
}) {
  if (count !== 1 || command !== 'lock' || values.environment || values.kind || values.agent || values.output) {
    throw Error('使用 lock --sources-only [--dry-run]')
  }
}

function validateReleasePackage(candidate: boolean | undefined, acceptRisk: boolean | undefined, kind: string) {
  if (!candidate) return
  if (acceptRisk) throw Error('正式候选要求通过 resilience 验收')
  if (!['platform', 'all'].includes(kind)) throw Error('正式候选须包含平台包，使用 --kind platform 或 --kind all')
}

function parsePackageArguments(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, options: {
    root: { type: 'string' }, environment: { type: 'string' }, agent: { type: 'string' }, kind: { type: 'string' }, output: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    'sources-only': { type: 'boolean' }, 'platform-tag': { type: 'string' }, 'business-tag': { type: 'string' },
    'runtime-bundle': { type: 'string' }, 'plugin-originals': { type: 'string' }, 'resilience-report': { type: 'string' }, 'accept-risk': { type: 'boolean' }, 'release-candidate': { type: 'boolean' },
    'reuse-platform': { type: 'string' }, 'journey-standalone': { type: 'boolean' }, 'plugin-publications': { type: 'string' },
  } })
}

type PackageArguments = ReturnType<typeof parsePackageArguments>['values']

async function lockEnvironment(root: string, environment: string, dryRun?: boolean) {
  const previous = readWorkspaceLock(root)
  assert.ok(previous?.environment === environment, '切换部署环境须显式登记 Runtime 原件')
  const updated = lockFromSources(root, previous)
  const bundle = previous.schemaVersion === 2 ? runtimeBundlePath(root, previous.image) : undefined
  const { platform: _platform, agent: _agent, image: _image, agentImage: _agentImage, warnings: _warnings, ...inputs } =
    await readPackagePlan(root, environment, false, bundle, bundle && previous.image)
  saveLock(root, { ...updated, ...inputs }, dryRun, previous)
}

async function developmentPlan(root: string, kind: string, environment: string) {
  const current = readWorkspaceLock(root)
  if (kind === 'agent' || current?.schemaVersion !== 2 || current.environment !== environment) return platformPlan(root, environment, kind)
  const runtimeBundle = runtimeBundlePath(root, current.image)
  return { ...await readPackagePlan(root, environment, false, runtimeBundle, current.image), runtimeBundle, schemaVersion: 2 }
}

async function packageWorkspace(root: string, kind: string, environment: string, values: PackageArguments) {
  validateReleasePackage(values['release-candidate'], values['accept-risk'], kind)
  const frozen = values['release-candidate'] ? await freezeCandidateSources(root, values['plugin-publications']) : undefined
  const evidence = resilienceEvidence(root, values['resilience-report'], values['accept-risk'], frozen?.lock.image.id)
  if (evidence.result.status === 'required' && !values['dry-run']) {
    throw Error(`C-ISO-03 ${evidence.result.reason}；请提供 --resilience-report <文件>${frozen ? '' : '，或显式 --accept-risk'}`)
  }
  const plan = frozen ? await candidatePlan(root, environment, frozen.repositories, frozen.lock, kind === 'all')
    : await developmentPlan(root, kind, environment)
  if (values['journey-standalone'] && plan.agent?.mode !== 'offline') throw Error('旅程独立包需要 deployment.yaml 中的离线目标环境')
  await packageWithPlan(root, { ...values, environment }, plan, evidence, frozen)
}

function checkLockArgs(positionals: string[], values: PackageArguments, allowed: string[]) {
  assert.ok(positionals.length === 1 && positionals[0] === 'lock' && Object.keys(values).every(key => allowed.includes(key)),
    '请用 hep-lab lock --help 核对锁更新参数')
}

async function lockRuntimeCommand(root: string, positionals: string[], values: PackageArguments) {
  checkLockArgs(positionals, values, ['root', 'dry-run', 'environment', 'runtime-bundle'])
  assert.ok(values.environment && values['runtime-bundle'], '使用 lock --runtime-bundle <原件目录> --environment <环境>')
  await lockRuntime(root, values.environment, values['runtime-bundle'], values['dry-run'])
}

async function lockPluginTagsCommand(root: string, positionals: string[], values: PackageArguments) {
  checkLockArgs(positionals, values, ['root', 'dry-run', 'output', 'platform-tag', 'business-tag'])
  const previous = readWorkspaceLock(root)
  assert.ok(previous?.pluginSources, '登记签名插件前须具备七仓来源及消费声明')
  const { releases: _releases, tags: _tags, published: _published, ...policy } = previous.pluginSources
  const fields = workspaceSourceFields(root, policy)
  const chosen = await intakePluginTags(root, fields as Parameters<typeof intakePluginTags>[1], previous,
    { platform: values['platform-tag'], business: values['business-tag'] }, { output: values.output, dryRun: values['dry-run'] })
  saveLock(root, { ...previous, ...chosen }, values['dry-run'], previous)
}

export async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parsePackageArguments(argv)
  if (values.help || !positionals.length) {
    console.log('hep-lab lock|package --environment <环境> [--agent <ID>] [--kind platform|agent|all] [--output <新目录>] [--dry-run]\nhep-lab lock --sources-only [--dry-run] 更新已登记的 Git 来源。\nhep-lab lock --platform-tag <标签> --business-tag <标签> [--output <新目录>] [--dry-run] 核验签名并按需制包。\nhep-lab lock --runtime-bundle <原件目录> --environment <环境> [--dry-run] 显式登记标准 Runtime。\nhep-lab lock --plugin-originals <目录> 恢复已锁定的插件原件。\n正式候选使用 --release-candidate，并提供 --resilience-report <通过的 JSON 报告>。开发打包可通过 --accept-risk 记录放行。\n七仓正式候选默认使用已保留的插件原件，可用 --plugin-publications <目录> 指定副本。\n离线环境可用 --kind all --agent security-operations-expert --journey-standalone 准备旅程专用独立包。\n生成平台候选时可加 --reuse-platform <原批次目录>，复验同来源和同配置的平台 ZIP。\n默认输出为 .hep/releases/<ID>，可指定其他磁盘上的新目录。\n部署配置在 harness-engineering-platform-data/config/deployment.yaml，由平台 dsh-deploy 执行打包。')
    return
  }
  const [command] = positionals
  const root = resolve(values.root ?? defaultRoot)
  if (values['runtime-bundle'] !== undefined) return lockRuntimeCommand(root, positionals, values)
  if (values['plugin-originals'] !== undefined) {
    checkLockArgs(positionals, values, ['root', 'plugin-originals'])
    assert.ok(values['plugin-originals'], '使用 lock --plugin-originals <目录>')
    console.log(await importPluginOriginals(root, readWorkspaceLock(root), resolve(root, values['plugin-originals'])))
    return
  }
  if (values['platform-tag'] !== undefined || values['business-tag'] !== undefined) return lockPluginTagsCommand(root, positionals, values)
  const kind = packageKind(command, values)
  if (values['sources-only']) {
    validateSourceLockCommand(command, positionals.length, values)
    const previous = readWorkspaceLock(root)
    saveLock(root, lockFromSources(root, previous), values['dry-run'], previous)
    return
  }
  if (positionals.length !== 1 || !['lock', 'package'].includes(command) || !values.environment) throw Error('使用 lock|package --environment <环境>')
  if (command === 'lock') return lockEnvironment(root, values.environment, values['dry-run'])
  await packageWorkspace(root, kind, values.environment, values)
}

type PackageOptions = { environment: string; agent?: string; kind?: string; output?: string; 'dry-run'?: boolean; 'reuse-platform'?: string; 'journey-standalone'?: boolean }
type FrozenSources = Awaited<ReturnType<typeof freezeCandidateSources>>

async function verifyPackageAtFinish(root: string, environment: string, manifest: any, checkSource: () => void, frozen?: FrozenSources) {
  if (frozen) {
    await candidatePlan(root, environment, frozen.repositories, frozen.lock, manifest.kind === 'all')
    checkSource()
    return
  }
  const finalPlan = manifest.image?.buildEvidenceSha256
    ? await readPackagePlan(root, environment, false, runtimeBundlePath(root, manifest.image), manifest.image)
    : await platformPlan(root, environment, manifest.kind)
  if (manifest.kind === 'agent') assertRegisteredImage(manifest.image, finalPlan.image)
  manifest.warnings.push(...assertLocked(root, readWorkspaceLock(root), finalPlan))
  checkSource()
  const repositoriesAtFinish = repositorySnapshot(root)
  if (!isDeepStrictEqual(repositoriesAtFinish, manifest.repositories)) {
    const warning = '打包期间仓库提交发生变化；各安装包保留其实际冻结来源，请核对包内来源清单'
    console.error(`hep-lab warning: ${warning}`)
    manifest.warnings.push(warning)
    manifest.repositoriesAtFinish = repositoriesAtFinish
  }
}

function saveCandidateLock(root: string, out: string, snapshot: object, repositories: unknown, frozen?: FrozenSources) {
  const { agentImage: _historicalProjection, ...lock } = frozen?.lock ?? readWorkspaceLock(root) ?? {}
  save(join(out, 'workspace.lock.yaml'), { ...lock, ...snapshot, repositories, controlCommit: 'exact' })
}

async function initializePackageOutput(root: string, out: string, plan: any, evidence: ReturnType<typeof resilienceEvidence>, frozen?: FrozenSources) {
  await autoClean(root)
  mkdirSync(join(out, 'logs'), { recursive: true, mode: 0o700 })
  mkdirSync(join(out, 'evidence'), { mode: 0o700 })
  const repositories = frozen?.repositories ?? repositorySnapshot(root)
  const snapshot = { schemaVersion: plan.schemaVersion ?? 1, sourceMode: frozen ? 'committed' : 'working-tree', environment: plan.environment,
    arch: plan.arch, config: plan.config, image: plan.image, runtime: plan.runtime,
    directoryLayoutVersion: frozen ? frozen.directoryLayoutVersion : repositoryLayoutFor(root).version,
    ...(frozen?.publication && { pluginSourceRepositories: true, pluginPublications: frozen.publication.binding }),
    ...(frozen ? { assetContract: plan.assetContract } : {}) }
  const snapshotPath = join(out, 'config.snapshot.json')
  saveCandidateLock(root, out, snapshot, repositories, frozen)
  save(snapshotPath, snapshot)
  if (evidence.bytes) writeFileSync(join(out, releaseResilienceReport), evidence.bytes, { flag: 'wx', mode: 0o600 })
  return { repositories, snapshot, configSnapshotSha256: digest(readFileSync(snapshotPath)) }
}

async function writeJourneySeed(root: string, arch: 'amd64' | 'arm64', commit: string, seed: string) {
  const { writeStandaloneAcceptanceSeed } = await import('../tests/delivery-journey-standalone.mts')
  const program = join(root, 'harness-engineering-platform'), data = join(root, repositoryPathsFor(root).data)
  await writeStandaloneAcceptanceSeed({ program, data, arch,
    sourceId: `business:${journeyAgentId}@${commit}` }, seed)
}

function recordArtifacts(out: string, step: string, artifacts: any[]) {
  const folder = join(out, step === 'platform' ? 'platform-bundle' : 'agent-bundles')
  for (const name of readdirSync(folder).filter(name => name.endsWith('.zip'))) {
    const path = join(folder, name)
    const sha256 = readFileSync(path + '.sha256', 'utf8').split(/\s+/)[0]
    artifacts.push({ path: relative(out, path), size: statSync(path).size, sha256 })
  }
}

function packageWarnings(root: string, plan: any, resilience: Resilience, frozen?: FrozenSources) {
  const warnings = frozen ? [] : assertLocked(root, readWorkspaceLock(root), plan)
  if (resilience.status === 'risk-accepted') {
    const warning = `C-ISO-03 已显式接受风险：${resilience.reason}`
    warnings.push(warning)
    console.error(`hep-lab warning: ${warning}`)
  }
  return warnings
}

function plannedBuild(root: string, values: PackageOptions, plan: any, kind: string, frozen?: FrozenSources) {
  const releases = join(root, '.hep/releases'), out = resolve(root, values.output ?? join(releases, new Date().toISOString().replace(/[:.]/g, '-')))
  persistentOutput(root, out)
  const steps = values['reuse-platform'] ? [{ name: 'reuse-platform', args: [resolve(root, values['reuse-platform'])] }]
    : commands(root, plan, out, kind, values.agent, frozen?.repositories)
  if (frozen?.publication) {
    if (kind === 'all') assert.ok(frozen.publication.binding.consumers[`business:${values.agent}`], `工作区锁缺少独立智能体 ${values.agent} 的插件选装声明`)
    for (const step of steps.filter(step => step.name === 'platform' || step.name === 'agent')) {
      step.args.push('--plugin-publication-snapshot', join(out, 'config.snapshot.json'))
    }
  }
  const seed = values['journey-standalone'] ? join(out, 'evidence', 'standalone-journey-seed.json') : undefined
  if (seed) steps.find(step => step.name === 'agent')!.args.push('--seed-file', seed)
  return { out, steps, seed }
}

type PackageBuild = {
  root: string; out: string; environment: string; manifest: any;
  snapshot: Awaited<ReturnType<typeof initializePackageOutput>>['snapshot']; frozen?: FrozenSources;
}

async function recordPreparedRuntime({ root, out, environment, manifest, snapshot, frozen }: PackageBuild) {
  const { repositories, kind } = manifest
  if (frozen) await candidatePlan(root, environment, repositories, frozen.lock, kind === 'all')
  else if (snapshot.schemaVersion !== 2) {
    const prepared = await platformPlan(root, environment, kind)
    if (kind === 'agent') assertRegisteredImage(manifest.image, prepared.image)
    manifest.image = prepared.image
    snapshot.image = prepared.image
    save(join(out, 'config.snapshot.json'), snapshot)
    manifest.configSnapshotSha256 = digest(readFileSync(join(out, 'config.snapshot.json')))
  }
  saveCandidateLock(root, out, snapshot, repositories, frozen)
}

function bundleStepArgs(step: ReturnType<typeof commands>[number], build: PackageBuild) {
  const { manifest, frozen } = build
  if (manifest.kind !== 'all' || step.name === 'prepare') return step.args
  const imageId = manifest.image?.id
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId ?? '')) throw Error('合并打包缺少已准备的标准 Runtime 镜像 ID')
  if (step.name === 'agent') return step.args.includes('--expected-image-id') ? step.args : [...step.args, '--expected-image-id', imageId]
  return frozen || step.args.includes('--image-id') ? step.args : [...step.args, '--image-id', imageId]
}

async function buildRelease(build: PackageBuild, steps: ReturnType<typeof commands>, checkSource: () => void, seed?: string) {
  const { root, out, manifest, snapshot, frozen } = build
  for (const step of steps) {
    checkSource()
    if (step.name === 'reuse-platform') {
      const reused = await reusePlatformBundle(step.args[0], out, manifest)
      manifest.artifacts.push(reused.artifact)
      manifest.reusedPlatformBuild = reused.origin
      save(join(out, 'workspace.lock.yaml'), { ...frozen!.lock, ...snapshot, repositories: manifest.repositories, controlCommit: 'exact' })
      continue
    }
    const args = bundleStepArgs(step, build)
    console.log(`正在打包 ${step.name}；日志 ${relative(root, join(out, 'logs', step.name + '.log'))}`)
    await runPackageCommand(root, args, { log: join(out, 'logs', step.name + '.log') })
    if (frozen) checkSource()
    if (step.name !== 'prepare') {
      recordArtifacts(out, step.name, manifest.artifacts)
      continue
    }
    await recordPreparedRuntime(build)
    if (seed) await writeJourneySeed(root, snapshot.arch, manifest.repositories.business_agents.commit, seed)
  }
}

function packageSourceCheck(root: string, resilience: Resilience, frozen?: FrozenSources) {
  if (!frozen) return () => verifyPackageSource(root, resilience)
  return () => {
    if (!isDeepStrictEqual(frozen.repositories, repositorySnapshot(root, true))) throw Error('正式候选打包期间仓库来源提交发生变化')
  }
}

async function retainPluginPublication(root: string, out: string, frozen: FrozenSources) {
  const publication = frozen.publication
  if (!publication) return
  const destination = join(out, 'evidence')
  copyPluginPublicationEvidence(publication.directory, destination, publication.verified)
  const copied = await verifyPluginPublications(root, destination, frozen.lock.pluginSources, publication.sources.packages)
  assert.deepEqual(copied.binding, publication.verified.binding, '候选归档的插件发布原件与构建预检不符')
}

async function completePackage(build: PackageBuild, steps: ReturnType<typeof commands>, checkSource: () => void, seed?: string) {
  const { root, out, environment, manifest, frozen } = build
  const { createdAt } = manifest
  const manifestPath = join(out, 'release.manifest.yaml')
  save(manifestPath, manifest)
  try {
    if (frozen) await retainPluginPublication(root, out, frozen)
    const sourceChecks = frozen && await captureSourceChecks(root, out, frozen, createdAt)
    await buildRelease(build, steps, checkSource, seed)
    await verifyPackageAtFinish(root, environment, manifest, checkSource, frozen)
    if (sourceChecks) {
      manifest.buildCheckEvidence = { schemaVersion: 1, sourceSha256: manifest.sourceSha256,
        workspaceLockSha256: digest(readFileSync(join(out, 'workspace.lock.yaml'))), ...sourceChecks.build }
      manifest.directoryCheckEvidence = { ...sourceChecks.directories, sourceSha256: manifest.sourceSha256 }
    }
    manifest.status = 'completed'
    console.log(relative(root, manifestPath))
  } catch (error) {
    manifest.status = 'failed'; manifest.error = (error as Error).message
    throw error
  } finally { manifest.finishedAt = new Date().toISOString(); save(manifestPath, manifest) }
}

async function captureSourceChecks(root: string, out: string, frozen: FrozenSources, createdAt: string) {
  const { paths, repositories, directoryLayoutVersion } = frozen
  const checker = candidateChecker(join(root, paths.platform), repositories.platform.commit)
  const commits = Object.fromEntries(Object.entries(repositories).map(([id, repo]) => [id, repo.commit]))
  const candidate = { paths, commits, directoryLayoutVersion, createdAt }
  const { evidence: build, worktrees } = checkCandidateBuild(root, out, candidate, checker)
  const directories = await captureCandidateDirectories(root, out, candidate, checker, worktrees)
  return { build, directories }
}

async function packageWithPlan(root: string, values: PackageOptions, plan: any, evidence: ReturnType<typeof resilienceEvidence>,
  frozen?: FrozenSources) {
  const kind = values.kind ?? (values.agent ? 'agent' : 'platform')
  if (!['platform', 'agent', 'all'].includes(kind)) throw Error('--kind 只能是 platform、agent 或 all')
  const resilience = evidence.result
  if (kind === 'agent') registeredImageArgs(plan)
  const warnings = packageWarnings(root, plan, resilience, frozen)
  const { out, steps, seed } = plannedBuild(root, values, plan, kind, frozen)
  const sourceMode = frozen ? 'committed' : 'working-tree'
  const checkSource = packageSourceCheck(root, resilience, frozen)
  if (frozen) checkSource()
  if (values['dry-run']) {
    console.log(JSON.stringify({ out, steps, resilience, sourceMode, ...(frozen?.publication && { pluginPublications: frozen.publication.binding }),
      ...(frozen ? { buildChecks: candidateBuildChecks, directoryChecks: candidateDirectoryRulesFor(frozen.paths).map(directoryRuleReport) } : {}) }, null, 2))
    return
  }
  if (existsSync(out)) throw Error(`发布目录已存在，请使用新的 release-id：${out}`)
  checkSource()
  const { repositories, snapshot, configSnapshotSha256 } = await initializePackageOutput(root, out, plan, evidence, frozen)
  if (kind === 'all' && frozen) assertCandidateIdentity(snapshot, true)
  const manifest: any = { schemaVersion: 1, id: basename(out), status: 'building', createdAt: new Date().toISOString(), kind, agent: values.agent, sourceMode,
    repositories, resilience, warnings, configSnapshotSha256, image: plan.image, artifacts: [],
    ...(frozen ? { sourceSha256: frozenSourceDigest(repositories, configSnapshotSha256) } : {}) }
  await completePackage({ root, out, environment: values.environment, manifest, snapshot, frozen }, steps, checkSource, seed)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`hep-lab: ${error.message}`); process.exitCode = error.cause?.code === 'ABORT_ERR' ? error.cause.signal === 'SIGINT' ? 130 : 143 : 1 })
}
