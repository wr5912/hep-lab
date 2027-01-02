import { resilienceFixture } from './resilience-fixture.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertLocked, candidateChecker, frozenSourceDigest, inspectPackageInputs, main, repositorySnapshot, reuseOrBuildPlatform, reusePlatformBundle } from '../tools/package.mts'
import { loadSources, repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { candidateDirectoryRulesFor, directoryRuleReport, workspaceDirectoryReport } from '../tools/release-directory-evidence.mts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { journeyAgentId } from './journey-contract.mts'
import { archiveFile, branch as pluginBranch, repositories as pluginRepositories } from '../tools/plugin-release-contract.mts'
import { makeTaggedFixture, publicationFixture, writeBusinessCopies, writePluginSource } from './plugin-publication-fixture.mjs'
import { parsePackageArguments, validatePackageExecution } from '../tools/package-arguments.mts'
import { assertActiveBuildCompilers, assertActiveBusinessConsumers, assertCandidateReportSources, verifyPackageWorkspaceEnvironment } from '../tools/package-preflight.mts'
import { resilienceReportIssue, resilienceSourcePath } from '../tools/resilience-evidence.mts'
import { recordWorkspaceResilience } from '../tools/resilience-run.mts'
import { requireResilienceReport, runPackageOperation } from '../tools/package-operation.mts'

const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
const write = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, value) }
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const repositoryPaths = repositoryPathsForLayout(3, true)
const candidateDirectoryRules = candidateDirectoryRulesFor({ workspace: '.', ...repositoryPaths })

test('自动出包必须固定独立包目标，恢复只读原有批次参数', () => {
  const flags = argv => parsePackageArguments(argv).values
  const args = ['--release-candidate', '--environment', 'acceptance-amd64', '--kind', 'all', '--agent', 'security-operations-expert', '--auto']
  assert.throws(() => validatePackageExecution('package', flags(args)), /目标地址/u)
  validatePackageExecution('package', flags([...args, '--target-platform-url', 'http://platform.test/hep/']))
  assert.throws(() => validatePackageExecution('package', flags(['--resume', 'batch', '--environment', 'lab'])), /--resume/u)
  validatePackageExecution('package', flags(['--resume', 'batch', '--json']))
})

test('现行双包拒绝指向退役或不存在业务资产的插件消费登记', t => {
  const business = temporaryDirectory(t, 'hep-current-consumer-')
  write(join(business, 'manifest.yaml'), JSON.stringify({ agents: [
    { agent_id: 'active-agent', status: 'active' }, { agent_id: 'old-agent', status: 'retired' },
  ] }))
  assertActiveBusinessConsumers(business, { 'business:active-agent': [] })
  assert.throws(() => assertActiveBusinessConsumers(business, { 'business:old-agent': [] }), /现役业务智能体/u)
})

test('正式候选拒绝现役 Harness 的旧工具链回执', async t => {
  const business = temporaryDirectory(t, 'hep-current-receipt-')
  const program = fileURLToPath(new URL('../harness-engineering-platform', import.meta.url))
  const { assetCompiler } = await import('../harness-engineering-platform/packages/host/hep-engineering/src/asset-compiler.ts')
  const { receipt: compiler } = assetCompiler(program)
  write(join(business, 'manifest.yaml'), JSON.stringify({ agents: [
    { agent_id: 'active-agent', status: 'active', path: 'agents/active-agent' },
  ] }))
  const harness = join(business, 'agents/active-agent/harness.yaml')
  write(harness, JSON.stringify({ asset_builds: { plugin: { compiler } } }))
  await assertActiveBuildCompilers(program, business)
  write(harness, JSON.stringify({ asset_builds: { plugin: { compiler: { ...compiler, platform_lock_sha256: '0'.repeat(64) } } } }))
  await assert.rejects(assertActiveBuildCompilers(program, business), /agents\/active-agent\/harness.yaml.*重新受控构建/u)
})

test('正式候选的现行报告须经过数据仓核对并使用该批业务提交', async t => {
  const data = temporaryDirectory(t, 'hep-current-report-sources-')
  const business = join(data, 'business')
  const commit = 'a'.repeat(40)
  await assert.rejects(assertCandidateReportSources(data, data, business, commit), /缺少数据仓的报告模板核验入口/u)
  write(join(data, 'mcp/shared/fault-report-v3/verify-wiring.mjs'), `export function verifyReportPublications(_root, _program, _business, commit) {
    if (commit !== ${JSON.stringify(commit)}) throw new Error('报告模板与同批业务提交不一致')
  }`)
  await assertCandidateReportSources(data, data, business, commit)
  await assert.rejects(assertCandidateReportSources(data, data, business, 'b'.repeat(40)), /与同批业务提交不一致/u)
})

test('自动流程中断后保留已通过的阶段，来源变化需要新批次', async t => {
  const root = temporaryDirectory(t, 'hep-package-resume-')
  const options = { environment: 'acceptance-amd64', kind: 'all', agent: 'security-operations-expert', auto: true }
  const input = { image: 'sha256:' + 'a'.repeat(64) }
  const safe = message => message
  let preparedPlatform
  await assert.rejects(runPackageOperation(root, options, safe, async (_values, work) => {
    preparedPlatform = work.output
    work.bind(input)
    await work.step('resilience', () => undefined)
    await work.step('platform', () => undefined)
    await work.step('agent', () => { throw Error('独立包装配失败') })
  }), /独立包装配失败/u)
  const [resume] = readdirSync(join(root, '.hep/operations'))
  await assert.rejects(runPackageOperation(root, { resume }, safe, async (values, work) => {
    assert.equal(values.environment, options.environment)
    assert.equal(work.previousPlatform, preparedPlatform)
    work.bind(input)
    await work.step('resilience', () => { throw Error('暂时无可用空间') })
  }), /暂时无可用空间/u)
  const report = await runPackageOperation(root, { resume }, safe, async (_values, work) => {
    work.bind(input)
    assert.equal(work.previousPlatform, preparedPlatform)
    assert.ok(work.previousResilienceReports.includes(join(root, '.hep/operations', resume, '1-resilience-report.log')))
    assert.ok(!work.previousResilienceReports.includes(join(root, '.hep/operations', resume, '2-resilience-report.log')))
  })
  assert.deepEqual(report.attempts[0].stages.map(row => [row.name, row.status]), [['resilience', 'passed'], ['platform', 'passed'], ['agent', 'failed']])
  await assert.rejects(runPackageOperation(root, { resume }, safe, async (_values, work) => {
    work.bind({ image: 'sha256:' + 'b'.repeat(64) })
  }), /建立新批次/u)
})

test('合包仅独立包失败后复用已完成的平台 ZIP，重新校验文件和冻结来源', async t => {
  const root = temporaryDirectory(t, 'hep-platform-reuse-')
  const original = join(root, 'previous')
  const archive = 'platform-bundle/platform.zip'
  const zip = '制品原件', config = '{}\n'
  const artifact = { path: archive, size: Buffer.byteLength(zip), sha256: sha256(zip) }
  const repositories = { platform: { commit: 'a'.repeat(40) } }
  const snapshotSha256 = sha256(config)
  const resilience = { status: 'verified', commit: repositories.platform.commit }
  const expected = { sourceSha256: frozenSourceDigest(repositories, snapshotSha256), configSnapshotSha256: snapshotSha256, resilience }
  const manifest = { ...expected, schemaVersion: 1, id: 'previous', kind: 'all', status: 'failed',
    sourceMode: 'committed', error: '平台打包失败：agent-pack（1）', repositories, artifacts: [artifact] }
  const manifestPath = join(original, 'release.manifest.yaml')
  write(manifestPath, JSON.stringify(manifest))
  write(join(original, 'config.snapshot.json'), config)
  write(join(original, archive), zip)
  write(join(original, archive + '.sha256'), artifact.sha256 + '  platform.zip\n')
  write(join(original, 'platform-bundle/install.sh'), '#!/bin/bash\n')
  const output = join(root, 'accepted')
  mkdirSync(output)
  const result = await reusePlatformBundle(original, output, expected)
  assert.deepEqual(result.artifact, artifact)
  assert.equal(result.origin.manifestSha256, sha256(readFileSync(manifestPath)))
  assert.equal(readFileSync(join(output, archive), 'utf8'), zip)
  assert.deepEqual(json(manifestPath), manifest)
  await assert.rejects(reusePlatformBundle(original, output, { ...expected, sourceSha256: 'b'.repeat(64) }), /冻结来源/)
  write(manifestPath, JSON.stringify({ ...manifest, error: '平台打包失败：pack（1）' }))
  await assert.rejects(reusePlatformBundle(original, output, expected), /平台构建/)
  write(manifestPath, JSON.stringify(manifest))
  const rebuilt = join(root, 'new-resilience')
  const newEvidence = { ...expected, resilience: { ...resilience, sourceReceiptSha256: 'c'.repeat(64) } }
  assert.equal(await reuseOrBuildPlatform(original, rebuilt, newEvidence, async () => {
    write(join(rebuilt, archive), '本批重建的平台包')
  }), undefined)
  assert.equal(readFileSync(join(rebuilt, archive), 'utf8'), '本批重建的平台包')
  write(join(original, archive), '制品改动')
  const tampered = join(root, 'tampered')
  mkdirSync(tampered)
  await assert.rejects(reusePlatformBundle(original, tampered, expected), /实际摘要不一致/)
  assert.deepEqual(readdirSync(tampered), [])
  await reuseOrBuildPlatform(original, tampered, expected, async () => {
    assert.equal(existsSync(join(tampered, archive)), false)
    write(join(tampered, archive), '回收到的构建结果')
  })
  assert.equal(readFileSync(join(tampered, archive), 'utf8'), '回收到的构建结果')
  assert.equal(readFileSync(join(output, archive), 'utf8'), zip)
})

test('候选检查入口和版本按同一 Git 提交定位新旧布局', t => {
  const program = temporaryDirectory(t, 'hep-candidate-checker-')
  git(program, 'init', '-b', 'main')
  git(program, 'config', 'user.name', 'Checker Fixture')
  git(program, 'config', 'user.email', 'fixture@example.invalid')
  git(program, 'config', 'core.hooksPath', '/dev/null')
  const legacy = join(program, 'platform/check'), current = join(program, 'scripts/check')
  write(join(legacy, 'runner.mts'), 'export {}\n')
  write(join(legacy, 'package.json'), '{"version":"1.0.3"}\n')
  git(program, 'add', '.')
  git(program, 'commit', '-qm', '历史检查器')
  const oldCommit = git(program, 'rev-parse', 'HEAD')
  write(join(current, 'runner.mts'), 'export {}\n')
  write(join(current, 'package.json'), '{"version":"1.1.0"}\n')
  git(program, 'add', '.')
  git(program, 'commit', '-qm', '检查器新布局')
  const newCommit = git(program, 'rev-parse', 'HEAD')
  write(join(legacy, 'package.json'), '{"version":"9.9.0"}\n')
  write(join(current, 'package.json'), '{"version":"9.9.1"}\n')
  assert.deepEqual(candidateChecker(program, oldCommit), { runner: join(legacy, 'runner.mts'), checkerVersion: '1.0.3' })
  assert.deepEqual(candidateChecker(program, newCommit), { runner: join(current, 'runner.mts'), checkerVersion: '1.1.0' })
  rmSync(join(legacy, 'runner.mts'))
  assert.throws(() => candidateChecker(program, oldCommit), /缺少该提交的程序仓检查入口/)
})

async function until(check, ms = 5000) {
  const deadline = Date.now() + ms
  while (!check()) {
    assert.ok(Date.now() < deadline, '等待子进程结果超时')
    await new Promise(done => setTimeout(done, 20))
  }
}

test('固定业务合同范围从对应提交的 H02 元数据读取并兼容旧提交', async t => {
  const root = temporaryDirectory(t, 'hep-contract-owner-'), repositories = {}
  for (const [key, path] of Object.entries({ workspace: '.', ...repositoryPaths })) {
    const directory = join(root, path)
    mkdirSync(directory, { recursive: true })
    git(directory, 'init', '-b', 'main')
    git(directory, 'config', 'user.name', 'Contract Test')
    git(directory, 'config', 'user.email', 'contract@example.invalid')
    git(directory, 'remote', 'add', 'origin', directory)
    git(directory, 'commit', '--allow-empty', '-qm', '源仓')
    if (key !== 'workspace') repositories[key] = { url: directory, ref: 'main' }
  }
  write(join(root, '.hep/sources.json'), JSON.stringify({ schema_version: 1, directory_layout_version: 3, skills: [], repositories }))
  const lock = join(root, '.hep/workspace.lock.yaml')
  const originalLock = JSON.stringify({ schemaVersion: 1, pluginSources: {
    platform: { scope: '@hep-platform' }, business: { scope: '@hep-business' }, publicPlatformPackages: [],
  } })
  write(lock, originalLock)
  const program = join(root, repositoryPaths.platform), business = join(root, repositoryPaths.business_agents)
  const legacy = join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), owner = join(program, 'packages/host/hep-assets/package.json')
  const contract = 'contract/asset-contract.v1.schema.json'
  const schema = JSON.stringify({ $id: 'https://example.invalid/business-contract' })
  write(legacy, '{"hepAssetContract":"^1.0.0"}')
  write(join(business, contract), schema)
  for (const directory of [program, business]) {
    git(directory, 'add', '.')
    git(directory, 'commit', '-qm', '锁定旧来源合同')
  }
  const log = t.mock.method(console, 'log', () => {})
  const inspect = async () => {
    await main(['lock', '--root', root, '--sources-only', '--dry-run'])
    return JSON.parse(log.mock.calls.at(-1).arguments[0]).assetContract
  }
  const expected = { range: '^1.0.0', schemaId: JSON.parse(schema).$id,
    sha256: createHash('sha256').update(schema).digest('hex'), path: contract }
  assert.deepEqual(await inspect(), expected)

  write(owner, JSON.stringify({ hepAssetContract: '^1.2.0', exports: { './business-asset-contract': './contracts/business-asset-contract.ts' } }))
  assert.deepEqual(await inspect(), expected, '固定版本不读取工作树中的新所有者')
  git(program, 'add', '.')
  git(program, 'commit', '-qm', '交由 H02 声明兼容范围')
  assert.deepEqual(await inspect(), { ...expected, range: '^1.2.0' })

  const current = 'contract/asset-contract.v3.schema.json'
  const currentSchema = JSON.stringify({ $id: 'https://example.invalid/business-contract/v3' })
  write(join(business, current), currentSchema)
  write(owner, JSON.stringify({ hepAssetContract: '^1.2.0', hepAssetContractPath: contract,
    hepHarnessAssetContract: '^2.0.0 || ^3.0.0', hepHarnessAssetContractPath: current }))
  for (const directory of [program, business]) {
    git(directory, 'add', '.')
    git(directory, 'commit', '-qm', '冻结 v3 业务资产合同')
  }
  assert.deepEqual(await inspect(), { range: '^2.0.0 || ^3.0.0', schemaId: JSON.parse(currentSchema).$id,
    sha256: createHash('sha256').update(currentSchema).digest('hex'), path: current, catalog: { ...expected, range: '^1.2.0' } })

  write(owner, JSON.stringify({ exports: { './business-asset-contract': './contracts/business-asset-contract.ts' } }))
  git(program, 'add', '.')
  git(program, 'commit', '-qm', '移除 H02 兼容范围')
  await assert.rejects(inspect(), /H02 业务资产合同缺少 hepAssetContract/)
  assert.equal(readFileSync(lock, 'utf8'), originalLock)
})

test('计划准备实时输出且保留 JSON，静默有心跳，分块凭据在终端与日志中均脱敏', async t => {
  const root = temporaryDirectory(t, 'hep-release-progress-')
  const cli = join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/dsh-deploy')
  write(cli, '#!' + process.execPath + '\n' + `
const fs=require('node:fs'),path=require('node:path');
const root=${JSON.stringify(root)};
process.stderr.write('准备开始\\n凭据 https://name:github_pat_split');
setTimeout(()=>process.stderr.write('secret@example.invalid/repo?token=splitsecret\\n{"authorization":"Basic private-base64"}\\nProxy-Authorization: Basic private-proxy-base64\\n'),30);
const wait=setInterval(()=>{
 if(!fs.existsSync(path.join(root,'continue')))return;
 clearInterval(wait);console.log(JSON.stringify({result:'构建已就绪'}));
},20);
`)
  chmodSync(cli, 0o755)
  const log = join(root, 'plan.log')
  const modulePath = fileURLToPath(new URL('../tools/package.mts', import.meta.url))
  const source = `import {runPackageCommand} from ${JSON.stringify(modulePath)}; const result=await runPackageCommand(${JSON.stringify(root)},['release-plan'],{capture:true,heartbeatMs:50,log:${JSON.stringify(log)}}); process.stdout.write(result);`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM') })
  let stdout = '', stderr = ''
  child.stdout.on('data', value => { stdout += value })
  child.stderr.on('data', value => { stderr += value })
  const closed = new Promise(done => child.once('close', (code, signal) => done({code,signal})))
  await until(() => stderr.includes('仍在执行') && stderr.includes('example.invalid'))
  assert.equal(child.exitCode, null)
  assert.ok(stderr.includes('准备开始'))
  assert.equal(stdout, '')
  assert.doesNotMatch(stderr, /splitsecret|github_pat_split|name:|private-base64|private-proxy-base64/)
  assert.match(readFileSync(log, 'utf8'), /准备开始/)
  assert.doesNotMatch(readFileSync(log, 'utf8'), /splitsecret|github_pat_split|name:|private-base64|private-proxy-base64/)
  write(join(root, 'continue'), '')
  assert.deepEqual(await closed, {code:0,signal:null})
  assert.deepEqual(JSON.parse(stdout), {result:'构建已就绪'})
})

test('取消打包终止其下载子进程组并及时返回', { skip: process.platform === 'win32' }, async t => {
  const root = temporaryDirectory(t, 'hep-release-cancel-')
  const cli = join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/dsh-deploy')
  write(cli, '#!' + process.execPath + '\n' + `
const {spawn}=require('node:child_process');
const fs=require('node:fs'),path=require('node:path');
const root=${JSON.stringify(root)};
const source='process.on("SIGTERM",()=>{});require("node:fs").writeFileSync('+JSON.stringify(path.join(root,'download.pid'))+',String(process.pid));setInterval(()=>{},1000);';
spawn(process.execPath,['-e',source],{stdio:'ignore'});
setInterval(()=>{},1000);
`)
  chmodSync(cli, 0o755)
  const modulePath = fileURLToPath(new URL('../tools/package.mts', import.meta.url))
  const source = `import {runPackageCommand} from ${JSON.stringify(modulePath)}; try {await runPackageCommand(${JSON.stringify(root)},['release-prepare']);} catch(error){process.exitCode=error.cause?.signal==='SIGTERM'?143:1;}`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: 'ignore' })
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
  const closed = new Promise(done => child.once('close', code => done(code)))
  await until(() => existsSync(join(root, 'download.pid')))
  const download = Number(readFileSync(join(root, 'download.pid'), 'utf8'))
  child.kill('SIGTERM')
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000)
  try { assert.equal(await closed, 143) } finally { clearTimeout(timeout) }
  await until(() => {
    try {
      if (process.platform === 'linux') return /\) Z /.test(readFileSync(`/proc/${download}/stat`, 'utf8'))
      process.kill(download,0);return false
    } catch(error) { return error.code === 'ENOENT' || error.code === 'ESRCH' }
  })
})

test('重复中断仍等到韧性子命令清理再报告取消', { skip: process.platform === 'win32', timeout: 12_000 }, async t => {
  const root = temporaryDirectory(t, 'hep-package-resilience-cancel-')
  const fixture = join(root, 'resilience.mjs')
  const ready = join(root, 'ready')
  const stopping = join(root, 'stopping')
  const cleaned = join(root, 'cleaned')
  write(fixture, [
    "import { writeFileSync } from 'node:fs'",
    "process.once('SIGTERM', () => {",
    "  writeFileSync(" + JSON.stringify(stopping) + ", 'stopping')",
    "  setTimeout(() => {",
    "  writeFileSync(" + JSON.stringify(cleaned) + ", 'complete')",
    "  process.exit(143)",
    "  }, 2400)",
    "})",
    "writeFileSync(" + JSON.stringify(ready) + ", 'ready')",
    "setInterval(() => {}, 1000)",
  ].join('\n'))
  const modulePath = new URL('../tools/package-process.mts', import.meta.url).href
  const source = [
    "import { runPackageProcess } from " + JSON.stringify(modulePath),
    "try { await runPackageProcess(process.argv[1], process.execPath, [process.argv[2]], { terminationGraceMs: 6000 }) }",
    "catch (error) { process.exitCode = error.cause?.code === 'ABORT_ERR' ? 143 : 1 }",
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, root, fixture], { stdio: 'ignore' })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  const closed = new Promise(done => child.once('close', code => done(code)))
  await until(() => existsSync(ready))
  assert.equal(child.kill('SIGINT'), true)
  await until(() => existsSync(stopping))
  assert.equal(child.kill('SIGTERM'), true)
  assert.equal(await closed, 143)
  assert.equal(readFileSync(cleaned, 'utf8'), 'complete')
})

test('七仓统一入口冻结正式来源，开发打包记录漂移与执行结果且不回写资产仓', async t => {
  const root = temporaryDirectory(t, 'hep-release-test-')
  const repositories = {}
  for (const [key, path] of Object.entries({ workspace: '.', ...repositoryPaths })) {
    const dir = join(root, path)
    mkdirSync(dir, { recursive: true })
    const plugin = key.endsWith('_plugins') && pluginRepositories[key.replace(/_plugins$/, '')]
    const origin = plugin ? 'https://github.com/' + plugin.name + '.git' : dir
    const ref = plugin ? pluginBranch : 'main'
    git(dir, 'init', '-b', ref)
    git(dir, 'config', 'user.name', 'Release Test')
    git(dir, 'config', 'user.email', 'test@example.invalid')
    git(dir, 'remote', 'add', 'origin', origin)
    write(join(dir, 'README.md'), key)
    write(join(dir, 'AGENTS.md'), '测试研发指引\n')
    if (key.endsWith('_plugins')) writePluginSource(dir, key.split('_')[0])
    if (key !== 'workspace') repositories[key] = { url: origin, ref }
  }
  write(join(root, '.gitignore'), Object.values(repositoryPaths).map(path => '/' + path + '/').join('\n') + '\n/.hep/releases/\n/.hep/state/\n/.hep/toolchain/\n/.tmp/\n')
  write(join(root, 'manager-workspace/.manager-workspace'), '测试管理工作区\n')
  const plan = { environment: 'lab', arch: 'arm64', image: { id: 'sha256:' + '1'.repeat(64), fingerprint: 'sha256:' + '2'.repeat(64), arch: 'arm64' },
    agentImage: undefined,
    runtime: { sha256: '3'.repeat(64) }, config: { sha256: '4'.repeat(64), references: [] }, platform: { assetsDir: '/prepared', imageArchive: '/image.tar' },
    agent: { resourcesDir: '/prepared-agent', mode: 'online', platformUrl: 'http://lan.example/hep/' } }
  const program = join(root, repositoryPaths.platform)
  const assetRoot = join(root, repositoryPaths.data)
  write(join(assetRoot, '.gitignore'), '/.hep/state/\n/.tmp/\n')
  write(join(assetRoot, 'mcp/shared/fault-report-v3/verify-wiring.mjs'), 'export async function verifyReportPublications() {}\n')
  const candidateDrift = join(program, 'candidate-drift')
  const changedConfig = join(program, 'changed-config')
  const preparedPath = join(program, 'prepared'), offlineJourney = join(program, 'offline-journey')
  write(join(program, '.gitignore'), '/prepared\n/offline-journey\n/candidate-drift\n/changed-config\n/block-check\n/block-directory-scan\n/block-lfx-check\n/different-worktree\n/checks-run\n/block-release-plan\n/stale-image\n/changed-agent-image\n/changed-runtime-archive\n')
  plan.agentImage = { ...plan.image }
  write(join(program, 'plan.json'), JSON.stringify(plan))
  write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), JSON.stringify({ hepAssetContract: '^1.0.0', hepHarnessAssetContract: '^2.0.0' }))
  write(join(root, repositoryPaths.business_agents, 'contract/asset-contract.v2.schema.json'), JSON.stringify({ $id: 'https://example.invalid/business-contract/v2' }))
  write(join(program, 'packages/tooling/hep-deploy/release-config.mts'), `
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
export function releasePlan(program, data, environment, { strictImage, runtimeBundle, lockedImage } = {}) {
  const plan = JSON.parse(readFileSync(join(program, 'plan.json'), 'utf8'))
  if (existsSync(join(program, 'changed-config'))) plan.config.sha256 = '5'.repeat(64)
  if (existsSync(join(program, 'offline-journey'))) plan.agent.mode = 'offline'
  plan.agentImage = { ...plan.image }
  if (existsSync(join(program, 'changed-agent-image'))) plan.agentImage.id = 'sha256:' + '8'.repeat(64)
  if (existsSync(join(program, 'stale-image'))) {
    if (strictImage) throw new Error('正式候选：镜像构建指纹不符')
    plan.warnings = ['镜像构建指纹不符']
  }
  if (runtimeBundle) {
    delete plan.agentImage
    plan.image = lockedImage
    if (existsSync(join(program, 'changed-runtime-archive'))) throw new Error('Runtime 归档摘要不同')
    plan.platform.imageArchive = join(runtimeBundle, 'dsh-runtime.tar')
    plan.agent.imageArchive = plan.platform.imageArchive
  }
  return { ...plan, environment }
}
`)
  const journeyCandidate = join(root, repositoryPaths.business_agents, 'agents', journeyAgentId)
  write(join(program, 'packages/tooling/hep-deploy/agent/snapshot.mts'), `
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
export function inspectAgentSnapshot({ programRoot, assetRoot, agentId, experimentId }) {
  assert.ok(existsSync(join(programRoot, 'prepared')), '离线种子读取前须准备业务构建产物')
  return { candidate: ${JSON.stringify(journeyCandidate)}, git: { commit: experimentId.split('@')[1], dirty: false },
    source: { harness_schema_version: '3.0', profile: 'web', preset_id: agentId, optional_env_names: [], patch: [] } }
}
`)
  write(join(program, 'packages/host/hep-mcp/package.json'), '{"name":"@harness-engineering-platform/hep-mcp"}\n')
  write(join(program, 'packages/host/hep-mcp/contracts/harness-connections.ts'),
    `export { mcpConnectionsFromPatches } from ${JSON.stringify(new URL('../harness-engineering-platform/packages/host/hep-mcp/contracts/harness-connections.ts', import.meta.url).href)}\n`)
  write(join(program, 'packages/runtime/hep-business-runtime/package.json'), '{"name":"@harness-engineering-platform/hep-business-runtime"}\n')
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/standalone/source.mts'),
    `export { standalonePathsForSource } from ${JSON.stringify(new URL('../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/standalone/source.mts', import.meta.url).href)}\n`)
  write(join(journeyCandidate, 'dsh-home/profiles/web/harness-bundle/cordis.patch.yml'),
    JSON.stringify([{ id: 'mcp-session-manager', config: { servers: [{ id: 'fixture-secondary' }] } }]))
  const checkerVersion = '1.1.0'
  write(join(program, 'packages/host/hep-context/package.json'), '{"name":"@harness-engineering-platform/hep-context"}\n')
  write(join(program, 'packages/host/hep-context/resources/directory-layout.json'), '{"schemaVersion":2}\n')
  const pluginChecker = new URL('../harness-engineering-platform/scripts/check/plugin-sources.mts', import.meta.url)
  write(join(program, 'scripts/check/plugin-sources.mts'), `export { verifyPluginSources } from ${JSON.stringify(pluginChecker.href)}\n`)
  write(join(program, 'packages/host/hep-mcp/contracts/lfx-frozen-assets.ts'), 'export const verifyFrozenLfxDirectories = () => []\n')
  write(join(program, 'packages/host/hep-context/contracts/directory-layout.ts'), `
import { existsSync } from 'node:fs'
import { join } from 'node:path'
export function inspectLayout(root, layout = 'workspace') {
  const issues = existsSync(join(root, 'harness-engineering-platform/block-directory-scan'))
    ? [{code:'required_directory_missing',path:'business-agents',message:'fixture missing directory'}] : []
  return {root,layout,ok:issues.length===0,issues,delegated:[]}
}
`)
  write(join(program, 'scripts/check/package.json'), JSON.stringify({ version: checkerVersion }))
  write(join(program, 'scripts/check/runner.mts'), `
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
const [rootFlag, root, pointFlag, point, idFlag, id, ...flags] = process.argv.slice(2)
assert.deepEqual([rootFlag, pointFlag, idFlag], ['--root', '--point', '--id'])
assert.deepEqual(flags, point === 'B' ? ['--strict','--json'] : ['--strict','--inventory','--json'])
assert.match(id, point === 'B' ? /^(C-CFG-0[234]|C-DEP-07|C-CON-02|C-DOC-04|C-EXT-02)$/ : /^(C-SSOT-06|C-LFX-01|C-EXT-01)$/)
const startedAt = new Date().toISOString()
const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const program = new URL('../../', import.meta.url)
appendFileSync(new URL('checks-run', program), id + '\\n')
const ok = !(existsSync(new URL('block-check', program)) && id === 'C-CFG-03')
  && !(existsSync(new URL('block-lfx-check', program)) && id === 'C-LFX-01')
const worktreeSha256 = (point === 'L' && root.endsWith('/harness-engineering-platform')
  && existsSync(new URL('different-worktree', program)) ? 'f' : 'e').repeat(64)
console.log(JSON.stringify({ schema_version: 1, ok,
  checker: { version: ${JSON.stringify(checkerVersion)}, nodeVersion: process.versions.node, platform: process.platform, arch: process.arch },
  repositories: [{ root, point, ok, grace: false, startedAt, finishedAt: new Date().toISOString(),
    source: { commit, dirty: false, changedOnly: false, worktreeSha256 },
    checks: [{ id, mode: 'block', status: ok ? 'pass' : 'fail', accepted: [], findings: ok ? [] : [{ message: 'blocked by fixture' }] }] }] }))
if (!ok) process.exitCode = 1
`)
  // 单元替身只检查进程边界，不代表真实 ARM 部署验收。
  const cli = join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
  write(cli, '#!' + process.execPath + '\n' + `
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), at = key => args[args.indexOf(key) + 1];
const root = path.resolve(__dirname, '../../../..');
if (args[0] === 'release-plan') {
  if (fs.existsSync(path.join(root, 'block-release-plan'))) process.exit(7);
  const plan = JSON.parse(fs.readFileSync(path.join(root, 'plan.json'), 'utf8'));
  if (args.includes('--kind') && at('--kind') === 'agent') {
    plan.image = { ...plan.image, id: 'sha256:' + '8'.repeat(64), archiveSha256: '9'.repeat(64) };
    plan.agentImage = plan.image;
    plan.agent.imageArchive = '/registered-a.tar';
  }
  console.log(JSON.stringify(plan));
  process.exit(0);
}
if (fs.existsSync(path.join(root, 'fail'))) process.exit(7);
if (args[0] === 'release-prepare') {
  fs.writeFileSync(path.join(root, 'prepared'), JSON.stringify(args));
  if (fs.existsSync(path.join(root, 'advance-head'))) require('node:child_process').execFileSync('git', ['-C', root, 'commit', '--allow-empty', '-qm', 'source advanced']);
  if (fs.existsSync(path.join(root, 'candidate-drift'))) fs.writeFileSync(path.join(root, 'changed-config'), '');
  process.exit(0);
}
if (!fs.existsSync(path.join(root, 'prepared'))) process.exit(8);
const out = at('--out'); fs.mkdirSync(out, {recursive:true});
fs.writeFileSync(path.join(out, 'fixture.zip'), 'fixture');
fs.writeFileSync(path.join(out, 'fixture.zip.sha256'), 'digest  fixture.zip\\n');
if (args.includes('--evidence-dir')) { const dir=at('--evidence-dir'); fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'export.json'), '{}'); }
fs.writeFileSync(path.join(out, 'arguments.json'), JSON.stringify(args));
`)
  chmodSync(cli, 0o755)
  for (const path of Object.values(repositoryPaths)) { git(join(root, path), 'add', '.'); git(join(root, path), 'commit', '-qm', 'source'); }
  const pluginProof = publicationFixture(root, {
    evidence: temporaryDirectory(t, 'hep-package-publications-'),
    platformCommit: git(join(root, repositoryPaths.platform_plugins), 'rev-parse', 'HEAD'),
    businessCommit: git(join(root, repositoryPaths.business_plugins), 'rev-parse', 'HEAD'),
  })
  const { pluginPublicationTrust } = pluginProof.configuration
  const [platformPlugin, businessPlugin] = pluginProof.lock.published
  const businessRepository = join(root, repositoryPaths.business_agents)
  const businessArchive = { name: businessPlugin.name, path: join(pluginProof.evidence, archiveFile(businessPlugin.sha256)) }
  pluginPublicationTrust.businessCopies = Object.fromEntries(['alpha', journeyAgentId].flatMap(agent =>
    Object.entries(writeBusinessCopies(businessRepository, agent, businessArchive).rules)))
  git(businessRepository, 'add', 'agents', 'tools/build-client.mjs')
  git(businessRepository, 'commit', '--amend', '--no-edit', '-q')
  write(join(root, '.hep/sources.json'), JSON.stringify({ schema_version: 1, directory_layout_version: 3,
    skills: [], repositories, pluginPublicationTrust }))
  chmodSync(join(root, '.hep/sources.json'), 0o600)
  write(join(root, '.hep/workspace.lock.yaml'), JSON.stringify({ schemaVersion: 1, environment: 'lab', image: plan.image, agentImage: plan.agentImage, pluginSources: { ...pluginProof.lock,
    publicPlatformPackages: [platformPlugin.name],
    consumers: { platform: [platformPlugin.name], management: [platformPlugin.name], 'business:alpha': [businessPlugin.name],
      [`business:${journeyAgentId}`]: [businessPlugin.name] },
  } }))
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'control')
  await main(['lock', '--root', root, '--environment', 'lab'])
  const lock = json(join(root, '.hep/workspace.lock.yaml'))
  assert.equal(Object.keys(lock.repositories).length, 7)
  assert.equal(lock.assetContract.path, 'contract/asset-contract.v2.schema.json')
  assert.equal(lock.assetContract.range, '^2.0.0')
  assert.equal(loadSources(root).repositories.platform.commit, lock.repositories.platform.commit)
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'lock')
  await main(['lock', '--root', root, '--sources-only', '--dry-run'])
  assert.deepEqual(json(join(root, '.hep/workspace.lock.yaml')), lock)
  await main(['lock', '--root', root, '--sources-only'])
  const sourceOnlyLock = json(join(root, '.hep/workspace.lock.yaml'))
  assert.equal(sourceOnlyLock.repositories.workspace.commit, git(root, 'rev-parse', 'HEAD'))
  assert.deepEqual(sourceOnlyLock.image, lock.image)
  assert.deepEqual(sourceOnlyLock.config, lock.config)
  assert.doesNotThrow(() => assertLocked(root, lock, plan))
  write(join(program, 'dirty'), 'change')
  assert.doesNotThrow(() => assertLocked(root, lock, plan))
  rmSync(join(program, 'dirty'))
  assert.doesNotThrow(() => assertLocked(root, lock, { ...plan, config: { sha256: 'changed' } }))
  const external = temporaryDirectory(t, 'hep-release-output-')
  const externalOutput = join(external, 'release with spaces')
  const packageArgs = ['package', '--root', root, '--environment', 'lab']
  const needsEvidence = [...packageArgs, '--output', externalOutput]
  const report = join(external, 'platform-resilience.json')
  const evidence = resilienceFixture(lock.repositories.platform.commit, plan.image.id)
  await assert.rejects(main(needsEvidence), /C-ISO-03.*缺少/)
  assert.equal(existsSync(externalOutput), false)
  assert.equal(existsSync(join(program, 'prepared')), false)
  const verifyArgs = ['--resilience-report', report]
  for (const [data, error] of [[{ ...evidence, commit: '0'.repeat(40) }, /提交.*不一致/],
    [{ ...evidence, dirty: true }, /干净工作树/], [{ ...evidence, results: evidence.results.slice(1) }, /八个完整/]]) {
    write(report, JSON.stringify(data))
    await assert.rejects(main([...needsEvidence, ...verifyArgs]), error)
    assert.equal(existsSync(externalOutput), false)
  }
  write(report, JSON.stringify(evidence))
  write(join(program, 'dirty'), '未测试文件')
  await assert.rejects(main([...needsEvidence, ...verifyArgs]), /未提交改动/)
  rmSync(join(program, 'dirty'))
  await main([...needsEvidence, ...verifyArgs])
  const verified = json(join(externalOutput, 'release.manifest.yaml'))
  assert.equal(verified.status, 'completed')
  assert.equal(verified.resilience.status, 'verified')
  assert.equal(verified.sourceMode, 'working-tree')
  assert.equal(verified.resilience.commit, lock.repositories.platform.commit)
  assert.match(verified.resilience.sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(readFileSync(join(externalOutput, verified.resilience.report)), readFileSync(report))
  const out = join(root, '.hep/releases/test')
  await main(['package', '--root', root, '--environment', 'lab', '--kind', 'all', '--agent', 'alpha', '--output', out, '--dry-run'])
  assert.equal(existsSync(out), false)
  const before = repositorySnapshot(root)
  git(program, 'switch', '-qc', 'feat/verify-source-ref')
  assert.equal(repositorySnapshot(root).platform.ref, 'feat/verify-source-ref')
  git(program, 'switch', '-q', '--detach')
  assert.equal(repositorySnapshot(root).platform.ref, null)
  git(program, 'switch', '-q', before.platform.ref)
  await main(['package', '--root', root, '--environment', 'lab', '--kind', 'all', '--agent', 'alpha', '--output', out, ...verifyArgs])
  assert.deepEqual(repositorySnapshot(root), before)
  assert.equal(json(join(out, 'release.manifest.yaml')).status, 'completed')
  assert.equal(json(join(out, 'workspace.lock.yaml')).repositories.workspace.commit, git(root, 'rev-parse', 'HEAD'))
  assert.equal(json(join(out, 'release.manifest.yaml')).artifacts.length, 2)
  assert.equal(json(join(program, 'prepared'))[0], 'release-prepare')
  assert.ok(json(join(out, 'platform-bundle/arguments.json')).includes('--include-working-tree'))
  const agentArgs = json(join(out, 'agent-bundles/arguments.json'))
  assert.ok(agentArgs.includes('business:alpha'))
  const platformArgsForDevelopment = json(join(out, 'platform-bundle/arguments.json'))
  assert.equal(platformArgsForDevelopment[platformArgsForDevelopment.indexOf('--image-archive') + 1], '/image.tar')
  assert.equal(platformArgsForDevelopment[platformArgsForDevelopment.indexOf('--image-id') + 1], plan.image.id)
  assert.equal(agentArgs[agentArgs.indexOf('--image-archive') + 1], plan.platform.imageArchive)
  const standaloneOut = join(root, '.hep/releases/agent')
  const standaloneArgs = ['package', '--root', root, '--environment', 'lab', '--kind', 'agent', '--agent', 'alpha', '--output', standaloneOut, ...verifyArgs]
  await assert.rejects(main([...standaloneArgs, '--target-platform-url', 'http://isolated.test/wrong/']), /与站点基址不一致/)
  const standaloneTarget = 'http://isolated.test/hep/'
  await main([...standaloneArgs, '--target-platform-url', standaloneTarget])
  const standalone = json(join(standaloneOut, 'release.manifest.yaml'))
  const assembled = json(join(standaloneOut, 'agent-bundles/arguments.json'))
  const prepared = json(join(program, 'prepared'))
  assert.equal(standalone.image.id, 'sha256:' + '8'.repeat(64))
  assert.equal(standalone.agentPlatformUrl, standaloneTarget)
  assert.equal(assembled[assembled.indexOf('--target-platform-url') + 1], standaloneTarget)
  assert.ok(!Object.hasOwn(standalone, 'agentImage'))
  assert.deepEqual(json(join(standaloneOut, 'config.snapshot.json')).image, standalone.image)
  assert.deepEqual(json(join(standaloneOut, 'workspace.lock.yaml')).image, standalone.image)
  for (const args of [assembled, prepared]) {
    assert.equal(args[args.indexOf('--expected-image-id') + 1], standalone.image.id)
    assert.equal(args[args.indexOf('--expected-archive-sha256') + 1], standalone.image.archiveSha256)
    assert.ok(!args.includes('--current-runtime'))
  }
  assert.equal(assembled[assembled.indexOf('--image-archive') + 1], '/registered-a.tar')

  assert.ok(agentArgs.includes('--current-runtime'))
  assert.equal(agentArgs[agentArgs.indexOf('--resources-dir') + 1], '/prepared-agent')
  assert.equal(agentArgs[agentArgs.indexOf('--expected-image-id') + 1], plan.agentImage.id)
  assert.deepEqual(agentArgs.slice(agentArgs.indexOf('--target-platform-url'), agentArgs.indexOf('--target-platform-url') + 2), ['--target-platform-url', 'http://lan.example/hep/'])
  const gcState = join(assetRoot, '.hep/state')
  assert.deepEqual(readdirSync(gcState), ['gc-runs'])
  const gcRuns = join(gcState, 'gc-runs')
  const scheduledRun = readdirSync(gcRuns).find(name => /^run-.*\.json$/u.test(name))
  assert.ok(scheduledRun)
  const gc = json(join(gcRuns, scheduledRun))
  assert.equal(gc.status, 'completed')
  assert.equal(gc.mode, 'automatic')
  assert.deepEqual(gc.removed, [])
  assert.equal(git(assetRoot, 'status', '--porcelain'), '')
  assert.equal(existsSync(join(out, 'evidence/export.json')), true)
  const candidate = join(root, '.hep/releases/official')
  const publicationArgs = ['--plugin-publications', pluginProof.evidence]
  const candidateArgs = [...packageArgs, '--release-candidate', ...publicationArgs, '--kind', 'all', '--agent', 'alpha', '--output', candidate, ...verifyArgs]
  await assert.rejects(main(candidateArgs), /正式候选要求仓库工作树干净/)
  const signed = makeTaggedFixture(root, pluginProof, {
    platform: join(root, repositoryPaths.platform_plugins), business: join(root, repositoryPaths.business_plugins),
  })
  const sourceFile = join(root, '.hep/sources.json')
  const trust = json(sourceFile)
  trust.pluginPublicationTrust.sshSigningKeys = signed.keys
  write(sourceFile, JSON.stringify(trust))
  const currentLock = json(join(root, '.hep/workspace.lock.yaml'))
  const { agentImage: _agentImage, ...baseLock } = currentLock
  const image = { ...plan.image, archiveSha256: '6'.repeat(64), buildEvidenceSha256: '7'.repeat(64) }
  const taggedLock = { ...baseLock, schemaVersion: 2, image, pluginSources: { ...currentLock.pluginSources, tags: signed.tags } }
  delete taggedLock.pluginSources.releases
  write(join(root, '.hep/workspace.lock.yaml'), JSON.stringify(taggedLock))
  git(root, 'add', '.hep/workspace.lock.yaml', '.hep/sources.json')
  git(root, 'commit', '-qm', 'lock refreshed')
  assert.deepEqual((await inspectPackageInputs(root, 'lab')).drift, [])
  write(join(assetRoot, 'dirty'), 'deployed config')
  await assert.rejects(main(candidateArgs), /正式候选要求仓库工作树干净/)
  rmSync(join(assetRoot, 'dirty'))
  write(report, JSON.stringify({ ...evidence, runtimeImage: 'sha256:' + '9'.repeat(64) }))
  chmodSync(report, 0o600)
  await assert.rejects(main(candidateArgs), /韧性报告的 Runtime Image ID 与候选镜像/)
  write(report, JSON.stringify({ ...evidence, runtimeImage: image.id }))
  await assert.rejects(main(candidateArgs), /缺少同批七仓韧性来源回执/)
  assert.equal(existsSync(candidate), false)
  assert.throws(() => verifyPackageWorkspaceEnvironment(root, { HEP_LAB_ROOT: root, HARNESS_PROGRAM_ROOT: external }),
    /绑定到另一工作区（HARNESS_PROGRAM_ROOT）/)
  verifyPackageWorkspaceEnvironment(root, { HEP_LAB_ROOT: root, HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: assetRoot })
  const dirtyReport = join(root, 'untracked-resilience.json')
  let ran = false
  await assert.rejects(recordWorkspaceResilience(root, dirtyReport, image.id, async () => { ran = true }), /工作树干净/)
  assert.equal(ran || existsSync(dirtyReport), false)
  const interrupted = join(external, 'interrupted-resilience.json')
  await assert.rejects(recordWorkspaceResilience(root, interrupted, image.id, async () => { throw Error('本轮被取消') }), /取消/)
  assert.equal(existsSync(resilienceSourcePath(interrupted)), false)
  rmSync(report)
  await recordWorkspaceResilience(root, report, image.id, async () => {
    write(report, JSON.stringify({ ...evidence, runtimeImage: image.id }))
  })
  const sourceFilePath = resilienceSourcePath(report)
  const sourceBytes = readFileSync(sourceFilePath)
  const stale = JSON.parse(sourceBytes)
  stale.sources.data.commit = '0'.repeat(40)
  write(sourceFilePath, JSON.stringify(stale))
  await assert.rejects(main(candidateArgs), /七仓韧性来源与候选不一致：data/)
  assert.equal(existsSync(candidate), false)
  write(sourceFilePath, sourceBytes)
  const changedDuringRun = join(external, 'data-moved-during-resilience.json')
  try {
    await assert.rejects(recordWorkspaceResilience(root, changedDuringRun, image.id, async () => {
      write(changedDuringRun, JSON.stringify({ ...evidence, runtimeImage: image.id }))
      git(assetRoot, 'switch', '-q', '--detach')
      git(assetRoot, 'commit', '--allow-empty', '-qm', '验收期间更新数据仓')
    }), /八项验收期间七仓来源发生变化/)
    assert.equal(existsSync(resilienceSourcePath(changedDuringRun)), false)
  } finally { git(assetRoot, 'switch', '-q', 'main') }
  await assert.rejects(main([...candidateArgs, '--environment', 'different']), /尚未冻结环境 different/)
  await assert.rejects(main([...candidateArgs, '--accept-risk']), /正式候选要求通过 resilience/)
  write(join(program, 'stale-image'), '')
  assert.deepEqual((await inspectPackageInputs(root, 'lab')).drift, [])
  await assert.rejects(main([...candidateArgs, '--dry-run']), /正式候选.*镜像构建指纹不符/)
  assert.equal(existsSync(candidate), false)
  rmSync(join(program, 'stale-image'))
  write(join(program, 'changed-agent-image'), '')
  assert.deepEqual((await inspectPackageInputs(root, 'lab')).drift, [])
  await main([...candidateArgs, '--dry-run'])
  rmSync(join(program, 'changed-agent-image'))
  write(join(program, 'changed-runtime-archive'), '')
  await assert.rejects(main([...candidateArgs, '--dry-run']), /Runtime 归档摘要不同/)
  rmSync(join(program, 'changed-runtime-archive'))
  await main([...candidateArgs, '--dry-run'])
  assert.equal(existsSync(candidate), false)
  assert.equal(existsSync(join(program, 'checks-run')), false)
  const blockedCandidate = join(root, '.hep/releases/official-blocked')
  write(join(program, 'block-check'), '')
  await assert.rejects(main([...candidateArgs, '--output', blockedCandidate]), /构建前检查 C-CFG-03 未通过/)
  assert.equal(json(join(blockedCandidate, 'release.manifest.yaml')).status, 'failed')
  assert.equal(json(join(blockedCandidate, 'evidence/C-CFG-03.json')).repositories[0].checks[0].status, 'fail')
  assert.equal(existsSync(join(blockedCandidate, 'logs/prepare.log')), false)
  rmSync(join(program, 'block-check'))
  rmSync(join(program, 'checks-run'))
  const directoryBlocked = join(root, '.hep/releases/official-directory-blocked')
  write(join(program, 'block-directory-scan'), '')
  await assert.rejects(main([...candidateArgs, '--output', directoryBlocked]), /候选工作区实体目录报告缺失、合同摘要不符或存在违规路径/)
  assert.equal(json(join(directoryBlocked, `evidence/${workspaceDirectoryReport}.json`)).ok, false)
  assert.equal(existsSync(join(directoryBlocked, 'logs/prepare.log')), false)
  rmSync(join(program, 'block-directory-scan'))
  rmSync(join(program, 'checks-run'))
  const inconsistentCandidate = join(root, '.hep/releases/official-worktree-mismatch')
  write(join(program, 'different-worktree'), '')
  await assert.rejects(main([...candidateArgs, '--output', inconsistentCandidate]), /C-SSOT-06.platform 的 platform 工作树与本批其他检查不一致/)
  assert.equal(json(join(inconsistentCandidate, 'release.manifest.yaml')).status, 'failed')
  assert.equal(existsSync(join(inconsistentCandidate, 'logs/prepare.log')), false)
  rmSync(join(program, 'different-worktree'))
  rmSync(join(program, 'checks-run'))
  await main(candidateArgs)
  assert.deepEqual(readFileSync(join(program, 'checks-run'), 'utf8').trim().split('\n'),
    ['C-CFG-02', 'C-CFG-03', 'C-CFG-04', 'C-CON-02', 'C-DEP-07', 'C-DOC-04', 'C-EXT-02', 'C-DEP-07', ...candidateDirectoryRules.map(rule => rule.id)])
  const official = json(join(candidate, 'release.manifest.yaml'))
  const officialConfig = json(join(candidate, 'config.snapshot.json'))
  const platformArgs = json(join(candidate, 'platform-bundle/arguments.json'))
  assert.equal(official.status, 'completed')
  assert.equal(official.sourceMode, 'committed')
  assert.equal(officialConfig.sourceMode, 'committed')
  assert.equal(official.resilience.sourceReceiptSha256, sha256(sourceBytes))
  assert.deepEqual(readFileSync(join(candidate, resilienceSourcePath(official.resilience.report))), sourceBytes)
  assert.deepEqual(officialConfig.assetContract, lock.assetContract)
  assert.equal(official.sourceSha256, frozenSourceDigest(official.repositories, official.configSnapshotSha256))
  assert.equal(official.buildCheckEvidence.sourceSha256, official.sourceSha256)
  assert.equal(official.buildCheckEvidence.checkerVersion, checkerVersion)
  assert.equal(official.buildCheckEvidence.workspaceLockSha256, createHash('sha256').update(readFileSync(join(candidate, 'workspace.lock.yaml'))).digest('hex'))
  for (const id of ['C-CFG-02', 'C-CFG-03', 'C-CFG-04', 'C-CON-02', 'C-DEP-07', 'C-DOC-04', 'C-EXT-02', 'data-C-DEP-07']) {
    const original = readFileSync(join(candidate, 'evidence', `${id}.json`))
    assert.equal(official.buildCheckEvidence.reports[id], createHash('sha256').update(original).digest('hex'))
    assert.equal(JSON.parse(original).repositories[0].source.commit, official.repositories[id.startsWith('data-') ? 'data' : 'platform'].commit)
  }
  assert.equal(official.directoryCheckEvidence.sourceSha256, official.sourceSha256)
  for (const rule of candidateDirectoryRules) {
    const label = directoryRuleReport(rule), original = readFileSync(join(candidate, 'evidence', `${label}.json`))
    assert.equal(official.directoryCheckEvidence.reports[label], sha256(original))
    assert.equal(JSON.parse(original).repositories[0].source.commit, official.repositories[rule.repository].commit)
  }
  const lfxDiagnostic = join(root, '.hep/releases/official-lfx-diagnostic')
  write(join(program, 'block-lfx-check'), '')
  await main([...candidateArgs, '--output', lfxDiagnostic])
  assert.equal(json(join(lfxDiagnostic, 'release.manifest.yaml')).status, 'completed')
  assert.equal(json(join(lfxDiagnostic, 'evidence/C-LFX-01.data.json')).repositories[0].checks[0].status, 'fail')
  rmSync(join(program, 'block-lfx-check'))
  assert.ok(!platformArgs.includes('--include-working-tree'))
  assert.equal(platformArgs[platformArgs.indexOf('--image-id') + 1], official.image.id)
  assert.deepEqual(official.image, image)
  assert.deepEqual(officialConfig.image, image)
  assert.deepEqual(json(join(candidate, 'workspace.lock.yaml')).image, image)
  for (const data of [official, officialConfig, json(join(candidate, 'workspace.lock.yaml'))]) assert.ok(!Object.hasOwn(data, 'agentImage'))
  const officialAgentArgs = json(join(candidate, 'agent-bundles/arguments.json'))
  assert.ok(officialAgentArgs.includes('--current-runtime'))
  for (const args of [platformArgs, officialAgentArgs]) {
    assert.equal(args[args.indexOf('--expected-archive-sha256') + 1], image.archiveSha256)
  }
  assert.equal(officialAgentArgs[officialAgentArgs.indexOf('--expected-image-id') + 1], plan.agentImage.id)
  assert.ok(json(join(candidate, 'agent-bundles/arguments.json')).includes(`business:alpha@${official.repositories.business_agents.commit}`))
  await t.test('离线旅程在资源准备和来源复核成功后写入种子', async step => {
    const bin = temporaryDirectory(step, 'hep-release-bridge-')
    const address = '192.0.2.1'
    const commands = {
      docker: { Driver: 'bridge', Scope: 'local', IPAM: { Config: [{ Gateway: address }] } },
      ip: [{ ifname: 'docker0', addr_info: [{ family: 'inet', local: address }] }],
    }
    for (const [name, response] of Object.entries(commands)) {
      const file = join(bin, name)
      write(file, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(response))})\n`)
      chmodSync(file, 0o755)
    }
    const previousPath = process.env.PATH
    process.env.PATH = `${bin}:${previousPath}`
    write(offlineJourney, '')
    rmSync(preparedPath, { force: true })
    try {
      const journeyArgs = [...packageArgs, '--release-candidate', ...publicationArgs, '--kind', 'all', '--agent', journeyAgentId,
        '--journey-standalone', ...verifyArgs]
      const ready = join(root, '.hep/releases/journey-offline')
      await main([...journeyArgs, '--output', ready])
      const seed = join(ready, 'evidence/standalone-journey-seed.json')
      const argumentsUsed = json(join(ready, 'agent-bundles/arguments.json'))
      assert.equal(argumentsUsed[argumentsUsed.indexOf('--seed-file') + 1], seed)
      assert.equal(json(seed).mcp.servers.find(row => row.id === 'fixture-secondary')?.enabled, false)
      assert.equal(json(seed).mcp.servers[0].url, `http://${address}:18087/mcp/`)
      assert.equal(json(join(ready, 'release.manifest.yaml')).status, 'completed')

      const drift = join(root, '.hep/releases/journey-prepared-config-drift')
      rmSync(preparedPath)
      write(candidateDrift, '')
      await assert.rejects(main([...journeyArgs, '--output', drift]), /打包输入与工作区锁不同：config/)
      assert.equal(existsSync(preparedPath), true)
      assert.equal(existsSync(join(drift, 'evidence/standalone-journey-seed.json')), false)
      assert.equal(existsSync(join(drift, 'agent-bundles')), false)
    } finally {
      process.env.PATH = previousPath
      for (const path of [offlineJourney, candidateDrift, changedConfig]) rmSync(path, { force: true })
    }
  })
  const configDrift = join(root, '.hep/releases/official-config-drift')
  write(candidateDrift, '')
  await assert.rejects(main([...candidateArgs, '--output', configDrift]), /打包输入与工作区锁不同：config/)
  assert.equal(json(join(configDrift, 'release.manifest.yaml')).status, 'failed')
  assert.deepEqual((await inspectPackageInputs(root, 'lab')).drift, ['config'])
  assert.equal(existsSync(join(configDrift, 'platform-bundle')), false)
  rmSync(candidateDrift)
  rmSync(changedConfig)
  await assert.rejects(main(['package', '--root', root, '--environment', 'lab', '--output', out, ...verifyArgs]), /已存在/)
  const driftOut = join(root, '.hep/releases/drift')
  await main(['package', '--root', root, '--environment', 'lab', '--output', driftOut, '--accept-risk'])
  const accepted = json(join(driftOut, 'release.manifest.yaml'))
  assert.equal(accepted.status, 'completed')
  assert.equal(accepted.resilience.status, 'risk-accepted')
  assert.ok(accepted.warnings.some(value => value.includes('C-ISO-03')))
  assert.equal(existsSync(join(driftOut, 'evidence/platform-resilience.json')), false)
  write(join(program, 'advance-head'), 'fixture')
  git(program, 'add', 'advance-head'); git(program, 'commit', '-qm', 'fixture advance switch')
  write(report, JSON.stringify({ ...evidence, commit: git(program, 'rev-parse', 'HEAD'), runtimeImage: image.id }))
  const candidateHeadDrift = join(root, '.hep/releases/official-head-drift')
  await assert.rejects(main([...candidateArgs, '--output', candidateHeadDrift]),
    /platform 当前提交 [a-f0-9]{40} 与来源锁 [a-f0-9]{40} 不一致/)
  await main(['lock', '--root', root, '--sources-only'])
  git(root, 'add', '.hep/workspace.lock.yaml'); git(root, 'commit', '-qm', 'locked fixture source')
  rmSync(report)
  rmSync(sourceFilePath)
  await recordWorkspaceResilience(root, report, image.id, async () => {
    write(report, JSON.stringify({ ...evidence, commit: git(program, 'rev-parse', 'HEAD'), runtimeImage: image.id }))
  })
  await assert.rejects(main([...candidateArgs, '--output', candidateHeadDrift]), /正式候选打包期间仓库来源提交发生变化/)
  assert.equal(json(join(candidateHeadDrift, 'release.manifest.yaml')).status, 'failed')
  assert.equal(existsSync(join(candidateHeadDrift, 'platform-bundle')), false)
  write(report, JSON.stringify({ ...evidence, commit: git(program, 'rev-parse', 'HEAD') }))
  const verifiedDrift = join(root, '.hep/releases/verified-drift')
  await assert.rejects(main([...packageArgs, '--output', verifiedDrift, ...verifyArgs]), /C-ISO-03.*打包期间/)
  assert.equal(json(join(verifiedDrift, 'release.manifest.yaml')).status, 'failed')
  assert.equal(existsSync(join(verifiedDrift, 'platform-bundle')), false)
  const changedOut = join(root, '.hep/releases/advanced-head')
  await main(['package', '--root', root, '--environment', 'lab', '--output', changedOut, '--accept-risk'])
  const changed = json(join(changedOut, 'release.manifest.yaml'))
  assert.equal(changed.status, 'completed')
  assert.notEqual(changed.repositories.platform.commit, changed.repositoriesAtFinish.platform.commit)
  assert.ok(changed.warnings.some(value => value.includes('提交发生变化')))
  write(join(program, 'fail'), 'fixture')
  git(program, 'add', '.'); git(program, 'commit', '-qm', 'fail fixture')
  await main(['lock', '--root', root, '--environment', 'lab'])
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'new lock')
  const failed = join(root, '.hep/releases/failed')
  await assert.rejects(main(['package', '--root', root, '--environment', 'lab', '--output', failed, '--accept-risk']), /平台打包失败/)
  assert.equal(json(join(failed, 'release.manifest.yaml')).status, 'failed')
  assert.equal(existsSync(join(failed, 'logs/prepare.log')), true)
})

test('C-ISO-03 只接受同一轮八项验收，定向、超时、清理失败和旧证据不能签发', () => {
  const image = 'sha256:' + 'a'.repeat(64)
  const commit = 'b'.repeat(40)
  const verified = resilienceFixture(commit, image)
  assert.equal(verified.results.length, 8)
  assert.equal(resilienceReportIssue(verified, commit, image), undefined)
  const recoverySteps = report => report.stages.find(row => row.name === 'supervisor-restart').steps
  const nativeSteps = report => report.stages.find(row => row.name === 'model-429').steps
  const removeEvent = (stage, event) => report => {
    const row = report.stages.find(item => item.name === stage)
    row.steps = row.steps.filter(point => point.step !== event)
  }
  for (const invalidate of [
    removeEvent('model-429', 'native-user-approval'),
    removeEvent('model-429', 'native-management-tools'),
    removeEvent('model-429', 'upstream-429'),
    removeEvent('model-429', 'upstream-retry'),
    removeEvent('model-429', 'upstream-200'),
    removeEvent('optional-plugin', 'rollback-request'),
    removeEvent('optional-plugin', 'rollback-readback'),
    removeEvent('postgres-offline', 'database-stop'),
    removeEvent('postgres-offline', 'offline-session'),
    removeEvent('postgres-offline', 'database-readback'),
    r => {
      const steps = nativeSteps(r)
      const limited = steps.find(point => point.step === 'upstream-429')
      steps.find(point => point.step === 'upstream-retry').step = 'upstream-429'
      limited.step = 'upstream-retry'
    },
    r => { nativeSteps(r).find(point => point.step.startsWith('native-sandbox-')).step = 'native-sandbox-landlock-unavailable' },
    r => { r.status = 'cancelled' }, r => { r.mode = 'quick' }, r => { r.mode = 'targeted' },
    r => { r.results[1].runId = 'another-run' }, r => { r.results[1].passed = 0 },
    r => { r.results[0] = r.results[1] }, r => { r.dirty = true }, r => { r.results.pop() },
    r => { r.runtimeImage += '1' }, r => { r.commit += '1' }, r => { r.complete = false },
    r => { r.stages[0].status = 'running' }, r => { r.stages[1].status = 'failed' },
    r => { r.stages.find(row => row.name === 'postgres-offline').steps.pop() },
    r => { r.results.find(row => row.id === 'supervisor-restart').recoveryMs = -1 },
    r => { r.results.find(row => row.id === 'supervisor-restart').healthRecoveryMs = 1000 },
    r => { recoverySteps(r)[1].elapsedMs = 6000 },
    r => { recoverySteps(r)[1].step = 'launch-registered' },
    r => { recoverySteps(r)[2].atMs = 800 },
    r => { recoverySteps(r)[2].atMs = 18_700; recoverySteps(r)[1].atMs = 18_700 },
    r => { recoverySteps(r).at(-1).atMs = 18_800 },
    r => { recoverySteps(r).splice(0, 1) },
    r => { r.stages.pop() }, r => { r.schemaVersion = 1 },
    r => { r.stages = r.stages.filter(stage => stage.name !== 'runtime-image') },
  ]) {
    const row = structuredClone(verified)
    invalidate(row)
    assert.ok(resilienceReportIssue(row, commit, image), String(invalidate))
  }
  assert.equal(resilienceReportIssue({ ...verified, schemaVersion: 1 }, commit, image, true), undefined)
})

test('C-ISO-03 显式报告错误立即终止，同一份字节用于校验与交付', t => {
  const root = temporaryDirectory(t, 'hep-resilience-input-')
  const program = join(root, 'harness-engineering-platform')
  mkdirSync(program)
  git(program, 'init', '-q')
  git(program, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-qm', 'fixture')
  const commit = git(program, 'rev-parse', 'HEAD')
  const report = join(root, 'report.json')
  assert.throws(() => requireResilienceReport(root, report, 'image'), /C-ISO-03/)
  const original = JSON.stringify(resilienceFixture(commit, 'image'))
  write(report, original)
  assert.throws(() => requireResilienceReport(root, report, 'other-image'), /Runtime Image ID/)
  const evidence = requireResilienceReport(root, report, 'image')
  write(report, 'null')
  assert.equal(evidence.bytes.toString(), original)
  assert.throws(() => requireResilienceReport(root, report, 'image'), /C-ISO-03/)
})
