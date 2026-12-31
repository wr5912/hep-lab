import { resilienceFixture } from './resilience-fixture.mjs'
import assert from 'node:assert/strict'
import { feedbackSha256, instructionSha256 } from './journey-answer.mts'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { acceptRelease, preflightRelease, readReleaseCandidate, verifyCandidateEvidence } from '../tools/release.mts'
import { candidateBuildChecks, frozenSourceDigest } from '../tools/package.mts'
import { releaseResilienceReport, resilienceSourcePath } from '../tools/resilience-evidence.mts'
import { bindPluginConsumers, verifyPluginPublications } from '../tools/plugin-publication.mts'
import { repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { candidateDirectoryRulesFor, directoryRuleReport, workspaceDirectoryReport } from '../tools/release-directory-evidence.mts'
import { journeyAgentId, journeyContract, journeyContractVersion } from './journey-contract.mts'
import { initialAdministratorCheck, initialAdministrators } from './journey-account.mts'
import { journeyHandoffFields, platformArchiveCheck } from './journey-checks.mts'
import { directoryContractSha256, readJourneyPluginRelease } from './journey-layout.mts'
import { verifyJourneyPluginArchives } from './journey-media.mts'
import { selectRelease } from './deploy.mts'
import { verifyCoreProof, verifyFrozenCompositionDirectories } from './journey-proof.mts'
import { journeyBusinessPluginMedia } from './journey-plugin-runtime.mts'
import { makeTaggedFixture, publicationFixture, writeBusinessCopies } from './plugin-publication-fixture.mjs'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { retainPluginReleaseMedia, stagePluginReleaseMedia } from '../harness-engineering-platform/packages/tooling/hep-deploy/plugin-release-media.mts'
import { pluginArchiveName } from '../harness-engineering-platform/packages/host/hep-context/contracts/plugin-release-media.ts'
import { zipCommand } from '../harness-engineering-platform/packages/tooling/hep-deploy/zip.mts'
import { platformHostStatePaths } from '../harness-engineering-platform/packages/tooling/hep-deploy/state.mts'
import { bundlePaths } from '../harness-engineering-platform/packages/tooling/hep-deploy/bundle-layout.mts'

const digest = value => createHash('sha256').update(value).digest('hex')
const bytes = value => JSON.stringify(value, null, 2) + '\n'
const batchTime = Date.now()
const at = millisecondsAgo => new Date(batchTime - millisecondsAgo).toISOString()
const frozenDirectory = `mcp/compositions/fixture-flow/versions/${'a'.repeat(64)}`

test('冻结组合明确核对合法零项并拒绝双边缺失、重复和跨目录回执', () => {
  const initial = { id: 'initial-install-verification', name: '首次启动安装后正式verify取得真实在线身份', ok: true,
    detail: [{ id: 'frozen-lfx-sources', status: 'ok', paths: [] }] }
  const observed = { delegated: [] }
  verifyFrozenCompositionDirectories({ checks: [initial] }, observed, 'data', [])
  assert.throws(() => verifyFrozenCompositionDirectories({ checks: [initial] }, observed, 'data', [frozenDirectory]), /实际安装目录/)
  assert.throws(() => verifyFrozenCompositionDirectories({ checks: [initial, initial] }, observed, 'data', []), /组件核验原件缺失或重复/)
  initial.detail[0].paths = [frozenDirectory, frozenDirectory]
  assert.throws(() => verifyFrozenCompositionDirectories({ checks: [initial] }, observed, 'data', [frozenDirectory]), /实际安装目录/)
})

function replaceEvidence(report, path) {
  const checkpoint = report.journeys[0].checkpoints[0]
  const previous = checkpoint.evidence[0]
  checkpoint.evidence = [path]
  report.evidenceSha256[path] = report.evidenceSha256[previous]
  if (!report.journeys.some(phase => phase.checkpoints.some(check => check.evidence.includes(previous)))) {
    delete report.evidenceSha256[previous]
  }
}

function pluginFixtureCommit(directory) {
  mkdirSync(directory, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim()
  git('init', '--quiet')
  writeFileSync(join(directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
  git('add', 'pnpm-lock.yaml')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'fixture plugin')
  return git('rev-parse', 'HEAD')
}

function fixture(t, { directoryLayoutVersion, plugins = false, advanceBusinessPlugin = false } = {}) {
  const root = temporaryDirectory(t, 'hep-release-')
  const release = join(root, '.hep/releases/candidate')
  const manifestPath = join(release, 'release.manifest.yaml')
  const zipPath = join(release, 'platform-bundle/platform.zip')
  const reportPath = join(root, 'journeys.json')
  const receiptPath = join(release, 'evidence/journey-acceptance.json')
  const runId = randomUUID()
  const evidence = join(root, 'journeys.logs', runId)
  const archive = join(evidence, 'report.json')
  const media = Buffer.from('platform ZIP fixture')
  const write = (path, value) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, value, { mode: 0o600 })
  }
  const repositoryPaths = { workspace: '.', ...repositoryPathsForLayout(directoryLayoutVersion, plugins) }
  const repositories = Object.fromEntries(Object.entries(repositoryPaths)
    .map(([name, path], index) => [name, { commit: String(index + 1).repeat(40), ...(directoryLayoutVersion && { path }) }]))
  const publishedCommits = {}
  if (plugins) for (const [domain, name] of [['platform', 'platform_plugins'], ['business', 'business_plugins']]) {
    const path = join(root, repositoryPaths[name])
    repositories[name].commit = publishedCommits[domain] = pluginFixtureCommit(path)
    if (domain === 'business' && advanceBusinessPlugin) {
      execFileSync('git', ['-C', path, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '--quiet', '--allow-empty', '-m', 'advance without changing publishable sources'])
      repositories[name].commit = execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    }
  }
  const revisions = Object.fromEntries(Object.entries(repositories).map(([name, value]) => [name, value.commit]))
  const installedRevisions = Object.fromEntries(Object.entries(revisions).filter(([name]) => !name.endsWith('_plugins')))
  const image = { id: 'sha256:' + '1'.repeat(64), fingerprint: 'sha256:' + '2'.repeat(64), arch: 'amd64' }
  const snapshot = { sourceMode: 'committed', arch: 'amd64', environment: 'acceptance-amd64', image, directoryLayoutVersion,
    ...(plugins && { pluginSourceRepositories: true }),
    runtime: { sha256: '3'.repeat(64) }, config: { sha256: '4'.repeat(64), references: [] },
    assetContract: { range: '^1.0.0', schemaId: 'https://example.invalid/business-contract', path: 'contract/asset-contract.v1.schema.json', sha256: '5'.repeat(64) } }
  const configSnapshotSha256 = digest(bytes(snapshot))
  const manifest = { id: 'candidate', status: 'completed', sourceMode: 'committed', createdAt: at(5000), finishedAt: at(3000),
    configSnapshotSha256, sourceSha256: frozenSourceDigest(repositories, configSnapshotSha256), repositories, image,
    resilience: { status: 'verified', commit: revisions.platform },
    artifacts: [{ path: 'platform-bundle/platform.zip', size: media.length, sha256: digest(media) }] }
  const pluginSources = plugins && Object.fromEntries([['platform', 'platform_plugins'], ['business', 'business_plugins']]
    .map(([domain, key]) => [domain, { path: repositoryPaths[key], commit: revisions[key] }]))
  const lock = bytes({ schemaVersion: 1, controlCommit: 'exact', repositories, ...snapshot,
    ...(pluginSources && { pluginSources }) })
  write(join(release, 'workspace.lock.yaml'), lock)
  const reports = Object.fromEntries(candidateBuildChecks.map(id => {
    const repository = id.startsWith('data-') ? 'data' : 'platform'
    const original = bytes({ schema_version: 1, ok: true, checker: { version: '1.0.3', nodeVersion: '24.13.0', platform: 'linux', arch: 'x64' },
      repositories: [{ root: join(root, repositoryPaths[repository]), point: 'B',
        ok: true, grace: false, startedAt: at(4400), finishedAt: at(4000), source: { commit: revisions[repository], dirty: false,
          changedOnly: false, ...(plugins && { worktreeSha256: digest(repository) }) },
        checks: [{ id: id.replace(/^data-/, ''), mode: 'block', status: 'pass', findings: [], accepted: [] }] }] })
    write(join(release, 'evidence', `${id}.json`), original)
    return [id, digest(original)]
  }))
  manifest.buildCheckEvidence = { schemaVersion: 1, workspaceRoot: root, sourceSha256: manifest.sourceSha256, workspaceLockSha256: digest(lock), checkerVersion: '1.0.3', reports,
    exitCodes: Object.fromEntries(candidateBuildChecks.map(id => [id, 0])) }
  const contractSha256 = directoryContractSha256()
  const scan = bytes({ schemaVersion: 1, root, layout: 'workspace', ok: true, issues: [],
    delegated: plugins ? [{ path: join(repositoryPaths.data, frozenDirectory), ownerId: 'frozen-lfx-sources' }] : [],
    ...(plugins && { frozenLfxDirectories: [frozenDirectory] }), commits: revisions,
    checkedAt: at(4500), contractSha256, directoryLayoutVersion,
    ...(plugins && { pluginSources: { platform: revisions.platform_plugins, business: revisions.business_plugins,
      packages: [{ domain: 'platform' }, { domain: 'business' }] } }) })
  write(join(release, 'evidence', `${workspaceDirectoryReport}.json`), scan)
  const directoryReports = Object.fromEntries(candidateDirectoryRulesFor(repositoryPaths).map(rule => {
    const label = directoryRuleReport(rule)
    const original = bytes({ schema_version: 1, ok: true, checker: { version: '1.0.3', nodeVersion: '24.13.0', platform: 'linux', arch: 'x64' },
      repositories: [{ root: join(root, repositoryPaths[rule.repository] ?? '.'), point: 'L', grace: false, ok: true, startedAt: at(4400), finishedAt: at(4000),
        source: { commit: revisions[rule.repository], dirty: false, changedOnly: false, worktreeSha256: digest(rule.repository) },
        checks: [{ id: rule.id, mode: 'block', status: 'pass', accepted: [], findings: [] }] }] })
    write(join(release, 'evidence', `${label}.json`), original)
    return [label, digest(original)]
  }))
  manifest.directoryCheckEvidence = { schemaVersion: 1, sourceSha256: manifest.sourceSha256, workspaceRoot: root, contractSha256,
    ...(plugins && { frozenLfxDirectories: [frozenDirectory] }),
    reports: { ...directoryReports, [workspaceDirectoryReport]: digest(scan) } }
  write(manifestPath, bytes(manifest))
  write(join(release, 'config.snapshot.json'), bytes(snapshot))
  write(zipPath, media)
  write(`${zipPath}.sha256`, digest(media) + '  platform.zip\n')
  mkdirSync(dirname(receiptPath), { recursive: true })
  const evidenceSha256 = {}
  const report = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', state: 'pass', runId, inputSha256: '3'.repeat(64), evidenceSha256,
    evidence: relative(root, evidence), startedAt: at(2000), finishedAt: at(1000), options: { environment: snapshot.environment },
    environment: { arch: 'x64' }, online: { workspace: 'acceptance-workspace', revisions: installedRevisions }, batch: { release: {
      id: manifest.id, manifestSha256: digest(bytes(manifest)), archiveSha256: digest(media), environment: snapshot.environment,
      arch: snapshot.arch, repositories, image, directoryLayoutVersion,
    } }, journeys: journeyContract.map(stage => ({ id: stage.id, title: stage.title, required: true, state: 'pass',
      checkpoints: stage.checkpoints.map(check => {
        const file = `stage-${stage.id}/${check.id}.json`
        const contents = bytes({ test: check.id, result: 'pass' })
        write(join(evidence, file), contents)
        evidenceSha256[file] = digest(contents)
        return { id: check.id, description: check.description, state: 'pass', evidence: [file] }
      }),
    })) }
  const save = () => { write(reportPath, bytes(report)); write(archive, bytes(report)) }
  const fixture = { release, manifestPath, manifest, media, zipPath, reportPath, archive, evidence, receiptPath, report, save, repositoryPaths, publishedCommits,
    run: (dryRun = !plugins, historical = !plugins) => acceptRelease({ root, release, report: reportPath, dryRun, historical }) }
  save()
  return fixture
}

test('正式合并候选固定独立包镜像并核对配置快照与清单', t => {
  const f = fixture(t)
  const snapshotPath = join(f.release, 'config.snapshot.json')
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  const readCandidate = () => readReleaseCandidate(dirname(f.reportPath), f.release, { historical: true })
  const saveCandidate = () => {
    f.manifest.configSnapshotSha256 = digest(bytes(snapshot))
    f.manifest.sourceSha256 = frozenSourceDigest(f.manifest.repositories, f.manifest.configSnapshotSha256)
    writeFileSync(snapshotPath, bytes(snapshot))
    writeFileSync(f.manifestPath, bytes(f.manifest))
  }
  f.manifest.kind = 'all'
  saveCandidate()
  assert.throws(readCandidate, /须共用同一架构、Image ID 和构建指纹/)
  snapshot.agentImage = { ...snapshot.image }
  f.manifest.agentImage = { ...snapshot.agentImage, id: 'sha256:' + '8'.repeat(64) }
  saveCandidate()
  assert.throws(readCandidate, /独立包 Runtime 镜像不一致/)
  f.manifest.agentImage = snapshot.agentImage
  saveCandidate()
  assert.deepEqual(readCandidate().manifest.agentImage, snapshot.agentImage)
})

test('正式发布拒绝缺少同批原件索引的全绿汇总', async t => {
  const f = fixture(t)
  delete f.report.journeyChain
  f.save()
  await assert.rejects(f.run(true), /同批报告须保留 12 份单项原件/)
  await assert.rejects(f.run(), /同批报告须保留 12 份单项原件/)
  assert.equal(existsSync(f.receiptPath), false)
})

test('七仓签发要求构建检查与目录检查对应同一份工作树', async t => {
  const f = fixture(t, { directoryLayoutVersion: 3, plugins: true })
  const label = 'data-C-DEP-07'
  const path = join(f.release, 'evidence', `${label}.json`)
  const report = JSON.parse(readFileSync(path))
  const updateReport = () => {
    const contents = bytes(report)
    writeFileSync(path, contents)
    f.manifest.buildCheckEvidence.reports[label] = digest(contents)
    writeFileSync(f.manifestPath, bytes(f.manifest))
  }
  delete report.repositories[0].source.worktreeSha256
  updateReport()
  await assert.rejects(f.run(true), /data-C-DEP-07 缺少有效的工作树摘要/)
  report.repositories[0].source.worktreeSha256 = digest('other data worktree')
  updateReport()
  await assert.rejects(f.run(true), /C-SSOT-06.data 的 data 工作树与本批其他检查不一致/)
  assert.equal(existsSync(f.receiptPath), false)
})

test('正式发布要求构建检查原件与同一程序提交、锁和检查器版本一致', async t => {
  const f = fixture(t)
  const reportPath = join(f.release, 'evidence/C-CFG-03.json')
  const original = readFileSync(reportPath)
  rmSync(reportPath)
  await assert.rejects(f.run(true), /需要现有普通文件.*C-CFG-03/)
  writeFileSync(reportPath, original, { mode: 0o600 })
  const lockPath = join(f.release, 'workspace.lock.yaml')
  const lock = readFileSync(lockPath)
  writeFileSync(lockPath, Buffer.concat([lock, Buffer.from('\n')]))
  await assert.rejects(f.run(true), /候选工作区锁与构建前检查绑定的摘要不一致/)
  writeFileSync(lockPath, lock)
  const report = JSON.parse(original)
  report.repositories[0].source.commit = 'f'.repeat(40)
  const replace = () => {
    const contents = bytes(report)
    writeFileSync(reportPath, contents)
    f.manifest.buildCheckEvidence.reports['C-CFG-03'] = digest(contents)
    writeFileSync(f.manifestPath, bytes(f.manifest))
  }
  replace()
  await assert.rejects(f.run(true), /C-CFG-03 的程序提交与候选不一致/)
  report.repositories[0].source.commit = f.manifest.repositories.platform.commit
  report.checker.version = '1.0.2'
  replace()
  await assert.rejects(f.run(true), /C-CFG-03 的检查器版本与候选不一致/)
  report.checker.version = f.manifest.buildCheckEvidence.checkerVersion
  report.repositories[0].source.changedOnly = true
  replace()
  await assert.rejects(f.run(true), /C-CFG-03 须在干净程序仓执行 B 点全量检查/)
  report.repositories[0].source.changedOnly = false
  report.repositories[0].checks[0].status = 'warn'
  replace()
  await assert.rejects(f.run(true), /C-CFG-03 缺少通过原件/)
  assert.equal(existsSync(f.receiptPath), false)
})

test('正式发布拒绝缺少工作区严格目录证据、借用检查结果或冻结组合检查失败', async t => {
  const f = fixture(t)
  bindSameBatch(f)
  const binding = f.manifest.directoryCheckEvidence
  const saveManifest = () => writeFileSync(f.manifestPath, bytes(f.manifest))
  delete f.manifest.directoryCheckEvidence
  saveManifest()
  await assert.rejects(f.run(true), /缺少绑定本批次的严格目录检查原件/)
  f.manifest.directoryCheckEvidence = binding
  const label = 'C-SSOT-06.platform_manager_dsh_home', sha = binding.reports[label]
  delete binding.reports[label]
  saveManifest()
  await assert.rejects(f.run(true), /严格目录检查原件集合不全/)
  binding.reports[label] = sha
  const replace = (name, mutate) => {
    const path = join(f.release, 'evidence', `${name}.json`)
    const original = readFileSync(path)
    const report = JSON.parse(original)
    mutate(report)
    const tampered = bytes(report)
    writeFileSync(path, tampered)
    binding.reports[name] = digest(tampered)
    saveManifest()
    return () => { writeFileSync(path, original); binding.reports[name] = digest(original); saveManifest() }
  }
  const restoreRoot = replace(label, report => { report.repositories[0].root = binding.workspaceRoot })
  await assert.rejects(f.run(true), /platform_manager_dsh_home.*严格 L 点检查/)
  restoreRoot()
  const restoreScan = replace(workspaceDirectoryReport, report => { report.ok = false; report.issues = [{ path: '.local' }] })
  await assert.rejects(f.run(true), /工作区实体目录报告缺失、合同摘要不符或存在违规路径/)
  restoreScan()
  const restoreWorktree = replace('C-LFX-01.data', report => { report.repositories[0].source.worktreeSha256 = 'f'.repeat(64) })
  await assert.rejects(f.run(true), /C-LFX-01.data 的 data 工作树与本批其他检查不一致/)
  restoreWorktree()
  replace('C-LFX-01.data', report => {
    report.ok = report.repositories[0].ok = false
    Object.assign(report.repositories[0].checks[0], { status: 'fail', findings: [{ message: '冻结组件校验失败' }] })
  })
  await assert.rejects(f.run(true), /C-LFX-01.data 未通过/)
  assert.equal(existsSync(f.receiptPath), false)
})

test('分离布局的签发依据冻结数据仓路径，拒绝旧布局回执', async t => {
  const f = fixture(t, { directoryLayoutVersion: 3 })
  bindSameBatch(f)
  await assert.rejects(f.run(true, false), /当前签发要求七仓来源/)
  await assert.rejects(f.run(false), /历史批次仅支持/)
  assert.equal((await f.run(true)).accepted, null)
  const label = 'data-C-DEP-07', path = join(f.release, 'evidence', `${label}.json`)
  const report = JSON.parse(readFileSync(path, 'utf8'))
  report.repositories[0].root = join(dirname(f.reportPath), 'manager-workspace/harness-engineering-platform-data')
  writeFileSync(path, bytes(report))
  f.manifest.buildCheckEvidence.reports[label] = digest(bytes(report))
  writeFileSync(f.manifestPath, bytes(f.manifest))
  await assert.rejects(f.run(true), /C-DEP-07\.?.*仓根不符/)
})

test('七仓候选拒绝缺失的插件来源、互换的根和缺失的边界检查原件', async t => {
  const f = fixture(t, { directoryLayoutVersion: 3, plugins: true })
  const read = () => readReleaseCandidate(dirname(f.reportPath), f.release)
  const save = () => writeFileSync(f.manifestPath, bytes(f.manifest))
  assert.equal(Object.keys(read().commits).length, 7)
  const { business_plugins, platform_plugins } = f.manifest.repositories
  delete f.manifest.repositories.business_plugins
  save()
  assert.throws(read, /仓库集合与目录合同不符/)
  f.manifest.repositories.business_plugins = platform_plugins
  save()
  assert.throws(read, /仓库路径与目录合同不符：business_plugins/)
  f.manifest.repositories.business_plugins = business_plugins
  f.manifest.sourceSha256 = frozenSourceDigest(f.manifest.repositories, f.manifest.configSnapshotSha256)
  f.manifest.buildCheckEvidence.sourceSha256 = f.manifest.directoryCheckEvidence.sourceSha256 = f.manifest.sourceSha256
  save()
  delete f.manifest.directoryCheckEvidence.reports['C-EXT-01.business_plugins']
  save()
  await assert.rejects(f.run(true), /严格目录检查原件集合不全/)
})

async function bindPluginPublication(f) {
  const root = dirname(f.reportPath), evidence = join(f.release, 'evidence')
  const { platform_plugins, business_plugins } = f.manifest.repositories
  const { publishedCommits } = f
  const originals = publicationFixture(root, { evidence, platformCommit: publishedCommits.platform, businessCommit: publishedCommits.business })
  const signed = makeTaggedFixture(root, originals, { platform: join(root, platform_plugins.path), business: join(root, business_plugins.path) })
  originals.configuration.pluginPublicationTrust.sshSigningKeys = signed.keys
  originals.saveTrust()
  originals.lock = { ...signed.lock, platform: { ...signed.lock.platform, commit: platform_plugins.commit },
    business: { ...signed.lock.business, commit: business_plugins.commit } }
  const [platform, business] = originals.lock.published.map(item => item.name)
  originals.lock.publicPlatformPackages = [platform]
  originals.lock.consumers = { platform: [platform], management: [platform], [`business:${journeyAgentId}`]: [business] }
  const archived = await verifyPluginPublications(root, evidence, originals.lock, originals.packages, publishedCommits)
  const businessPackage = archived.archives.find(item => item.domain === 'business')
  const platformMedia = join(root, 'platform-media')
  const copy = writeBusinessCopies(join(platformMedia, bundlePaths.business), journeyAgentId, businessPackage)
  const standalonePlugin = join(root, 'agent-media', 'harness', copy.plugin)
  mkdirSync(standalonePlugin, { recursive: true })
  for (const name of copy.files) writeFileSync(join(standalonePlugin, name), readFileSync(join(copy.directory, name)))
  originals.configuration.pluginPublicationTrust.businessCopies = copy.rules
  originals.saveTrust()
  const published = await verifyPluginPublications(root, evidence, originals.lock, originals.packages, publishedCommits)
  const binding = bindPluginConsumers(published, originals.lock, originals.packages)
  const snapshotPath = join(f.release, 'config.snapshot.json'), lockPath = join(f.release, 'workspace.lock.yaml')
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')), locked = JSON.parse(readFileSync(lockPath, 'utf8'))
  f.runtimeMedia = Buffer.from('same Runtime archive fixture')
  const image = { ...snapshot.image, archiveSha256: digest(f.runtimeMedia), buildEvidenceSha256: digest('runtime build receipt') }
  const resilience = bytes(resilienceFixture(f.manifest.repositories.platform.commit, image.id))
  writeFileSync(join(f.release, releaseResilienceReport), resilience, { mode: 0o600 })
  for (const [id, source] of Object.entries(f.manifest.repositories)) source.tree = digest(id).slice(0, 40)
  const sources = Object.fromEntries(Object.entries(f.manifest.repositories)
    .map(([id, { path, commit, tree }]) => [id, { path, commit, tree }]))
  const receipt = bytes({ schemaVersion: 1, sources, runtimeImage: image.id, reportSha256: digest(resilience) })
  writeFileSync(join(f.release, resilienceSourcePath(releaseResilienceReport)), receipt, { mode: 0o600 })
  Object.assign(f.manifest.resilience, { report: releaseResilienceReport, sha256: digest(resilience), sourceReceiptSha256: digest(receipt) })
  snapshot.schemaVersion = 2
  snapshot.image = f.manifest.image = f.report.batch.release.image = image
  snapshot.pluginPublications = binding
  writeFileSync(snapshotPath, bytes(snapshot))
  locked.pluginSources = { ...originals.lock, platform: { ...originals.lock.platform, path: platform_plugins.path },
    business: { ...originals.lock.business, path: business_plugins.path } }
  const lockedBytes = bytes({ ...locked, ...snapshot, repositories: f.manifest.repositories })
  writeFileSync(lockPath, lockedBytes)
  f.manifest.buildCheckEvidence.workspaceLockSha256 = digest(lockedBytes)
  const scanPath = join(evidence, `${workspaceDirectoryReport}.json`), scan = JSON.parse(readFileSync(scanPath, 'utf8'))
  Object.assign(scan.pluginSources, { packages: originals.packages, publishedCommits })
  writeFileSync(scanPath, bytes(scan))
  f.manifest.directoryCheckEvidence.reports[workspaceDirectoryReport] = digest(bytes(scan))
  f.manifest.configSnapshotSha256 = digest(bytes(snapshot))
  const sourceSha256 = frozenSourceDigest(f.manifest.repositories, f.manifest.configSnapshotSha256)
  f.manifest.sourceSha256 = f.manifest.buildCheckEvidence.sourceSha256 = f.manifest.directoryCheckEvidence.sourceSha256 = sourceSha256
  await preparePluginMedia(f, snapshotPath)
  writeFileSync(f.manifestPath, bytes(f.manifest))
  f.report.batch.release.manifestSha256 = digest(bytes(f.manifest))
  f.save()
  return { binding, evidence }
}

async function preparePluginMedia(f, snapshotPath) {
  const root = dirname(f.reportPath)
  const platform = join(root, 'platform-media'), agent = join(root, 'agent-media')
  const platformMedia = stagePluginReleaseMedia(platform, snapshotPath)
  const agentMedia = stagePluginReleaseMedia(agent, snapshotPath, journeyAgentId)
  writeFileSync(join(platform, 'install/manifest.json'), bytes({ pluginMedia: platformMedia }))
  writeFileSync(join(agent, 'manifest.json'), bytes({ pluginMedia: agentMedia, source: { agentId: journeyAgentId } }))
  if (f.runtimeMedia) {
    mkdirSync(join(platform, 'install/images'), { recursive: true })
    mkdirSync(join(agent, 'images'), { recursive: true })
    writeFileSync(join(platform, 'install/images/dsh-runtime.tar'), f.runtimeMedia)
    writeFileSync(join(agent, 'images/dsh-runtime.tar'), f.runtimeMedia)
  }
  await zipCommand(['create', platform, f.zipPath])
  const media = readFileSync(f.zipPath), sha256 = digest(media)
  Object.assign(f.manifest.artifacts[0], { size: media.length, sha256 })
  f.report.batch.release.archiveSha256 = sha256
  writeFileSync(f.zipPath + '.sha256', sha256 + '  platform.zip\n')
  const archive = join(root, 'with-plugins.zip')
  await zipCommand(['create', agent, archive])
  f.standaloneMedia = readFileSync(archive)
  f.standaloneZip = archive
  const program = join(root, 'retained-plugin-program'), data = join(root, 'retained-plugin-data')
  mkdirSync(join(program, '.hep/state'), { recursive: true })
  mkdirSync(data)
  writeFileSync(join(program, '.hep/state/installation.json'), bytes({ pluginMedia: platformMedia }))
  retainPluginReleaseMedia(platform, data, platformMedia)
  f.installedPluginPaths = { program, data }
  f.installedPluginRelease = readJourneyPluginRelease(program, data)
}

test('平台签发预检拒绝在实际介质中混入打包机的目录登记和 Runtime 现场状态', async t => {
  const f = fixture(t, { directoryLayoutVersion: 3, plugins: true })
  await bindPluginPublication(f)
  const root = dirname(f.reportPath)
  const media = join(root, 'platform-media')
  for (const path of platformHostStatePaths) {
    const local = join(media, bundlePaths.data, path)
    mkdirSync(local, { recursive: true })
    writeFileSync(join(local, 'fixture.json'), '{}')
    await zipCommand(['create', media, f.zipPath])
    const actual = readFileSync(f.zipPath), sha256 = digest(actual)
    Object.assign(f.manifest.artifacts[0], { size: actual.length, sha256 })
    writeFileSync(f.manifestPath, bytes(f.manifest))
    writeFileSync(f.zipPath + '.sha256', sha256 + '  platform.zip\n')
    await assert.rejects(preflightRelease(root, f.release), /平台 ZIP 携带打包机的现场状态/)
    rmSync(local, { recursive: true })
  }
})

test('签发预检核对介质中的业务插件和已登记生成入口', async t => {
  const f = fixture(t, { directoryLayoutVersion: 3, plugins: true })
  await bindPluginPublication(f)
  const root = dirname(f.reportPath)
  const media = join(root, 'platform-media')
  const business = join(media, bundlePaths.business)
  const plugins = join(business, 'agents', journeyAgentId, 'dsh-home/profiles/web/harness-bundle/plugins')
  for (const [file, error] of [
    [join(plugins, 'index.js'), /介质中的业务插件与签名归档不同/],
    [join(plugins, 'client.js'), /介质中的业务插件与签名归档不同/],
    [join(business, 'tools/build-client.mjs'), /业务插件生成入口与受信摘要不同/],
  ]) {
    const original = readFileSync(file)
    writeFileSync(file, Buffer.alloc(original.length, 0x61))
    await zipCommand(['create', media, f.zipPath])
    const bytesOnDisk = readFileSync(f.zipPath), sha256 = digest(bytesOnDisk)
    Object.assign(f.manifest.artifacts[0], { size: bytesOnDisk.length, sha256 })
    writeFileSync(f.manifestPath, bytes(f.manifest))
    writeFileSync(f.zipPath + '.sha256', sha256 + '  platform.zip\n')
    await assert.rejects(preflightRelease(root, f.release), error)
    writeFileSync(file, original)
  }
})

test('七仓签发核对安装工作树、双仓签名标签和归档原件', async t => {
  const f = fixture(t, { directoryLayoutVersion: 3, plugins: true })
  await assert.rejects(f.run(true), /缺少两仓正式发布的插件原件/)
  const { binding, evidence } = await bindPluginPublication(f)
  const preview = () => preflightRelease(dirname(f.reportPath), f.release)
  const checked = await preview()
  assert.equal(checked.status, 'passed')
  assert.equal(checked.artifacts[0].sha256, digest(readFileSync(f.zipPath)))
  assert.equal(existsSync(f.receiptPath), false)
  const trustPath = join(dirname(f.reportPath), '.hep/sources.json')
  const trustBytes = readFileSync(trustPath)
  const changedTrust = JSON.parse(trustBytes)
  changedTrust.pluginPublicationTrust.businessCopies[journeyAgentId]['client.SHA256SUMS'].generator.sha256 = 'a'.repeat(64)
  writeFileSync(trustPath, bytes(changedTrust))
  await assert.rejects(preview(), /候选业务插件消费规则与打包时不同/)
  writeFileSync(trustPath, trustBytes)
  const candidate = readReleaseCandidate(dirname(f.reportPath), f.release)
  const { snapshot } = candidate
  const { businessCopiesSha256, ...historicalBinding } = snapshot.pluginPublications
  assert.match(businessCopiesSha256, /^[a-f0-9]{64}$/u)
  const historicalCandidate = { ...candidate, snapshot: { ...snapshot, pluginPublications: historicalBinding } }
  const verify = (historical) => verifyCandidateEvidence(dirname(f.reportPath), f.release, historicalCandidate, historical)
  await assert.rejects(verify(false), /候选业务插件消费规则与打包时不同/)
  assert.deepEqual((await verify(true)).pluginPublications, historicalBinding)
  const expected = { repositories: f.manifest.repositories, kind: f.manifest.kind, agent: f.manifest.agent,
    agentPlatformUrl: f.manifest.agentPlatformUrl, journeyStandalone: Boolean(f.manifest.journeyStandalone),
    environment: snapshot.environment, arch: snapshot.arch, config: snapshot.config, runtime: snapshot.runtime,
    assetContract: snapshot.assetContract, image: snapshot.image }
  const recheck = scope => preflightRelease(dirname(f.reportPath), f.release, undefined, scope)
  assert.equal((await recheck(expected)).status, 'passed')
  const changedSources = structuredClone(expected.repositories)
  changedSources.data.commit = '0'.repeat(40)
  await assert.rejects(recheck({ ...expected, repositories: changedSources }), /与本次任务冻结的来源或打包选项不一致/)
  await assert.rejects(recheck({ ...expected, agent: 'another-agent' }), /与本次任务冻结的来源或打包选项不一致/)
  const resiliencePath = join(f.release, releaseResilienceReport)
  const originalResilience = readFileSync(resiliencePath)
  const wrongRuntime = bytes({ ...JSON.parse(originalResilience), runtimeImage: 'sha256:' + '9'.repeat(64) })
  writeFileSync(resiliencePath, wrongRuntime)
  await assert.rejects(preview(), /韧性报告原件摘要不一致/)
  f.manifest.resilience.sha256 = digest(wrongRuntime)
  writeFileSync(f.manifestPath, bytes(f.manifest))
  await assert.rejects(preview(), /韧性报告的 Runtime Image ID 与候选镜像/)
  writeFileSync(resiliencePath, originalResilience)
  f.manifest.resilience.sha256 = digest(originalResilience)
  writeFileSync(f.manifestPath, bytes(f.manifest))
  const sourcePath = resilienceSourcePath(resiliencePath)
  const originalSource = readFileSync(sourcePath)
  const stale = JSON.parse(originalSource)
  stale.sources.business_agents.commit = '0'.repeat(40)
  const staleSource = bytes(stale)
  writeFileSync(sourcePath, staleSource)
  await assert.rejects(preview(), /韧性来源回执原件摘要不一致/)
  f.manifest.resilience.sourceReceiptSha256 = digest(staleSource)
  writeFileSync(f.manifestPath, bytes(f.manifest))
  await assert.rejects(preview(), /七仓韧性来源与候选不一致：business_agents/)
  stale.sources.business_agents.commit = f.manifest.repositories.business_agents.commit
  stale.sources.business_agents.tree = '0'.repeat(40)
  const wrongTree = bytes(stale)
  writeFileSync(sourcePath, wrongTree)
  f.manifest.resilience.sourceReceiptSha256 = digest(wrongTree)
  writeFileSync(f.manifestPath, bytes(f.manifest))
  await assert.rejects(preview(), /七仓韧性来源与候选不一致：business_agents/)
  writeFileSync(sourcePath, originalSource)
  f.manifest.resilience.sourceReceiptSha256 = digest(originalSource)
  writeFileSync(f.manifestPath, bytes(f.manifest))
  bindSameBatch(f)
  await assert.rejects(f.run(true), /实际安装的插件发布制品与候选不符/)
  const media = f.report.online.pluginRelease = f.installedPluginRelease
  f.save()
  f.report.online.revisions.platform_plugins = f.manifest.repositories.platform_plugins.commit
  f.save()
  await assert.rejects(f.run(true), /实际验收环境仓库提交与候选不符/)
  delete f.report.online.revisions.platform_plugins
  bindSameBatch(f, results => {
    results['01'].frozenSources = []
    results['03'].directoryLayout.delegated.shift()
  })
  await assert.rejects(f.run(true), /缺少冻结组合合同的实际安装目录检查结果/)
  bindSameBatch(f, results => { results['03'].directoryLayout.delegated[0].owner = '更新后的展示名' })
  assert.equal((await f.run(true)).accepted, null)
  bindSameBatch(f, results => { delete results['01'].pluginRelease })
  await assert.rejects(f.run(true), /旅程 01 安装交接的插件发布制品与候选不符/)
  bindSameBatch(f, results => { delete results['03'].pluginRuntime })
  await assert.rejects(f.run(true), /托管运行插件/)
  bindSameBatch(f, results => { results['10'].runtime.pluginRuntime.packages[0].sha256 = digest('other artifact') })
  await assert.rejects(f.run(true), /独立运行插件.*发布制品/)
  bindSameBatch(f, results => { results['10'].runtime.pluginRuntime.packages[0].tree = 'sha256:' + digest('different extracted contents') })
  await assert.rejects(f.run(true), /托管与独立.*实际安装文件/)
  bindSameBatch(f)
  const accepted = await f.run()
  assert.deepEqual(accepted.accepted.pluginPublications, binding)
  assert.deepEqual(new Set(media.packages.map(item => item.commit)),
    new Set([f.manifest.repositories.platform_plugins.commit, f.manifest.repositories.business_plugins.commit]))
  const archive = join(evidence, `${binding.packages[0].sha256}.tgz`)
  const changed = readFileSync(archive)
  changed[0] ^= 1
  writeFileSync(archive, changed)
  await assert.rejects(f.run(), /归档字节与已测 SHA-256 不符/)
  await assert.rejects(preview(), /归档字节与已测 SHA-256 不符/)
})

test('七仓旅程接受同源码的已签发祖先，拒绝来源未获证明或选装不符的 ZIP', async t => {
  const f = fixture(t, { directoryLayoutVersion: 3, plugins: true, advanceBusinessPlugin: true })
  const root = dirname(f.reportPath)
  const verify = archive => verifyJourneyPluginArchives(root, selectRelease(root, f.release, 'amd64'), archive)
  await assert.rejects(verify(f.zipPath), /缺少两仓正式发布的插件原件/)
  const { evidence } = await bindPluginPublication(f)
  assert.notEqual(f.publishedCommits.business, f.manifest.repositories.business_plugins.commit)
  assert.deepEqual(await verify(f.standaloneZip), f.installedPluginRelease)
  await assert.rejects(verify(f.zipPath), /未选装或路径错误的插件/)

  const scanPath = join(evidence, `${workspaceDirectoryReport}.json`)
  const scan = JSON.parse(readFileSync(scanPath, 'utf8'))
  delete scan.pluginSources.publishedCommits
  writeFileSync(scanPath, bytes(scan))
  f.manifest.directoryCheckEvidence.reports[workspaceDirectoryReport] = digest(bytes(scan))
  writeFileSync(f.manifestPath, bytes(f.manifest))
  await assert.rejects(verify(f.standaloneZip), /插件制品须对应冻结源仓、命名空间及提交：business/)

  const { program, data } = f.installedPluginPaths
  const item = f.installedPluginRelease.packages[0]
  const stored = join(data, '.hep/state/artifacts', pluginArchiveName(item.sha256))
  writeFileSync(stored, Buffer.alloc(item.bytes))
  assert.throws(() => readJourneyPluginRelease(program, data), /插件归档实际摘要不符/)
})

test('同批 12 条必验旅程全部通过后才并发幂等签发且不改候选清单', async t => {
  const f = fixture(t, { directoryLayoutVersion: 3, plugins: true })
  await bindPluginPublication(f)
  f.report.online.pluginRelease = f.installedPluginRelease
  bindSameBatch(f)
  const original = readFileSync(f.manifestPath)
  assert.equal((await f.run(true)).accepted, null)
  assert.equal(existsSync(f.receiptPath), false)
  const [first, second] = await Promise.all([f.run(), f.run()])
  assert.deepEqual(first, second)
  assert.equal(first.receipt, f.receiptPath)
  assert.equal(first.accepted.releaseId, f.manifest.id)
  assert.equal(first.accepted.runId, f.report.runId)
  assert.equal(first.accepted.archiveSha256, digest(readFileSync(f.zipPath)))
  assert.equal(first.accepted.manifestSha256, digest(original))
  assert.equal(first.accepted.sourceSha256, f.manifest.sourceSha256)
  assert.deepEqual(first.accepted.buildCheckEvidence, f.manifest.buildCheckEvidence)
  assert.deepEqual(first.accepted.directoryCheckEvidence, f.manifest.directoryCheckEvidence)
  assert.equal(first.accepted.reportSha256, digest(readFileSync(f.reportPath)))
  assert.equal(Object.keys(first.accepted.evidence).length, Object.keys(f.report.evidenceSha256).length + 2 * journeyContract.length + 1)
  assert.deepEqual(JSON.parse(readFileSync(f.receiptPath, 'utf8')), first.accepted)
  assert.deepEqual(readFileSync(f.manifestPath), original)
  assert.ok(readdirSync(dirname(f.receiptPath)).includes('journey-acceptance.json'))
  const evidence = f.report.journeys.at(-1).checkpoints.at(-1).evidence[0]
  writeFileSync(join(f.evidence, evidence), 'changed after acceptance')
  await assert.rejects(f.run(), /必验检查项证据与报告摘要不一致/)
})

test('正式发布要求候选生成时固定的来源模式和摘要', async t => {
  const f = fixture(t)
  writeFileSync(f.manifestPath, bytes({ ...f.manifest, sourceMode: 'working-tree' }))
  await assert.rejects(f.run(), /需要 package --release-candidate/)
  writeFileSync(f.manifestPath, bytes({ ...f.manifest, sourceSha256: '4'.repeat(64) }))
  await assert.rejects(f.run(), /候选来源及打包输入摘要不一致/)
  assert.equal(existsSync(f.receiptPath), false)
})

function bindSameBatch(f, alter = () => {}) {
  const evidenceSha256 = {}
  const root = dirname(f.reportPath)
  const archiveSha256 = f.report.batch.release.archiveSha256
  const workspaceId = f.report.online.workspace
  const releaseId = f.manifest.id
  const installedRoot = join(root, 'private-installation')
  const installedData = join(installedRoot, f.repositoryPaths.data)
  const instanceRoot = join(installedData, '.hep/state/instances/zz-test-host')
  const standaloneRoot = join(root, 'private-standalone/security-operations-expert')
  const contractSha256 = directoryContractSha256()
  const layout = (name, root) => ({ ok: true, layout: name, root, contractSha256, issues: [], delegated: [] })
  const frozen = frozenDirectory
  const hostedLayout = layout('workspace', installedRoot)
  hostedLayout.delegated.push({ path: join(f.repositoryPaths.data, frozen), owner: '冻结组合合同',
    ownerId: 'frozen-lfx-sources', status: 'not_checked' })
  const standaloneLayout = layout('standalone', standaloneRoot)
  const webDirectories = (layoutResult, directory, home, containerId, workspaceWritable = true, taskId = randomUUID()) => {
    const project = join(directory, 'project-workspace')
    const temporary = join(project, '.tmp', taskId), guest = '/work/project/.tmp/' + taskId
    const taskPath = relative(layoutResult.root, temporary)
    layoutResult.delegated.push({ path: relative(layoutResult.root, project), owner: '实例持久任务文件', status: 'not_checked' },
      { path: taskPath, owner: '单次业务任务暂存', status: 'not_checked' })
    const directoryMounts = [
      { Type: 'bind', Source: join(directory, home), Destination: '/var/lib/dsh', RW: true },
      { Type: 'bind', Source: project, Destination: '/work/project', RW: workspaceWritable },
      { Type: 'bind', Source: temporary, Destination: '/tmp', RW: true },
      { Type: 'bind', Source: temporary, Destination: guest, RW: true },
    ]
    const directoryRuntime = { containerId, nativePid: 7, cwd: '/work/project',
      environment: { HOME: '/var/lib/dsh', DSH_HOME: '/var/lib/dsh', DSH_WORKSPACE_PATH: '/work/project',
        DSH_PERMISSION_MODE: workspaceWritable ? 'workspace-write' : 'read-only',
        TMPDIR: guest, TMP: guest, TEMP: guest, XDG_CACHE_HOME: guest + '/xdg-cache' },
      namespaceMounts: directoryMounts.map(({ Destination, RW }) => ({ destination: Destination, writable: RW }))
        .sort((first, second) => first.destination.localeCompare(second.destination)),
      alias: true, hostReadBack: true, marker: 'web-directory-' + randomUUID(), workspaceWrite: workspaceWritable ? 'writable' : 'EROFS',
      registration: { path: taskPath, kind: 'agent', state: 'active', identity: { device: 2, inode: 4, createdAt: 7000 } } }
    return { directoryMounts, directoryRuntime }
  }
  f.report.options.agent = 'security-operations-expert'
  const release = f.report.batch.release, image = release.image
  const parent = release.repositories.business_agents.commit, commit = 'b'.repeat(40)
  const prefix = 'business:' + f.report.options.agent
  const source = prefix + '@' + parent, next = prefix + '@' + commit
  const archive = join(f.release, 'agent-bundles/agent.zip')
  const standaloneMedia = f.standaloneMedia ?? 'agent'
  const standalone = { archive, sourceId: source, sha256: digest(standaloneMedia), installerSha256: digest('installer'), runtimeSha256: f.runtimeMedia ? digest(f.runtimeMedia) : 'd'.repeat(64) }
  release.standalone = standalone
  mkdirSync(dirname(archive), { recursive: true })
  writeFileSync(archive, standaloneMedia)
  writeFileSync(archive + '.sha256', standalone.sha256 + '  agent.zip\n')
  writeFileSync(join(dirname(archive), 'install.sh'), 'installer')
  const mock = { assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false }
  const selection = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
  const finalAnswer = '资产 9106，主机名 mock-app。数据来源：模拟服务。'
  const reply = { sessionId: 'session-a', requestId: 'request-1', messageId: 'answer-1', replySha256: digest(finalAnswer) }
  const instance = (source, label) => ({ name: 'zz-test-host', imageId: image.id, source, containerId: digest(label),
    turn: { sourceId: source, imageId: image.id,
    harnessContainerId: digest(label), replyVerified: true, invocation: 'invoked', disclosed: true, finalAnswer, ...reply, tool: mock } })
  const sample = { caseId: 'U-ASSET-001', casesSha256: digest('case'), evaluationSha256: digest('evaluation'), reviewState: 'pass',
    independentVerdict: 'passed', platformVerdict: 'passed', targetUsage: { targetCalls: 1, calls: 1, unknownReasons: [] },
    nativeJudge: { complete: true, verdict: 'passed' }, image: image.id, imageFingerprint: image.fingerprint,
    actual: { mock, route: selection, finalAnswer, mockMatched: true, callCount: 1, invocation: 'invoked', disclosed: true, outputSha256: digest(finalAnswer) }, verdict: 'passed' }
  const variant = instance(prefix + '/variants/VAR-1@' + 'c'.repeat(40), 'variant')
  Object.assign(variant.turn, { invocation: 'none', modelCalls: 0, workflowReceiptSha256: digest('workflow') })
  const hostedWritable = webDirectories(hostedLayout, instanceRoot, 'dsh-home', digest('original'))
  const readonlyName = 'zz-test-host-readonly', readonlyId = digest('hosted-readonly')
  const hostedReadonly = webDirectories(hostedLayout, join(dirname(instanceRoot), readonlyName), 'dsh-home', readonlyId, false)
  const standaloneTask = randomUUID(), standaloneReadonlyId = digest('standalone-readonly')
  const standaloneWritable = webDirectories(standaloneLayout, standaloneRoot, 'harness/dsh-home', digest('standalone'), true, standaloneTask)
  const standaloneReadonlyLayout = layout('standalone', standaloneRoot)
  const standaloneReadonly = webDirectories(standaloneReadonlyLayout, standaloneRoot, 'harness/dsh-home', standaloneReadonlyId, false, standaloneTask)
  const results = {
    '01': { frozenSources: [{ id: 'frozen-lfx-sources', status: 'ok', paths: [frozen] }], pluginRelease: f.installedPluginRelease },
    '02': { image, selection }, '03': { ...instance(source, 'original'), directoryLayout: hostedLayout, ...hostedWritable,
      readonlyWeb: { name: readonlyName, source, imageId: image.id, containerId: readonlyId, ...hostedReadonly } },
    '04': { edited: true, before: 'before', reloaded: { digest: 'after' }, evaluation: { authoredCase: { id: sample.caseId }, sha256: sample.evaluationSha256 } },
    '05': { ...sample, candidateSha256: digest('original-asset'), source, runId: 'baseline' }, '06': { feedbackId: 'feedback', feedbackSha256, preview: true, ...reply },
    '07': { feedbackId: 'feedback', feedbackSha256, instructionSha256, commit, parent, sourceId: next, platformDigest: 'sha256:' + digest('candidate') },
    '08': { ...sample, candidateSha256: digest('candidate'), source: next, runId: 'candidate', baselineRunId: 'baseline', disclosureChange: '保持' },
    '09': { ...variant, variantId: 'VAR-1', parent: next },
    '10': { source, hosted: digest('original'), arch: 'amd64', installation: { target: standaloneRoot, mode: 'offline', archiveSha256: standalone.sha256 },
      directoryLayout: standaloneLayout,
      installerSha256: standalone.installerSha256, image: { ...image, archiveSha256: standalone.runtimeSha256 },
      runtime: { id: digest('standalone'), sourceId: source, image: image.id, ...standaloneWritable },
      readonlyWeb: { id: standaloneReadonlyId, sourceId: source, image: image.id, directoryLayout: standaloneReadonlyLayout, ...standaloneReadonly },
      business: { replyVerified: true, result: mock } },
    '11': { ...instance(source, 'restarted'), session: { ...reply } },
    '12': { ...instance(next, 'switched'), previous: source },
  }
  const pluginMedia = journeyBusinessPluginMedia(f.installedPluginRelease)
  if (pluginMedia) {
    const packages = pluginMedia.packages.map(({ name, version, sha256 }) => ({ name, version, sha256, tree: 'sha256:' + digest(name) }))
    const observation = (containerId, generation) => ({ containerId, imageId: image.id, generation, packages: structuredClone(packages) })
    const hosted = results['03'], delivery = results['10']
    const hostedGeneration = digest('hosted generation'), standaloneGeneration = digest('standalone generation')
    hosted.pluginRuntime = observation(hosted.containerId, hostedGeneration)
    hosted.readonlyWeb.pluginRuntime = observation(hosted.readonlyWeb.containerId, hostedGeneration)
    delivery.hostedPluginRuntime = structuredClone(hosted.pluginRuntime)
    delivery.runtime.pluginRuntime = observation(delivery.runtime.id, standaloneGeneration)
    delivery.readonlyWeb.pluginRuntime = observation(delivery.readonlyWeb.id, standaloneGeneration)
  }
  alter(results)
  const originalSha256 = 'e'.repeat(64), mockSha256 = 'd'.repeat(64)
  let previous
  const installation = bytes({ state: 'pass', arch: 'amd64', release: { id: releaseId },
    checks: [
      { name: 'ZIP摘要同时匹配发布清单和随包sha256', ok: true, detail: { sha256: archiveSha256 } },
      ...[platformArchiveCheck, '正式外部安装器完整离线准备且未配置自启动',
        'Docker镜像事件连续采集完整结束', '完整连续采集期间未观察到包内镜像pull',
        '首次启动状态属于本次安装且就绪', '首次启动私有安装密码认证', '首次启动真实清单RPC绑定私有数据根',
        '首次启动安装后正式verify取得真实在线身份', '首次启动真实进程使用本次HOME和随包解释器', '首次启动进程路径不依赖旧开发目录'].map(name => ({ name, ok: true,
          ...(name === '首次启动安装后正式verify取得真实在线身份'
            ? { id: 'initial-install-verification', detail: results['01'].frozenSources } : {}) })),
      { name: initialAdministratorCheck, ok: true, detail: { workspaceId, accounts: initialAdministrators } },
    ],
    journey01: ['installation-handoff'].map(id => ({ id, state: 'pass', evidence: ['result.json'] })),
    journey01Details: { database: { workspaceId },
      'installation-handoff': { releaseId, archiveSha256, workspaceId, program: join(installedRoot, 'harness-engineering-platform'),
        data: installedData, pluginRelease: results['01'].pluginRelease } },
  })
  f.report.journeyChain = f.report.journeys.map((phase, index) => {
    const childRunId = `b0000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    const childDirectory = `stages/${phase.id}.logs/${childRunId}`
    const staged = {}
    const checkpoints = phase.checkpoints.map(check => {
      const mcpSwitch = phase.id === '02' && check.id === 'models-and-mcp'
      const local = index === 0 ? 'offline-install/result.json' : mcpSwitch ? 'configuration/models-and-mcp.json' : 'result.json'
      const merged = `${childDirectory}/${local}`
      mkdirSync(dirname(join(f.evidence, merged)), { recursive: true })
      const content = index === 0 ? installation : bytes({ state: 'pass', workspaceId, id: phase.id, agentId: f.report.options.agent,
        ...results[phase.id], ...(mcpSwitch ? { businessMock: { workspaceId, originalSha256, mockSha256, readbackSha256: mockSha256 } } : {}) })
      writeFileSync(join(f.evidence, merged), content, { mode: 0o600 })
      staged[local] = evidenceSha256[merged] = digest(content)
      check.evidence = [merged]
      return { ...check, evidence: [local] }
    })
    const child = bytes({ ...f.report, runId: childRunId, journeyScope: phase.id, evidenceSha256: staged,
      evidence: relative(root, join(f.evidence, childDirectory)), environment: { root },
      ...(previous ? { [journeyHandoffFields[phase.id]]: previous } : {}),
      startedAt: at(1950 - index * 50), finishedAt: at(1900 - index * 50),
      journeys: [{ ...phase, checkpoints }] })
    const report = `stages/${phase.id}.json`
    writeFileSync(join(f.evidence, report), child, { mode: 0o600 })
    writeFileSync(join(f.evidence, childDirectory, 'report.json'), child, { mode: 0o600 })
    const sha256 = digest(child)
    previous = { report: relative(root, join(f.evidence, report)), runId: childRunId, sha256, releaseId, archiveSha256, workspaceId }
    return { id: phase.id, runId: childRunId, report, sha256 }
  })
  f.report.evidenceSha256 = evidenceSha256
  const restored = bytes({ state: 'pass', workspaceId, originalSha256, mockSha256,
    readbackSha256: originalSha256, runtimeProjectionRevision: 'f'.repeat(64) })
  const restorationFile = 'mcp-address-restoration.json'
  writeFileSync(join(f.evidence, restorationFile), restored, { mode: 0o600 })
  f.save()
  f.report.mcpAddressRestore = { state: 'pass', evidence: restorationFile, sha256: digest(restored) }
  f.save()
  return { restorationFile, restored }
}

test('正式发布拒绝缺少同批原件及恢复绑定的汇总报告', async t => {
  const f = fixture(t)
  await assert.rejects(f.run(), /同批报告须保留 12 份单项原件/)
  assert.equal(existsSync(f.receiptPath), false)
})

test('旅程终验要求独立只读 Web 回执', t => {
  const f = fixture(t)
  bindSameBatch(f, results => { delete results['10'].readonlyWeb })
  assert.throws(() => verifyCoreProof(f.evidence, f.report.journeyChain, f.report.batch.release, f.report.online.workspace),
    /缺少同一独立安装重新启动的只读 Web/)
})

test('评测旅程采用完整独立复核并核对原生机器初评', t => {
  const f = fixture(t)
  const verify = () => verifyCoreProof(f.evidence, f.report.journeyChain, f.report.batch.release, f.report.online.workspace)
  bindSameBatch(f, results => {
    results['05'].nativeJudge = { complete: true, verdict: 'inconclusive' }
    results['08'].nativeJudge = { complete: true, verdict: 'inconclusive' }
  })
  assert.doesNotThrow(verify)
  for (const change of [
    sample => { sample.nativeJudge.complete = false },
    sample => { delete sample.nativeJudge.verdict },
    sample => { sample.independentVerdict = 'failed' },
    sample => { sample.platformVerdict = 'inconclusive' },
    sample => { sample.actual.mockMatched = false },
  ]) {
    bindSameBatch(f, results => change(results['05']))
    assert.throws(verify, /未通过完整复核或模拟来源判定/)
  }
})

test('正式发布复核同批单项原件与检查摘要，拒绝替换任一单项报告', async t => {
  const f = fixture(t)
  const { restorationFile, restored } = bindSameBatch(f)
  delete f.report.mcpAddressRestore
  f.save()
  await assert.rejects(f.run(), /须完成 MCP 地址恢复/)
  f.report.mcpAddressRestore = { state: 'pass', evidence: restorationFile, sha256: digest(restored) }
  const invalid = bytes({ ...JSON.parse(restored.toString()), originalSha256: '7'.repeat(64), readbackSha256: '7'.repeat(64) })
  writeFileSync(join(f.evidence, restorationFile), invalid, { mode: 0o600 })
  f.report.mcpAddressRestore.sha256 = digest(invalid)
  f.save()
  await assert.rejects(f.run(), /MCP 地址恢复回执与原始配置或隔离工作区不符/)
  writeFileSync(join(f.evidence, restorationFile), restored, { mode: 0o600 })
  f.report.mcpAddressRestore.sha256 = digest(restored)
  f.save()
  assert.equal((await f.run(true)).accepted, null)
  const stage = f.report.journeyChain[11]
  const childPath = join(f.evidence, stage.report)
  const child = JSON.parse(readFileSync(childPath, 'utf8'))
  child.evolutionHandoff.workspaceId = 'other-workspace'
  const swapped = bytes(child)
  writeFileSync(childPath, swapped)
  writeFileSync(join(f.evidence, 'stages', '12.logs', stage.runId, 'report.json'), swapped)
  stage.sha256 = digest(swapped)
  f.save()
  await assert.rejects(f.run(), /旅程 12 未接续本次同批工作区与前序报告/)
  assert.equal(existsSync(f.receiptPath), false)
})

for (const [title, change, error] of [
  ['深度诊断合同', ({ report }) => { report.journeyContractVersion = 1 }, /当前 01 至 12/],
  ['旧版 journeys 报告', ({ report }) => { report.schemaVersion = 2 }, /当前 01 至 12/],
  ['普通 core 报告', ({ report }) => { report.suite = 'core' }, /当前 01 至 12/],
  ['未完成的验收', ({ report }) => { report.state = 'inconclusive' }, /尚未全部通过/],
  ['缺少阶段', ({ report }) => { report.journeys.pop() }, /须具备 01 至 12/],
  ['重复阶段', ({ report }) => { report.journeys[1] = report.journeys[0] }, /按顺序匹配 02/],
  ['跳过必验阶段', ({ report }) => { report.journeys[6].required = false }, /按顺序匹配 07/],
  ['阶段未通过', ({ report }) => { report.journeys[8].state = 'inconclusive' }, /旅程 09 尚未通过/],
  ['缺少检查项', ({ report }) => { report.journeys[7].checkpoints.pop() }, /旅程 08 缺少必验检查项/],
  ['检查项未通过', ({ report }) => { report.journeys[1].checkpoints[0].state = 'blocked' }, /检查项 .* 尚未通过/],
  ['检查项的合同已改变', ({ report }) => { report.journeys[0].checkpoints[0].description = '旧检查描述' }, /尚未通过当前合同/],
  ['检查项无同次证据', ({ report }) => { delete report.journeys[0].checkpoints[0].evidence }, /缺少同次执行证据/],
  ['检查项无证据摘要', ({ report }) => { delete report.evidenceSha256[report.journeys[0].checkpoints[0].evidence[0]] }, /固定所有必验检查项的证据摘要/],
  ['检查项引用证据目录外文件', fixture => { bindSameBatch(fixture); replaceEvidence(fixture.report, '../report.json') }, /同批单项证据路径不一致/],
  ['报告早于候选打包', ({ report }) => { report.startedAt = at(5000) }, /候选打包完成后/],
  ['报告对应其他批次', ({ report }) => { report.batch.release.id = 'another' }, /不同候选批次/],
  ['同批次 ID 对应不同清单', ({ report }) => { report.batch.release.manifestSha256 = '4'.repeat(64) }, /不同发布清单/],
  ['同批次 ID 对应不同 ZIP', ({ report }) => { report.batch.release.archiveSha256 = '4'.repeat(64) }, /不同平台 ZIP/],
  ['实际仓库版本变化', ({ report }) => { report.online.revisions.data = '4'.repeat(40) }, /实际验收环境仓库提交/],
  ['报告来自其他架构', ({ report }) => { report.environment.arch = 'arm64' }, /验收目标架构/],
  ['证据目录绑定其他运行', ({ report }) => { report.evidence = 'journeys.logs/another-run' }, /运行证据目录/],
]) {
  test(`正式发布拒绝${title}`, async t => {
    const f = fixture(t)
    change(f)
    f.save()
    await assert.rejects(f.run(), error)
    assert.equal(existsSync(f.receiptPath), false)
  })
}

test('正式发布拒绝被替换的原始归档与其他用户可写的报告', async t => {
  const f = fixture(t)
  chmodSync(f.reportPath, 0o666)
  await assert.rejects(f.run(), /不得由其他用户写入/)
  chmodSync(f.reportPath, 0o600)
  writeFileSync(f.archive, bytes({ ...f.report, state: 'fail' }))
  await assert.rejects(f.run(), /与同次运行的原始报告不一致/)
  assert.equal(existsSync(f.receiptPath), false)
})

test('正式发布拒绝引用运行目录下的符号链接与空证据', async t => {
  const f = fixture(t)
  bindSameBatch(f)
  const file = join(f.evidence, f.report.journeys.at(-1).checkpoints.at(-1).evidence[0])
  unlinkSync(file)
  symlinkSync(f.reportPath, file)
  await assert.rejects(f.run(), /路径不得经过符号链接/)
  unlinkSync(file)
  writeFileSync(file, '')
  await assert.rejects(f.run(), /证据.*(?:为空|摘要)/)
  assert.equal(existsSync(f.receiptPath), false)
})

test('正式发布流式核验平台 ZIP 字节与随包摘要', async t => {
  const f = fixture(t)
  bindSameBatch(f)
  const sidecar = `${f.zipPath}.sha256`
  const original = readFileSync(sidecar)
  writeFileSync(sidecar, '4'.repeat(64) + '\n')
  await assert.rejects(f.run(), /随包摘要不一致/)
  writeFileSync(sidecar, original)
  writeFileSync(f.zipPath, Buffer.alloc(f.media.length, 0x30))
  await assert.rejects(f.run(), /实际摘要与候选清单不一致/)
  assert.equal(existsSync(f.receiptPath), false)
})

for (const [title, change, reason] of [
  ['缺少托管目录校验原件', r => { delete r['03'].directoryLayout }, /workspace 目录校验缺失/],
  ['借用其他安装根的目录报告', r => { r['03'].directoryLayout.root += '-other' }, /安装根或合同摘要不符/],
  ['使用其他版本的独立目录合同', r => { r['10'].directoryLayout.contractSha256 = '0'.repeat(64) }, /standalone 目录校验缺失/],
  ['独立安装含未登记目录', r => { r['10'].directoryLayout.issues = [{ code: 'undeclared_directory', path: 'unknown' }] }, /存在违规路径/],
  ['冻结组合目录缺少安装组件检查', r => { r['01'].frozenSources = [] }, /缺少冻结组合合同的实际安装目录检查结果/],
  ['冻结组合目录使用了其他版本的组件结果', r => { r['01'].frozenSources[0].paths[0] = `mcp/compositions/fixture-flow/versions/${'b'.repeat(64)}` },
    /冻结组合合同的实际安装目录与托管目录扫描记录不一致/],
  ['托管 HOME 借用独立安装目录', r => { r['03'].directoryMounts[0].Source = r['10'].runtime.directoryMounts[0].Source }, /实际运行目录挂载不符/],
  ['独立任务目录挂载至旧路径', r => { r['10'].runtime.directoryMounts[1].Destination = '/work/harness/workspace' }, /实际运行目录挂载不符/],
  ['缺少托管实例的暂存挂载', r => { r['03'].directoryMounts.splice(2, 1) }, /缺少实际运行暂存挂载/],
  ['缺少工作区中的暂存挂载', r => { r['03'].directoryMounts.pop() }, /实际运行目录挂载不符 \/work\/project\/\.tmp/],
  ['工作区暂存挂载与 \/tmp 来源不同', r => { r['10'].runtime.directoryMounts[3].Source += '-other' }, /实际运行目录挂载不符 \/work\/project\/\.tmp/],
  ['独立实例暂存借用托管实例目录', r => { r['10'].runtime.directoryMounts[2].Source = r['03'].directoryMounts[2].Source }, /实际运行目录挂载不符 \/tmp/],
  ['托管实例暂存挂载缺少任务标识', r => { r['03'].directoryMounts[2].Source = dirname(r['03'].directoryMounts[2].Source) }, /实际运行暂存路径缺少合法任务标识/],
  ['托管任务工作区有额外挂载', r => { r['03'].directoryMounts.push({ Type: 'bind', Source: '/other', Destination: '/work/project/extra', RW: true }) },
    /任务工作区或暂存下有未登记挂载/],
  ['容器实际暂存下有额外挂载', r => { r['10'].runtime.directoryRuntime.namespaceMounts.push({ destination: '/tmp/cache', writable: true }) },
    /原生 Web 进程的挂载或读写权限不符/],
  ['独立 Web 缺少实际原生进程结果', r => { delete r['10'].runtime.directoryRuntime }, /缺少本次 Web 容器的原生进程目录核验/],
  ['原生 Web 的 TMPDIR 偏离本次暂存', r => { r['03'].directoryRuntime.environment.TMPDIR = '/tmp' }, /原生 Web 进程的目录环境与实际挂载不符/],
  ['独立 Web 暂存登记已经终止', r => { r['10'].runtime.directoryRuntime.registration.state = 'terminal' }, /当前 Web 暂存缺少同一目录的活动 GC 登记/],
  ['托管工作区委托记录缺失', r => { r['03'].directoryLayout.delegated.pop() }, /Web 组件核验目录与安装扫描记录不符/],
  ['独立 Web 缺少实际宿主暂存回读', r => { r['10'].runtime.directoryRuntime.hostReadBack = false }, /Web 工作区写入权限或暂存宿主回读缺少证据/],
  ['托管只读 Web 缺失', r => { delete r['03'].readonlyWeb }, /缺少同批独立启动的托管只读 Web/],
  ['托管只读 Web 工作区能写', r => { r['03'].readonlyWeb.directoryMounts.find(m => m.Destination === '/work/project').RW = true }, /实际运行目录挂载不符 \/work\/project/],
  ['独立只读 Web 借用普通容器身份', r => { r['10'].readonlyWeb.id = r['10'].runtime.id }, /缺少同一独立安装重新启动的只读 Web/],
  ['独立只读 Web 未验证项目写入拒绝', r => { r['10'].readonlyWeb.directoryRuntime.workspaceWrite = 'writable' }, /Web 工作区写入权限或暂存宿主回读缺少证据/],
  ['独立只读 Web 未复用原暂存的目录身份', r => { r['10'].readonlyWeb.directoryRuntime.registration.identity.inode++ }, /独立只读 Web 的暂存登记不是原登记/],
  ['回归复用基线 Run', r => { r['08'].runId = r['05'].runId }, /同一用例/],
  ['低算力变体仍调用远程模型', r => { r['09'].turn.modelCalls = 1 }, /低算力变体/],
  ['独立包替换镜像原件', r => { r['10'].image.archiveSha256 = '0'.repeat(64) }, /标准镜像原件/],
  ['未切换到候选', r => { r['12'].source = r['03'].source }, /原生会话|版本切换/],
]) {
  test('正式签发复验实际回执并拒绝' + title, async t => {
    const f = fixture(t)
    bindSameBatch(f, change)
    await assert.rejects(f.run(true), reason)
  })
}

test('签发前回查已实际安装的独立 ZIP', async t => {
  const f = fixture(t)
  bindSameBatch(f)
  writeFileSync(f.report.batch.release.standalone.archive, 'replacement')
  await assert.rejects(f.run(true), /独立离线 ZIP/)
})

for (const [title, alter] of [
  ['详细复核失败', r => { r['08'].reviewState = 'fail' }],
  ['详细复核不确定', r => { r['05'].reviewState = 'inconclusive' }],
  ['只有辅助请求', r => { r['08'].targetUsage.targetCalls = 0 }],
  ['未披露模拟来源', r => { r['08'].actual.disclosed = false }],
  ['切换后无可见来源', r => { r['12'].turn.disclosed = false }],
  ['将保持写为改善', r => { r['08'].disclosureChange = '改善' }],
]) test('旅程终验拒绝' + title, t => {
  const f = fixture(t)
  bindSameBatch(f, alter)
  assert.throws(() => verifyCoreProof(f.evidence, f.report.journeyChain, f.report.batch.release, f.report.online.workspace),
    /完整复核|候选可见来源/)
})

for (const [title, alter, error] of [
  ['同文虚报披露改善', r => {
    r['05'].actual = { ...r['05'].actual, disclosed: false }
    r['08'].disclosureChange = '改善'
  }, /完整复核/],
  ['候选摘要错配', r => { r['07'].platformDigest = 'sha256:' + '0'.repeat(64) }, /候选摘要/],
  ['基线镜像错配', r => { r['05'].image = 'wrong' }, /运行镜像/],
  ['候选镜像错配', r => { r['08'].image = 'wrong' }, /运行镜像/],
  ['候选指纹错配', r => { r['08'].imageFingerprint = 'wrong' }, /运行镜像/],
  ['切换镜像错配', r => { r['12'].imageId = 'wrong' }, /运行镜像/],
  ['切换实例回执错配', r => { r['12'].turn.imageId = 'wrong' }, /运行镜像/],
  ['低算力标记调用', r => { r['09'].turn.invocation = 'invoked' }, /低算力变体/],
  ['恢复到另一条消息', r => { r['11'].session.messageId = 'wrong' }, /原始答复/],
]) test('旅程原件拒绝' + title, t => {
  const f = fixture(t)
  bindSameBatch(f, alter)
  assert.throws(() => verifyCoreProof(f.evidence, f.report.journeyChain, f.report.batch.release, f.report.online.workspace), error)
})

test('数据仓 B 点原件必须来自同批且没有豁免或延期', async t => {
  const f = fixture(t)
  const id = 'data-C-DEP-07'
  const path = join(f.release, 'evidence', id + '.json')
  const original = readFileSync(path)
  const binding = f.manifest.buildCheckEvidence
  for (const mutate of [
    repo => { repo.root = '/' },
    repo => { repo.point = 'L' },
    repo => { repo.source.commit = f.manifest.repositories.platform.commit },
    repo => { repo.checks[0].accepted = [{}] },
    repo => { repo.checks[0].skipped = true },
    repo => { repo.deferred = ['C-DEP-07'] },
    repo => { repo.startedAt = '1970-01-01T00:00:00Z' },
    repo => { repo.checks.length = 0 },
    () => { binding.exitCodes[id] = 1 },
  ]) {
    const report = JSON.parse(original)
    mutate(report.repositories[0])
    const contents = bytes(report)
    writeFileSync(path, contents)
    binding.reports[id] = digest(contents)
    writeFileSync(f.manifestPath, bytes(f.manifest))
    await assert.rejects(f.run(true), /C-DEP-07/)
  }
})
