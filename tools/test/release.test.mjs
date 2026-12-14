import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { acceptRelease, readReleaseCandidate } from '../release.mts'
import { candidateBuildChecks, frozenSourceDigest } from '../package.mts'
import { journeyContract, journeyContractVersion } from './journey-contract.mts'
import { journeyHandoffFields } from './journey-checks.mts'
import { temporaryDirectory } from '../../harness-engineering-platform/tests/support/testkit.mts'

const digest = value => createHash('sha256').update(value).digest('hex')
const bytes = value => JSON.stringify(value, null, 2) + '\n'
const at = millisecondsAgo => new Date(Date.now() - millisecondsAgo).toISOString()

function replaceEvidence(fixture, path) {
  const { report } = fixture
  const stage = report.journeyChain.at(-1)
  const stagePath = join(fixture.evidence, stage.report)
  const childDirectory = `stages/${stage.id}.logs/${stage.runId}`
  const child = JSON.parse(readFileSync(stagePath, 'utf8'))
  const original = child.journeys[0].checkpoints[0].evidence[0]
  child.journeys[0].checkpoints[0].evidence = [path]
  child.evidenceSha256[path] = child.evidenceSha256[original]
  delete child.evidenceSha256[original]
  const updated = bytes(child)
  writeFileSync(stagePath, updated)
  writeFileSync(join(fixture.evidence, childDirectory, 'report.json'), updated)
  stage.sha256 = digest(updated)
  const merged = `${childDirectory}/${path}`
  report.journeys.at(-1).checkpoints[0].evidence = [merged]
  report.evidenceSha256[merged] = report.evidenceSha256[`${childDirectory}/${original}`]
  delete report.evidenceSha256[`${childDirectory}/${original}`]
}

function fixture(t) {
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
  const repositories = Object.fromEntries(['business_agents', 'data', 'platform', 'platform_manager_dsh_home', 'workspace']
    .map((name, index) => [name, { commit: String(index + 1).repeat(40) }]))
  const revisions = Object.fromEntries(Object.entries(repositories).map(([name, value]) => [name, value.commit]))
  const image = { id: 'sha256:' + '1'.repeat(64), fingerprint: 'sha256:' + '2'.repeat(64), arch: 'amd64' }
  const snapshot = { sourceMode: 'committed', arch: 'amd64', environment: 'acceptance-amd64', image,
    runtime: { sha256: '3'.repeat(64) }, config: { sha256: '4'.repeat(64), references: [] },
    assetContract: { range: '^1.0.0', schemaId: 'https://example.invalid/business-contract', path: 'contract/asset-contract.v1.schema.json', sha256: '5'.repeat(64) } }
  const configSnapshotSha256 = digest(bytes(snapshot))
  const manifest = { id: 'candidate', status: 'completed', sourceMode: 'committed', createdAt: at(5000), finishedAt: at(3000),
    configSnapshotSha256, sourceSha256: frozenSourceDigest(repositories, configSnapshotSha256), repositories, image,
    resilience: { status: 'verified', commit: revisions.platform },
    artifacts: [{ path: 'platform-bundle/platform.zip', size: media.length, sha256: digest(media) }] }
  const lock = bytes({ schemaVersion: 1, controlCommit: 'exact', repositories, ...snapshot })
  write(join(release, 'workspace.lock.yaml'), lock)
  const reports = Object.fromEntries(candidateBuildChecks.map(id => {
    const original = bytes({ schema_version: 1, ok: true, checker: { version: '1.0.3', nodeVersion: '24.13.0', platform: 'linux', arch: 'x64' },
      repositories: [{ point: 'B', ok: true, startedAt: at(4400), finishedAt: at(4000), source: { commit: revisions.platform, dirty: false, changedOnly: false },
        checks: [{ id, mode: 'block', status: 'pass', findings: [] }] }] })
    write(join(release, 'evidence', `${id}.json`), original)
    return [id, digest(original)]
  }))
  manifest.buildCheckEvidence = { schemaVersion: 1, sourceSha256: manifest.sourceSha256, workspaceLockSha256: digest(lock), checkerVersion: '1.0.3', reports }
  write(manifestPath, bytes(manifest))
  write(join(release, 'config.snapshot.json'), bytes(snapshot))
  write(zipPath, media)
  write(`${zipPath}.sha256`, digest(media) + '  platform.zip\n')
  mkdirSync(dirname(receiptPath), { recursive: true })
  const evidenceSha256 = {}
  const report = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', state: 'pass', runId, inputSha256: '3'.repeat(64), evidenceSha256,
    evidence: relative(root, evidence), startedAt: at(2000), finishedAt: at(1000), options: { environment: snapshot.environment },
    environment: { arch: 'x64' }, online: { workspace: 'acceptance-workspace', revisions }, batch: { release: {
      id: manifest.id, manifestSha256: digest(bytes(manifest)), archiveSha256: digest(media), environment: snapshot.environment,
      arch: snapshot.arch, repositories, image,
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
  const fixture = { release, manifestPath, manifest, media, zipPath, reportPath, archive, evidence, receiptPath, report, save,
    run: (dryRun = false) => acceptRelease({ root, release, report: reportPath, dryRun }) }
  stageReports(fixture)
  save()
  return fixture
}

test('正式合并候选固定独立包镜像并核对配置快照与清单', t => {
  const f = fixture(t)
  const snapshotPath = join(f.release, 'config.snapshot.json')
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  const readCandidate = () => readReleaseCandidate(dirname(f.reportPath), f.release)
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

test('同批 12 条必验旅程全部通过后才并发幂等签发且不改候选清单', async t => {
  const f = fixture(t)
  const original = readFileSync(f.manifestPath)
  assert.equal((await f.run(true)).accepted, null)
  assert.equal(existsSync(f.receiptPath), false)
  const [first, second] = await Promise.all([f.run(), f.run()])
  assert.deepEqual(first, second)
  assert.equal(first.receipt, f.receiptPath)
  assert.equal(first.accepted.releaseId, f.manifest.id)
  assert.equal(first.accepted.runId, f.report.runId)
  assert.equal(first.accepted.archiveSha256, digest(f.media))
  assert.equal(first.accepted.manifestSha256, digest(original))
  assert.equal(first.accepted.sourceSha256, f.manifest.sourceSha256)
  assert.deepEqual(first.accepted.buildCheckEvidence, f.manifest.buildCheckEvidence)
  assert.equal(first.accepted.reportSha256, digest(readFileSync(f.reportPath)))
  assert.equal(Object.keys(first.accepted.evidence).length, Object.keys(f.report.evidenceSha256).length + 2 * journeyContract.length)
  for (const stage of f.report.journeyChain) {
    assert.equal(first.accepted.evidence[stage.report], stage.sha256)
    assert.equal(first.accepted.evidence[`stages/${stage.id}.logs/${stage.runId}/report.json`], stage.sha256)
  }
  assert.deepEqual(JSON.parse(readFileSync(f.receiptPath, 'utf8')), first.accepted)
  assert.deepEqual(readFileSync(f.manifestPath), original)
  assert.deepEqual(readdirSync(dirname(f.receiptPath)).sort(), [...candidateBuildChecks.map(id => `${id}.json`), 'journey-acceptance.json'])
  const evidence = f.report.journeys.at(-1).checkpoints[0].evidence[0]
  writeFileSync(join(f.evidence, evidence), 'changed after acceptance')
  await assert.rejects(f.run(), /必验检查项证据与报告摘要不一致/)
})

test('正式发布要求候选生成时固定的来源模式和摘要', async t => {
  const f = fixture(t)
  writeFileSync(f.manifestPath, bytes({ ...f.manifest, sourceMode: 'working-tree' }))
  await assert.rejects(f.run(), /需要 package --release-candidate/)
  writeFileSync(f.manifestPath, bytes({ ...f.manifest, sourceSha256: '4'.repeat(64) }))
  await assert.rejects(f.run(), /五仓来源及打包输入摘要不一致/)
  assert.equal(existsSync(f.receiptPath), false)
})

function stageReports(f) {
  const evidenceSha256 = {}
  const root = dirname(f.reportPath)
  const archiveSha256 = f.report.batch.release.archiveSha256
  const workspaceId = f.report.online.workspace
  const releaseId = f.manifest.id
  const startedAt = Date.parse(f.report.startedAt)
  let previous
  const installation = bytes({ state: 'pass', arch: 'amd64', release: { id: releaseId },
    checks: [
      { name: 'ZIP摘要同时匹配发布清单和随包sha256', ok: true, detail: { sha256: archiveSha256 } },
      ...['ZIP内是完整本架构五仓平台与离线镜像', '正式外部安装器完整离线准备且未配置自启动',
        'Docker镜像事件连续采集完整结束', '完整连续采集期间未观察到包内镜像pull',
        '首次启动状态属于本次安装且就绪', '首次启动私有安装密码认证', '首次启动真实清单RPC绑定私有数据根',
        '首次启动安装后正式verify取得真实在线身份', '首次启动真实进程使用本次HOME和随包解释器', '首次启动进程路径不依赖旧开发目录',
        '首次启动保留专用原生会话与管理工作区', '首次启动原生标题事件及已有事件保持'].map(name => ({ name, ok: true })),
    ],
    journey01: ['process-recovery', 'database-recovery', 'installation-handoff'].map(id => ({ id, state: 'pass', evidence: ['result.json'] })),
    journey01Details: { 'installation-handoff': { releaseId, archiveSha256, workspaceId } },
  })
  f.report.journeyChain = f.report.journeys.map((phase, index) => {
    const childRunId = `b0000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    const childDirectory = `stages/${phase.id}.logs/${childRunId}`
    const staged = {}
    const checkpoints = phase.checkpoints.map(check => {
      const [original] = check.evidence
      const local = index === 0 ? 'offline-install/result.json' : `${check.id}.json`
      const merged = `${childDirectory}/${local}`
      mkdirSync(dirname(join(f.evidence, merged)), { recursive: true })
      const content = index === 0 ? installation : readFileSync(join(f.evidence, original))
      writeFileSync(join(f.evidence, merged), content, { mode: 0o600 })
      staged[local] = evidenceSha256[merged] = digest(content)
      check.evidence = [merged]
      return { ...check, evidence: [local] }
    })
    const child = bytes({ ...f.report, runId: childRunId, journeyScope: phase.id, evidenceSha256: staged,
      evidence: relative(root, join(f.evidence, childDirectory)), environment: { root },
      ...(previous ? { [journeyHandoffFields[phase.id]]: previous } : {}),
      startedAt: new Date(startedAt + (index + 1) * 50).toISOString(),
      finishedAt: new Date(startedAt + (index + 2) * 50).toISOString(), journeys: [{ ...phase, checkpoints }] })
    const report = `stages/${phase.id}.json`
    writeFileSync(join(f.evidence, report), child, { mode: 0o600 })
    writeFileSync(join(f.evidence, childDirectory, 'report.json'), child, { mode: 0o600 })
    const sha256 = digest(child)
    previous = { report: relative(root, join(f.evidence, report)), runId: childRunId, sha256, releaseId, archiveSha256, workspaceId }
    return { id: phase.id, runId: childRunId, report, sha256 }
  })
  f.report.evidenceSha256 = evidenceSha256
}

test('正式发布复核同批单项原件与检查摘要，拒绝替换任一单项报告', async t => {
  const f = fixture(t)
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
  ['缺少同批单项索引', ({ report }) => { report.journeyChain.pop() }, /须保留 12 份单项原件/],
  ['检查项引用证据目录外文件', fixture => { replaceEvidence(fixture, '../report.json') }, /本次运行目录内/],
  ['报告早于候选打包', ({ report }) => { report.startedAt = at(5000) }, /候选打包完成后/],
  ['报告对应其他批次', ({ report }) => { report.batch.release.id = 'another' }, /不同候选批次/],
  ['同批次 ID 对应不同清单', ({ report }) => { report.batch.release.manifestSha256 = '4'.repeat(64) }, /不同发布清单/],
  ['同批次 ID 对应不同 ZIP', ({ report }) => { report.batch.release.archiveSha256 = '4'.repeat(64) }, /不同平台 ZIP/],
  ['实际五仓版本变化', ({ report }) => { report.online.revisions.data = '4'.repeat(40) }, /实际验收环境五仓提交/],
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
  const stage = f.report.journeyChain.at(-1)
  const directory = join(f.evidence, `stages/${stage.id}.logs/${stage.runId}`)
  symlinkSync(f.reportPath, join(directory, 'linked.json'))
  writeFileSync(join(directory, 'empty.json'), '')
  replaceEvidence(f, 'linked.json')
  f.save()
  await assert.rejects(f.run(), /路径不得经过符号链接/)
  replaceEvidence(f, 'empty.json')
  f.save()
  await assert.rejects(f.run(), /检查项证据为空/)
  assert.equal(existsSync(f.receiptPath), false)
})

test('正式发布流式核验平台 ZIP 字节与随包摘要', async t => {
  const f = fixture(t)
  const sidecar = `${f.zipPath}.sha256`
  const original = readFileSync(sidecar)
  writeFileSync(sidecar, '4'.repeat(64) + '\n')
  await assert.rejects(f.run(), /随包摘要不一致/)
  writeFileSync(sidecar, original)
  writeFileSync(f.zipPath, Buffer.alloc(f.media.length, 0x30))
  await assert.rejects(f.run(), /实际摘要与候选清单不一致/)
  assert.equal(existsSync(f.receiptPath), false)
})
