import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { repositoryPaths, repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { frozenSourceDigest } from '../tools/package.mts'
import { prepareInstallCandidate } from './journey-install-candidate.mts'

const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const defaultEnvironment = arch === 'amd64' ? 'acceptance-amd64' : 'lab'
const receiptPath = 'evidence/journey-install-source.json'
const archivePath = 'platform-bundle/platform.zip'
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function fixture(t, official = false) {
  const root = temporaryDirectory(t, 'hep-journey-install-candidate-')
  const sources = official ? repositoryPathsForLayout(3, true) : repositoryPaths
  const paths = { workspace: '.', ...sources }
  const repositories = {}
  for (const [key, path] of Object.entries(paths)) {
    const directory = join(root, path)
    mkdirSync(directory, { recursive: true })
    git(directory, 'init', '-b', 'main')
    git(directory, 'config', 'user.name', 'Journey Test')
    git(directory, 'config', 'user.email', 'journey@example.invalid')
    git(directory, 'remote', 'add', 'origin', directory)
    write(join(directory, 'README.md'), key)
    if (key !== 'workspace') repositories[key] = { url: directory, ref: 'main' }
  }
  write(join(root, '.gitignore'), Object.values(sources).map(path => '/' + path + '/').join('\n') + '\n/.hep/releases/\n/.hep/evidence/\n')
  write(join(root, '.hep/sources.json'), JSON.stringify({ schema_version: 1, mode: 'symlink', skills: [], repositories,
    ...(official ? { directory_layout_version: 3 } : {}) }))
  write(join(root, sources.data, '.gitignore'), '/.hep/state/\n')
  const heads = Object.fromEntries(Object.entries(paths).map(([key, path]) => {
    const directory = join(root, path)
    git(directory, 'add', '.')
    git(directory, 'commit', '-m', 'fixture')
    return [key, { commit: git(directory, 'rev-parse', 'HEAD'), ...(official ? { path } : {}) }]
  }))
  const builds = []
  async function pack(request) {
    builds.push(request)
    const { output, environment, log } = request
    // 这里只模拟官方打包器的回执和归档字节；真实 ZIP 合同仍由离线安装驱动验证。
    const archive = 'ZIP fixture'
    const config = JSON.stringify({ environment, arch })
    write(join(output, archivePath), archive)
    write(join(output, archivePath + '.sha256'), digest(archive) + ' platform.zip\n')
    write(join(output, 'platform-bundle/install.sh'), '#!/bin/sh\n')
    write(join(output, 'config.snapshot.json'), config)
    write(join(output, 'release.manifest.yaml'), JSON.stringify({
      status: 'completed', repositories: heads, configSnapshotSha256: digest(config),
      artifacts: [{ path: archivePath, size: Buffer.byteLength(archive), sha256: digest(archive) }],
    }))
    write(log, 'fixture pack log\n')
  }
  const options = (name, values = {}) => ({ root, evidenceDir: join(root, '.hep/evidence', name), ...values })
  return { root, options, pack, builds }
}

test('阶段 01 默认重建冻结在当前工作区的候选，显式复测核对其来源和制品', async t => {
  const { root, options, pack, builds } = fixture(t)
  const progress = []
  const onProgress = message => progress.push(message)
  const first = await prepareInstallCandidate(options('first', { onProgress }), pack)
  assert.equal(first.reused, false)
  assert.equal(first.environment, defaultEnvironment)
  assert.equal(json(join(first.release, receiptPath)).sourceSha256, first.sourceSha256)
  assert.equal(readFileSync(join(options('first').evidenceDir, 'candidate-build.log'), 'utf8'), 'fixture pack log\n')
  write(join(root, repositoryPaths.data, '.hep/state/current-session'), '不同运行状态')
  const second = await prepareInstallCandidate(options('second'), pack)
  assert.notEqual(second.release, first.release)
  assert.equal(second.sourceSha256, first.sourceSha256)
  assert.equal(builds.length, 2)
  assert.deepEqual(progress.map(message => message.split(' ').slice(0, 3).join(' ')), [
    '旅程 01 正在冻结各仓工作树', '旅程 01 正在构建',
    '旅程 01 候选包已生成，正在核对', '旅程 01 已核对候选包及当前各仓来源',
  ])
  progress.length = 0
  const repeated = await prepareInstallCandidate(options('repeat', { release: second.release, onProgress }), pack)
  assert.deepEqual(repeated, { ...second, reused: true })
  assert.equal(builds.length, 2)
  assert.ok(progress.some(message => message.includes('正在复验指定候选批次')))
})

test('构建进度在制品完成前回显，私有日志保留详细输出及原退出结果', async t => {
  const { root, options } = fixture(t)
  const { evidenceDir } = options('build-progress')
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  const marker = join(evidenceDir, 'progress-seen')
  const launcher = join(root, 'tools/hep-lab')
  mkdirSync(dirname(launcher))
  writeFileSync(launcher, `#!/bin/sh
printf '正在打包 prepare；日志 .hep/fixture.log\\n'
tries=0
while [ ! -e '${marker}' ] && [ "$tries" -lt 80 ]; do sleep 0.025; tries=$((tries + 1)); done
[ -e '${marker}' ] || exit 99
printf '{"secret":"fixture-raw-json"}\\n'
printf '第三方依赖详细输出\\n' >&2
printf 'pack: 正在校验 password=' >&2
sleep 0.05
printf 'fixture-hidden-value\\r' >&2
printf 'hep-lab: pack 仍在执行，已用时 15 秒' >&2
exit 17
`, { mode: 0o755 })
  const progress = []
  const onProgress = message => {
    progress.push(message)
    if (message.startsWith('正在打包 prepare')) writeFileSync(marker, '')
  }
  const log = join(evidenceDir, 'candidate-build.log')
  await assert.rejects(prepareInstallCandidate(options('build-progress', { onProgress })),
    error => error.state === 'fail' && /构建失败（17）/.test(error.message) && error.log === log)
  assert.ok(progress.some(message => message.includes('pack: 正在校验 password="[REDACTED]"')))
  assert.ok(progress.some(message => message.includes('hep-lab: pack 仍在执行')))
  assert.doesNotMatch(progress.join('\n'), /fixture-raw-json|fixture-hidden-value|第三方依赖详细输出/)
  const recorded = readFileSync(log, 'utf8')
  assert.match(recorded, /\{"secret":"\[REDACTED\]"\}/)
  assert.match(recorded, /第三方依赖详细输出/)
  assert.match(recorded, /pack: 正在校验 password="\[REDACTED\]"/)
  assert.doesNotMatch(recorded, /fixture-raw-json|fixture-hidden-value/)
  assert.equal(statSync(log).mode & 0o777, 0o600)
})

test('各仓 HEAD 未变时，实际脏文件与未跟踪符号链接内容变动仍会拒绝旧候选', async t => {
  const { root, options, pack } = fixture(t)
  const program = join(root, repositoryPaths.platform)
  const tracked = join(program, 'README.md')
  const nested = join(program, 'nested\ninput')
  symlinkSync('README.md', nested)
  const first = await prepareInstallCandidate(options('initial'), pack)
  const times = statSync(tracked)
  writeFileSync(tracked, 'PLATFORM')
  utimesSync(tracked, times.atime, times.mtime)
  await assert.rejects(prepareInstallCandidate(options('changed-file', { release: first.release }), pack),
    { state: 'blocked', message: /代码来源已过期/ })
  writeFileSync(tracked, 'platform')
  rmSync(nested)
  symlinkSync('README-ONE.md', nested)
  await assert.rejects(prepareInstallCandidate(options('changed-link', { release: first.release }), pack),
    { state: 'blocked', message: /代码来源已过期/ })
})

test('出包过程中源码变化不签发来源回执，并保留同次失败日志', async t => {
  const { root, options, pack, builds } = fixture(t)
  const call = options('drift')
  await assert.rejects(prepareInstallCandidate(call, async request => {
    await pack(request)
    write(join(root, repositoryPaths.business_agents, 'README.md'), '发生漂移')
  }), error => error.state === 'blocked' && /工作树发生变化/.test(error.message) && error.log === join(call.evidenceDir, 'candidate-build.log'))
  assert.ok(!existsSync(join(builds[0].output, receiptPath)))
  assert.equal(readFileSync(join(call.evidenceDir, 'candidate-build.log'), 'utf8'), 'fixture pack log\n')
})

test('显式候选缺少来源回执或 ZIP 与同大小校验值不符时阻断', async t => {
  const { options, pack } = fixture(t)
  const initial = await prepareInstallCandidate(options('tamper'), pack)
  const archive = join(initial.release, archivePath)
  writeFileSync(archive, 'ZIP changed')
  await assert.rejects(prepareInstallCandidate(options('zip-changed', { release: initial.release }), pack),
    { state: 'blocked', message: /ZIP 内容摘要不一致/ })
  rmSync(join(initial.release, receiptPath))
  await assert.rejects(prepareInstallCandidate(options('old', { release: initial.release }), pack),
    { state: 'blocked', message: /未记录当前代码来源/ })
})

test('01 直接校验七仓正式候选的提交快照和制品，无须开发候选回执', async t => {
  const { root, options, pack } = fixture(t, true)
  const release = join(root, '.hep/releases/committed')
  await pack({ output: release, environment: defaultEnvironment, log: join(release, 'pack.log') })
  const manifestPath = join(release, 'release.manifest.yaml')
  const snapshotPath = join(release, 'config.snapshot.json')
  const manifest = json(manifestPath)
  const image = { id: 'sha256:' + '1'.repeat(64), fingerprint: 'sha256:' + '2'.repeat(64), arch }
  write(snapshotPath, JSON.stringify({ ...json(snapshotPath), sourceMode: 'committed', image,
    directoryLayoutVersion: 3, pluginSourceRepositories: true,
    runtime: { sha256: '3'.repeat(64) }, config: { sha256: '4'.repeat(64), references: [] },
    assetContract: { range: '^1', schemaId: 'fixture', path: 'fixture.json', sha256: '5'.repeat(64) } }))
  const configSnapshotSha256 = digest(readFileSync(snapshotPath))
  const sourceSha256 = frozenSourceDigest(manifest.repositories, configSnapshotSha256)
  write(manifestPath, JSON.stringify({ ...manifest, id: basename(release), sourceMode: 'committed', configSnapshotSha256,
    sourceSha256, image, resilience: { status: 'verified', commit: manifest.repositories.platform.commit } }))
  const accepted = await prepareInstallCandidate(options('committed', { release }), () => assert.fail('正式候选不可重打包'))
  assert.deepEqual(accepted, { release, environment: defaultEnvironment, sourceSha256, reused: true })
  write(join(root, repositoryPaths.business_agents, 'README.md'), '不属于正式候选')
  await assert.rejects(prepareInstallCandidate(options('committed-dirty', { release })), { state: 'blocked', message: /仓库工作树干净/ })
})
