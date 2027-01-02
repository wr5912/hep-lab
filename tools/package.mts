import assert from 'node:assert/strict'
import { publicOutput, runPackageCommand } from './package-process.mts'
export { publicOutput, runPackageCommand } from './package-process.mts'
import { autoClean, directory, persistentOutput, testScratch, writePersistentOutput } from './storage.mts'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { loadSources, repositoryLayoutFor, repositoryPathsFor, sourceUrls, verifyWorkspacePluginSources } from './hep-lab-space.mts'
import { listRepositories, repositorySnapshot } from './hep-lab-repos.mts'
export { repositorySnapshot } from './hep-lab-repos.mts'
import { assetContractLock, readWorkspaceLock, workspaceLockIssues } from './workspace-lock.mts'
import { candidateDirectoryRulesFor, candidateRepositoryPaths, captureCandidateDirectories, directoryRuleReport, recordCandidateWorktree,
  type CandidatePaths } from './release-directory-evidence.mts'
import { businessPluginGitSource, verifyBusinessPluginConsumption } from './plugin-consumption.mts'
import { bindPluginConsumers, copyPluginPublicationEvidence, verifyPluginPublications } from './plugin-publication.mts'
import { domains, json, type Domain, type ReleasePin } from './plugin-release-contract.mts'
import { importPluginOriginals, intakePluginTags, pluginOriginalsPath } from './plugin-intake.mts'
import type { TagPin } from './plugin-tag.mts'
import { runtimeBundlePath, workspaceRuntime } from './runtime.mts'
import { captureResilienceSources, readResilienceFile, releaseResilienceReport, resilienceReportIssue, resilienceSourcePath,
  verifyResilienceSourceReceipt, type Resilience, type ResilienceSources } from './resilience-evidence.mts'
import { checkLockArgs, packageKind, parsePackageArguments, validatePackageExecution, validateReleasePackage, validateSourceLockCommand,
  type PackageArguments } from './package-arguments.mts'
import { openConfigLock, tryConfigLock } from '../harness-engineering-platform/packages/host/hep-context/contracts/config-lock.ts'
import { imageArchiveInspection } from '../harness-engineering-platform/packages/tooling/hep-deploy/image-archive.mts'
import type { PackageOperation } from './package-operation.mts'
import { validatePlatformEntryUrl } from '../harness-engineering-platform/packages/host/hep-context/contracts/platform-entry.ts'
import { journeyAgentId } from '../tests/journey-contract.mts'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
const git = (root: string, args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const sha256Pattern = /^[0-9a-f]{64}$/
const packageInputKeys = ['environment', 'arch', 'image', 'runtime', 'config', 'assetContract'] as const
export const candidateBuildChecks = ['C-CFG-02', 'C-CFG-03', 'C-CFG-04', 'C-CON-02', 'C-DEP-07', 'C-DOC-04', 'C-EXT-02', 'data-C-DEP-07'] as const
type CandidateBuildCheck = typeof candidateBuildChecks[number]

function platformSource(root: string) {
  const path = join(root, 'harness-engineering-platform')
  return { commit: git(path, ['rev-parse', 'HEAD']), dirty: Boolean(git(path, ['--no-optional-locks', 'status', '--porcelain'])) }
}

type ResilienceEvidence = { result: Resilience; bytes?: Buffer; sourceBytes?: Buffer }

function readVerifiedResilienceReport(path: string, commit: string, image: string | undefined, committed: boolean) {
  let bytes: Buffer, issue: string | undefined
  try {
    bytes = committed ? readResilienceFile(path) : readFileSync(path)
    issue = resilienceReportIssue(JSON.parse(bytes.toString('utf8')), commit, image)
  } catch { throw Error('resilience 报告无法读取或不是有效 JSON') }
  if (issue) throw Error(issue)
  return bytes
}

function readBoundResilienceSource(root: string, path: string, reportSha256: string, image: string, expected: ResilienceSources) {
  const sourcePath = resilienceSourcePath(path)
  assert.ok(existsSync(sourcePath), `缺少同批七仓韧性来源回执：${sourcePath}`)
  const sourceBytes = readResilienceFile(sourcePath)
  verifyResilienceSourceReceipt(sourceBytes, captureResilienceSources(root, expected), image, reportSha256)
  return sourceBytes
}

export function resilienceEvidence(root: string, file: string | undefined, acceptRisk = false, runtimeImage?: string,
  expected?: ResilienceSources): ResilienceEvidence {
  const { commit, dirty } = platformSource(root)
  try {
    if (dirty) throw Error('程序仓包含未提交改动')
    if (!file) throw Error('缺少当前程序的 resilience 报告')
    const path = resolve(root, file)
    const bytes = readVerifiedResilienceReport(path, commit, runtimeImage, Boolean(expected))
    const sha256 = digest(bytes)
    const result: Resilience = { status: 'verified', commit, report: releaseResilienceReport, sha256 }
    if (!expected) return { result, bytes }
    assert.ok(runtimeImage, '七仓韧性验收缺少锁定的 Runtime')
    const sourceBytes = readBoundResilienceSource(root, path, sha256, runtimeImage, expected)
    return { result: { ...result, sourceReceiptSha256: digest(sourceBytes) }, bytes, sourceBytes }
  } catch (error) {
    return { result: { status: acceptRisk ? 'risk-accepted' : 'required', commit, reason: (error as Error).message } }
  }
}

function verifyPackageSource(root: string, result: Resilience) {
  if (result.status !== 'verified') return
  const current = platformSource(root)
  if (current.dirty || current.commit !== result.commit) throw Error('C-ISO-03 打包期间程序提交或工作树发生变化，已有报告失效')
}

async function readPackagePlan(root: string, environment: string, strictImage = false, bundle?: string, lockedImage?: any,
  inspectArchive?: ReturnType<typeof imageArchiveInspection>) {
  const program = join(root, 'harness-engineering-platform')
  const current = join(program, 'packages/tooling/hep-deploy/release-config.mts')
  const entry = existsSync(current) ? current : join(program, 'platform/deploy/release-config.mts')
  const { releasePlan } = await import(pathToFileURL(entry).href)
  return releasePlan(program, join(root, repositoryPathsFor(root).data), environment, { strictImage, runtimeBundle: bundle, lockedImage, inspectArchive })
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
  const output = dirname(join(out, artifact.path))
  assert.ok(!lstatSync(output, { throwIfNoEntry: false }), '复用的平台输出目录已存在')
  mkdirSync(out, { recursive: true, mode: 0o700 })
  const stage = mkdtempSync(join(out, '.platform-reuse-'))
  try {
    for (const file of [input, checksum, installer]) {
      copyFileSync(file, join(stage, basename(file)), constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
    }
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(join(stage, basename(input)), { highWaterMark: 1_048_576 })) hash.update(chunk)
    if (hash.digest('hex') !== artifact.sha256) throw Error('复用的平台 ZIP 实际摘要不一致')
    renameSync(stage, output)
  } finally {
    rmSync(stage, { force: true, recursive: true })
  }
  return { artifact: { path: artifact.path, size: artifact.size, sha256: artifact.sha256 },
    origin: { id: original.id, manifestSha256: digest(originalBytes), archiveSha256: artifact.sha256 } }
}

export async function reuseOrBuildPlatform(previous: string, out: string, expected: Parameters<typeof reusePlatformBundle>[2],
  build: () => Promise<unknown>) {
  try { return await reusePlatformBundle(previous, out, expected) }
  catch (error) {
    console.error(`hep-lab warning: 续跑将重新构建平台包：${publicOutput((error as Error).message)}`)
  }
  await build()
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
  const business = join(root, repositories.business_agents.path)
  const { assertActiveBusinessConsumers, assertCandidateReportSources } = await import('./package-preflight.mts')
  if (existsSync(join(business, 'manifest.yaml'))) {
    assertActiveBusinessConsumers(business, lock.pluginSources.consumers)
  }
  await assertCandidateReportSources(join(root, repositories.platform.path), join(root, repositories.data.path), business, repositories.business_agents.commit)
  const originals = publicationInput ?? pluginOriginalsPath(root, lock.pluginSources.tags)
  if (!existsSync(resolve(root, originals))) throw Error('缺少七仓插件原件；请恢复原件或提供 --plugin-publications')
  const publication = await freezePluginPublication(root, originals, lock.pluginSources, business, repositories.business_agents.commit)
  return { repositories, lock, paths, directoryLayoutVersion, publication, inspectArchive: imageArchiveInspection() }
}

async function freezePluginPublication(root: string, input: string,
  lock: Parameters<typeof verifyPluginPublications>[2] & Parameters<typeof bindPluginConsumers>[1], business: string, commit: string) {
  const sources = await verifyWorkspacePluginSources(root)
  assert.ok(sources, '七仓正式候选缺少插件仓冻结来源')
  const directory = resolve(root, input)
  const verified = await verifyPluginPublications(root, directory, lock, sources.packages, sources.publishedCommits)
  const binding = bindPluginConsumers(verified, lock, sources.packages)
  verifyBusinessPluginConsumption(root, businessPluginGitSource(business, commit), verified)
  return { directory, sources, verified, binding }
}

async function candidatePlan(root: string, environment: string, repositories: ReturnType<typeof repositorySnapshot>, lock: any, combined: boolean,
  inspectArchive?: ReturnType<typeof imageArchiveInspection>) {
  const assetContract = assetContractLock(root, repositories)
  const currentContract = assetContractLock(root, repositories, true)
  if (!assetContract || !isDeepStrictEqual(assetContract, currentContract)) throw Error('正式候选的业务资产合同必须与业务仓提交一致')
  if (lock.environment !== environment) throw Error(`尚未冻结环境 ${environment} 的标准 Runtime 归档`)
  const runtimeBundle = runtimeBundlePath(root, lock.image)
  const plan = { ...await readPackagePlan(root, environment, true, runtimeBundle, lock.image, inspectArchive), runtimeBundle, schemaVersion: 2, assetContract }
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
  { runner, checkerVersion }: ReturnType<typeof candidateChecker>, originals: string) {
  const workspaceRoot = realpathSync(root)
  const exitCodes: Record<string, number> = {}
  const worktrees = new Map<keyof CandidatePaths, string>()
  const reports = Object.fromEntries(candidateBuildChecks.map(label => {
    const { path, id } = buildTarget(workspaceRoot, candidate.paths, label)
    assert.equal(realpathSync(path), path, `构建检查 ${label} 需要实体仓库`)
    const report = join(out, 'evidence', `${label}.json`)
    const result = spawnSync(process.execPath, [runner, '--root', path, '--point', 'B', '--id', id, '--strict', '--json'], { stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, HEP_LAB_PLUGIN_PUBLICATIONS: originals } })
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

async function prepareCandidatePackage(root: string, kind: string, values: PackageArguments, frozen: FrozenSources, operation?: PackageOperation) {
  const automation = await import('./package-operation.mts')
  const report = values['resilience-report']
  const readEvidence = () => automation.requireResilienceReport(root, report!, frozen.lock.image.id, frozen.repositories)
  // 提供的回执在任何依赖准备或构建前核验，交付沿用同一次读取的字节。
  const supplied = report === undefined ? undefined : operation ? await operation.step('resilience-input', readEvidence) : readEvidence()
  if (operation) {
    operation.bind({ repositories: frozen.repositories, inputs: frozen.lock, options: { kind, agent: values.agent,
      resilienceSha256: supplied?.result.sha256, resilienceSourceReceiptSha256: supplied?.result.sourceReceiptSha256,
      target: values['target-platform-url'], journey: Boolean(values['journey-standalone']) } })
    await automation.preparePackageCheckSources(root, frozen, operation)
  } else if (values.preflight) {
    const { packageCheckSourceReady } = await import('./package-preflight.mts')
    if (!packageCheckSourceReady(join(root, frozen.repositories.platform.path))) {
      throw Error('平台源码构建尚未准备；请使用 --auto 构建，或先运行平台原生离线源码构建')
    }
  }
  return { automation, supplied }
}

async function planPackage(root: string, kind: string, environment: string, values: PackageArguments, frozen?: FrozenSources) {
  const plan = frozen ? await candidatePlan(root, environment, frozen.repositories, frozen.lock, kind === 'all', frozen.inspectArchive)
    : await developmentPlan(root, kind, environment)
  const journey = values['journey-standalone'], target = values['target-platform-url']
  if (journey && plan.agent?.mode !== 'offline') throw Error('旅程独立包需要 deployment.yaml 中的离线目标环境')
  if (target || journey) plan.agent = { ...plan.agent, platformUrl: target }
  return plan
}

async function packageWorkspace(root: string, kind: string, environment: string, values: PackageArguments, operation?: PackageOperation) {
  validateReleasePackage(values['release-candidate'], values['accept-risk'], kind)
  const requestedTarget = values['target-platform-url']
  const target = requestedTarget && validatePlatformEntryUrl(join(root, repositoryPathsFor(root).data), requestedTarget)
  const freeze = () => freezeCandidateSources(root, values['plugin-publications'])
  const frozen = values['release-candidate'] ? await (operation ? operation.step('frozen-sources', freeze) : freeze()) : undefined
  const opts = { ...values, environment, 'target-platform-url': target }
  const prepared = frozen && await prepareCandidatePackage(root, kind, opts, frozen, operation)
  if (frozen) {
    const { assertActiveBuildCompilers } = await import('./package-preflight.mts')
    await assertActiveBuildCompilers(join(root, frozen.repositories.platform.path), join(root, frozen.repositories.business_agents.path))
  }
  const plan = await planPackage(root, kind, environment, opts, frozen)
  if (values.preflight) {
    console.log(JSON.stringify(await checkPackageInputs(root, plan, kind, values, frozen!), null, 2))
    return
  }
  if (operation && prepared) return prepared.automation.automaticPackage(root, kind, opts, plan, frozen!, operation, prepared.supplied)
  const evidence = prepared?.supplied ?? resilienceEvidence(root, values['resilience-report'], values['accept-risk'], frozen?.lock.image.id)
  if (evidence.result.status === 'required' && !values['dry-run']) {
    throw Error(`C-ISO-03 ${evidence.result.reason}；请提供 --resilience-report <文件>${frozen ? '' : '，或显式 --accept-risk'}`)
  }
  await packageWithPlan(root, opts, plan, evidence, frozen)
}

export async function checkPackageInputs(root: string, plan: any, kind: string, values: PackageArguments, frozen: FrozenSources) {
  const { repositories, publication } = frozen
  const output = resolve(root, values.output ?? '.hep/releases')
  persistentOutput(root, output)
  plannedBuild(root, { ...values, environment: plan.environment }, plan, kind, frozen)
  const { packageInputPreflight } = await import('./package-preflight.mts')
  return packageInputPreflight({ root, program: join(root, repositories.platform.path), data: join(root, repositories.data.path),
    business: join(root, repositories.business_agents.path), output, plan, kind, consumers: publication.binding.consumers })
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
    console.log('独立包可用 --target-platform-url <目标站点地址> 指定 MCP 入口。')
    console.log('正式候选可用 --preflight 核对输入，--kind all --auto 生成并核验双包，--resume <批次 ID> 继续失败批次。')
    return
  }
  const [command] = positionals
  const root = resolve(values.root ?? defaultRoot)
  validatePackageExecution(command!, values)
  if (values.resume !== undefined || values.auto) {
    assert.equal(positionals.length, 1, '自动打包只接受一个子命令')
    const { runPackageOperation } = await import('./package-operation.mts')
    return runPackageOperation(root, values, publicOutput, (options, operation) => {
      validatePackageExecution('package', options)
      return packageWorkspace(root, packageKind('package', options), options.environment!, options, operation)
    })
  }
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
  try { await packageWorkspace(root, kind, values.environment, values) }
  catch (error) {
    if (values.preflight) console.log(JSON.stringify({ status: 'blocked', environment: values.environment, error: publicOutput((error as Error).message) }))
    throw error
  }
}

export type PackageOptions = { environment: string; agent?: string; kind?: string; output?: string; 'dry-run'?: boolean; 'reuse-platform'?: string;
  'journey-standalone'?: boolean; 'target-platform-url'?: string }
export type FrozenSources = Awaited<ReturnType<typeof freezeCandidateSources>>

async function verifyPackageAtFinish(root: string, environment: string, manifest: any, checkSource: () => void, frozen?: FrozenSources) {
  if (frozen) {
    await candidatePlan(root, environment, frozen.repositories, frozen.lock, manifest.kind === 'all', frozen.inspectArchive)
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
  if (frozen) assert.ok(evidence.sourceBytes && evidence.result.sourceReceiptSha256, '正式候选缺少同批七仓韧性来源回执')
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
  if (evidence.sourceBytes) writeFileSync(join(out, resilienceSourcePath(releaseResilienceReport)), evidence.sourceBytes, { flag: 'wx', mode: 0o600 })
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
  operation?: PackageOperation; reuse?: string
}

async function recordPreparedRuntime({ root, out, environment, manifest, snapshot, frozen }: PackageBuild) {
  const { repositories, kind } = manifest
  if (frozen) await candidatePlan(root, environment, repositories, frozen.lock, kind === 'all', frozen.inspectArchive)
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
  const { root, out, manifest, snapshot, frozen, operation, reuse } = build
  for (const step of steps) {
    checkSource()
    if (step.name === 'reuse-platform') {
      const reused = await reusePlatformBundle(step.args[0], out, manifest)
      manifest.artifacts.push(reused.artifact)
      manifest.reusedPlatformBuild = reused.origin
      save(join(out, 'workspace.lock.yaml'), { ...frozen!.lock, ...snapshot, repositories: manifest.repositories, controlCommit: 'exact' })
      continue
    }
    const log = join(out, 'logs', step.name + '.log')
    const run = () => runPackageCommand(root, bundleStepArgs(step, build), { log })
    if (operation) await operation.step(step.name, async () => {
      if (step.name === 'platform' && reuse) {
        const restored = await reuseOrBuildPlatform(reuse, out, manifest, run)
        if (restored) manifest.reusedPlatformBuild = restored.origin
        return
      }
      await run()
    })
    else {
      console.log(`正在打包 ${step.name}；日志 ${relative(root, log)}`)
      await run()
    }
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
  const copied = await verifyPluginPublications(root, destination, frozen.lock.pluginSources,
    publication.sources.packages, publication.sources.publishedCommits)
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
    if (!build.operation) console.log(relative(root, manifestPath))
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
  const { verifyFrozenWorkspaceBusinessBuilds } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/business-build.mts')
  await verifyFrozenWorkspaceBusinessBuilds(join(root, paths.data), join(root, paths.business_agents), commits.business_agents, true)
  const { evidence: build, worktrees } = checkCandidateBuild(root, out, candidate, checker, frozen.publication.directory)
  const directories = await captureCandidateDirectories(root, out, candidate, checker, worktrees)
  return { build, directories }
}

export async function packageWithPlan(root: string, values: PackageOptions, plan: any, evidence: ReturnType<typeof resilienceEvidence>,
  frozen?: FrozenSources, operation?: PackageOperation, reuse?: string) {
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
    ...(values['target-platform-url'] && { agentPlatformUrl: values['target-platform-url'] }),
    ...(seed && { journeyStandalone: true }),
    repositories, resilience, warnings, configSnapshotSha256, image: plan.image, artifacts: [],
    ...(frozen ? { sourceSha256: frozenSourceDigest(repositories, configSnapshotSha256) } : {}) }
  await completePackage({ root, out, environment: values.environment, manifest, snapshot, frozen, operation, reuse }, steps, checkSource, seed)
  return out
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`hep-lab: ${error.message}`); process.exitCode = error.cause?.code === 'ABORT_ERR' ? error.cause.signal === 'SIGINT' ? 130 : 143 : 1 })
}
