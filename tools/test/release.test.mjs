import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { acceptRelease } from '../release.mts'
import { frozenSourceDigest } from '../package.mts'
import { journeyContract, journeyContractVersion } from './journey-contract.mts'
import { temporaryDirectory } from '../../harness-engineering-platform/platform/testkit/index.mts'

const digest = value => createHash('sha256').update(value).digest('hex')
const bytes = value => JSON.stringify(value, null, 2) + '\n'
const at = millisecondsAgo => new Date(Date.now() - millisecondsAgo).toISOString()

function replaceEvidence(report, path) {
  const checkpoint = report.journeys[0].checkpoints[0]
  const previous = checkpoint.evidence[0]
  checkpoint.evidence = [path]
  report.evidenceSha256[path] = report.evidenceSha256[previous]
  delete report.evidenceSha256[previous]
}

function fixture(t) {
  const root = temporaryDirectory(t, 'hep-release-')
  const release = join(root, '.hep-lab/releases/candidate')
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
  const manifest = { id: 'candidate', status: 'completed', sourceMode: 'committed', finishedAt: at(3000),
    configSnapshotSha256, sourceSha256: frozenSourceDigest(repositories, configSnapshotSha256), repositories, image,
    resilience: { status: 'verified', commit: revisions.platform },
    artifacts: [{ path: 'platform-bundle/platform.zip', size: media.length, sha256: digest(media) }] }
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
  save()
  return { release, manifestPath, manifest, media, zipPath, reportPath, archive, evidence, receiptPath, report, save,
    run: (dryRun = false) => acceptRelease({ root, release, report: reportPath, dryRun }) }
}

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
  assert.equal(first.accepted.reportSha256, digest(readFileSync(f.reportPath)))
  assert.equal(Object.keys(first.accepted.evidence).length, journeyContract.flatMap(item => item.checkpoints).length)
  assert.deepEqual(JSON.parse(readFileSync(f.receiptPath, 'utf8')), first.accepted)
  assert.deepEqual(readFileSync(f.manifestPath), original)
  assert.deepEqual(readdirSync(dirname(f.receiptPath)), ['journey-acceptance.json'])
  const evidence = Object.keys(first.accepted.evidence)[0]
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
  ['检查项引用证据目录外文件', ({ report }) => { replaceEvidence(report, '../report.json') }, /本次运行目录内/],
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
  symlinkSync(f.reportPath, join(f.evidence, 'linked.json'))
  writeFileSync(join(f.evidence, 'empty.json'), '')
  replaceEvidence(f.report, 'linked.json')
  f.save()
  await assert.rejects(f.run(), /路径不得经过符号链接/)
  replaceEvidence(f.report, 'empty.json')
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
