import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertLocked, main, repositorySnapshot } from '../package.mts'
import { loadSources, repositoryPaths } from '../hep-lab-space.mts'

const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
const write = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, value) }
const json = path => JSON.parse(readFileSync(path, 'utf8'))

async function until(check, ms = 5000) {
  const deadline = Date.now() + ms
  while (!check()) {
    assert.ok(Date.now() < deadline, '等待子进程结果超时')
    await new Promise(done => setTimeout(done, 20))
  }
}

test('计划准备实时输出且保留 JSON，静默有心跳，分块凭据在终端与日志中均脱敏', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-release-progress-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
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
  const modulePath = fileURLToPath(new URL('../package.mts', import.meta.url))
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
  const root = mkdtempSync(join(tmpdir(), 'hep-release-cancel-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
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
  const modulePath = fileURLToPath(new URL('../package.mts', import.meta.url))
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
  const root = mkdtempSync(join(tmpdir(), 'hep-release-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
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
  write(join(root, '.gitignore'), Object.values(repositoryPaths).map(path => '/' + path + '/').join('\n') + '\n/.hep-lab/releases/\n')
  write(join(root, '.hep-lab/sources.json'), JSON.stringify({ schema_version: 1, mode: 'symlink', skills: [], repositories }))
  const plan = { environment: 'lab', arch: 'arm64', image: { id: 'sha256:fixture' }, runtime: { sha256: 'runtime' }, config: { sha256: 'config' }, platform: { assetsDir: '/prepared', imageArchive: '/image.tar' }, agent: { resourcesDir: '/prepared-agent', mode: 'online' } }
  const program = join(root, repositoryPaths.platform)
  write(join(program, '.gitignore'), '/prepared\n')
  write(join(program, 'plan.json'), JSON.stringify(plan))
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
  const lock = json(join(root, '.hep-lab/workspace.lock.yaml'))
  assert.equal(Object.keys(lock.repositories).length, 5)
  assert.equal(loadSources(root).repositories.platform.commit, lock.repositories.platform.commit)
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'lock')
  await main(['lock', '--root', root, '--sources-only', '--dry-run'])
  assert.deepEqual(json(join(root, '.hep-lab/workspace.lock.yaml')), lock)
  await main(['lock', '--root', root, '--sources-only'])
  const sourceOnlyLock = json(join(root, '.hep-lab/workspace.lock.yaml'))
  assert.equal(sourceOnlyLock.repositories.workspace.commit, git(root, 'rev-parse', 'HEAD'))
  assert.deepEqual(sourceOnlyLock.image, lock.image)
  assert.deepEqual(sourceOnlyLock.config, lock.config)
  assert.doesNotThrow(() => assertLocked(root, lock, plan))
  write(join(program, 'dirty'), 'change')
  assert.doesNotThrow(() => assertLocked(root, lock, plan))
  rmSync(join(program, 'dirty'))
  assert.doesNotThrow(() => assertLocked(root, lock, { ...plan, config: { sha256: 'changed' } }))
  const external = mkdtempSync(join(tmpdir(), 'hep-release-output-'))
  t.after(() => rmSync(external, { recursive: true, force: true }))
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
  assert.equal(verified.resilience.commit, lock.repositories.platform.commit)
  assert.match(verified.resilience.sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(readFileSync(join(externalOutput, verified.resilience.report)), readFileSync(report))
  const out = join(root, '.hep-lab/releases/test')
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
  assert.ok(json(join(out, 'agent-bundles/arguments.json')).includes('business:alpha'))
  assert.equal(existsSync(join(root, repositoryPaths.data, '.local')), false)
  assert.equal(existsSync(join(out, 'evidence/export.json')), true)
  await assert.rejects(main(['package', '--root', root, '--environment', 'lab', '--output', out, ...verifyArgs]), /已存在/)
  const driftOut = join(root, '.hep-lab/releases/drift')
  await main(['package', '--root', root, '--environment', 'lab', '--output', driftOut, '--accept-risk'])
  const accepted = json(join(driftOut, 'release.manifest.yaml'))
  assert.equal(accepted.status, 'completed')
  assert.equal(accepted.resilience.status, 'risk-accepted')
  assert.ok(accepted.warnings.some(value => value.includes('C-ISO-03')))
  assert.equal(existsSync(join(driftOut, 'evidence/platform-resilience.json')), false)
  write(join(program, 'advance-head'), 'fixture')
  git(program, 'add', 'advance-head'); git(program, 'commit', '-qm', 'fixture advance switch')
  write(report, JSON.stringify({ ...evidence, commit: git(program, 'rev-parse', 'HEAD') }))
  const verifiedDrift = join(root, '.hep-lab/releases/verified-drift')
  await assert.rejects(main([...packageArgs, '--output', verifiedDrift, ...verifyArgs]), /C-ISO-03.*打包期间/)
  assert.equal(json(join(verifiedDrift, 'release.manifest.yaml')).status, 'failed')
  assert.equal(existsSync(join(verifiedDrift, 'platform-bundle')), false)
  const changedOut = join(root, '.hep-lab/releases/advanced-head')
  await main(['package', '--root', root, '--environment', 'lab', '--output', changedOut, '--accept-risk'])
  const changed = json(join(changedOut, 'release.manifest.yaml'))
  assert.equal(changed.status, 'completed')
  assert.notEqual(changed.repositories.platform.commit, changed.repositoriesAtFinish.platform.commit)
  assert.ok(changed.warnings.some(value => value.includes('提交发生变化')))
  write(join(program, 'fail'), 'fixture')
  git(program, 'add', '.'); git(program, 'commit', '-qm', 'fail fixture')
  await main(['lock', '--root', root, '--environment', 'lab'])
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'new lock')
  const failed = join(root, '.hep-lab/releases/failed')
  await assert.rejects(main(['package', '--root', root, '--environment', 'lab', '--output', failed, '--accept-risk']), /平台打包失败/)
  assert.equal(json(join(failed, 'release.manifest.yaml')).status, 'failed')
  assert.equal(existsSync(join(failed, 'logs/prepare.log')), true)
})
