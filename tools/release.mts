import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { verifyCoreProof } from '../tests/journey-proof.mts'
import { proofPath } from '../tests/journey-stage.mts'
import { selectRelease } from '../tests/deploy.mts'
import { checkpointEvidence, readConfigurationHandoff, readPassedJourneyReport, verifyJourneyChainHandoff } from '../tests/journey-checks.mts'
import { journeyAgentId, journeyContract, journeyContractVersion } from '../tests/journey-contract.mts'
import { directoryContractSha256, verifyJourneyInstallationSources } from '../tests/journey-layout.mts'
import type { PluginReleaseMedia } from '../harness-engineering-platform/packages/host/hep-context/contracts/plugin-release-media.ts'
import { assertCandidateIdentity, candidateBuildChecks, frozenSourceDigest, verifyBuildCheck } from './package.mts'
import { releaseResilienceReport, resilienceReportIssue, resilienceSourcePath, verifyResilienceSourceReceipt } from './resilience-evidence.mts'
import { candidateDirectoryRulesFor, candidateRepositoryPaths, directoryRuleReport, recordCandidateWorktree, requireFrozenLfxDirectoryList, verifySourceDirectoryReport,
  verifyWorkspaceDirectoryReport, workspaceDirectoryReport, type CandidatePaths } from './release-directory-evidence.mts'
import { bindPluginConsumers, verifyPluginPublications, type VerifiedPublication } from './plugin-publication.mts'
import { verifyPluginReleaseArchive } from '../harness-engineering-platform/packages/tooling/hep-deploy/plugin-release-media.mts'
import { readSelectedZipFiles } from '../harness-engineering-platform/packages/tooling/hep-deploy/zip.mts'
import { bundlePaths } from '../harness-engineering-platform/packages/tooling/hep-deploy/bundle-layout.mts'
import { businessPluginCopyRules, verifyBusinessPluginConsumption, type BusinessPluginSource } from './plugin-consumption.mts'
import { businessArtifactMediaDirectory } from '../harness-engineering-platform/packages/tooling/hep-deploy/workspace-artifacts.mts'
import { runtimeArchiveName } from '../harness-engineering-platform/packages/tooling/hep-deploy/runtime-bundle.mts'
import { platformHostStatePaths } from '../harness-engineering-platform/packages/tooling/hep-deploy/state.mts'
import { writePersistentOutput } from './storage.mts'

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const digestPattern = /^[a-f0-9]{64}$/
const commitPattern = /^[a-f0-9]{40}$/
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function regularFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  assert.ok(info?.isFile() && realpathSync(path) === path, `需要现有普通文件，且路径不得经过符号链接 ${path}`)
  return info
}

function isWithin(root: string, path: string) {
  const name = relative(root, path)
  return name !== '' && name !== '..' && !name.startsWith('../') && !isAbsolute(name)
}

function fileIdentity(info: Stats) {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]
}

async function fileDigest(path: string) {
  const identity = fileIdentity(regularFile(path))
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  assert.deepEqual(fileIdentity(regularFile(path)), identity, `核对期间文件发生变化 ${path}`)
  return { sha256: hash.digest('hex'), identity }
}

function readReport(path: string) {
  const info = regularFile(path)
  assert.equal(info.mode & 0o022, 0, `验收报告不得由其他用户写入 ${path}`)
  return readFileSync(path)
}

function verifiedCheckpoints(report: any) {
  assert.ok(Array.isArray(report.journeys) && report.journeys.length === journeyContract.length, '验收报告须具备 01 至 12 的全部旅程')
  const files = new Set<string>()
  for (const [index, expected] of journeyContract.entries()) {
    const actual = report.journeys[index]
    assert.ok(actual?.id === expected.id && actual.title === expected.title && actual.required === true,
      `验收报告的必验旅程须按顺序匹配 ${expected.id} ${expected.title}`)
    assert.equal(actual.state, 'pass', `旅程 ${expected.id} 尚未通过`)
    assert.ok(Array.isArray(actual.checkpoints) && actual.checkpoints.length === expected.checkpoints.length,
      `旅程 ${expected.id} 缺少必验检查项`)
    for (const [position, check] of expected.checkpoints.entries()) {
      const result = actual.checkpoints[position]
      assert.ok(result?.id === check.id && result.description === check.description && result.state === 'pass',
        `旅程 ${expected.id} 的必验检查项 ${check.id} 尚未通过当前合同`)
      assert.ok(Array.isArray(result.evidence) && result.evidence.length > 0 && result.evidence.every((entry: unknown) => typeof entry === 'string'),
        `必验检查项 ${check.id} 缺少同次执行证据`)
      for (const file of result.evidence) files.add(file)
    }
  }
  return [...files].sort()
}

function existingReceipt(path: string, expected: Record<string, unknown>, verifiedAfter: number) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined
  const actual = JSON.parse(readReport(path).toString('utf8'))
  const { acceptedAt, ...binding } = actual
  assert.ok(isDeepStrictEqual(binding, expected), '候选批次已有不同的正式发布回执')
  const time = Date.parse(acceptedAt)
  assert.ok(time >= verifiedAfter && time <= Date.now(), '现有正式发布回执的时间无效')
  return actual
}

export function readReleaseCandidate(root: string, directory: string, { historical = false }: { historical?: boolean } = {}) {
  const manifestPath = join(directory, 'release.manifest.yaml')
  const snapshotPath = join(directory, 'config.snapshot.json')
  regularFile(manifestPath)
  regularFile(snapshotPath)
  const manifestBytes = readFileSync(manifestPath)
  const snapshotBytes = readFileSync(snapshotPath)
  const snapshot = JSON.parse(snapshotBytes.toString('utf8'))
  assert.ok(['amd64', 'arm64'].includes(snapshot.arch) && typeof snapshot.environment === 'string' && snapshot.environment.length > 0,
    '候选批次缺少架构或验收环境')
  const release = selectRelease(root, directory, snapshot.arch)
  assert.equal(release.directory, directory, '须指定精确的候选批次目录')
  const manifest = release.manifest
  assert.deepEqual(manifest, JSON.parse(manifestBytes.toString('utf8')), '候选发布清单读取期间发生变化')
  assert.equal(manifest.id, basename(directory), '候选发布 ID 与目录不一致')
  assert.equal(manifest.configSnapshotSha256, digest(snapshotBytes), '候选配置快照摘要不一致')
  assert.ok(manifest.sourceMode === 'committed' && snapshot.sourceMode === 'committed',
    '正式发布需要 package --release-candidate 生成的提交快照')
  assert.deepEqual(manifest.image, snapshot.image, '候选清单和配置快照的 Runtime 镜像不一致')
  assertCandidateIdentity(snapshot, manifest.kind === 'all')
  if (snapshot.schemaVersion === 2) assert.ok(!Object.hasOwn(manifest, 'agentImage'), '新版候选使用唯一 Runtime 锁')
  else if (manifest.kind === 'all') assert.deepEqual(manifest.agentImage, snapshot.agentImage, '历史候选独立包 Runtime 镜像不一致')
  assert.equal(dirname(release.archive), join(directory, 'platform-bundle'), '平台 ZIP 须位于候选的 platform-bundle 目录')
  assert.equal(release.artifact.path, relative(directory, release.archive), '候选清单的平台 ZIP 路径无效')
  if (!historical) {
    assert.equal(snapshot.directoryLayoutVersion, 3, '当前签发要求七仓分离目录合同')
    assert.equal(snapshot.pluginSourceRepositories, true, '当前签发要求七仓来源和两个插件仓发布原件')
  }
  const paths = candidateRepositoryPaths(manifest.repositories ?? {}, snapshot.directoryLayoutVersion, snapshot.pluginSourceRepositories === true)
  assert.ok(paths.platform_plugins || snapshot.pluginPublications === undefined, '只有七仓候选可携带插件发布快照')
  const commits = Object.fromEntries(Object.keys(paths).map(key => [key, manifest.repositories[key]?.commit]))
  assert.ok(Object.values(commits).every(value => typeof value === 'string' && commitPattern.test(value)), '候选仓库提交无效')
  assert.equal(manifest.resilience?.status, 'verified', '候选缺少已验证的程序 resilience 回执')
  assert.equal(manifest.resilience.commit, commits.platform, '候选 resilience 回执与程序提交不符')
  assert.equal(manifest.sourceSha256, frozenSourceDigest(manifest.repositories, manifest.configSnapshotSha256), '候选来源及打包输入摘要不一致')
  return { release, manifest, manifestPath, manifestBytes, snapshot, snapshotPath, snapshotBytes, commits, paths }
}

function assertCandidateLock(locked: any, manifest: any, snapshot: any, commits: Record<string, string>, paths: CandidatePaths) {
  assert.equal(locked.controlCommit, 'exact', '候选工作区锁未固定精确控制仓提交')
  assert.deepEqual(locked.repositories, manifest.repositories, '候选工作区锁与构建清单的仓库来源不一致')
  assert.equal(locked.directoryLayoutVersion, snapshot.directoryLayoutVersion, '候选工作区锁与配置快照的目录合同不同')
  assert.equal(locked.pluginSourceRepositories, snapshot.pluginSourceRepositories, '候选工作区锁与配置快照的插件来源范围不同')
  if (paths.platform_plugins) {
    for (const [domain, key] of [['platform', 'platform_plugins'], ['business', 'business_plugins']] as const) {
      const plugin = locked.pluginSources?.[domain]
      assert.ok(plugin?.commit === commits[key] && plugin?.path === paths[key], `候选工作区锁缺少插件来源 ${key}`)
    }
  }
  assert.deepEqual(locked.image, manifest.image, '候选工作区锁与清单的 Runtime 镜像不一致')
  if (snapshot.schemaVersion === 2) assert.ok(!Object.hasOwn(locked, 'agentImage') && locked.pluginSources?.tags, '新版锁须绑定签名插件 tag 及唯一 Runtime')
  else if (manifest.kind === 'all') assert.deepEqual(locked.agentImage, manifest.agentImage, '历史候选独立包 Runtime 镜像不一致')

}

function verifyCandidateBuildChecks(directory: string, { manifest, commits, paths, snapshot }: ReturnType<typeof readReleaseCandidate>, historical?: boolean) {
  const binding = manifest.buildCheckEvidence
  assert.ok(binding?.schemaVersion === 1 && binding.sourceSha256 === manifest.sourceSha256, '候选缺少绑定本批次的构建前检查原件')
  assert.ok(typeof binding.checkerVersion === 'string' && binding.checkerVersion, '候选缺少构建前检查器版本')
  const required = candidateBuildChecks.filter(id => id !== 'C-EXT-02' || !historical || Object.hasOwn(binding.reports ?? {}, id))
  assert.deepEqual(Object.keys(binding.reports ?? {}).sort(), required, '候选构建前检查原件集合不全')
  assert.deepEqual(Object.keys(binding.exitCodes ?? {}).sort(), required, '候选构建前检查退出码集合不全')
  assert.ok(typeof binding.workspaceRoot === 'string' && binding.workspaceRoot === resolve(binding.workspaceRoot), '构建检查缺少实体仓根')
  const lockPath = join(directory, 'workspace.lock.yaml')
  const lockIdentity = fileIdentity(regularFile(lockPath))
  const lock = readReport(lockPath)
  assert.equal(digest(lock), binding.workspaceLockSha256, '候选工作区锁与构建前检查绑定的摘要不一致')
  const locked = JSON.parse(lock.toString('utf8'))
  assertCandidateLock(locked, manifest, snapshot, commits, paths)

  const identities: Array<[string, number[]]> = [[lockPath, lockIdentity]]
  const worktrees = new Map<keyof CandidatePaths, string>()
  let checker: unknown
  for (const id of required) {
    assert.equal(binding.exitCodes[id], 0, `候选构建前检查 ${id} 退出码非零`)
    const path = join(directory, 'evidence', `${id}.json`)
    identities.push([path, fileIdentity(regularFile(path))])
    const report = readReport(path)
    assert.equal(digest(report), binding.reports[id], `候选构建前检查 ${id} 原件摘要不一致`)
    const current = verifyBuildCheck(report, id, { workspaceRoot: binding.workspaceRoot, commits, paths,
      checkerVersion: binding.checkerVersion, createdAt: manifest.createdAt, finishedAt: Date.parse(manifest.finishedAt) })
    if (checker) assert.deepEqual(current.checker, checker, `候选构建前检查 ${id} 的检查器版本或环境不一致`)
    else checker = current.checker
    if (current.worktreeSha256) recordCandidateWorktree(worktrees, current.repository, current.worktreeSha256, id)
  }
  return { binding, identities, checker, locked, worktrees }
}

function verifyCandidateDirectories(directory: string, { manifest, commits, paths, snapshot }: ReturnType<typeof readReleaseCandidate>,
  buildChecks: ReturnType<typeof verifyCandidateBuildChecks>, historical?: boolean) {
  const binding = manifest.directoryCheckEvidence
  assert.ok(binding?.schemaVersion === 1 && binding.sourceSha256 === manifest.sourceSha256,
    '候选缺少绑定本批次的严格目录检查原件')
  assert.ok(typeof binding.workspaceRoot === 'string' && binding.workspaceRoot === resolve(binding.workspaceRoot),
    '候选严格目录检查缺少安装前的实体仓根')
  assert.equal(binding.workspaceRoot, buildChecks.binding.workspaceRoot, '目录与构建检查的实体仓根不一致')
  const contractSha256 = historical ? binding.contractSha256 : directoryContractSha256()
  assert.match(contractSha256, /^[a-f0-9]{64}$/, '候选目录合同摘要无效')
  assert.equal(binding.contractSha256, contractSha256, '候选严格目录检查的合同摘要与签发版本不符')
  const rules = candidateDirectoryRulesFor(paths)
  const required = [workspaceDirectoryReport, ...rules.map(directoryRuleReport)].sort()
  assert.deepEqual(Object.keys(binding.reports ?? {}).sort(), required, '候选严格目录检查原件集合不全')
  const raw = (label: string) => {
    const path = join(directory, 'evidence', `${label}.json`)
    buildChecks.identities.push([path, fileIdentity(regularFile(path))])
    const bytes = readReport(path)
    assert.equal(digest(bytes), binding.reports[label], `候选严格目录检查 ${label} 原件摘要不符`)
    return bytes
  }
  const scope = { workspaceRoot: binding.workspaceRoot, contractSha256, commits, paths, directoryLayoutVersion: snapshot.directoryLayoutVersion,
    checkerVersion: buildChecks.binding.checkerVersion, createdAt: manifest.createdAt, finishedAt: Date.parse(manifest.finishedAt) }
  const workspaceReport = raw(workspaceDirectoryReport)
  const pluginSources = verifyWorkspaceDirectoryReport(workspaceReport, scope)
  const frozenLfxDirectories = historical ? undefined : requireFrozenLfxDirectoryList(binding.frozenLfxDirectories)
  if (frozenLfxDirectories) {
    const scan = JSON.parse(workspaceReport.toString('utf8'))
    assert.deepEqual(requireFrozenLfxDirectoryList(scan.frozenLfxDirectories), frozenLfxDirectories, '实体目录原件与候选冻结编排范围不同')
    const directories = scan.delegated.filter((row: any) => row?.ownerId === 'frozen-lfx-sources').map((row: any) => row.path).sort()
    assert.deepEqual(directories, frozenLfxDirectories.map(path => `${paths.data}/${path}`), '候选扫描缺少对应的冻结组合目录')
  }
  for (const rule of rules) {
    const label = directoryRuleReport(rule)
    const result = verifySourceDirectoryReport(raw(label), rule, scope)
    assert.deepEqual(result.checker, buildChecks.checker, `${label} 的检查器版本或环境与构建前检查不同`)
    recordCandidateWorktree(buildChecks.worktrees, rule.repository, result.worktreeSha256, label)
  }
  return { binding, pluginSources, frozenLfxDirectories, contractSha256 }
}

async function verifyCandidatePluginPublications(root: string, directory: string, candidate: ReturnType<typeof readReleaseCandidate>,
  buildChecks: ReturnType<typeof verifyCandidateBuildChecks>, directoryChecks: ReturnType<typeof verifyCandidateDirectories>, historical?: boolean) {
  if (!candidate.paths.platform_plugins) return undefined
  const expected = candidate.snapshot.pluginPublications
  assert.ok(expected?.schemaVersion === 1 && directoryChecks.pluginSources, '七仓候选缺少两仓正式发布的插件原件')
  const published = await verifyPluginPublications(root, join(directory, 'evidence'), buildChecks.locked.pluginSources,
    directoryChecks.pluginSources.packages, directoryChecks.pluginSources.publishedCommits)
  const binding = bindPluginConsumers(published, buildChecks.locked.pluginSources, directoryChecks.pluginSources.packages)
  const { businessCopiesSha256, ...previousBinding } = binding
  const historicalCopyPolicy = historical && !Object.hasOwn(expected, 'businessCopiesSha256')
  if (!historicalCopyPolicy) assert.equal(businessCopiesSha256, expected.businessCopiesSha256, '候选业务插件消费规则与打包时不同')
  const frozenBinding = historicalCopyPolicy ? previousBinding : binding
  assert.deepEqual(frozenBinding, expected, '七仓候选插件发布原件与预检时的信任、制品、测试或选装绑定不同')
  buildChecks.identities.push(...published.identities)
  return { binding: frozenBinding, published }
}

function readJourneyReport(reportPath: string, candidate: ReturnType<typeof readReleaseCandidate>, pluginMedia?: PluginReleaseMedia) {
  const { release, manifest, manifestBytes, snapshot, commits } = candidate
  assert.match(reportPath, /\.json$/i, '须传入 journeys 的 JSON 报告路径')
  const reportBytes = readReport(reportPath)
  const report = JSON.parse(reportBytes.toString('utf8'))
  assert.ok(report?.schemaVersion === 3 && report.journeyContractVersion === journeyContractVersion && report.suite === 'journeys',
    '须使用当前 01 至 12 必验合同的 journeys 报告')
  assert.equal(report.state, 'pass', '核心用户旅程尚未全部通过')
  assert.ok(uuidPattern.test(report.runId ?? '') && digestPattern.test(report.inputSha256 ?? ''), '报告运行 ID 或输入摘要无效')
  const started = Date.parse(report.startedAt), finished = Date.parse(report.finishedAt)
  assert.ok(started >= Date.parse(manifest.finishedAt) && finished >= started && finished <= Date.now(), '验收须在候选打包完成后运行')
  const manifestSha256 = digest(manifestBytes), archiveSha256 = release.artifact.sha256
  assert.ok(digestPattern.test(archiveSha256 ?? ''), '候选平台 ZIP 摘要无效')
  assert.equal(report.batch?.release?.id, manifest.id, '验收报告对应不同候选批次')
  assert.equal(report.batch.release.manifestSha256, manifestSha256, '验收报告对应不同发布清单摘要')
  assert.equal(report.batch.release.archiveSha256, archiveSha256, '验收报告对应不同平台 ZIP 摘要')
  assert.deepEqual(report.batch.release.repositories, manifest.repositories, '验收报告的仓库来源与候选不符')
  assert.deepEqual(report.batch.release.image, manifest.image, '验收报告的 Runtime 镜像与候选不符')
  assert.equal(report.batch.release.environment, snapshot.environment, '验收报告批次环境与候选不符')
  assert.equal(report.batch.release.arch, snapshot.arch, '验收报告批次架构与候选不符')
  assert.equal(report.batch.release.directoryLayoutVersion, snapshot.directoryLayoutVersion, '验收报告目录合同与候选不符')
  assert.equal(report.options?.environment, snapshot.environment, '验收目标环境与候选不符')
  const testedArch = report.environment?.arch === 'x64' ? 'amd64' : report.environment?.arch
  assert.equal(testedArch, snapshot.arch, '验收目标架构与候选不符')
  assert.ok(typeof report.online?.workspace === 'string' && report.online.workspace, '验收报告缺少实际隔离工作区')
  verifyJourneyInstallationSources(report.online, commits, pluginMedia)
  return { report, reportBytes, finished, manifestSha256, archiveSha256 }
}

function bindJourneyEvidence(root: string, evidenceDirectory: string, expectedEvidence: Map<string, string>,
  { report, finished, archiveSha256 }: ReturnType<typeof readJourneyReport>, manifest: ReturnType<typeof readReleaseCandidate>['manifest']) {
  assert.ok(Array.isArray(report.journeyChain) && report.journeyChain.length === journeyContract.length, '同批报告须保留 12 份单项原件')
  assert.equal(report.options?.agent, journeyAgentId, '同批报告的业务智能体与旅程合同不符')
  let previousFinished = Date.parse(report.startedAt)
  let previous: ReturnType<typeof readPassedJourneyReport> | undefined
  let installation: ReturnType<typeof readConfigurationHandoff> | undefined
  for (const [index, { id }] of journeyContract.entries()) {
    const entry = report.journeyChain[index]
    const name = `stages/${id}.json`
    assert.ok(entry?.id === id && entry.report === name && digestPattern.test(entry.sha256), `同批单项报告身份无效 ${id}`)
    const child = readPassedJourneyReport(root, join(evidenceDirectory, name), id, journeyContractVersion)
    assert.deepEqual(child.report.batch?.release, report.batch.release, '单项报告未绑定同一候选和离线包')
    assert.equal(child.report.options?.agent, journeyAgentId, '单项报告智能体不符')
    assert.deepEqual(child.phase.checkpoints[0].evidence, [proofPath(id)], '单项未提供指定主路径原件')
    assert.equal(child.sha256, entry.sha256, `同批单项报告摘要不一致 ${id}`)
    assert.equal(child.runId, entry.runId, `同批单项运行 ID 不一致 ${id}`)
    const start = Date.parse(child.report.startedAt), end = Date.parse(child.report.finishedAt)
    assert.ok(start >= previousFinished && end >= start && end <= finished, `同批单项执行时间不一致 ${id}`)
    previousFinished = end
    if (id === '01') {
      installation = readConfigurationHandoff(root, child.path, journeyContractVersion)
      assert.equal(installation.releaseId, manifest.id, '同批安装对应不同候选批次')
      assert.equal(installation.archiveSha256, archiveSha256, '同批安装对应不同平台 ZIP')
      assert.equal(installation.workspaceId, report.online.workspace, '同批安装对应不同隔离工作区')
    } else verifyJourneyChainHandoff(root, id, child.report, previous!, installation!)
    previous = child
    for (const [position, checkpoint] of child.phase.checkpoints.entries()) {
      const merged = report.journeys[index].checkpoints[position]
      assert.equal(merged.id, checkpoint.id, `同批单项检查编号不一致 ${id}`)
      const paths = checkpoint.evidence.map((path: string) => `stages/${id}.logs/${child.runId}/${path}`)
      assert.deepEqual(merged.evidence, paths, `同批单项证据路径不一致 ${id}`)
      for (const [proof, path] of paths.entries()) assert.equal(expectedEvidence.get(path), child.report.evidenceSha256?.[checkpoint.evidence[proof]],
        `同批单项证据摘要未与汇总绑定 ${id}`)
    }
    expectedEvidence.set(name, entry.sha256)
    expectedEvidence.set(relative(evidenceDirectory, join(child.directory, 'report.json')), entry.sha256)
  }
  bindMcpAddressRestoration(evidenceDirectory, expectedEvidence, report)
}

function bindMcpAddressRestoration(evidenceDirectory: string, expectedEvidence: Map<string, string>, report: ReturnType<typeof readJourneyReport>['report']) {
  const switchPath = `stages/02.logs/${report.journeyChain[1].runId}/configuration/models-and-mcp.json`
  const models = report.journeys[1].checkpoints.find((check: { id: string }) => check.id === 'models-and-mcp')
  assert.ok(models?.evidence.includes(switchPath), '同批旅程须保留 MCP 地址切换回执')
  const { businessMock } = JSON.parse(readFileSync(checkpointEvidence(evidenceDirectory, switchPath), 'utf8'))
  const restore = report.mcpAddressRestore
  const name = 'mcp-address-restoration.json'
  assert.ok(restore?.state === 'pass' && restore.evidence === name && digestPattern.test(restore.sha256), '同批旅程须完成 MCP 地址恢复')
  const evidence = JSON.parse(readFileSync(checkpointEvidence(evidenceDirectory, name), 'utf8'))
  assert.ok(businessMock && evidence.state === 'pass' && evidence.workspaceId === report.online.workspace && evidence.workspaceId === businessMock.workspaceId
    && digestPattern.test(evidence.originalSha256) && evidence.originalSha256 === businessMock.originalSha256
    && digestPattern.test(evidence.mockSha256) && evidence.mockSha256 === businessMock.mockSha256 && evidence.mockSha256 === businessMock.readbackSha256
    && evidence.readbackSha256 === evidence.originalSha256
    && digestPattern.test(evidence.runtimeProjectionRevision), 'MCP 地址恢复回执与原始配置或隔离工作区不符')
  expectedEvidence.set(name, restore.sha256)
}

async function verifyStandaloneFiles(directory: string, manifest: any,
  standalone: { archive: string; sha256: string; installerSha256: string }) {
  const fileIdentities: Array<[string, number[]]> = []
  assert.ok(isAbsolute(standalone.archive) && standalone.archive.endsWith('.zip'), '缺少验收用独立包路径')
  const installer = join(dirname(standalone.archive), 'install.sh')
  for (const [path, expected] of [[standalone.archive, standalone.sha256], [installer, standalone.installerSha256]]) {
    const measured = await fileDigest(path)
    assert.equal(measured.sha256, expected, '独立离线 ZIP 或安装器实际摘要不符')
    fileIdentities.push([path, measured.identity])
  }
  const checksumPath = standalone.archive + '.sha256'
  regularFile(checksumPath)
  assert.equal(readFileSync(checksumPath, 'utf8').trim().split(/\s+/)[0], standalone.sha256, '独立 ZIP 随包摘要不一致')
  const listed = manifest.artifacts.find((item: any) => item.path === relative(directory, standalone.archive))
  if (listed) assert.equal(listed.sha256, standalone.sha256, '独立包与候选清单不符')
  return fileIdentities
}

async function verifyRuntimeZip(archive: string, entry: string, expected: string, platform = false) {
  const excluded = platform ? platformHostStatePaths.map(path => `${bundlePaths.data}/${path}`) : []
  const select = (name: string) => {
    assert.ok(!excluded.some(path => name === path || name.startsWith(path + '/')), `平台 ZIP 携带打包机的现场状态：${name}`)
    return name === entry ? Number.MAX_SAFE_INTEGER : undefined
  }
  const files = await readSelectedZipFiles(archive, select, async (_name, stream) => {
    const hash = createHash('sha256')
    for await (const chunk of stream) hash.update(chunk)
    assert.equal(hash.digest('hex'), expected, `ZIP 内 Runtime 归档与冻结原件不同：${archive}`)
  })
  assert.ok(files.has(entry), `ZIP 缺少锁定的 Runtime 原件：${entry}`)
}

function issueReceipt(root: string, directory: string, binding: Record<string, unknown>, finished: number, dryRun?: boolean) {
  const receipt = join(directory, 'evidence', 'journey-acceptance.json')
  assert.ok(lstatSync(dirname(receipt), { throwIfNoEntry: false })?.isDirectory() && realpathSync(dirname(receipt)) === dirname(receipt),
    '候选批次缺少本地证据目录')
  const existing = existingReceipt(receipt, binding, finished)
  if (existing || dryRun) return { receipt, dryRun: Boolean(dryRun), accepted: existing ?? null }

  // 同一次运行可重复签发，其他回执不能被并发写入覆盖。
  const accepted = { ...binding, acceptedAt: new Date().toISOString() }
  try { writePersistentOutput(root, receipt, JSON.stringify(accepted, null, 2) + '\n', true) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const current = existingReceipt(receipt, binding, finished)
    assert.ok(current, '并发签发期间正式发布回执消失，请重新核对')
    return { receipt, dryRun: false, accepted: current }
  }
  return { receipt, dryRun: false, accepted }
}

export async function verifyCandidateEvidence(root: string, directory: string, candidate: ReturnType<typeof readReleaseCandidate>, historical?: boolean) {
  const buildChecks = verifyCandidateBuildChecks(directory, candidate, historical)
  if (candidate.snapshot.schemaVersion === 2) {
    const receipt = candidate.manifest.resilience
    assert.equal(receipt.report, releaseResilienceReport, '候选韧性报告路径不符')
    const path = join(directory, releaseResilienceReport)
    buildChecks.identities.push([path, fileIdentity(regularFile(path))])
    const bytes = readReport(path)
    assert.equal(digest(bytes), receipt.sha256, '候选韧性报告原件摘要不一致')
    const issue = resilienceReportIssue(JSON.parse(bytes.toString('utf8')), candidate.commits.platform, candidate.snapshot.image.id, historical)
    assert.equal(issue, undefined, issue)
    if (!historical) {
      const sourcePath = resilienceSourcePath(path)
      buildChecks.identities.push([sourcePath, fileIdentity(regularFile(sourcePath))])
      const sourceBytes = readReport(sourcePath)
      assert.equal(digest(sourceBytes), receipt.sourceReceiptSha256, '候选韧性来源回执原件摘要不一致')
      verifyResilienceSourceReceipt(sourceBytes, candidate.manifest.repositories, candidate.snapshot.image.id, receipt.sha256)
    }
  }
  const directoryChecks = verifyCandidateDirectories(directory, candidate, buildChecks, historical)
  const pluginPublications = await verifyCandidatePluginPublications(root, directory, candidate, buildChecks, directoryChecks, historical)
  return { buildChecks, directoryChecks, pluginPublications: pluginPublications?.binding, signedPlugins: pluginPublications?.published }
}

async function checkCandidateArchive(directory: string, artifact: { path: string; size: number; sha256: string },
  runtime: { entry: string; sha256: string }, plugins: PluginReleaseMedia, verifyBusiness: (path: string) => Promise<unknown>, agent?: string) {
  const path = resolve(directory, artifact.path)
  assert.ok(isWithin(directory, path), '候选 ZIP 须位于本批目录')
  const sidecar = path + '.sha256'
  regularFile(sidecar)
  assert.equal(readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0], artifact.sha256, '候选 ZIP 随包摘要不一致')
  assert.equal(regularFile(path).size, artifact.size, '候选 ZIP 大小与清单不同')
  const measured = await fileDigest(path)
  assert.equal(measured.sha256, artifact.sha256, '候选 ZIP 实际摘要与清单不同')
  await verifyRuntimeZip(path, runtime.entry, runtime.sha256, agent === undefined)
  await verifyPluginReleaseArchive(path, plugins, agent)
  await verifyBusiness(path)
  assert.deepEqual(fileIdentity(regularFile(path)), measured.identity, '预检期间候选 ZIP 发生变化')
  return { path: artifact.path, sha256: measured.sha256 }
}

type ConsumedPlugins = ReturnType<typeof verifyBusinessPluginConsumption>

async function businessConsumptionSource(archive: string, publication: VerifiedPublication): Promise<BusinessPluginSource> {
  const prefix = bundlePaths.business + '/'
  const metadata = new Map<string, Buffer>()
  const harness = /^agents\/([a-z0-9]+(?:-[a-z0-9]+)*)\/harness\.yaml$/u
  const rules = Object.entries(businessPluginCopyRules(publication))
  const pluginFiles = new Map(rules.map(([agent, groups]) => [agent, new Set(Object.keys(groups))]))
  const generators = new Set(rules.flatMap(([, groups]) => Object.values(groups).flatMap(rule =>
    rule && 'generator' in rule ? [rule.generator.path] : [])))
  const declaration = /^agents\/([^/]+)\/dsh-home\/profiles\/(?:web|sdk)\/harness-bundle\/plugins\/(.+)$/u
  await readSelectedZipFiles(archive, name => {
    if (!name.startsWith(prefix)) return
    const path = name.slice(prefix.length)
    const match = declaration.exec(path)
    if (generators.has(path) || harness.test(path)
      || match && (match[2] === 'artifacts.json' || pluginFiles.get(match[1])?.has(match[2]))) return 1024 * 1024
  }, async (name, stream) => {
    const bytes: Buffer[] = []
    for await (const chunk of stream) bytes.push(chunk)
    metadata.set(name.slice(prefix.length), Buffer.concat(bytes))
  })
  return { agents: [...metadata.keys()].flatMap(path => harness.exec(path)?.[1] ?? []), read: path => metadata.get(path) }
}

async function verifyConsumedPluginFiles(archive: string, files: ConsumedPlugins, agent?: string) {
  const selected = files.filter(file => !agent || file.agent === agent)
  const requests = new Map<string, { bytes: number; sha256: string }>()
  const inline = (file: ConsumedPlugins[number]) => agent ? 'harness/' + file.path.split('/').slice(2).join('/') : bundlePaths.business + '/' + file.path
  const stored = (file: ConsumedPlugins[number]) => businessArtifactMediaDirectory + '/' + file.sha256
  for (const file of selected) {
    requests.set(inline(file), file)
    if (!agent) requests.set(stored(file), file)
  }
  const seen = await readSelectedZipFiles(archive, name => requests.get(name)?.bytes, async (name, stream, size) => {
    const expected = requests.get(name)!
    assert.equal(size, expected.bytes, `介质中的业务插件大小与签名归档不同：${name}`)
    const hash = createHash('sha256')
    for await (const part of stream) hash.update(part)
    assert.equal(hash.digest('hex'), expected.sha256, `介质中的业务插件与签名归档不同：${name}`)
  })
  for (const file of selected) assert.ok(seen.has(inline(file)) || !agent && seen.has(stored(file)), `介质缺少签名业务插件：${file.path}`)
}

export async function verifyPlatformPluginConsumption(root: string, path: string, signed: VerifiedPublication) {
  const source = await businessConsumptionSource(path, signed)
  const files = verifyBusinessPluginConsumption(root, source, signed)
  await verifyConsumedPluginFiles(path, files)
  return files
}

type ExpectedCandidate = {
  repositories: unknown; kind: string; agent?: string; agentPlatformUrl?: string; journeyStandalone: boolean
  environment: string; arch: string; config: unknown; runtime: unknown; assetContract: unknown; image: unknown
}

export async function preflightRelease(root: string, releaseDirectory: string, progress?: (message: string) => void,
  expected?: ExpectedCandidate) {
  const directory = resolve(root, releaseDirectory)
  const candidate = readReleaseCandidate(root, directory)
  assert.equal(candidate.snapshot.schemaVersion, 2, '候选预检须使用新版 Runtime 和插件来源锁')
  const { manifest, snapshot, release, manifestPath, manifestBytes, snapshotPath, snapshotBytes } = candidate
  if (expected) assert.ok(isDeepStrictEqual({
    repositories: manifest.repositories, kind: manifest.kind, agent: manifest.agent, agentPlatformUrl: manifest.agentPlatformUrl,
    journeyStandalone: Boolean(manifest.journeyStandalone), environment: snapshot.environment, arch: snapshot.arch,
    config: snapshot.config, runtime: snapshot.runtime, assetContract: snapshot.assetContract, image: snapshot.image,
  }, expected), '候选双包与本次任务冻结的来源或打包选项不一致')
  progress?.('正在核对七仓来源和插件原件')
  const { buildChecks, directoryChecks, pluginPublications, signedPlugins } = await verifyCandidateEvidence(root, directory, candidate)
  assert.ok(pluginPublications && signedPlugins, '缺少已核验的插件原件')
  const images = snapshot.image.archiveSha256
  progress?.('正在核对实际平台 ZIP')
  let consumed: ConsumedPlugins = []
  const artifacts = [await checkCandidateArchive(directory, release.artifact,
    { entry: `${bundlePaths.images}/${runtimeArchiveName}`, sha256: images }, pluginPublications,
    async path => { consumed = await verifyPlatformPluginConsumption(root, path, signedPlugins) })]
  if (manifest.kind === 'all') {
    const standalone = manifest.artifacts.filter((item: { path: string }) => /^agent-bundles\/[^/]+\.zip$/u.test(item.path))
    assert.equal(standalone.length, 1, '联合候选缺少唯一的独立 ZIP')
    assert.ok(typeof manifest.agent === 'string' && manifest.agent.length, '联合候选须声明独立智能体')
    progress?.('正在核对实际独立 ZIP')
    artifacts.push(await checkCandidateArchive(directory, standalone[0], { entry: `images/${runtimeArchiveName}`, sha256: images },
      pluginPublications, path => verifyConsumedPluginFiles(path, consumed, manifest.agent), manifest.agent))
  }
  assert.ok(manifestBytes.equals(readFileSync(manifestPath)) && snapshotBytes.equals(readFileSync(snapshotPath)), '候选清单在预检期间发生变化')
  for (const [path, identity] of buildChecks.identities) {
    assert.deepEqual(fileIdentity(regularFile(path)), identity, `预检材料发生变化：${path}`)
  }
  return { status: 'passed', releaseId: manifest.id, sourceSha256: manifest.sourceSha256, image: snapshot.image, artifacts,
    buildCheckEvidence: buildChecks.binding, directoryCheckEvidence: directoryChecks.binding, pluginPublications }
}

export async function acceptRelease(options: { root: string; release: string; report: string; dryRun?: boolean; historical?: boolean; progress?: (message: string) => void }) {
  options.progress?.('正在核对候选批次和完整旅程报告')
  const root = realpathSync(options.root)
  const directory = resolve(root, options.release)
  assert.ok(!options.historical || options.dryRun, '历史批次仅支持 --historical --dry-run 复核')
  const candidate = readReleaseCandidate(root, directory, { historical: options.historical })
  const { release, manifest, manifestPath, manifestBytes, snapshot, snapshotPath, snapshotBytes, commits } = candidate
  if (snapshot.schemaVersion !== 2 && !options.dryRun) throw Error('历史候选仅供复核，当前签发需要新版工作区锁')
  const { buildChecks, directoryChecks, pluginPublications, signedPlugins } = await verifyCandidateEvidence(root, directory, candidate, options.historical)
  const reportPath = resolve(root, options.report)
  const journey = readJourneyReport(reportPath, candidate, pluginPublications)
  const { report, reportBytes, finished, manifestSha256, archiveSha256 } = journey

  const evidenceDirectory = join(reportPath.replace(/\.json$/i, '.logs'), report.runId)
  assert.ok(typeof report.evidence === 'string' && resolve(root, report.evidence) === evidenceDirectory,
    '验收报告的运行证据目录与报告路径或运行 ID 不一致')
  const archivedReport = join(evidenceDirectory, 'report.json')
  assert.ok(reportBytes.equals(readReport(archivedReport)), '验收报告与同次运行的原始报告不一致')
  const checkpointFiles = verifiedCheckpoints(report)
  assert.deepEqual(Object.keys(report.evidenceSha256 ?? {}).sort(), checkpointFiles, '报告须固定所有必验检查项的证据摘要')
  const expectedEvidence = new Map<string, string>(checkpointFiles.map(file => [file, report.evidenceSha256[file]]))
  bindJourneyEvidence(root, evidenceDirectory, expectedEvidence, journey, manifest)
  options.progress?.(`正在校验 ${expectedEvidence.size} 份同批验收证据的 SHA-256 摘要`)
  const evidence: Array<[string, string]> = []
  const fileIdentities: Array<[string, number[]]> = [...buildChecks.identities]
  for (const [file, expected] of expectedEvidence) {
    const path = resolve(evidenceDirectory, file)
    assert.ok(isWithin(evidenceDirectory, path) && relative(evidenceDirectory, path) === file && file !== 'report.json',
      `检查项证据须引用本次运行目录内的独立文件 ${file}`)
    assert.ok(regularFile(path).size > 0, `检查项证据为空 ${file}`)
    const { sha256, identity } = await fileDigest(path)
    assert.equal(expected, sha256, `${report.evidenceSha256[file] ? '必验检查项证据' : '同批单项报告'}与报告摘要不一致 ${file}`)
    evidence.push([file, sha256])
    fileIdentities.push([path, identity])
  }
  verifyCoreProof(evidenceDirectory, report.journeyChain, report.batch.release, report.online.workspace,
    { verifyFrozenOwners: true, frozenLfxDirectories: directoryChecks.frozenLfxDirectories,
      layoutSha256: directoryChecks.contractSha256, pluginMedia: pluginPublications })
  const standalone = report.batch.release.standalone
  fileIdentities.push(...await verifyStandaloneFiles(directory, manifest, standalone))
  const sidecar = `${release.archive}.sha256`
  regularFile(sidecar)
  const sidecarBytes = readFileSync(sidecar)
  assert.equal(sidecarBytes.toString('utf8').trim().split(/\s+/)[0], archiveSha256, '平台 ZIP 随包摘要不一致')
  assert.equal(regularFile(release.archive).size, release.artifact.size, '平台 ZIP 大小与候选清单不一致')
  options.progress?.('正在流式校验平台 ZIP 的 SHA-256 摘要')
  const media = await fileDigest(release.archive)
  assert.equal(media.sha256, archiveSha256, '平台 ZIP 实际摘要与候选清单不一致')
  fileIdentities.push([release.archive, media.identity])
  if (snapshot.schemaVersion === 2) {
    const expected = snapshot.image.archiveSha256
    assert.equal(standalone.runtimeSha256, expected, '独立包验收记录与锁定 Runtime 归档不同')
    await verifyRuntimeZip(release.archive, `${bundlePaths.images}/${runtimeArchiveName}`, expected, !options.historical)
    await verifyRuntimeZip(standalone.archive, `images/${runtimeArchiveName}`, expected)
  }
  if (pluginPublications) {
    await verifyPluginReleaseArchive(release.archive, pluginPublications)
    await verifyPluginReleaseArchive(standalone.archive, pluginPublications, journeyAgentId)
    if (!options.historical) {
      assert.ok(signedPlugins, '缺少签名业务插件原件')
      const consumed = await verifyPlatformPluginConsumption(root, release.archive, signedPlugins)
      await verifyConsumedPluginFiles(standalone.archive, consumed, journeyAgentId)
    }
  }
  options.progress?.('正在复核包与验收证据的发布绑定')
  assert.ok(sidecarBytes.equals(readFileSync(sidecar)), '签发过程中平台 ZIP 随包摘要发生变化')
  assert.ok(manifestBytes.equals(readFileSync(manifestPath)) && snapshotBytes.equals(readFileSync(snapshotPath)),
    '签发过程中候选发布清单或配置快照发生变化')
  assert.ok(reportBytes.equals(readReport(reportPath)) && reportBytes.equals(readReport(archivedReport)),
    '签发过程中验收报告发生变化')
  for (const [path, identity] of fileIdentities) {
    assert.deepEqual(fileIdentity(regularFile(path)), identity, `签发过程中验证过的文件发生变化 ${path}`)
  }

  const binding = { schemaVersion: 1, journeyContractVersion, releaseId: manifest.id, runId: report.runId,
    inputSha256: report.inputSha256, reportSha256: digest(reportBytes), manifestSha256, archiveSha256, sourceSha256: manifest.sourceSha256,
    standaloneSha256: standalone.sha256, runtimeArchiveSha256: standalone.runtimeSha256, archive: release.artifact.path, environment: snapshot.environment, arch: snapshot.arch, runtimeImage: manifest.image.id,
    workspace: report.online.workspace, repositories: commits, buildCheckEvidence: buildChecks.binding, directoryCheckEvidence: directoryChecks.binding,
    ...(pluginPublications && { pluginPublications }), evidence: Object.fromEntries(evidence) }
  return issueReceipt(root, directory, binding, finished, options.dryRun)
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: 'string' }, report: { type: 'string' },
    'preflight': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, historical: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) {
    console.log('tools/hep-lab release --release <候选批次目录> --preflight\ntools/hep-lab release --release <候选批次目录> --report <journeys报告.json> [--dry-run [--historical]]')
    return
  }
  assert.ok(values.release, '须指定 --release 候选批次目录')
  if (values.preflight) assert.ok(!values.report && !values['dry-run'] && !values.historical, '--preflight 仅核对当前候选的构建与介质原件')
  else assert.ok(values.report, '正式发布须指定 --report journeys 报告')
  let stage = '', started = performance.now()
  const progress = (message: string) => {
    stage = message
    started = performance.now()
    console.error(`hep-lab release ${stage}`)
  }
  const heartbeat = setInterval(() => {
    const seconds = Math.floor((performance.now() - started) / 1000)
    if (stage && seconds >= 15) console.error(`hep-lab release ${stage}，已用时 ${seconds} 秒`)
  }, 15_000)
  try {
    if (values.preflight) {
      console.log(JSON.stringify(await preflightRelease(workspaceRoot, values.release, progress), null, 2))
      return
    }
    const result = await acceptRelease({ root: workspaceRoot, release: values.release, report: values.report!,
      dryRun: values['dry-run'], historical: values.historical, progress })
    progress(result.dryRun ? '已完成发布预检' : '正式发布回执已就绪')
    console.log(JSON.stringify(result, null, 2))
  } finally { clearInterval(heartbeat) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`hep-lab: ${error.message}`); process.exitCode = 1 })
}
