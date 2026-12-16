import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { inspectZip, main, preparePrivateJourneyProfile, privateJourneyHmrDisabled, readComponentResume, selectRelease } from './deploy.mts'
import { journeyContractVersion } from './journey-deep.mts'
import { temporaryDirectory } from '../harness-engineering-platform/platform/testkit/index.mts'

function workspace(t) {
  const root = temporaryDirectory(t, 'hep-deploy-selection-')
  const release = (name, { arch = 'amd64', status = 'completed', at = name, paths = ['platform-bundle/platform.zip'] } = {}) => {
    const directory = join(root, '.hep/releases', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'release.manifest.yaml'), JSON.stringify({ status, finishedAt: at, artifacts: paths.map(path => ({ path })) }))
    writeFileSync(join(directory, 'config.snapshot.json'), JSON.stringify({ arch }))
    return directory
  }
  return { root, release }
}

test('私有验收准备在启动前关闭 HMR，并回收程序仓中的写入暂存', t => {
  const { root } = workspace(t)
  const program = join(root, 'harness-engineering-platform'), manager = join(root, 'platform-manager-dsh-home')
  const profile = join(manager, 'profiles/harness-platform/cordis.patch.yml')
  mkdirSync(program)
  mkdirSync(dirname(profile), { recursive: true })
  for (const original of [
    '- id: observer\n  disabled: true\n',
    '- id: observer\n  disabled: true\n- { id: hmr, disabled: false }\n',
  ]) {
    writeFileSync(profile, original)
    assert.equal(privateJourneyHmrDisabled(original), false)
    preparePrivateJourneyProfile(program, manager)
    const disabled = readFileSync(profile, 'utf8')
    assert.equal(privateJourneyHmrDisabled(disabled), true)
    preparePrivateJourneyProfile(program, manager)
    assert.equal(readFileSync(profile, 'utf8'), disabled)
    assert.deepEqual(readdirSync(join(program, '.tmp/work')), [])
  }
})

test('缺少或尚未完成发布明确blocked，不选择半成品', t => {
  const f = workspace(t)
  assert.throws(() => selectRelease(f.root, undefined, 'amd64'), error => error.blocked === true)
  const incomplete = f.release('building', { status: 'building' })
  assert.throws(() => selectRelease(f.root, incomplete, 'amd64'), error => error.blocked === true)
})

test('默认选择最近已完成本机架构的平台包，忽略独立包和异架构', t => {
  const f = workspace(t)
  f.release('older', { at: '2026-11-14' })
  const chosen = f.release('current', { at: '2026-11-15' })
  f.release('other-arch', { arch: 'arm64', at: '2026-11-16' })
  f.release('agent-only', { at: '2026-11-17', paths: ['agent-bundles/agent.zip'] })
  assert.equal(selectRelease(f.root, undefined, 'amd64').directory, chosen)
})

test('显式ZIP必须精确属于已完成发布；明确选择可区分同发布多个包', t => {
  const f = workspace(t), directory = f.release('multiple', { paths: ['platform-bundle/one.zip', 'platform-bundle/two.zip'] })
  assert.throws(() => selectRelease(f.root, directory, 'amd64'), error => error.blocked === true)
  const archive = join(directory, 'platform-bundle/two.zip')
  assert.equal(selectRelease(f.root, archive, 'amd64').archive, archive)
  assert.throws(() => selectRelease(f.root, join(directory, 'platform-bundle/unknown.zip'), 'amd64'), error => error.blocked === true)
})

test('发布内路径越界属于失败，不能降为资源缺失或接受包外文件', t => {
  const f = workspace(t), directory = f.release('escape', { paths: ['platform-bundle/../../outside.zip'] })
  assert.throws(() => selectRelease(f.root, directory, 'amd64'), /发布 ZIP 路径必须位于发布目录中/)
})

function componentResumeFixture(t) {
  const { root, release } = workspace(t)
  const releaseId = 'fixed-components', released = release(releaseId)
  const runId = '00000000-0000-4000-8000-000000000001', workspaceId = 'workspace-00000000-0000-4000-8000-000000000002'
  const artifact = { path: 'platform-bundle/platform.zip', sha256: 'a'.repeat(64) }
  const archive = join(released, artifact.path), installer = join(dirname(archive), 'install.sh')
  const repositories = Object.fromEntries(['workspace', 'platform', 'data', 'platform_manager_dsh_home', 'business_agents']
    .map(key => [key, { commit: 'b'.repeat(40) }]))
  const write = (file, content) => {
    mkdirSync(dirname(file), { recursive: true })
    const bytes = typeof content === 'string' ? content : JSON.stringify(content)
    writeFileSync(file, bytes)
    return createHash('sha256').update(bytes).digest('hex')
  }
  write(join(released, 'release.manifest.yaml'), { status: 'completed', id: releaseId, artifacts: [artifact], repositories })
  write(join(released, 'config.snapshot.json'), { arch: 'amd64', environment: 'component-test' })
  const directory = join(root, 'stage01.logs', runId), evidence = join(directory, 'offline-install')
  const home = join(evidence, 'home'), installation = join(home, 'hep-lab')
  const program = join(installation, 'harness-engineering-platform'), manager = join(installation, 'platform-manager-dsh-home')
  const data = join(installation, 'manager-workspace/harness-engineering-platform-data')
  for (const path of [program, manager, data]) mkdirSync(path, { recursive: true })
  const manifest = { package: { arch: 'amd64', commit: 'b'.repeat(40) }, image: { id: 'image' }, postgres: { id: 'database-image' } }
  write(join(program, '.hep/state/installation.json'), manifest)
  write(join(evidence, 'bundle.manifest.json'), manifest)
  const originalFile = join(evidence, 'result.json'), commandLog = join(evidence, 'commands/001-offline-install.log')
  const checks = ['ZIP内是完整本架构五仓平台与离线镜像', '正式外部安装器完整离线准备且未配置自启动',
    'Docker镜像事件连续采集完整结束', '完整连续采集期间未观察到包内镜像pull', '首次启动状态属于本次安装且就绪',
    '首次启动私有安装密码认证', '首次启动真实清单RPC绑定私有数据根', '首次启动安装后正式verify取得真实在线身份',
    '首次启动真实进程使用本次HOME和随包解释器', '首次启动进程路径不依赖旧开发目录',
    '首次启动保留专用原生会话与管理工作区', '首次启动原生标题事件及已有事件保持'].map(name => ({ name, ok: true }))
  checks.push({ name: 'ZIP摘要同时匹配发布清单和随包sha256', ok: true, detail: { sha256: artifact.sha256 } })
  const sessionId = 'session-test', project = 'test-project', ports = { host: '172.17.0.1', platform: 39301, gateway: 39302 }
  const recovery = ['process-recovery', 'database-recovery', 'installation-handoff']
  const install = { status: 'installed', prefix: program, dataRoot: data, installationRoot: installation, prepare: 'ok', image: manifest.image,
    database: { workspace_id: workspaceId, project } }
  const original = { arch: 'amd64', state: 'pass', release: { path: released, archive, explicit: true, id: releaseId, repositories }, checks,
    paths: { evidence, home, installation, program, data, manager }, ports, install, package_source: { package: manifest.package },
    session_id: sessionId, session_title: '持久会话', journey01: recovery.map(id => ({ id, state: 'pass', evidence: ['result.json'] })),
    commands: [{ label: 'offline-install', executable: '/bin/bash', code: 0, log: relative(evidence, commandLog),
      args: [installer, '--archive', archive, '--host', ports.host, '--port', String(ports.platform), '--gateway-port', String(ports.gateway), '--start=false', '--json'] }],
    journey01Details: { 'database-recovery': { image: manifest.postgres.id }, 'installation-handoff': { program, data, workspaceId,
      releaseId, archiveSha256: artifact.sha256, base: `http://${ports.host}:${ports.platform}/hep/`, businessOrigin: `http://${ports.host}:${ports.gateway}`,
      postgresProject: project, sessionId } } }
  const commandSha = write(commandLog, '安装进度\n' + JSON.stringify(install))
  const report = join(root, 'stage01.json')
  const publish = () => {
    const installationSha = write(originalFile, original)
    const top = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: '01', state: 'pass',
      runId, evidence: relative(root, directory), batch: { release: { id: releaseId, environment: 'component-test', arch: 'amd64', archiveSha256: artifact.sha256 } },
      journeys: [{ id: '01', state: 'pass', checkpoints: ['artifact-install', 'startup-and-access', ...recovery]
        .map(id => ({ id, state: 'pass', evidence: ['offline-install/result.json'] })) }],
      evidenceSha256: { 'offline-install/result.json': installationSha } }
    write(join(directory, 'report.json'), top)
    return write(report, top)
  }
  const reportSha = publish()
  return { root, report, reportSha, original, publish, commandLog, commandSha, data }
}

test('组件验收接续原 01，冻结两份报告与实际安装器日志来源', t => {
  const f = componentResumeFixture(t)
  const resumed = readComponentResume(f.root, f.report, 'amd64')
  assert.equal(resumed.paths.data, f.data)
  assert.equal(resumed.receipt.reportSha256, f.reportSha)
  assert.equal(resumed.receipt.installCommandLog, f.commandLog)
  assert.equal(resumed.receipt.installCommandLogSha256, f.commandSha)
  writeFileSync(f.commandLog, JSON.stringify({ ...f.original.install, dataRoot: '/other-workspace' }))
  assert.throws(() => readComponentResume(f.root, f.report, 'amd64'), /原 01 安装器命令回执已变化/)
})

test('组件验收拒绝跳转原安装路径及重新封存的非私有端口', t => {
  const f = componentResumeFixture(t)
  f.original.ports.platform = 18120
  f.publish()
  assert.throws(() => readComponentResume(f.root, f.report, 'amd64'), /没有本次专用平台和业务网关地址/)
  f.original.ports.platform = 39301
  f.publish()
  renameSync(f.data, f.data + '-old')
  symlinkSync(f.data + '-old', f.data, 'dir')
  assert.throws(() => readComponentResume(f.root, f.report, 'amd64'), /需要原 01 私有安装目录和回执/)
})

test('组件资产计划只能用于接续原 01 私有安装', async () => {
  await assert.rejects(main(['--component-asset-plan', 'plan.json']), /仅用于同批 --resume-components/)
})

function inspectFixture(t, changes = {}) {
  const root = temporaryDirectory(t, 'hep-zip-layout-')
  const paths = [
    'install/install.sh', 'tools/hep-lab',
    'harness-engineering-platform/platform/hep', 'harness-engineering-platform/platform/dsh-platform', 'harness-engineering-platform/platform/deploy/cli.mts',
    'platform-manager-dsh-home/AGENTS.md', 'manager-workspace/.manager-workspace',
    'manager-workspace/harness-engineering-platform-data/workspace.json', 'manager-workspace/business-agents/AGENTS.md',
    ...['node/bin/node', 'python/bin/python3', 'dsh/bin/dsh', 'standard-node/node_modules/dep/package.json'].map(path => `install/offline/${path}`),
    'install/repositories/program.bundle', 'install/images/runtime.tar', 'install/host-resources/manifest.json',
  ].filter(path => path !== changes.remove).concat(changes.add || [])
  const archive = join(root, 'platform.zip'), target = join(root, 'checked-manifest.json')
  assert.ok(process.env.HEP_PYTHON, 'ZIP 回归须通过统一环境入口提供 HEP_PYTHON')
  const create = spawnSync(process.env.HEP_PYTHON, ['-c', `import json,sys,zipfile
archive, paths, missing = sys.argv[1:]
paths=json.loads(paths)
with zipfile.ZipFile(archive,'w') as z:
 for path in paths: z.writestr(path,'fixture')
 manifest={'files':[{'path':path} for path in paths if path != missing], 'package':{'arch':'amd64'}}
 z.writestr('install/manifest.json',json.dumps(manifest))
`, archive, JSON.stringify(paths), changes.unlisted || ''], { encoding: 'utf8' })
  assert.equal(create.status, 0, create.stderr)
  return spawnSync(process.env.HEP_PYTHON, ['-c', inspectZip, archive, target], { encoding: 'utf8' })
}

test('ZIP 检查接受解压根五仓相对布局及集中安装材料', t => {
  const result = inspectFixture(t)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).package.arch, 'amd64')
})

for (const alias of ['program/platform/hep', 'data/config/sites.json', 'workspace/tools/hep-lab', 'offline/node/bin/node', 'manifest.json', 'install.sh']) {
  test(`ZIP 检查明确拒绝根目录别名 ${alias}`, t => {
    const result = inspectFixture(t, { add: [alias] })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /非当前布局的根目录别名/)
  })
}

test('ZIP 检查拒绝缺少 canonical 平台入口或未列入清单的文件', t => {
  const missing = inspectFixture(t, { remove: 'harness-engineering-platform/platform/hep' })
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /缺少正式安装\/平台入口/)
  const unlisted = inspectFixture(t, { unlisted: 'tools/hep-lab' })
  assert.notEqual(unlisted.status, 0)
  assert.match(unlisted.stderr, /ZIP 内容与文件清单不一致/)
})
