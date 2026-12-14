import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import { doctor, initialize, sync, plan, verify, status, boundaryIssues, names, repositoryPaths, originIdentity, sourceUrls, cloneUrls, configureCommitIdentity } from '../hep-lab-space.mts'
import { temporaryDirectory } from '../../harness-engineering-platform/tests/support/testkit.mts'

const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
test('控制仓两个工作区入口在无 Python 时保留 unit 参数顺序与帮助', t => {
  const root = temporaryDirectory(t, 'hep-workspace-node-only-')
  const platform = join(root, 'harness-engineering-platform/platform')
  const support = join(root, 'harness-engineering-platform/tests/support')
  const data = join(root, 'manager-workspace/harness-engineering-platform-data')
  const home = join(root, 'home'), noPython = join(root, 'no-python/bin/python')
  const python = join(root, 'fixture-python')
  mkdirSync(platform, { recursive: true })
  mkdirSync(support, { recursive: true })
  mkdirSync(join(data, '.hep'), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(platform, 'test.sh'), '#!/bin/sh\ncase "$1" in test-unit|test-composition-contract) exit 0 ;; *) exit 3 ;; esac\n', { mode: 0o755 })
  writeFileSync(join(support, 'composition-fixtures.mjs'), 'export {}\n')
  save(join(data, '.hep/checks.json'), { test_suites: { unit: ['fixture.test.mjs'] } })
  writeFileSync(join(data, 'fixture.test.mjs'), 'export {}\n')
  writeFileSync(python, '#!/bin/sh\n[ "$1" = -c ]\n', { mode: 0o755 })
  const env = { PATH: process.env.PATH, HOME: home, HEP_NODE: process.execPath,
    HARNESS_PROGRAM_ROOT: join(root, 'uninitialized-program'), HEP_PYTHON: noPython, HEP_LFX_PYTHON: noPython }
  for (const [entry, prefix] of [['hep-lab', ['workspace']], ['hep-lab-space', []]]) {
    const run = (args, overrides) => spawnSync(resolve('tools', entry), [...prefix, ...args],
      { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15000 })
    const help = run(['test', 'unit', '--help'])
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /hep-lab-space/)
    const unit = run(['test', 'unit', '--report', 'unit', '--root', root])
    const reordered = run(['--report', 'unit', 'test', '--root', root, 'unit'], { HEP_PYTHON: python })
    for (const result of [unit, reordered]) {
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(JSON.parse(result.stdout).results.map(({ suite, state }) => [suite, state]), [['unit', 'pass']])
    }
    const rejected = run(['test', 'python', '--root', root])
    assert.equal(rejected.status, 2, rejected.stderr)
    assert.match(rejected.stderr, /HEP_PYTHON 指向的文件不可执行/)
  }
})

test('控制仓平台入口向纯 Node 检查和配置命令转发原参数，无需解析 Python', t => {
  const root = temporaryDirectory(t, 'hep-platform-node-only-')
  const platform = join(root, 'harness-engineering-platform/platform')
  mkdirSync(platform, { recursive: true })
  writeFileSync(join(platform, 'hep'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
  const env = { PATH: process.env.PATH, HOME: root, HEP_LAB_ROOT: root, HEP_NODE: process.execPath,
    HEP_PYTHON: join(root, 'missing-python'), HEP_LFX_PYTHON: join(root, 'missing-lfx') }
  const commands = [['test', 'check'], ['test', 'test-unit'], ['config', 'defaults', '--json']]
  for (const command of commands) {
    const result = spawnSync(resolve('tools/hep-lab'), ['platform', ...command], { cwd: root, env, encoding: 'utf8', timeout: 15000 })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stdout.trim().split('\n'), command)
  }
})

test('控制仓编排合同入口解析独立 LFX Python 并导出给平台', t => {
  const root = temporaryDirectory(t, 'hep-platform-composition-environment-')
  const program = join(root, 'harness-engineering-platform'), platform = join(program, 'platform')
  const local = join(program, '.hep/state'), python = join(root, 'fixture-python')
  const lfx = join(local, 'lfx-runtime', process.arch === 'arm64' ? 'arm64' : 'amd64', 'python/bin/python3')
  mkdirSync(platform, { recursive: true })
  mkdirSync(dirname(lfx), { recursive: true })
  cpSync(resolve('harness-engineering-platform/platform/runtime-env.sh'), join(platform, 'runtime-env.sh'))
  writeFileSync(join(platform, 'paths-cli.mts'), `console.log(${JSON.stringify(local)})\n`)
  writeFileSync(join(platform, 'hep'), '#!/bin/sh\nprintf "%s\\n" "$@" "$HEP_LFX_PYTHON"\n', { mode: 0o755 })
  for (const path of [python, lfx]) writeFileSync(path, '#!/bin/sh\n[ "$1" = -c ]\n', { mode: 0o755 })
  const env = { PATH: process.env.PATH, HOME: root, HEP_LAB_ROOT: root, HEP_NODE: process.execPath, HEP_PYTHON: python }
  const command = ['platform', 'test', 'test-composition-contract']
  const run = overrides => spawnSync(resolve('tools/hep-lab'), command, { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15000 })
  const discovered = run({})
  assert.equal(discovered.status, 0, discovered.stderr)
  assert.deepEqual(discovered.stdout.trim().split('\n'), [...command.slice(1), lfx])
  const missing = run({ HEP_LFX_PYTHON: join(root, 'missing-lfx') })
  assert.equal(missing.status, 2, missing.stderr)
  assert.match(missing.stderr, /HEP_LFX_PYTHON 指向的文件不可执行/)
})

test('控制仓 Node 环境沿用原生作用域，跳过 LFX 校验并保留原解释器声明', t => {
  const root = temporaryDirectory(t, 'hep-node-only-scope-')
  const platform = join(root, 'platform'), noPython = join(root, 'no-python/bin/python')
  const pythonFixture = join(root, 'fixture-python')
  mkdirSync(platform)
  cpSync(resolve('harness-engineering-platform/platform/runtime-env.sh'), join(platform, 'runtime-env.sh'))
  writeFileSync(join(platform, 'paths-cli.mts'), `console.log(${JSON.stringify(join(root, '.hep/state'))})\n`)
  writeFileSync(pythonFixture, '#!/bin/sh\n[ "$1" = -c ]\n', { mode: 0o755 })
  const run = (scope, python) => {
    const command = `set -e; source "$1" ${scope} --inherit; "$HEP_NODE" -e 'console.log(JSON.stringify([process.env.HEP_PYTHON, process.env.HEP_LFX_PYTHON, process.env.PATH]))'`
    return spawnSync('/bin/bash', ['-c', command, 'fixture', resolve('tools/hep-env.sh')], { cwd: root, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, HEP_NODE: process.execPath, HARNESS_PROGRAM_ROOT: root,
        HEP_PYTHON: python, HEP_LFX_PYTHON: noPython }, timeout: 15000 })
  }
  const result = run('--node-only', noPython)
  assert.equal(result.status, 0, result.stderr)
  const [python, lfx, path] = JSON.parse(result.stdout)
  assert.deepEqual([python, lfx], [noPython, noPython])
  assert.ok(!path.split(':').includes(join(root, 'no-python/bin')))
  const full = run('', pythonFixture)
  assert.equal(full.status, 2, full.stderr)
  assert.match(full.stderr, /HEP_LFX_PYTHON 指向的文件不可执行/)
})

test('克隆优先 SSH，原 HTTP 来源仍可回退，本地来源保持原样', () => {
  const repo = { url: 'https://github.com/example/private.git' }
  assert.deepEqual(cloneUrls(repo), ['git@github.com:example/private.git', repo.url])
  assert.deepEqual(cloneUrls({ url: '/tmp/local-source' }), ['/tmp/local-source'])
  assert.deepEqual(cloneUrls({ url: 'ssh://git@example.invalid:2222/repo.git' }), ['ssh://git@example.invalid:2222/repo.git'])
  assert.equal(originIdentity('git@example.invalid:group/repo.git'), originIdentity('http://example.invalid/group/repo.git'))
})
test('业务来源只在本机非回环 IPv4 属于 172.16.*.* 时优先内网', () => {
  const repo = { url: 'https://github.com/wr5912/business-agents.git', internal_url: 'http://172.16.138.233/ai-soc/business-agents.git' }
  const addresses = (...items) => ({ eth0: items.map(([address, family = 'IPv4', internal = false]) => ({ address, family, internal })) })
  assert.deepEqual(sourceUrls(repo, addresses(['172.16.1.2'])), [repo.internal_url, repo.url])
  for (const interfaces of [{}, addresses(['192.168.1.2']), addresses(['172.17.0.1']), addresses(['172.160.1.2']), addresses(['172.16.1.2', 'IPv4', true]), addresses(['::ffff:172.16.1.2', 'IPv6'])]) {
    assert.deepEqual(sourceUrls(repo, interfaces), [repo.url, repo.internal_url])
  }
  for (const name of ['docker0', 'veth123', 'br-1234', 'cni0', 'virbr0', 'podman0']) {
    assert.deepEqual(sourceUrls(repo, { [name]: addresses(['172.16.1.2']) }), [repo.url, repo.internal_url], name)
  }
  assert.deepEqual(sourceUrls(repo, addresses(['192.168.1.2'], ['172.16.138.228'])), [repo.internal_url, repo.url])
  assert.deepEqual(sourceUrls({ url: repo.url }, addresses(['172.16.1.2'])), [repo.url])
})
function fixture(t) {
  const temp = temporaryDirectory(t, 'hep-context-test-'), root = join(temp, 'lab')
  mkdirSync(join(root, '.hep'), { recursive: true }); writeFileSync(join(root, 'AGENTS.md'), 'development\n')
  const repositories = {}
  for (const [key, name] of Object.entries(names)) {
    const source = join(temp, name); mkdirSync(source)
    git(source, 'init', '-b', 'main'); git(source, 'config', 'user.name', 'Context Test'); git(source, 'config', 'user.email', 'test@example.invalid')
    writeFileSync(join(source, 'AGENTS.md'), key === 'platform_manager_dsh_home' ? 'runtime identity\n' : 'development\n')
    if (key === 'platform_manager_dsh_home') writeFileSync(join(source, 'AGENTS.override.md'), 'developer identity\n')
    git(source, 'add', '.'); git(source, 'commit', '-qm', 'fixture')
    repositories[key] = { url: source, ref: 'main', commit: git(source, 'rev-parse', 'HEAD') }
  }
  const pack = join(root, 'skills/demo'), target = join(root, '.agents/skills/demo')
  mkdirSync(join(pack, 'references'), { recursive: true }); mkdirSync(join(pack, 'scripts'))
  writeFileSync(join(pack, 'SKILL.md'), '---\nname: demo\ndescription: shared test method\n---\nRead references/detail.md\n')
  writeFileSync(join(pack, 'references/detail.md'), 'resource\n'); writeFileSync(join(pack, 'scripts/run'), '#!/bin/sh\nexit 0\n'); chmodSync(join(pack, 'scripts/run'), 0o755)
  const config = { schema_version: 1, mode: 'symlink', repositories, skills: [{ name: 'demo', repository: 'workspace', path: 'skills/demo', scope: 'test task' }] }
  const configPath = join(root, '.hep/sources.json'); save(configPath, config)
  return { temp, root, pack, target, config, configPath }
}

test('显式共享研发 Skill 投影五仓，管理 HOME 的运行目录不增加入口', async t => {
  const f = fixture(t)
  f.config.skills[0].targets = ['workspace', ...Object.keys(repositoryPaths)]
  save(f.configPath, f.config)
  await initialize(f.root)
  const manager = join(f.root, repositoryPaths.platform_manager_dsh_home)
  const dataTarget = join(f.root, repositoryPaths.data, '.agents/skills/demo')
  const targets = [f.target, dataTarget, join(manager, '.codex/skills/demo'),
    join(f.root, repositoryPaths.platform, '.agents/skills/demo'), join(f.root, repositoryPaths.business_agents, '.agents/skills/demo')]
  assert.ok(targets.every(path => lstatSync(path).isSymbolicLink() && realpathSync(path) === f.pack))
  assert.equal(existsSync(join(manager, '.agents/skills/demo')), false)
  assert.deepEqual(verify(f.root).skills, ['demo'])
  f.config.skills[0].targets = f.config.skills[0].targets.filter(item => item !== 'data')
  save(f.configPath, f.config)
  sync(f.root)
  assert.equal(existsSync(dataTarget), false)
  assert.ok(targets.filter(path => path !== dataTarget).every(existsSync))
})
test('完整仓库 clone/fetch 实时传输，短 Git 查询仍有界且保留失败原文', async t => {
  const f = fixture(t), originalExec = childProcess.execFileSync, originalSpawn = childProcess.spawn, originalTimer = globalThis.setTimeout
  const calls = [], budgets = []
  f.config.repositories.platform.commit = 'a'.repeat(40); save(f.configPath, f.config)
  t.mock.method(childProcess, 'execFileSync', (command, args, options) => {
    if (command === 'git') calls.push({ operation: args.find(arg => arg === 'cat-file'), timeout: options.timeout })
    return originalExec(command, args, options)
  })
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    calls.push({ operation: args.find(arg => ['clone', 'fetch'].includes(arg)) })
    assert.ok(args.includes('--progress'))
    return originalSpawn(command, args, options)
  })
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => { budgets.push(ms); return originalTimer(fn, ms, ...args) })
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  await assert.rejects(() => initialize(f.root), error => {
    assert.match(error.message, /Git fetch 执行失败（退出码 128）/)
    assert.match(error.message, /not our ref/)
    assert.ok(error.cause)
    return true
  })
  assert.ok(calls.some(call => call.operation === 'clone'))
  assert.ok(calls.some(call => call.operation === 'fetch'))
  assert.equal(budgets.filter(ms => ms === 30 * 60_000).length, 2)
  assert.equal(calls.find(call => call.operation === 'cat-file').timeout, 120_000)
  assert.equal(existsSync(join(f.root, repositoryPaths.platform)), false)
})
test('实时 Git 超时报告具体操作、预算和原 stderr，并终止传输', async t => {
  const f = fixture(t), originalTimer = globalThis.setTimeout, child = new EventEmitter()
  child.stdout = new PassThrough(); child.stderr = new PassThrough()
  const progress = []
  t.mock.method(process.stderr, 'write', chunk => { progress.push(String(chunk)); return true })
  let stopped = false
  child.kill = signal => { stopped = signal === 'SIGTERM'; queueMicrotask(() => child.emit('close', null, signal)); return true }
  t.mock.method(childProcess, 'spawn', () => {
    queueMicrotask(() => {
      child.stderr.write('Resolving deltas: 18%\n原始传输诊断\nremote: https://fixture-user:fixture-')
      child.stderr.write('password@example.invalid/repo.git\n')
      assert.match(progress.join(''), /Resolving deltas: 18%/, '子进程退出前就必须可见进度')
    })
    return child
  })
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => originalTimer(fn, ms === 30 * 60_000 ? 0 : ms, ...args))
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  await assert.rejects(() => initialize(f.root), error => {
    assert.match(error.message, /Git clone 阶段超时（1800000ms）/)
    assert.match(error.message, /Resolving deltas: 18%\n原始传输诊断/)
    assert.equal(error.cause.code, 'ETIMEDOUT')
    assert.doesNotMatch(error.message, /fixture-user|fixture-password/)
    return true
  })
  assert.equal(stopped, true)
  assert.doesNotMatch(progress.join(''), /fixture-user|fixture-password/)
  assert.equal(existsSync(join(f.root, repositoryPaths.platform)), false)
})

test('取消初始化清理忽略 TERM 的下载子进程且不切换其他来源', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t), bin = join(f.temp, 'bin'), pidFile = join(f.temp, 'download.pid'), calls = join(f.temp, 'clones.jsonl')
  const actualGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  f.config.repositories.platform.url = 'https://github.com/fixture/owned-cancel.git'
  save(f.configPath, f.config)
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), '#!' + process.execPath + '\n' + `
const cp=require('node:child_process'),fs=require('node:fs');
const args=process.argv.slice(2);
if(!args.includes('clone')){const result=cp.spawnSync(${JSON.stringify(actualGit)},args,{stdio:'inherit'});process.exit(result.status??1)}
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
const source='process.on("SIGTERM",()=>{});require("node:fs").writeFileSync('+JSON.stringify(${JSON.stringify(pidFile)})+',String(process.pid));setInterval(()=>{},1000)';
cp.spawn(process.execPath,['-e',source],{stdio:'ignore'});
process.stderr.write('clone waiting\\n');setInterval(()=>{},1000);
`, { mode: 0o755 })
  const module = new URL('../hep-lab-space.mts', import.meta.url).href
  const source = `import {initialize} from ${JSON.stringify(module)};try{await initialize(${JSON.stringify(f.root)})}catch(error){process.exitCode=error.cause?.code==='ABORT_ERR'&&error.cause.signal==='SIGTERM'?143:1}`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: 'ignore', env: { ...process.env, PATH: bin + ':' + process.env.PATH } })
  let download
  t.after(() => { if(child.exitCode===null)child.kill('SIGKILL'); if(download)try{process.kill(download,'SIGKILL')}catch{} })
  const closed = new Promise(done => child.once('close', code => done(code)))
  const deadline = Date.now() + 5000
  while (!existsSync(pidFile)) {
    assert.ok(Date.now() < deadline, '下载子进程未进入等待')
    await new Promise(done => setTimeout(done, 20))
  }
  download = Number(readFileSync(pidFile, 'utf8'))
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
  try { assert.equal(await closed, 143) } finally { clearTimeout(timer) }
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 1)
  for(let attempt=0;attempt<100;attempt++) {
    try {
      if(process.platform==='linux' && /\) Z /.test(readFileSync(`/proc/${download}/stat`,'utf8'))) return
      process.kill(download,0)
    } catch(error) { if(['ENOENT','ESRCH'].includes(error.code))return;throw error }
    await new Promise(done=>setTimeout(done,20))
  }
  assert.fail('本次下载子进程仍在运行')
})
test('首次克隆固定提交，真实包资源与可执行权限可达；重复 init/sync 不改写', async t => {
  const f = fixture(t), first = (await initialize(f.root))
  assert.equal(first.changed, true); assert.deepEqual(first.warnings, [])
  for (const [key, name] of Object.entries(repositoryPaths)) assert.equal(git(join(f.root, name), 'rev-parse', 'HEAD'), f.config.repositories[key].commit)
  assert.equal(readlinkSync(f.target), '../../skills/demo')
  assert.match(readFileSync(join(f.root, 'manager-workspace/.manager-workspace'), 'utf8'), /平台管理助手业务工作区/)
  for (const key of ['data', 'business_agents']) {
    const path = join(f.root, repositoryPaths[key])
    assert.equal(lstatSync(path).isSymbolicLink(), false)
    assert.equal(realpathSync(path), path)
    assert.equal(existsSync(join(f.root, names[key])), false)
  }
  assert.equal(readFileSync(join(f.target, 'references/detail.md'), 'utf8'), 'resource\n')
  const manifest = join(f.root, '.hep/state/manifest.json'), runtime = join(f.root, '.hep/state/hep-lab.yaml')
  const runtimeValue = JSON.parse(readFileSync(runtime, 'utf8'))
  assert.equal(runtimeValue.repositories.data.path, join(f.root, repositoryPaths.data))
  assert.equal(runtimeValue.repositories.business_agents.path, join(f.root, repositoryPaths.business_agents))
  assert.equal(runtimeValue.paths.manager_workspace_root, join(f.root, 'manager-workspace'))
  const before = [readFileSync(manifest, 'utf8'), statSync(manifest).mtimeMs, statSync(runtime).mtimeMs]
  assert.equal((await initialize(f.root)).changed, false); assert.equal(sync(f.root).changed, false)
  assert.deepEqual([readFileSync(manifest, 'utf8'), statSync(manifest).mtimeMs, statSync(runtime).mtimeMs], before)
  assert.equal(verify(f.root).valid, true)
  assert.equal(readFileSync(join(f.root, repositoryPaths.platform_manager_dsh_home, 'AGENTS.md'), 'utf8'), 'runtime identity\n')
})
test('管理 HOME 没有本地研发覆盖文件时，版本化 README 仍可完成冷启动上下文检查', async t => {
  const f = fixture(t)
  await initialize(f.root)
  rmSync(join(f.root, repositoryPaths.platform_manager_dsh_home, 'AGENTS.md'))
  rmSync(join(f.root, repositoryPaths.platform_manager_dsh_home, 'AGENTS.override.md'))
  writeFileSync(join(f.root, repositoryPaths.platform_manager_dsh_home, 'README.md'), 'platform manager home\n')
  assert.equal((await initialize(f.root)).warnings.length, 0)
  assert.equal(verify(f.root).valid, true)
})
test('初始化按环境选择真实镜像，登记双端且保留 origin 和已有工作树', async t => {
  const f = fixture(t)
  const interfaces = t.mock.method(os, 'networkInterfaces', () => ({ eth0: [{ address: '172.16.138.228', family: 'IPv4', internal: false }] }))
  const repo = f.config.repositories.business_agents
  const mirror = join(f.temp, 'gitlab-business')
  execFileSync('git', ['clone', '-q', repo.url, mirror])
  repo.internal_url = mirror
  save(f.configPath, f.config)
  await initialize(f.root)
  const business = join(f.root, repositoryPaths.business_agents)
  assert.equal(git(business, 'remote', 'get-url', 'origin'), mirror)
  assert.equal(git(business, 'remote', 'get-url', 'github'), repo.url)
  writeFileSync(join(business, 'keep.txt'), 'local\n')
  const before = git(business, 'rev-parse', 'HEAD')
  await initialize(f.root)
  assert.equal(git(business, 'rev-parse', 'HEAD'), before)
  assert.equal(readFileSync(join(business, 'keep.txt'), 'utf8'), 'local\n')
  assert.equal(git(business, 'remote', 'get-url', 'origin'), mirror)
  for (const name of Object.values(repositoryPaths)) assert.equal(git(join(f.root, name), 'config', '--local', 'user.email'), 'luopeng@123.com')
  git(business, 'config', 'user.email', 'outside@example.invalid')
  interfaces.mock.mockImplementation(() => ({}))
  configureCommitIdentity(business)
  assert.equal(git(business, 'config', 'user.email'), 'outside@example.invalid')
})
test('优先镜像连接失败后清理未完成克隆，使用另一端的固定提交', async t => {
  const f = fixture(t)
  t.mock.method(os, 'networkInterfaces', () => ({}))
  const repo = f.config.repositories.business_agents
  repo.internal_url = repo.url
  repo.url = join(f.temp, 'unavailable-github')
  save(f.configPath, f.config)
  await initialize(f.root)
  const business = join(f.root, repositoryPaths.business_agents)
  assert.equal(git(business, 'remote', 'get-url', 'origin'), repo.internal_url)
  assert.equal(git(business, 'rev-parse', 'HEAD'), repo.commit)
  assert.equal(verify(f.root).valid, true)
})
test('复制整个包、保留脚本权限；源变化显示漂移且支持复制和链接双向切换', async t => {
  const f = fixture(t); (await initialize(f.root)); sync(f.root, 'copy')
  assert.equal(lstatSync(f.target).isDirectory(), true)
  assert.equal(statSync(join(f.target, 'scripts/run')).mode & 0o111, 0o111)
  assert.equal(verify(f.root).valid, true)
  assert.equal(plan(f.root).changes.length, 0)
  assert.equal(sync(f.root).changed, false)
  writeFileSync(join(f.pack, 'references/detail.md'), 'new resource\n')
  assert.equal(verify(f.root).valid, false)
  const change = plan(f.root, 'copy').changes[0]
  assert.notEqual(change.old.source_hash, change.next.source_hash)
  sync(f.root, 'copy')
  assert.equal(readFileSync(join(f.target, 'references/detail.md'), 'utf8'), 'new resource\n')
  assert.equal(sync(f.root, 'copy').changed, false)
  sync(f.root, 'symlink'); assert.equal(lstatSync(f.target).isSymbolicLink(), true)
})
test('清单丢失时从现有同源链接恢复，无关链接仍须保留', async t => {
  const f = fixture(t)
  const manifest = join(f.root, '.hep/state/manifest.json')
  f.config.skills[0].targets = ['workspace', 'data']
  save(f.configPath, f.config)
  await initialize(f.root)
  const dataTarget = join(f.root, repositoryPaths.data, '.agents/skills/demo')
  const targets = [f.target, dataTarget]
  const before = targets.map(target => [lstatSync(target).ino, readlinkSync(target)])
  rmSync(manifest)
  assert.equal(sync(f.root).changed, true)
  assert.deepEqual(targets.map(target => [lstatSync(target).ino, readlinkSync(target)]), before)
  assert.equal(JSON.parse(readFileSync(manifest)).skills.length, 2)
  assert.equal(sync(f.root).changed, false)

  rmSync(manifest)
  rmSync(dataTarget)
  symlinkSync('../user-skill', dataTarget, 'dir')
  assert.throws(() => sync(f.root), /目标不属于同步器/)
  assert.equal(readlinkSync(dataTarget), '../user-skill')
  assert.equal(existsSync(manifest), false)
})

test('首次切换目录时从历史清单恢复 copy 投影归属，新清单生成后历史原件保持', async t => {
  const f = fixture(t)
  await initialize(f.root, false, 'copy')
  const current = join(f.root, '.hep/state/manifest.json')
  const runtime = join(f.root, '.hep/state/hep-lab.yaml')
  const oldManifest = join(f.root, '.hep-lab/manifest.json'), oldRuntime = join(f.root, 'hep-lab.yaml')
  mkdirSync(dirname(oldManifest), { recursive: true })
  const manifestBytes = readFileSync(current), runtimeBytes = readFileSync(runtime)
  writeFileSync(oldManifest, manifestBytes)
  writeFileSync(oldRuntime, runtimeBytes)
  rmSync(current)
  rmSync(runtime)
  assert.equal(sync(f.root).changed, true)
  assert.equal(JSON.parse(readFileSync(current)).skills[0].mode, 'copy')
  assert.deepEqual(readFileSync(runtime), runtimeBytes)
  assert.deepEqual(readFileSync(oldManifest), manifestBytes)
  assert.deepEqual(readFileSync(oldRuntime), runtimeBytes)
  assert.equal(sync(f.root).changed, false)
})

test('复制目标手工修改不覆盖，冲突发生前其他目标也不写入', async t => {
  const f = fixture(t); (await initialize(f.root)); sync(f.root, 'copy')
  writeFileSync(join(f.target, 'references/detail.md'), 'user change\n')
  const next = join(f.root, 'skills/second'); cpSync(f.pack, next, { recursive: true })
  writeFileSync(join(next, 'SKILL.md'), '---\nname: second\ndescription: second task\n---\n')
  f.config.skills.push({ name: 'second', repository: 'workspace', path: 'skills/second', scope: 'second task' }); save(f.configPath, f.config)
  assert.throws(() => sync(f.root, 'copy'), /手工修改/)
  assert.equal(readFileSync(join(f.target, 'references/detail.md'), 'utf8'), 'user change\n')
  assert.equal(existsSync(join(f.root, '.agents/skills/second')), false)
})
test('清单删除只移除未改动投影，未登记的技能保持原样并报错', async t => {
  const f = fixture(t); (await initialize(f.root))
  f.config.skills = []; save(f.configPath, f.config)
  sync(f.root); assert.equal(existsSync(f.target), false)
  mkdirSync(f.target); writeFileSync(join(f.target, 'user'), 'keep')
  assert.throws(() => sync(f.root), /未管理/)
  assert.equal(readFileSync(join(f.target, 'user'), 'utf8'), 'keep')
})
test('缺失源阻止同步并保留目标；删除目标可由来源恢复', async t => {
  const f = fixture(t); (await initialize(f.root)); sync(f.root, 'copy')
  rmSync(f.target, { recursive: true }); assert.equal(verify(f.root).valid, false)
  sync(f.root, 'copy'); assert.equal(existsSync(join(f.target, 'SKILL.md')), true)
  rmSync(f.pack, { recursive: true })
  assert.throws(() => sync(f.root, 'copy'), /源包缺失/)
  assert.equal(existsSync(join(f.target, 'SKILL.md')), true)
})
test('已有版本和未提交改动保留，manifest 记录实际版本而非配置值', async t => {
  const f = fixture(t); (await initialize(f.root))
  const path = join(f.root, repositoryPaths.business_agents)
  git(path, 'config', 'user.name', 'Context Test'); git(path, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(path, 'AGENTS.md'), 'new version\n'); git(path, 'add', '.'); git(path, 'commit', '-qm', 'new version')
  writeFileSync(join(path, 'user.txt'), 'keep\n')
  const result = (await initialize(f.root))
  assert.equal(result.warnings.length, 1)
  assert.equal(result.repositories.business_agents.commit, git(path, 'rev-parse', 'HEAD'))
  assert.equal(result.repositories.business_agents.dirty, true)
  assert.equal(readFileSync(join(path, 'user.txt'), 'utf8'), 'keep\n')
})
test('已有无关目录或错误 origin 在任何 clone 前拒绝且不覆盖', async t => {
  const f = fixture(t), business = join(f.root, repositoryPaths.business_agents)
  mkdirSync(business, { recursive: true }); writeFileSync(join(business, 'user'), 'keep')
  await assert.rejects(() => initialize(f.root), /不是对应/)
  assert.equal(existsSync(join(f.root, repositoryPaths.platform)), false)
  assert.equal(readFileSync(join(business, 'user'), 'utf8'), 'keep')
  rmSync(business, { recursive: true }); (await initialize(f.root))
  git(business, 'remote', 'set-url', 'origin', f.config.repositories.data.url)
  await assert.rejects(() => initialize(f.root), /来源不同/)
})
test('已有 gitlab 远端按来源匹配，初始化和同步保留远端、分支及工作树', async t => {
  const f = fixture(t); (await initialize(f.root))
  const business = join(f.root, repositoryPaths.business_agents)
  git(business, 'remote', 'rename', 'origin', 'gitlab')
  git(business, 'checkout', '-b', 'work')
  writeFileSync(join(business, 'user.txt'), 'keep\n')
  const before = git(business, 'status', '--porcelain')
  const first = (await initialize(f.root))
  assert.equal(first.repositories.business_agents.remote, 'gitlab')
  assert.equal(first.repositories.business_agents.url, f.config.repositories.business_agents.url)
  assert.equal(git(business, 'remote'), 'gitlab')
  assert.equal(git(business, 'branch', '--show-current'), 'work')
  assert.equal(git(business, 'status', '--porcelain'), before)
  assert.equal(sync(f.root).changed, false)
  assert.equal(verify(f.root).valid, true)
  git(business, 'remote', 'add', 'origin', f.config.repositories.data.url)
  assert.equal((await initialize(f.root)).repositories.business_agents.remote, 'gitlab')
  git(business, 'remote', 'remove', 'gitlab')
  assert.throws(() => sync(f.root), /来源不同/)
  await assert.rejects(() => initialize(f.root), /来源不同/)
  assert.equal(git(business, 'status', '--porcelain'), before)
})
test('失败的固定提交检出不留下伪仓库，可修正配置后再次初始化', async t => {
  const f = fixture(t); f.config.repositories.platform.commit = 'a'.repeat(40); save(f.configPath, f.config)
  await assert.rejects(() => initialize(f.root))
  assert.equal(existsSync(join(f.root, repositoryPaths.platform)), false)
  f.config.repositories.platform.commit = git(f.config.repositories.platform.url, 'rev-parse', 'HEAD'); save(f.configPath, f.config)
  assert.equal((await initialize(f.root)).changed, true)
})
test('跨仓来源包来源提交可追踪；缺少上下文不生成投影', async t => {
  const f = fixture(t); (await initialize(f.root))
  const source = join(f.root, repositoryPaths.platform, 'shared/demo'); cpSync(f.pack, source, { recursive: true })
  f.config.skills[0] = { ...f.config.skills[0], repository: 'platform', path: 'shared/demo' }; save(f.configPath, f.config)
  sync(f.root)
  const skill = JSON.parse(readFileSync(join(f.root, '.hep/state/manifest.json'))).skills[0]
  assert.equal(skill.source_commit, f.config.repositories.platform.commit); assert.equal(skill.source_dirty, true)
  rmSync(join(f.root, repositoryPaths.data, 'AGENTS.md'))
  assert.equal(verify(f.root).valid, false); assert.throws(() => sync(f.root), /缺少研发上下文/)
})
test('CLI 从任意 cwd 使用指定根；缺少固定提交只提醒并按浮动来源继续', async t => {
  const f = fixture(t); delete f.config.repositories.platform.commit; save(f.configPath, f.config)
  await assert.doesNotReject(() => initialize(f.root))
  const result = spawnSync(process.execPath, [resolve('tools/hep-lab-space.mts'), 'init', '--root', f.root, '--allow-floating-ref'], { cwd: f.temp, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).command, 'init')
  assert.equal(verify(f.root).valid, true)
})
test('GitHub SSH 与 HTTPS 认作相同来源，其他仓库不混淆', () => {
  assert.equal(originIdentity('git@github.com:wr5912/hep-lab.git'), originIdentity('https://github.com/wr5912/hep-lab.git'))
  assert.notEqual(originIdentity('git@github.com:other/hep-lab.git'), originIdentity('https://github.com/wr5912/hep-lab.git'))
})
test('控制仓忽略独立四仓，拒绝 gitlink 和子仓文件入索引且不触碰子仓', async t => {
  const f = fixture(t)
  git(f.root, 'init', '-b', 'main')
  assert.equal(boundaryIssues(f.root).length, 4)
  writeFileSync(join(f.root, '.gitignore'), Object.values(repositoryPaths).map(name => `/${name}/`).join('\n') + '\n.hep/state/\n.agents/skills/\n')
  await initialize(f.root)
  assert.deepEqual(boundaryIssues(f.root), [])
  const business = join(f.root, repositoryPaths.business_agents), head = git(business, 'rev-parse', 'HEAD')
  git(f.root, 'update-index', '--add', '--cacheinfo', `160000,${head},${repositoryPaths.business_agents}`)
  assert.equal(verify(f.root).valid, false)
  await assert.rejects(() => initialize(f.root), /gitlink/)
  assert.equal(git(business, 'rev-parse', 'HEAD'), head)
  git(f.root, 'update-index', '--force-remove', repositoryPaths.business_agents)
  const blob = git(f.root, 'hash-object', '-w', join(business, 'AGENTS.md'))
  git(f.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},${repositoryPaths.business_agents}/AGENTS.md`)
  assert.match(boundaryIssues(f.root).join('\n'), /子仓文件/)
  git(f.root, 'update-index', '--force-remove', `${repositoryPaths.business_agents}/AGENTS.md`)
  assert.deepEqual(boundaryIssues(f.root), [])
})
test('status 在未初始化、根仓无提交、固定提交 detached 和子仓 dirty 时聚合真实状态', async t => {
  const f = fixture(t)
  git(f.root, 'init', '-b', 'main')
  const before = status(f.root)
  assert.equal(before.repositories.workspace.commit, null)
  assert.equal(before.repositories.workspace.branch, 'main')
  assert.equal(before.repositories.business_agents.missing, true)
  writeFileSync(join(f.root, '.gitignore'), Object.values(repositoryPaths).map(name => `/${name}/`).join('\n') + '\n')
  await initialize(f.root)
  writeFileSync(join(f.root, repositoryPaths.data, 'user'), 'keep\n')
  const after = status(f.root)
  assert.equal(after.repositories.data.dirty, true)
  assert.equal(after.repositories.platform.dirty, false)
  assert.equal(after.repositories.platform.branch, null)
  assert.equal(after.repositories.platform.commit, f.config.repositories.platform.commit)
  assert.deepEqual(after.boundary_issues, [])
})


test('业务仓库必须是真实目录，旧根级布局与链接均拒绝且保留内容', async t => {
  const f = fixture(t)
  const legacy = join(f.root, names.data)
  mkdirSync(legacy); writeFileSync(join(legacy, 'user.txt'), 'keep')
  await assert.rejects(() => initialize(f.root), /旧根级业务仓库/)
  assert.equal(readFileSync(join(legacy, 'user.txt'), 'utf8'), 'keep')
  rmSync(legacy, { recursive: true })
  await initialize(f.root)
  const business = join(f.root, repositoryPaths.business_agents)
  rmSync(business, { recursive: true })
  symlinkSync(f.config.repositories.business_agents.url, business, 'dir')
  await assert.rejects(() => initialize(f.root), /不是对应的独立仓库/)
  assert.throws(() => sync(f.root), /不是独立仓库/)
  assert.equal(lstatSync(business).isSymbolicLink(), true)
})


test('工作区标记由同步恢复，已有正文保持且链接拒绝', async t => {
  const f = fixture(t)
  await initialize(f.root)
  const marker = join(f.root, 'manager-workspace/.manager-workspace')
  rmSync(marker)
  assert.equal(verify(f.root).valid, false)
  sync(f.root)
  assert.match(readFileSync(marker, 'utf8'), /平台管理助手业务工作区/)
  writeFileSync(marker, '用户工作区入口\n')
  sync(f.root)
  assert.equal(readFileSync(marker, 'utf8'), '用户工作区入口\n')
  rmSync(marker)
  symlinkSync(join(f.root, 'AGENTS.md'), marker)
  assert.throws(() => sync(f.root), /标记无效/)
  assert.equal(lstatSync(marker).isSymbolicLink(), true)
})

test('doctor 盘点管理工作区根与 Git 元数据，保留任务目录并发现被忽略的异常项', async t => {
  const f = fixture(t)
  git(f.root, 'init', '-b', 'main')
  git(f.root, 'config', 'user.name', 'Context Test')
  git(f.root, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(f.root, '.gitignore'), Object.values(repositoryPaths).map(path => '/' + path + '/').join('\n') + '\n/manager-workspace/.hep/state/\n/manager-workspace/*.csv\n')
  git(f.root, 'add', '.')
  git(f.root, 'commit', '-qm', 'workspace baseline')
  await initialize(f.root)
  const manager = join(f.root, 'manager-workspace')
  const tasks = join(f.root, repositoryPaths.data, '.hep/state/tasks')
  mkdirSync(join(tasks, '00000000-0000-4000-8000-000000000000/out'), { recursive: true })
  writeFileSync(join(tasks, '00000000-0000-4000-8000-000000000000/out/result.txt'), 'task data')
  const original = readFileSync(join(f.root, '.hep/state/manifest.json'))
  const ready = await doctor(f.root)
  assert.equal(ready.valid, true, JSON.stringify(ready.issues))
  assert.equal(Object.keys(ready.repository_inventory).length, 5)
  assert.equal(ready.repository_inventory.workspace.branch, 'main')
  assert.ok(ready.local_directories.find(item => item.repository === 'data').directories.some(item => item.name === '.hep'))
  assert.ok(ready.manager_workspace.entries.every(item => !item.path.includes('00000000-')))

  writeFileSync(join(manager, 'ignored.csv'), 'local export')
  assert.equal(git(f.root, 'check-ignore', 'manager-workspace/ignored.csv'), 'manager-workspace/ignored.csv')
  mkdirSync(join(manager, '.local/unowned'), { recursive: true })
  const result = await doctor(f.root)
  assert.equal(result.valid, false)
  assert.deepEqual(result.manager_workspace.unexpected.map(item => item.path).sort(), ['.local', 'ignored.csv'])
  assert.deepEqual(readFileSync(join(f.root, '.hep/state/manifest.json')), original)
  assert.equal(readFileSync(join(manager, 'ignored.csv'), 'utf8'), 'local export')
  symlinkSync(f.temp, join(manager, '.tmp'))
  assert.ok((await doctor(f.root)).issues.some(issue => issue.includes('.tmp') && issue.includes('symlink')))
})
test('verify 在子仓 HEAD 与工作区锁不匹配时列出期望与实际提交', async t => {
  const f = fixture(t); (await initialize(f.root))
  const platform = join(f.root, repositoryPaths.platform)
  const head = git(platform, 'rev-parse', 'HEAD')
  const expected = 'a'.repeat(40)
  save(join(f.root, '.hep/workspace.lock.yaml'), { schemaVersion: 1, repositories: { platform: { commit: expected } } })
  const result = verify(f.root)
  assert.equal(result.valid, false)
  assert.ok(result.issues.some(item => item.includes('platform') && item.includes(head) && item.includes(expected)))
  assert.equal(git(platform, 'rev-parse', 'HEAD'), head)
})
test('平台 Bootstrap 从控制仓入口装载来源锁并接受已有控制工作树', t => {
  const root = temporaryDirectory(t, 'hep-control-bootstrap-')
  const source = join(root, 'control-source'), destination = join(root, 'lab with spaces')
  mkdirSync(join(source, '.hep'), { recursive: true })
  mkdirSync(join(source, 'tools'))
  git(source, 'init', '-b', 'verification')
  save(join(source, '.hep/workspace.lock.yaml'), { schemaVersion: 1 })
  const entry = join(source, 'tools/hep-lab')
  writeFileSync(entry, '#!/bin/sh\nprintf "%s\\n" "$HEP_LAB_ROOT" "$1 $2" "${HARNESS_ASSET_ROOT:-unset}"\n', { mode: 0o755 })
  git(source, 'add', '.')
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture')
  const script = new URL('../../harness-engineering-platform/platform/hep-lab-bootstrap.sh', import.meta.url)
  const invoke = (...args) => spawnSync('sh', [script.pathname, '--destination', destination, ...args], {
    env: { ...process.env, HEP_LAB_CONTROL_REPOSITORY: source, HEP_LAB_CONTROL_REF: 'verification', HARNESS_ASSET_ROOT: '/unrelated' },
    encoding: 'utf8',
  })
  const first = invoke()
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(first.stdout.trim().split('\n'), [destination, 'workspace init', 'unset'])
  assert.equal(invoke().status, 2)
  assert.equal(invoke('--reuse').status, 0)
})
test('已生效的 Skill 链接只因来源 dirty 或提交记录变化时提醒，不判定投影失效', async t => {
  const f = fixture(t); (await initialize(f.root))
  writeFileSync(join(f.pack, 'references/detail.md'), '当前已保存的内容\n')
  const result = verify(f.root)
  assert.equal(result.valid, true)
  assert.deepEqual(result.issues, [])
  assert.ok(result.warnings.some(item => item.includes('来源记录需要同步')))
  assert.equal(readFileSync(join(f.target, 'references/detail.md'), 'utf8'), '当前已保存的内容\n')
})

test('Git hook 优先使用工作区新检查入口并保留显式旧程序根', t => {
  const root = temporaryDirectory(t, 'hep-check-hook-')
  const program = join(root, repositoryPaths.platform), legacy = join(root, 'legacy program')
  const repository = join(root, 'manager-workspace/repository'), hooks = join(repository, '.hep/hooks')
  mkdirSync(join(root, '.hep'))
  save(join(root, '.hep/sources.json'), {})
  mkdirSync(repository, { recursive: true })
  git(repository, 'init', '-q')
  cpSync(resolve('.hep/hooks'), hooks, { recursive: true, verbatimSymlinks: true })
  for (const directory of [program, legacy]) {
    mkdirSync(join(directory, 'platform'), { recursive: true })
    cpSync(resolve('harness-engineering-platform/platform/interpreters.sh'), join(directory, 'platform/interpreters.sh'))
  }
  function runner(directory, path, layout) {
    const file = join(directory, path, 'runner.mts')
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, `console.log(JSON.stringify({ layout: ${JSON.stringify(layout)}, args: process.argv.slice(2) }))\n`)
  }
  runner(program, 'scripts/check', 'current')
  runner(program, 'platform/check', 'old sibling')
  runner(legacy, 'platform/check', 'explicit legacy')
  const env = { ...process.env, HEP_NODE: process.execPath }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'HEP_CHECK_PROGRAM_ROOT']) delete env[key]
  const run = (hook, args = [], checkProgram) => spawnSync(join(hooks, hook), args, {
    cwd: repository, env: { ...env, ...(checkProgram ? { HEP_CHECK_PROGRAM_ROOT: checkProgram } : {}) }, encoding: 'utf8',
  })
  const message = join(root, 'commit message')
  for (const [hook, args, expected] of [
    ['pre-commit', [], ['--point', 'H']],
    ['commit-msg', [message], ['--point', 'H', '--commit-msg', message]],
    ['pre-push', ['origin', 'unused'], ['--point', 'L']],
  ]) {
    const result = run(hook, args)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { layout: 'current', args: ['--root', repository, ...expected] })
  }
  assert.equal(JSON.parse(run('pre-commit', [], program).stdout).layout, 'current')
  const old = run('pre-commit', [], legacy)
  assert.equal(old.status, 0, old.stderr)
  assert.deepEqual(JSON.parse(old.stdout), { layout: 'explicit legacy', args: ['--root', repository, '--point', 'H'] })
  const missing = run('pre-commit', [], root)
  assert.equal(missing.status, 2, missing.stderr)
  assert.match(missing.stderr, /指定的 HEP_CHECK_PROGRAM_ROOT 缺少检查入口/)
})

test('workspace sync 物化并复用已登记来源的业务检查版本包', async t => {
  const f = fixture(t)
  await initialize(f.root)
  const program = join(f.root, repositoryPaths.platform)
  const checks = join(program, 'scripts/check')
  mkdirSync(join(checks, 'node_modules'), { recursive: true })
  mkdirSync(join(program, 'platform/plugin/node_modules/esbuild'), { recursive: true })
  const sourceCommit = git(program, 'rev-parse', 'HEAD')
  writeFileSync(join(checks, 'distribute.mts'), `
    import {mkdirSync,writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    const target=process.argv[3];
    mkdirSync(join(target,'bin'), {recursive:true});
    writeFileSync(join(target,'bin/hep-check'),'#!/bin/sh\\nprintf "hep-check 1.2.3\\\\n"\\n',{mode:0o755});
    writeFileSync(join(target,'release.json'),JSON.stringify({kind:'hep-check',schemaVersion:1,version:'1.2.3',sourceCommit:${JSON.stringify(sourceCommit)}}));
  `)
  const first = sync(f.root)
  assert.deepEqual(first.business_check_package, { version: '1.2.3', source_commit: sourceCommit, changed: true })
  const current = join(f.root, repositoryPaths.business_agents, '.hep/state/hep-check/current')
  assert.equal(readlinkSync(current), sourceCommit)
  assert.equal(execFileSync(join(current, 'bin/hep-check'), ['--version'], { encoding: 'utf8' }).trim(), 'hep-check 1.2.3')
  assert.equal(sync(f.root).business_check_package.changed, false)
})
