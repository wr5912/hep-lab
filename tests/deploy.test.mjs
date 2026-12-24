import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { inspectZip, main, preparePrivateJourneyProfile, privateJourneyHmrDisabled, readComponentResume, selectRelease } from './deploy.mts'
import { journeyContractVersion } from './journey-deep.mts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { zipCommand } from '../harness-engineering-platform/packages/tooling/hep-deploy/zip.mts'
import { deployToolRoot } from './deploy-tool-path.mts'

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

test('私有验收启动前关闭 HMR 并回收程序仓写入暂存', t => {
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

test('默认发现仍可读取原路径上的历史发布', t => {
  const f = workspace(t)
  const previous = f.release('old-layout', { at: '2026-11-15' })
  const legacy = join(f.root, '.hep-lab/releases', 'old-layout')
  mkdirSync(dirname(legacy), { recursive: true })
  renameSync(previous, legacy)
  assert.equal(selectRelease(f.root, undefined, 'amd64').directory, legacy)
  const current = f.release('new-layout', { at: '2026-11-16' })
  assert.equal(selectRelease(f.root, undefined, 'amd64').directory, current)
  assert.equal(selectRelease(f.root, legacy, 'amd64').directory, legacy)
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
  const checks = ['平台 ZIP 包含目标架构的完整平台和离线镜像', '正式外部安装器完整离线准备且未配置自启动',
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

async function inspectFixture(t, changes = {}) {
  const root = temporaryDirectory(t, 'hep-zip-layout-')
  const launcher = 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/hep'
  const paths = new Map([
    'install/install.sh', 'tools/hep-lab',
    launcher, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/dsh-platform', 'harness-engineering-platform/platform/deploy/cli.mts',
    'platform-manager-dsh-home/AGENTS.md', 'manager-workspace/.manager-workspace',
    'manager-workspace/harness-engineering-platform-data/workspace.json', 'manager-workspace/business-agents/AGENTS.md',
    ...['node/bin/node', 'python/bin/python3', 'dsh/bin/dsh', 'standard-node/node_modules/dep/package.json'].map(path => `install/offline/${path}`),
    'install/repositories/program.bundle', 'install/images/runtime.tar', 'install/host-resources/manifest.json',
  ].concat(changes.add ?? []).filter(path => path !== changes.remove).map(path => [path, 'fixture']))
  if (changes.forward) paths.set(launcher, 'exec "$PROGRAM_ROOT/apps/cli/hep" "$@"')
  for (const [path, content] of Object.entries(changes.contents ?? {})) paths.set(path, content)
  const manifest = JSON.stringify({ schemaVersion: changes.schemaVersion ?? 1,
    files: [...paths].filter(([path]) => path !== changes.unlisted).map(([path, bytes]) => ({
      path, type: 'file', bytes: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex'),
    })),
    ...(changes.image && { image: changes.image }),
    package: { arch: 'amd64', ...(changes.cli && { cliLayout: changes.cli }),
      ...(changes.deployLayout !== undefined && { deployLayout: changes.deployLayout }) } }, null, 2) + '\n'
  paths.set('install/manifest.json', manifest)
  const source = join(root, 'source'), archive = join(root, 'platform.zip'), target = join(root, 'checked-manifest.json')
  for (const [path, contents] of paths) {
    const file = join(source, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents)
  }
  await zipCommand(['create', source, archive])
  const result = await inspectZip(archive, target)
  assert.equal(readFileSync(target, 'utf8'), manifest)
  assert.equal(statSync(target).mode & 0o777, 0o600)
  return { ...result, manifestBytes: Buffer.byteLength(manifest) }
}

test('ZIP 检查接受解压根五仓相对布局及集中安装材料', async t => {
  const hostResources = '已核验的宿主资源清单'
  const result = await inspectFixture(t, { contents: { 'install/host-resources/manifest.json': hostResources } })
  assert.equal(result.package.arch, 'amd64')
  assert.equal(result.manifest_files, 16)
  assert.equal(result.installed_bytes, 91 + Buffer.byteLength(hostResources) + result.manifestBytes)
  assert.equal(result.installed_entries, 15)
  assert.equal(result.image, null)
  assert.equal(result.preconfigured_database, false)
})

test('ZIP 容量预算包含随工作区保留的 Runtime 归档', async t => {
  const image = { id: 'sha256:' + 'a'.repeat(64), arch: 'amd64', fingerprint: 'sha256:' + 'b'.repeat(64), archive: 'install/images/runtime.tar' }
  const runtime = '标准运行时原始归档'
  const contents = { [image.archive]: runtime }
  const baseline = await inspectFixture(t, { contents })
  const result = await inspectFixture(t, { image, contents })
  assert.equal(result.installed_bytes - result.manifestBytes, baseline.installed_bytes - baseline.manifestBytes + Buffer.byteLength(runtime))
  assert.equal(result.installed_entries, baseline.installed_entries + 1)
  assert.deepEqual(result.image, image)
})

test('ZIP 新 CLI 布局须含应用入口、清单标记和单一分派实现', async t => {
  const prefix = 'harness-engineering-platform/'
  const add = ['apps/cli/hep', 'apps/cli/hep.mts', 'apps/cli/package.json', 'apps/cli/retired-instance.mts'].map(path => prefix + path)
  const manifest = prefix + 'apps/cli/package.json', dispatcher = prefix + 'apps/cli/hep.mts'
  const current = { add, forward: true, cli: 'apps-cli-v1', contents: { [manifest]: '{}' } }
  assert.equal((await inspectFixture(t, current)).package.cliLayout, 'apps-cli-v1')
  await assert.rejects(inspectFixture(t, { ...current, add: add.slice(1) }), /缺少完整 apps\/cli/)
  await assert.rejects(inspectFixture(t, { ...current, add: add.slice(0, -1) }), /缺少完整 apps\/cli/)
  await assert.rejects(inspectFixture(t, { ...current, cli: '' }), /缺少完整 apps\/cli/)
  await assert.rejects(inspectFixture(t, { ...current, add: [...add, prefix + 'platform/hep.mts'] }), /旧 CLI 分派/)
  const v2 = { ...current, cli: 'apps-cli-v2', add: [...add, prefix + 'apps/cli/data-import.mts'],
    contents: { [manifest]: '{"exports":{"./instance-io":"./instance-io.mts"}}', [dispatcher]: "import './data-import.mts'" } }
  await assert.rejects(inspectFixture(t, v2), /实例登记 CLI 入口缺失/)
  const complete = { ...v2, add: [...v2.add, prefix + 'apps/cli/instance-io.mts'] }
  assert.equal((await inspectFixture(t, complete)).package.cliLayout, 'apps-cli-v2')
  await assert.rejects(inspectFixture(t, { ...complete, contents: { ...complete.contents, [manifest]: '{"exports":{}}' } }),
    /实例登记 CLI 入口未声明/)
  await assert.rejects(inspectFixture(t, { ...v2, cli: 'apps-cli-v1' }), /布局与数据迁移入口不一致/)
})

test('ZIP 依据介质声明核对新部署工具，缺项、未知版本和新旧目录混合均拒绝', async t => {
  const prefix = 'harness-engineering-platform/'
  const previous = prefix + 'platform/deploy/cli.mts'
  const add = ['packages/tooling/hep-deploy/cli.mts', 'packages/tooling/hep-deploy/package.json',
    'packages/tooling/hep-deploy/install.sh', 'packages/tooling/hep-deploy/platform-support/dsh-deploy'].map(path => prefix + path)
  const current = { add, remove: previous, deployLayout: 'tooling-deploy-v1' }
  assert.equal((await inspectFixture(t, current)).package.deployLayout, 'tooling-deploy-v1')
  for (const file of add) {
    await assert.rejects(inspectFixture(t, { ...current, add: add.filter(item => item !== file) }),
      /ZIP 缺少正式安装\/平台入口/)
  }
  await assert.rejects(inspectFixture(t, { ...current, remove: undefined }), /ZIP 含与声明不符的部署工具目录/)
  await assert.rejects(inspectFixture(t, { ...current, deployLayout: undefined }), /ZIP 含与声明不符的部署工具目录/)
  await assert.rejects(inspectFixture(t, { ...current, deployLayout: 'tooling-deploy-v2' }), /安装清单的部署工具布局无效/)
  await assert.rejects(inspectFixture(t, { ...current, deployLayout: null }), /安装清单的部署工具布局无效/)
  await assert.rejects(inspectFixture(t, { ...current, schemaVersion: 2 }), /无法识别部署工具的安装清单版本/)
})

test('历史安装按原始清单找到工具，当前安装缺件不切换到旧目录', t => {
  const program = temporaryDirectory(t, 'hep-deploy-tool-layout-')
  const local = join(program, '.hep/state')
  const receipt = join(local, 'installation.json')
  const current = join(program, 'packages/tooling/hep-deploy')
  const previous = join(program, 'platform/deploy')
  mkdirSync(previous, { recursive: true })
  writeFileSync(join(previous, 'cli.mts'), 'export {}')
  assert.equal(deployToolRoot(program), current)
  mkdirSync(local, { recursive: true })
  writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, package: {} }))
  assert.equal(deployToolRoot(program), previous)
  writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, package: { deployLayout: 'tooling-deploy-v1' } }))
  assert.equal(deployToolRoot(program), current)
  writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, package: { deployLayout: 'tooling-deploy-v2' } }))
  assert.throws(() => deployToolRoot(program), /安装清单的部署工具布局无效/)
})

for (const alias of ['program/packages/tooling/hep-deploy/platform-support/hep', 'data/config/sites.json', 'workspace/tools/hep-lab', 'offline/node/bin/node', 'manifest.json', 'install.sh']) {
  test(`ZIP 检查明确拒绝根目录别名 ${alias}`, async t => {
    await assert.rejects(inspectFixture(t, { add: [alias] }), /非当前布局的根目录别名/)
  })
}

test('ZIP 检查拒绝缺少 canonical 平台入口或未列入清单的文件', async t => {
  await assert.rejects(inspectFixture(t, { remove: 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/hep' }), /缺少正式安装\/平台入口/)
  await assert.rejects(inspectFixture(t, { unlisted: 'tools/hep-lab' }), /ZIP 内容与文件清单不一致/)
})

test('ZIP 检查识别配置引用或随包 PostgreSQL 实例文件', async t => {
  const environment = 'harness-engineering-platform/.hep/state/config/hep-platform.env'
  const configured = await inspectFixture(t, { contents: { [environment]: '# fixture\r\nHEP_DATABASE_URL_FILE=/fixture\r\n' } })
  assert.equal(configured.preconfigured_database, true)
  const instance = await inspectFixture(t, { add: ['manager-workspace/harness-engineering-platform-data/.hep/state/postgres/compose.yaml'] })
  assert.equal(instance.preconfigured_database, true)
})
