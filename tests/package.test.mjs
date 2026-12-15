import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertLocked, frozenSourceDigest, inspectPackageInputs, main, repositorySnapshot, reusePlatformBundle } from '../tools/package.mts'
import { loadSources, repositoryPaths } from '../tools/hep-lab-space.mts'
import { temporaryDirectory } from '../harness-engineering-platform/platform/testkit/index.mts'

const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
const write = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, value) }
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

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
  write(join(original, archive), '制品改动')
  const tampered = join(root, 'tampered')
  mkdirSync(tampered)
  await assert.rejects(reusePlatformBundle(original, tampered, expected), /实际摘要不一致/)
  assert.equal(readFileSync(join(output, archive), 'utf8'), zip)
})

async function until(check, ms = 5000) {
  const deadline = Date.now() + ms
  while (!check()) {
    assert.ok(Date.now() < deadline, '等待子进程结果超时')
    await new Promise(done => setTimeout(done, 20))
  }
}

test('计划准备实时输出且保留 JSON，静默有心跳，分块凭据在终端与日志中均脱敏', async t => {
  const root = temporaryDirectory(t, 'hep-release-progress-')
  const cli = join(root, 'harness-engineering-platform/platform/dsh-deploy')
  write(cli, '#!' + process.execPath + '\n' + `
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../..');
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
  const cli = join(root, 'harness-engineering-platform/platform/dsh-deploy')
  write(cli, '#!' + process.execPath + '\n' + `
const {spawn}=require('node:child_process');
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../..');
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

test('统一入口记录五仓快照，允许 dirty 与锁漂移并委托平台打包；失败留证且不回写资产仓', async t => {
  const root = temporaryDirectory(t, 'hep-release-test-')
  const repositories = {}
  for (const [key, path] of Object.entries({ workspace: '.', ...repositoryPaths })) {
    const dir = join(root, path)
    mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-b', 'main')
    git(dir, 'config', 'user.name', 'Release Test')
    git(dir, 'config', 'user.email', 'test@example.invalid')
    git(dir, 'remote', 'add', 'origin', dir)
    write(join(dir, 'README.md'), key)
    if (key !== 'workspace') repositories[key] = { url: dir, ref: 'main' }
  }
  write(join(root, '.gitignore'), Object.values(repositoryPaths).map(path => '/' + path + '/').join('\n') + '\n/.hep/releases/\n/.hep/state/\n/.tmp/\n')
  write(join(root, '.hep/sources.json'), JSON.stringify({ schema_version: 1, mode: 'symlink', skills: [], repositories }))
  const plan = { environment: 'lab', arch: 'arm64', image: { id: 'sha256:' + '1'.repeat(64), fingerprint: 'sha256:' + '2'.repeat(64), arch: 'arm64' },
    runtime: { sha256: '3'.repeat(64) }, config: { sha256: '4'.repeat(64), references: [] }, platform: { assetsDir: '/prepared', imageArchive: '/image.tar' },
    agent: { resourcesDir: '/prepared-agent', mode: 'online', platformUrl: 'http://lan.example/hep/' } }
  const program = join(root, repositoryPaths.platform)
  const candidateDrift = join(program, 'candidate-drift')
  const changedConfig = join(program, 'changed-config')
  write(join(program, '.gitignore'), '/prepared\n/candidate-drift\n/changed-config\n/block-check\n/checks-run\n')
  write(join(program, 'plan.json'), JSON.stringify(plan))
  write(join(program, 'platform/plugin/package.json'), JSON.stringify({ hepAssetContract: '^1.0.0', hepHarnessAssetContract: '^2.0.0' }))
  write(join(root, repositoryPaths.business_agents, 'contract/asset-contract.v2.schema.json'), JSON.stringify({ $id: 'https://example.invalid/business-contract/v2' }))
  write(join(program, 'platform/deploy/release-config.mts'), `
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
export function releasePlan(program, data, environment) {
  const plan = JSON.parse(readFileSync(join(program, 'plan.json'), 'utf8'))
  if (existsSync(join(program, 'changed-config'))) plan.config.sha256 = '5'.repeat(64)
  return { ...plan, environment }
}
`)
  write(join(program, 'platform/check/runner.mts'), `
import assert from 'node:assert/strict'
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
const [rootFlag, root, pointFlag, point, idFlag, id] = process.argv.slice(2)
assert.deepEqual([rootFlag, pointFlag, point, idFlag], ['--root', '--point', 'B', '--id'])
assert.match(id, /^C-CFG-0[234]$/)
appendFileSync(join(root, 'checks-run'), id + '\\n')
if (existsSync(join(root, 'block-check')) && id === 'C-CFG-03') process.exitCode = 1
`)
  // 单元替身只检查进程边界，不代表真实 ARM 部署验收。
  const cli = join(program, 'platform/dsh-deploy')
  write(cli, '#!' + process.execPath + '\n' + `
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), at = key => args[args.indexOf(key) + 1];
if (args[0] === 'release-plan') { console.log(fs.readFileSync(path.join(__dirname, '../plan.json'), 'utf8')); process.exit(0); }
if (fs.existsSync(path.join(__dirname, '../fail'))) process.exit(7);
if (args[0] === 'release-prepare') {
  fs.writeFileSync(path.join(__dirname, '../prepared'), JSON.stringify(args));
  if (fs.existsSync(path.join(__dirname, '../advance-head'))) require('node:child_process').execFileSync('git', ['-C', path.join(__dirname, '..'), 'commit', '--allow-empty', '-qm', 'source advanced']);
  if (fs.existsSync(path.join(__dirname, '../candidate-drift'))) fs.writeFileSync(path.join(__dirname, '../changed-config'), '');
  process.exit(0);
}
if (!fs.existsSync(path.join(__dirname, '../prepared'))) process.exit(8);
const out = at('--out'); fs.mkdirSync(out, {recursive:true});
fs.writeFileSync(path.join(out, 'fixture.zip'), 'fixture');
fs.writeFileSync(path.join(out, 'fixture.zip.sha256'), 'digest  fixture.zip\\n');
if (args.includes('--evidence-dir')) { const dir=at('--evidence-dir'); fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'export.json'), '{}'); }
fs.writeFileSync(path.join(out, 'arguments.json'), JSON.stringify(args));
`)
  chmodSync(cli, 0o755)
  for (const path of Object.values(repositoryPaths)) { git(join(root, path), 'add', '.'); git(join(root, path), 'commit', '-qm', 'source'); }
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'control')
  await main(['lock', '--root', root, '--environment', 'lab'])
  const lock = json(join(root, '.hep/workspace.lock.yaml'))
  assert.equal(Object.keys(lock.repositories).length, 5)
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
  const evidence = { schemaVersion: 1, commit: lock.repositories.platform.commit, dirty: false, complete: true,
    results: ['module-start', 'async-reject', 'mcp-upstream', 'optional-plugin', 'model-429', 'supervisor-restart', 'evidence-disk', 'postgres-offline']
      .map(id => ({ id, status: 'passed', passed: 1 })) }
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
  assert.equal(agentArgs[agentArgs.indexOf('--image-archive') + 1], platformArgsForDevelopment[platformArgsForDevelopment.indexOf('--image-archive') + 1])
  assert.equal(agentArgs[agentArgs.indexOf('--expected-image-id') + 1], platformArgsForDevelopment[platformArgsForDevelopment.indexOf('--image-id') + 1])
  assert.match(agentArgs[agentArgs.indexOf('--expected-image-id') + 1], /^sha256:[a-f0-9]{64}$/)
  assert.deepEqual(agentArgs.slice(agentArgs.indexOf('--target-platform-url'), agentArgs.indexOf('--target-platform-url') + 2), ['--target-platform-url', 'http://lan.example/hep/'])
  assert.equal(existsSync(join(root, repositoryPaths.data, '.local')), false)
  assert.equal(existsSync(join(out, 'evidence/export.json')), true)
  const candidate = join(root, '.hep/releases/official')
  const candidateArgs = [...packageArgs, '--release-candidate', '--kind', 'all', '--agent', 'alpha', '--output', candidate, ...verifyArgs]
  await assert.rejects(main(candidateArgs), /正式候选要求五仓工作树干净/)
  git(root, 'add', '.hep/workspace.lock.yaml'); git(root, 'commit', '-qm', 'lock refreshed')
  assert.deepEqual((await inspectPackageInputs(root, 'lab')).drift, [])
  const assetRoot = join(root, repositoryPaths.data)
  write(join(assetRoot, 'dirty'), 'deployed config')
  await assert.rejects(main(candidateArgs), /正式候选要求五仓工作树干净/)
  rmSync(join(assetRoot, 'dirty'))
  await assert.rejects(main([...candidateArgs, '--environment', 'different']), /打包输入与工作区锁不同：environment/)
  await assert.rejects(main([...candidateArgs, '--accept-risk']), /正式候选要求通过 resilience/)
  await main([...candidateArgs, '--dry-run'])
  assert.equal(existsSync(candidate), false)
  assert.equal(existsSync(join(program, 'checks-run')), false)
  const blockedCandidate = join(root, '.hep/releases/official-blocked')
  write(join(program, 'block-check'), '')
  await assert.rejects(main([...candidateArgs, '--output', blockedCandidate]), /构建前检查 C-CFG-03 未通过/)
  assert.equal(json(join(blockedCandidate, 'release.manifest.yaml')).status, 'failed')
  assert.equal(existsSync(join(blockedCandidate, 'logs/prepare.log')), false)
  rmSync(join(program, 'block-check'))
  rmSync(join(program, 'checks-run'))
  await main(candidateArgs)
  assert.deepEqual(readFileSync(join(program, 'checks-run'), 'utf8').trim().split('\n'), ['C-CFG-02', 'C-CFG-03', 'C-CFG-04'])
  const official = json(join(candidate, 'release.manifest.yaml'))
  const officialConfig = json(join(candidate, 'config.snapshot.json'))
  const platformArgs = json(join(candidate, 'platform-bundle/arguments.json'))
  assert.equal(official.status, 'completed')
  assert.equal(official.sourceMode, 'committed')
  assert.equal(officialConfig.sourceMode, 'committed')
  assert.deepEqual(officialConfig.assetContract, lock.assetContract)
  assert.equal(official.sourceSha256, frozenSourceDigest(official.repositories, official.configSnapshotSha256))
  assert.ok(!platformArgs.includes('--include-working-tree'))
  assert.equal(platformArgs[platformArgs.indexOf('--image-id') + 1], official.image.id)
  assert.ok(json(join(candidate, 'agent-bundles/arguments.json')).includes(`business:alpha@${official.repositories.business_agents.commit}`))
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
  write(report, JSON.stringify({ ...evidence, commit: git(program, 'rev-parse', 'HEAD') }))
  const candidateHeadDrift = join(root, '.hep/releases/official-head-drift')
  await assert.rejects(main([...candidateArgs, '--output', candidateHeadDrift]), /来源提交与工作区锁不同/)
  await main(['lock', '--root', root, '--sources-only'])
  git(root, 'add', '.hep/workspace.lock.yaml'); git(root, 'commit', '-qm', 'locked fixture source')
  await assert.rejects(main([...candidateArgs, '--output', candidateHeadDrift]), /正式候选打包期间五仓来源提交发生变化/)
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
