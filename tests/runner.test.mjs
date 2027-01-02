import { journeyEvidenceFixture } from './journey-evidence-fixture.mjs'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { researchReceipts, runJourneyChain, runTests, summarizeJourneys } from './runner.mts'
import { journeyContract, journeyContractVersion } from './journey-deep.mts'
import { journeyContract as core, journeyContractVersion as current } from './journey-contract.mts'
import { initialAdministratorCheck, initialAdministrators } from './journey-account.mts'
import { openJourneyProgress } from './journey-progress.mts'
import { harnessReloadCheckpoint, installationCheckpoints, instanceLifecycleCheckpoint, platformArchiveCheck, readInstanceHandoff, validateCheckpointReceipts, verifiedPlatformArchive } from './journey-checks.mts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'

function workspace(t, source) {
  const root = temporaryDirectory(t, 'hep-runner-')
  mkdirSync(join(root, 'tests'))
  mkdirSync(join(root, 'tools'))
  writeFileSync(join(root, 'tests/assistant.mts'), source)
  return root
}

function installationChecks(archiveSha256) {
  return [
    { name: 'ZIP摘要同时匹配发布清单和随包sha256', ok: true, detail: { sha256: archiveSha256 } },
    ...[
      platformArchiveCheck, '正式外部安装器完整离线准备且未配置自启动',
      'Docker镜像事件连续采集完整结束', '完整连续采集期间未观察到包内镜像pull', '首次启动状态属于本次安装且就绪',
      '首次启动私有安装密码认证', '首次启动真实清单RPC绑定私有数据根', '首次启动安装后正式verify取得真实在线身份',
      '首次启动真实进程使用本次HOME和随包解释器', '首次启动进程路径不依赖旧开发目录',
      '首次启动保留专用原生会话与管理工作区', '首次启动原生标题事件及已有事件保持',
    ].map(name => ({ name, ok: true })),
  ]
}

test('当前平台归档检查只接受本代际的旅程回执', () => {
  assert.equal(verifiedPlatformArchive({ name: platformArchiveCheck, ok: true }), true)
  assert.equal(verifiedPlatformArchive({ name: platformArchiveCheck, ok: false }), false)
  assert.equal(verifiedPlatformArchive({ name: 'ZIP内是完整本架构五仓平台与离线镜像', ok: true }), false)
})

test('步骤日志完整保存开头与结尾，不因输出超过200KB截断', async t => {
  const root = workspace(t, 'process.stdout.write("first\\n" + "x".repeat(250000) + "\\nlast\\n")')
  const result = await runTests({ root, suite: 'assistant', report: 'report.json' })
  assert.equal(result.state, 'pass')
  const log = readFileSync(join(root, result.results[0].steps[0].log), 'utf8')
  assert.ok(log.includes('\nfirst\n'))
  assert.ok(log.endsWith('\nlast\n'))
  assert.ok(log.length > 250000)
})

test('管理 HOME 单元套件发现并执行登记的 TypeScript 测试', t => {
  const root = workspace(t, '')
  const manager = join(root, 'platform-manager-dsh-home')
  mkdirSync(join(manager, '.hep'), { recursive: true })
  writeFileSync(join(manager, '.hep/checks.json'), JSON.stringify({ test_suites: { unit: ['*.test.mts'] } }))
  writeFileSync(join(manager, 'native.test.mts'), `import test from 'node:test'
test('原生 TypeScript 测试', () => {
  const receipt: string = 'registered-mts-executed'
  console.log(receipt)
})
`)

  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const cli = fileURLToPath(new URL('../tools/hep-lab-space.mts', import.meta.url))
  const completed = spawnSync(process.execPath, [cli, 'test', 'unit', '--root', root, '--report', 'report.json'],
    { env, encoding: 'utf8', timeout: 15_000 })
  assert.ifError(completed.error)
  const result = JSON.parse(completed.stdout)
  const step = result.results[0].steps.find(item => item.name === 'manager-skill-tests')
  assert.equal(step?.state, 'pass')
  assert.match(step.command, /native\.test\.mts/)
  assert.match(readFileSync(join(root, step.log), 'utf8'), /registered-mts-executed/)
})

test('实例套件执行已应用 Profile 启动回归，必验文件缺失时阻断', t => {
  const root = workspace(t, '')
  const program = join(root, 'harness-engineering-platform')
  const files = ['tests/platform/lifecycle.test.mjs', 'packages/tooling/hep-deploy/platform-support/test/applied-platform.test.mjs',
    'packages/client/hep-platform-client/tests/instances-client.test.mjs']
  writeFileSync(join(root, 'tests/instance-ports.mts'), 'console.log("fixture-instance-ports")')
  for (const file of files) {
    const path = join(program, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `console.log(${JSON.stringify('fixture-executed=' + file)})`)
  }
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const cli = fileURLToPath(new URL('../tools/hep-lab-space.mts', import.meta.url))
  const run = report => {
    const completed = spawnSync(process.execPath, [cli, 'test', 'instance', '--root', root, '--report', report],
      { env, encoding: 'utf8', timeout: 15_000 })
    assert.ifError(completed.error)
    return JSON.parse(completed.stdout).results[0].steps.find(item => item.name === 'instance-tests')
  }
  const step = run('instance.json')
  assert.equal(step?.state, 'pass')
  const log = readFileSync(join(root, step.log), 'utf8')
  for (const file of files) assert.ok(log.includes(`fixture-executed=${file}`), file)

  unlinkSync(join(program, files[1]))
  const blocked = run('incomplete.json')
  assert.equal(blocked?.state, 'blocked')
  assert.match(blocked.reason, /applied-platform\.test\.mjs/)
})

test('部署套件经稳定启动器读取计划，并从部署工具包运行回归', t => {
  const root = workspace(t, '')
  const program = join(root, 'harness-engineering-platform')
  const tests = join(program, 'packages/tooling/hep-deploy/test')
  mkdirSync(tests, { recursive: true })
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  writeFileSync(join(root, 'tests/deploy.mts'), 'console.log("fixture-install")')
  writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'),
    '#!/bin/sh\n[ "$1" = release-plan ] || exit 1\nprintf "%s\\n" fixture-release-plan\n', { mode: 0o700 })
  for (const name of ['deploy', 'install', 'verify']) {
    writeFileSync(join(tests, `${name}.test.mjs`), `import test from 'node:test'
test('tooling-${name}', () => {
  if (process.cwd() !== ${JSON.stringify(program)}) throw new Error('部署回归的工作目录不正确')
  console.log('tooling-${name}-executed')
})
`)
  }

  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const cli = fileURLToPath(new URL('../tools/hep-lab-space.mts', import.meta.url))
  const completed = spawnSync(process.execPath, [cli, 'test', 'deploy', '--root', root, '--report', 'report.json'],
    { env, encoding: 'utf8', timeout: 15_000 })
  assert.ifError(completed.error)
  assert.equal(completed.status, 0, completed.stderr)
  const { steps } = JSON.parse(completed.stdout).results[0]
  const plan = steps.find(step => step.name === 'release-plan')
  assert.equal(plan?.state, 'pass')
  assert.match(plan.command, /packages\/tooling\/hep-deploy\/platform-support\/dsh-deploy/)
  const step = steps.find(step => step.name === 'deploy-tests')
  assert.equal(step?.state, 'pass')
  const log = readFileSync(join(root, step.log), 'utf8')
  for (const name of ['deploy', 'install', 'verify']) {
    assert.ok(log.includes(`packages/tooling/hep-deploy/test/${name}.test.mjs`))
    assert.ok(log.includes(`tooling-${name}-executed`))
  }
})

test('测试命令实时进度走 stderr，验证步骤只解析 stdout 的 JSON', t => {
  const root = workspace(t, '')
  const diagnostic = 'fixture output retained only in the step log'
  writeFileSync(join(root, 'tools/hep-lab-space.mts'), `console.error(${JSON.stringify(diagnostic)}); console.log(JSON.stringify({valid:true}))`)
  const cli = fileURLToPath(new URL('../tools/hep-lab-space.mts', import.meta.url))
  const report = 'report\r\n\u001b[31m-name.json'
  const completed = spawnSync(process.execPath, [cli, 'test', 'smoke', '--root', root, '--report', report], { encoding: 'utf8', timeout: 15_000 })
  assert.ifError(completed.error)
  assert.equal(completed.status, 2)
  const output = JSON.parse(completed.stdout)
  const verification = output.results[0].steps.find(step => step.name === 'workspace-verify')
  assert.equal(verification.state, 'pass')
  assert.equal(output.report.json, report)
  assert.match(completed.stderr, /^hep-lab test 开始 smoke/m)
  assert.match(completed.stderr, /workspace-verify 开始[\s\S]*workspace-verify 通过[\s\S]*smoke 受阻，结果 report  -name\.json/)
  assert.doesNotMatch(completed.stderr, /\u001b|\r/)
  assert.doesNotMatch(completed.stderr, new RegExp(diagnostic))
  assert.match(readFileSync(join(root, verification.log), 'utf8'), new RegExp(diagnostic))
})

test('验证步骤 stdout 超限时保留原始日志并拒绝 JSON 结果', async t => {
  const root = workspace(t, '')
  const bytes = 4 * 1024 * 1024 + 1
  writeFileSync(join(root, 'tools/hep-lab-space.mts'), `process.stdout.write(' '.repeat(${bytes})); console.log('{"valid":true}')`)
  const result = await runTests({ root, suite: 'smoke', report: 'report.json' })
  const verification = result.results[0].steps.find(step => step.name === 'workspace-verify')
  assert.equal(verification.state, 'fail')
  assert.match(verification.reason, /stdout 超过 4 MiB/)
  assert.ok(statSync(join(root, verification.log)).size > bytes)
})

test('冒烟按登记的测试文件独立计时并保留后续结果', t => {
  const root = workspace(t, '')
  mkdirSync(join(root, 'tests/features'))
  writeFileSync(join(root, 'tools/hep-lab-space.mts'), 'console.log(JSON.stringify({valid:true}))')
  writeFileSync(join(root, 'tests/features/case.test.mjs'), 'throw new Error("failed-smoke-file")')
  writeFileSync(join(root, 'tests/features_case.test.mjs'), 'console.log("passed-smoke-file")')
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const cli = fileURLToPath(new URL('../tools/hep-lab-space.mts', import.meta.url))
  const completed = spawnSync(process.execPath, [cli, 'test', 'smoke', '--root', root, '--report', 'report.json'],
    { env, encoding: 'utf8', timeout: 15_000 })
  assert.ifError(completed.error)
  assert.equal(completed.status, 1, completed.stderr)
  const steps = JSON.parse(completed.stdout).results[0].steps.filter(step => step.name.startsWith('control-tests/'))
  assert.deepEqual(steps.map(step => [step.name, step.state, step.timeoutMs]), [
    ['control-tests/tests/features/case.test.mjs', 'fail', 900_000],
    ['control-tests/tests/features_case.test.mjs', 'pass', 900_000],
  ])
  assert.notEqual(steps[0].log, steps[1].log)
  assert.match(readFileSync(join(root, steps[0].log), 'utf8'), /failed-smoke-file/)
  assert.match(readFileSync(join(root, steps[1].log), 'utf8'), /passed-smoke-file/)
})

test('无 JSON 后缀时独立生成 JSON、HTML 和 Markdown 摘要', async t => {
  const root = workspace(t, 'console.log("done")')
  const result = await runTests({ root, suite: 'assistant', report: 'plain-report' })
  assert.equal(result.report.json, 'plain-report.json')
  assert.equal(result.report.html, 'plain-report.html')
  assert.equal(result.report.summary, 'plain-report.summary.md')
  assert.equal(JSON.parse(readFileSync(join(root, result.report.json), 'utf8')).state, 'pass')
  assert.ok(readFileSync(join(root, result.report.html), 'utf8').startsWith('<!doctype html>'))
  const generated = readFileSync(join(root, result.report.summary), 'utf8')
  assert.match(generated, /SHA-256 为 `[0-9a-f]{64}`/)
  assert.match(generated, /\| assistant \| pass \| 2 \| 0 \| 0 \| 0 \|/)
  assert.ok(Buffer.byteLength(generated) <= 20_000)
})

test('助手套件将用户指定的业务来源传给实际驱动', async t => {
  const root = workspace(t, 'console.log(JSON.stringify(process.argv.slice(2)))')
  const result = await runTests({ root, suite: 'assistant', agent: 'security-operations-expert', report: 'report.json' })
  assert.equal(result.state, 'pass')
  const log = readFileSync(join(root, result.results[0].steps[0].log), 'utf8')
  assert.ok(log.endsWith('["--agent","security-operations-expert"]\n'))
})

test('评测研究入口缺少隔离目标时受阻，子驱动证据不足如实传递', async t => {
  const root = workspace(t, '')
  const absent = await runTests({ root, suite: 'research-journeys', report: 'missing-target.json' })
  assert.equal(absent.state, 'blocked')
  writeFileSync(join(root, 'target.json'), '{}')
  writeFileSync(join(root, 'tests/research-journeys.mts'), 'console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 3')
  const observed = await runTests({ root, suite: 'research-journeys', journeyTarget: 'target.json', report: 'observed.json' })
  assert.equal(observed.state, 'inconclusive')
  assert.match(observed.results[0].steps[0].command, /--target.*target\.json/)
})

test('十二条旅程的报告和摘要按编号排序，缺少隔离平台时不启动在线驱动', async t => {
  const root = workspace(t, 'process.exit(99)')
  const result = await runTests({ root, suite: 'journeys', report: 'journeys.json' })
  assert.ok(result.results.every(item => item.state === 'blocked' && item.steps.every(step => !step.command)))
  const expected = journeyContract.map(({ id, title }) => [id, title])
  assert.deepEqual(expected.map(([id]) => id), Array.from({ length: 12 }, (_, index) => String(index + 1).padStart(2, '0')))
  assert.equal(result.schemaVersion, 3)
  assert.equal(result.journeyContractVersion, journeyContractVersion)
  assert.deepEqual(result.evidenceSha256, {})
  for (const [index, stage] of result.journeys.entries()) {
    assert.equal(stage.required, true)
    assert.deepEqual(stage.checkpoints.map(check => check.id), journeyContract[index].checkpoints.map(check => check.id))
  }
  assert.deepEqual(result.journeys.map(({ id, title }) => [id, title]), expected)
  assert.deepEqual(JSON.parse(readFileSync(join(root, result.report.json), 'utf8')).journeys, result.journeys)
  const summary = readFileSync(join(root, result.report.summary), 'utf8')
  assert.deepEqual([...summary.matchAll(/^\| (\d\d) ([^|]+?) \|/gm)].map(match => match.slice(1, 3)), expected)
  assert.ok(summary.includes('| 旅程 | 端到端验收 | 支撑结果 | 支撑套件 | 待补证据 |'))
  for (const suite of ['agents', 'assistant', 'compositions', 'export', 'gui', 'image', 'evaluation-feedback', 'research-journeys']) {
    const entry = result.results.find(item => item.suite === suite)
    assert.equal(entry.state, 'blocked')
    assert.deepEqual(entry.steps.map(step => step.name), [`${suite}-target`])
    assert.match(entry.steps[0].reason, /--journey-target/)
    assert.equal(entry.steps[0].command, undefined)
  }
  const phase = id => result.journeys.find(item => item.id === id)
  assert.ok(!phase('05').suites.includes('evaluation-feedback'))
  assert.ok(phase('06').suites.includes('evaluation-feedback'))
  assert.equal(phase('05').state, 'blocked')
  assert.equal(phase('12').state, 'blocked')
  assert.ok(phase('12').checkpoints.every(check => /尚未接入/.test(check.reason)))
  assert.notEqual(result.state, 'pass')
})

test('深度诊断 01 复用指定候选，单独运行私有安装和恢复驱动', async t => {
  const root = workspace(t, 'process.exit(99)')
  const release = 'fixture-release'
  const folder = join(root, release, 'platform-bundle')
  mkdirSync(folder, { recursive: true })
  const archiveSha256 = createHash('sha256').update('fixture').digest('hex')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  writeFileSync(join(root, release, 'release.manifest.yaml'), JSON.stringify({ id: release, status: 'completed', artifacts: [{ path: 'platform-bundle/platform.zip', sha256: archiveSha256 }] }))
  writeFileSync(join(root, release, 'config.snapshot.json'), JSON.stringify({ arch, environment: 'private-fixture' }))
  writeFileSync(join(folder, 'platform.zip'), 'fixture')
  writeFileSync(join(folder, 'platform.zip.sha256'), `${archiveSha256}  platform.zip\n`)
  writeFileSync(join(folder, 'install.sh'), 'exit 99\n')
  const checks = installationChecks(archiveSha256)
  const journey01 = ['process-recovery', 'database-recovery', 'installation-handoff'].map(id => ({ id, state: 'pass', evidence: ['result.json'] }))
  const receipt = { state: 'pass', arch, release: { id: release }, checks, journey01,
    journey01Details: { 'installation-handoff': { releaseId: release, archiveSha256, workspaceId: 'private-fixture-workspace' } } }
  const writeDriver = (body, code = 0) => writeFileSync(join(root, 'tests/deploy.mts'), `
    import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const output = args[args.indexOf('--output') + 1];
    mkdirSync(output, { recursive: true });
    console.error('阶段：offline-install；日志 private-fixture-output');
    console.error('阶段：install-extract');
    console.error('阶段：private-fixture-output；日志 never-display-child-text');
    if (${code} === 0) {
      for (let attempt = 0; attempt < 300 && !existsSync('phase-observed'); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
      if (!existsSync('phase-observed')) process.exit(51);
    }
    writeFileSync(join(output, 'result.json'), ${JSON.stringify(JSON.stringify(body))});
    console.log(JSON.stringify(args));
    process.exitCode = ${code};
  `)
  writeDriver(receipt)

  const sourceSha256 = 'a'.repeat(64)
  const createCandidate = async ({ root: actualRoot, release: explicitRelease, evidenceDir, onProgress }) => {
    assert.equal(actualRoot, root)
    onProgress?.('夹具复验候选')
    if (!explicitRelease) writeFileSync(join(evidenceDir, 'candidate-build.log'), '候选包构建日志')
    return { release: explicitRelease ?? release, environment: 'private-fixture', sourceSha256, reused: Boolean(explicitRelease) }
  }
  const options = { root, suite: 'journeys', journey: '01' }
  const progress = []
  const result = await runTests({ ...options, release, report: 'journey.json', onProgress(message) {
    progress.push(message)
    if (message.endsWith('解压安装介质')) writeFileSync(join(root, 'phase-observed'), '')
  } }, createCandidate)
  assert.equal(result.schemaVersion, 3)
  assert.equal(result.journeyScope, '01')
  assert.equal(result.state, 'pass')
  assert.match(progress.join('\n'), /开始 journeys 旅程 01[\s\S]*夹具复验候选[\s\S]*候选包已复用并验证[\s\S]*offline-zip-install-e2e 开始[\s\S]*执行离线安装[\s\S]*解压安装介质[\s\S]*offline-zip-install-e2e 通过[\s\S]*journeys 旅程 01 通过/)
  assert.doesNotMatch(progress.join('\n'), /private-fixture-output|never-display-child-text/)
  assert.equal(result.online, undefined)
  assert.equal(result.options.environment, 'private-fixture')
  assert.equal(result.options.release, release)
  assert.equal(result.installCandidate.sourceSha256, sourceSha256)
  assert.equal(result.installCandidate.reused, true)
  assert.equal(result.installCandidate.log, undefined)
  assert.deepEqual(result.results.map(row => row.suite), ['deploy'])
  assert.deepEqual(result.journeys.map(row => row.id), ['01'])
  assert.deepEqual(result.journeys[0].suites, ['deploy'])
  assert.equal(result.journeys[0].checkpoints.length, 5)
  assert.ok(result.journeys[0].checkpoints.every(item => item.state === 'pass'))
  assert.match(result.evidenceSha256['offline-install/result.json'], /^[a-f0-9]{64}$/)
  const steps = result.results[0].steps
  assert.deepEqual(steps.map(step => step.name), ['offline-zip-install-e2e'])
  const args = JSON.parse(readFileSync(join(root, steps[0].log), 'utf8').trim().split('\n').at(-1))
  assert.deepEqual(args, ['--output', join(root, result.report.evidence, 'offline-install'), '--release', release,
    '--match-environment', 'private-fixture', '--journey-install'])

  const scratchRoot = join(root, 'install-scratch')
  mkdirSync(scratchRoot)
  const withScratch = await runTests({ ...options, release, scratchRoot: 'install-scratch', report: 'journey-scratch.json' }, createCandidate)
  assert.equal(withScratch.state, 'pass')
  assert.equal(withScratch.options.scratchRoot, scratchRoot)
  const scratchArgs = JSON.parse(readFileSync(join(root, withScratch.results[0].steps[0].log), 'utf8').trim().split('\n').at(-1))
  assert.deepEqual(scratchArgs, ['--output', join(root, withScratch.evidence, 'offline-install'), '--release', release,
    '--scratch-root', scratchRoot, '--match-environment', 'private-fixture', '--journey-install'])

  const chain = await runTests({ root, suite: 'journeys', chain: true, release, scratchRoot, report: 'chain.json' }, createCandidate)
  assert.equal(chain.state, 'blocked')
  assert.equal(chain.journeyContractVersion, current)
  assert.equal(chain.journeyChain.length, 0)
  assert.ok(chain.journeys.every(phase => phase.state === 'blocked' && phase.checkpoints.length === 1))
  assert.match(chain.journeys[0].reason, /独立离线包/)

  const wrongEnvironment = await runTests({ ...options, release, environment: 'other', report: 'wrong-env.json' }, createCandidate)
  assert.equal(wrongEnvironment.state, 'blocked')
  assert.match(wrongEnvironment.results[0].steps[0].reason, /验收环境.*不符/)
  assert.equal(wrongEnvironment.results[0].steps[0].command, undefined)

  const failure = { message: 'workspace 当前提交与选定发布记录不一致' }
  const blockedReceipt = { state: 'blocked', arch, release: { id: release }, failure }
  writeDriver(blockedReceipt, 2)
  const blocked = await runTests({ ...options, release, report: 'driver-blocked.json' }, createCandidate)
  assert.equal(blocked.state, 'blocked')
  assert.equal(blocked.results[0].steps[0].exitCode, 2)
  assert.equal(blocked.results[0].steps[0].reason, failure.message)
  assert.equal(blocked.journeys[0].reason, failure.message)
  assert.equal(blocked.installCandidate.reused, true)
  assert.equal(blocked.installCandidate.log, undefined)
  assert.ok(blocked.journeys[0].checkpoints.every(item => item.state === 'blocked' && item.reason === failure.message))
  assert.ok(readFileSync(join(root, blocked.report.summary), 'utf8').includes(failure.message))

  writeDriver({ ...blockedReceipt, release: { id: 'different-release' } }, 2)
  const invalid = await runTests({ ...options, release, report: 'invalid-driver-receipt.json' }, createCandidate)
  assert.equal(invalid.state, 'fail')
  assert.equal(invalid.results[0].steps[0].reason, '退出码 2')
  assert.match(invalid.journeys[0].reason, /安装回执的批次或架构与验收目标不符/)
  assert.ok(invalid.journeys[0].checkpoints.every(item => item.reason === invalid.journeys[0].reason))
})

test('01 禁止自动构建，拒绝陈旧候选和缺少安装文件的候选', async t => {
  const root = workspace(t, 'process.exit(99)')
  const options = { root, suite: 'journeys', journey: '01' }
  const unbuilt = await runTests({ ...options, report: 'missing.json' }, () => assert.fail('禁止自动构建'))
  assert.equal(unbuilt.state, 'blocked')
  assert.match(unbuilt.journeys[0].reason, /--release/)
  assert.equal(unbuilt.results[0].steps[0].command, undefined)
  const stale = await runTests({ ...options, release: 'old-batch', report: 'old-batch.json' }, async ({ release }) => {
    assert.equal(release, 'old-batch')
    throw Object.assign(new Error('候选包不匹配当前源码摘要'), { state: 'blocked' })
  })
  assert.equal(stale.state, 'blocked')
  assert.equal(stale.results[0].steps[0].command, undefined)
  assert.equal(stale.journeys[0].reason, '候选包不匹配当前源码摘要')
  const release = 'missing-files'
  mkdirSync(join(root, release))
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  writeFileSync(join(root, release, 'release.manifest.yaml'), JSON.stringify({ id: release, status: 'completed',
    artifacts: [{ path: 'platform-bundle/platform.zip', sha256: 'd'.repeat(64) }] }))
  writeFileSync(join(root, release, 'config.snapshot.json'), JSON.stringify({ arch, environment: 'lab' }))
  const incomplete = await runTests({ ...options, release, report: 'missing-files.json' }, async () =>
    ({ release, environment: 'lab', sourceSha256: 'a'.repeat(64), reused: true }))
  assert.equal(incomplete.state, 'blocked')
  assert.match(incomplete.results[0].steps[0].reason, /候选批次缺少安装所需文件.*platform\.zip\.sha256.*install\.sh/)
  assert.equal(incomplete.results[0].steps[0].command, undefined)
  await assert.rejects(runTests({ ...options, journey: '13' }), /test journeys --journey 01 至 12/)
  await assert.rejects(runTests({ ...options, suite: 'deploy' }), /test journeys --journey 01/)
  await assert.rejects(runTests({ ...options, journeyTarget: 'other.json' }), /由驱动创建私有安装/)
})

test('同批验收缺候选时保存十二阶段卡点且不运行任何驱动', async t => {
  const root = workspace(t, '')
  const result = await runTests({ root, suite: 'journeys', chain: true, report: 'chain.json' }, () => assert.fail('未指定候选不能执行安装'))
  assert.equal(result.state, 'blocked')
  assert.deepEqual(result.journeyChain, [])
  assert.equal(result.journeys.length, 12)
  assert.deepEqual(result.journeys.map(({ id, title }) => [id, title]), core.map(({ id, title }) => [id, title]))
  assert.ok(result.journeys.every(row => row.state === 'blocked' && /--release/.test(row.reason)))
  await assert.rejects(runTests({ root, suite: 'journeys', chain: true, journeyTarget: 'other.json' }), /--chain/)
})

test('同候选续跑复用已验 01，从失败的 02 继续，重头跑保留前次回执', async t => {
  const root = workspace(t, '')
  const logs = join(root, 'chain.logs')
  const batch = { id: 'resume-fixture', archiveSha256: 'd'.repeat(64), manifestSha256: 'a'.repeat(64), environment: 'lab', arch: 'amd64' }
  const workspaceId = 'workspace-private'
  const calls = []
  const first = openJourneyProgress(root, logs, false)
  const evidence = join(logs, first.runId)
  const execute = passConfiguration => async (id, file, handoff) => {
    calls.push(id)
    const spec = core[Number(id) - 1]
    const runId = randomUUID()
    const child = file.replace(/\.json$/, '.logs/') + runId
    const state = id === '01' || id === '02' && passConfiguration ? 'pass' : 'fail'
    const proof = id === '01' ? 'offline-install/result.json' : 'example.json'
    const value = id === '01' ? { state, arch: batch.arch, release: { id: batch.id }, checks: [...installationChecks(batch.archiveSha256),
      { name: initialAdministratorCheck, ok: true, detail: { workspaceId, accounts: initialAdministrators } }],
      journey01: ['installation-handoff'].map(id => ({ id, state, evidence: ['result.json'] })),
      journey01Details: { database: { workspaceId }, 'installation-handoff': { releaseId: batch.id, archiveSha256: batch.archiveSha256, workspaceId } } } : { state }
    const proofBytes = JSON.stringify(value)
    mkdirSync(join(child, id === '01' ? 'offline-install' : ''), { recursive: true })
    writeFileSync(join(child, proof), proofBytes)
    const source = handoff && readFileSync(handoff)
    const reference = source && { report: handoff, runId: JSON.parse(source.toString()).runId, workspaceId,
      releaseId: batch.id, archiveSha256: batch.archiveSha256, sha256: createHash('sha256').update(source).digest('hex') }
    const report = { runId, state, suite: 'journeys', journeyScope: id, schemaVersion: 3, journeyContractVersion: current,
      evidence: child, batch: { release: batch }, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), results: [],
      ...(id === '02' ? { configurationHandoff: reference } : {}),
      journeys: [{ id, title: spec.title, state, checkpoints: spec.checkpoints.map(item => ({ id: item.id, state, evidence: [proof] })) }],
      evidenceSha256: { [proof]: createHash('sha256').update(proofBytes).digest('hex') } }
    writeFileSync(file, JSON.stringify(report))
    writeFileSync(join(child, 'report.json'), JSON.stringify(report))
    return report
  }
  first.bind(batch)
  assert.throws(() => openJourneyProgress(root, logs, false), /正在写入/)
  try { assert.equal((await runJourneyChain(root, evidence, first.startedAt, batch, undefined, execute(false))).state, 'fail') }
  finally { first.release() }
  assert.deepEqual(calls, ['01', '02'])
  const prior = readFileSync(join(evidence, 'stages/01.json'), 'utf8')
  const resumed = openJourneyProgress(root, logs, false)
  assert.equal(resumed.runId, first.runId)
  try {
    assert.throws(() => resumed.bind({ ...batch, manifestSha256: 'b'.repeat(64) }), /续跑候选包或环境已变化/)
    resumed.bind(batch)
    const result = await runJourneyChain(root, evidence, resumed.startedAt, batch, undefined, execute(true), undefined, resumed.resume)
    assert.deepEqual(result.journeys.slice(0, 3).map(row => row.state), ['pass', 'pass', 'fail'])
    assert.deepEqual(calls, ['01', '02', '02', '03'])
  } finally { resumed.release() }
  const restarted = openJourneyProgress(root, logs, true)
  try {
    assert.notEqual(restarted.runId, first.runId)
    assert.equal(restarted.resume, false)
    restarted.bind(batch)
    assert.equal(readFileSync(join(evidence, 'stages/01.json'), 'utf8'), prior)
  } finally { restarted.release() }
})

test('整批报告与证据使用同一个续跑身份', async t => {
  const root = workspace(t, '')
  const progress = openJourneyProgress(root, join(root, 'chain.logs'), false)
  progress.bind({ id: 'missing-fixture', archiveSha256: 'b'.repeat(64), manifestSha256: 'c'.repeat(64), environment: 'lab' })
  progress.release()
  const result = await runTests({ root, suite: 'journeys', chain: true, report: 'chain.json', release: 'missing-release' })
  assert.equal(result.state, 'blocked')
  assert.equal(result.runId, progress.runId)
  assert.equal(result.startedAt, progress.startedAt)
  assert.equal(result.evidence, `chain.logs/${progress.runId}`)
})

test('核心旅程可装载当前阶段驱动及评测用例操作', async () => {
  await import('./journey-core.mts')
})

test('单独验收 02 复用 01 同批工作区，只运行配置驱动并严格核对回执', async t => {
  const root = workspace(t, 'process.exit(99)')
  const runId = 'b0e6c24d-86b1-4304-8185-96f92b2dd8b0', releaseId = 'fixture-release'
  const archiveSha256 = 'd'.repeat(64), workspaceId = 'workspace-private', arch = 'amd64'
  const handoff = { runId, releaseId, archiveSha256, workspaceId }
  const handoffReport = 'handoff.json', evidence = `handoff.logs/${runId}`
  const source = 'offline-install/result.json', sourcePath = join(root, evidence, source)
  const pass = (id, evidence = []) => ({ id, state: 'pass', evidence })
  const original = JSON.stringify({ state: 'pass', arch, release: { id: releaseId }, checks: installationChecks(archiveSha256),
    journey01: ['process-recovery', 'database-recovery', 'installation-handoff'].map(id => pass(id, ['result.json'])),
    journey01Details: { 'installation-handoff': { workspaceId, releaseId, archiveSha256 } },
  })
  mkdirSync(join(root, evidence, 'offline-install'), { recursive: true })
  writeFileSync(sourcePath, original)
  const prior = JSON.stringify({ schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: '01', state: 'pass',
    runId, evidence, batch: { release: { id: releaseId, archiveSha256, arch, environment: 'private-fixture' } },
    journeys: [{ id: '01', state: 'pass', checkpoints: journeyContract[0].checkpoints.map(check => pass(check.id, [source])) }],
    evidenceSha256: { [source]: createHash('sha256').update(original).digest('hex') },
  })
  writeFileSync(join(root, handoffReport), prior)
  writeFileSync(join(root, evidence, 'report.json'), prior)
  const options = { root, suite: 'journeys', journey: '02', handoff: handoffReport }
  const missing = await runTests({ ...options, report: 'missing-driver.json' })
  assert.equal(missing.state, 'blocked')
  assert.match(missing.journeys[0].reason, /配置验收驱动/)

  const checkpoints = journeyContract[1].checkpoints.map(check => pass(check.id, ['proof.json']))
  const receipt = { state: 'pass', journey: '02', handoff, checkpoints }
  const writeDriver = (body, code = 0) => writeFileSync(join(root, 'tests/configuration.mts'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const output = args[args.indexOf('--output') + 1];
    mkdirSync(output, { recursive: true });
    console.error('阶段：models-and-mcp；日志 private-fixture-output');
    writeFileSync(join(output, 'proof.json'), '{}');
    writeFileSync(join(output, 'result.json'), ${JSON.stringify(JSON.stringify(body))});
    console.log(JSON.stringify(args));
    process.exitCode = ${code};
  `)
  writeDriver(receipt)
  const progress = []
  const result = await runTests({ ...options, report: 'configuration.json', onProgress: value => progress.push(value) }, () => assert.fail('02 不应出包'))
  assert.equal(result.schemaVersion, 3)
  assert.equal(result.state, 'pass')
  assert.equal(result.journeyScope, '02')
  assert.equal(result.configurationHandoff.runId, runId)
  assert.equal(result.options.environment, 'private-fixture')
  assert.equal(result.options.offlineInstall, false)
  assert.deepEqual(result.results.map(row => row.suite), ['configuration'])
  assert.deepEqual(result.journeys.map(row => row.id), ['02'])
  assert.ok(result.journeys[0].checkpoints.every(item => item.state === 'pass'))
  assert.match(result.evidenceSha256['configuration/proof.json'], /^[0-9a-f]{64}$/)
  const step = result.results[0].steps[0]
  const args = JSON.parse(readFileSync(join(root, step.log), 'utf8').trim().split('\n').at(-1))
  assert.deepEqual(args, ['--handoff', join(root, handoffReport), '--output', join(root, result.evidence, 'configuration')])
  assert.match(progress.join('\n'), /正在核对旅程 01 私有安装交接[\s\S]*configuration-e2e 开始[\s\S]*配置模型、MCP 服务与分组[\s\S]*journeys 旅程 02 通过/)
  assert.doesNotMatch(progress.join('\n'), /private-fixture-output/)

  const cli = fileURLToPath(new URL('../tools/hep-lab-space.mts', import.meta.url))
  const completed = spawnSync(process.execPath, [cli, 'test', 'journeys', '--root', root, '--journey', '02', '--handoff', handoffReport,
    '--report', 'configuration-cli.json'], { encoding: 'utf8', timeout: 15_000 })
  assert.ifError(completed.error)
  assert.equal(completed.status, 0)
  assert.equal(JSON.parse(completed.stdout).journeyScope, '02')
  assert.match(completed.stderr, /配置模型、MCP 服务与分组/)

  const failure = { message: '当前验收模型配置尚未就绪' }
  writeDriver({ ...receipt, state: 'blocked', checkpoints: [checkpoints[0]], failure }, 2)
  const blocked = await runTests({ ...options, report: 'blocked-configuration.json' })
  assert.equal(blocked.state, 'blocked')
  assert.equal(blocked.journeys[0].reason, failure.message)
  assert.equal(blocked.journeys[0].checkpoints[0].state, 'pass')
  assert.ok(blocked.journeys[0].checkpoints.slice(1).every(check => check.reason === failure.message))

  writeDriver({ ...receipt, handoff: { ...handoff, workspaceId: 'other-workspace' } })
  const wrongWorkspace = await runTests({ ...options, report: 'wrong-workspace.json' })
  assert.equal(wrongWorkspace.state, 'fail')
  assert.match(wrongWorkspace.journeys[0].reason, /同批工作区交接不符/)

  writeDriver({ ...receipt, checkpoints: checkpoints.slice(1) })
  const missingCheckpoint = await runTests({ ...options, report: 'missing-checkpoint.json' })
  assert.equal(missingCheckpoint.state, 'fail')
  assert.match(missingCheckpoint.journeys[0].reason, /缺少全部必验检查/)

  writeFileSync(sourcePath, original + '\n')
  const tampered = await runTests({ ...options, report: 'tampered.json' })
  assert.equal(tampered.state, 'blocked')
  assert.match(tampered.journeys[0].reason, /SHA-256 摘要不一致/)
  assert.equal(tampered.results[0].steps[0].command, undefined)
})

test('单独验收 03 至 05 接续同批配置、实例和候选，拒绝替换前序证据', async t => {
  const root = workspace(t, 'process.exit(99)')
  const installedRun = 'b0e6c24d-86b1-4304-8185-96f92b2dd8b0'
  const configuredRun = 'b0e6c24d-86b1-4304-8185-96f92b2dd8b1'
  const releaseId = 'fixture-release', archiveSha256 = 'd'.repeat(64), workspaceId = 'workspace-private', environment = 'fixture'
  const installation = { runId: installedRun, releaseId, archiveSha256, workspaceId }
  const configuration = { ...installation, runId: configuredRun }
  const installEvidence = `installation.logs/${installedRun}`, configEvidence = `configuration.logs/${configuredRun}`
  const source = 'offline-install/result.json', handoffFile = 'configuration/configuration-handoff.json'
  const pass = (id, evidence) => ({ id, state: 'pass', evidence })
  const hash = content => createHash('sha256').update(content).digest('hex')
  const write = (name, value) => {
    const bytes = JSON.stringify(value)
    writeFileSync(join(root, name), bytes)
    return hash(bytes)
  }
  const saveReport = (name, evidence, report) => {
    write(`${evidence}/report.json`, report)
    return write(name, report)
  }
  mkdirSync(join(root, installEvidence, 'offline-install'), { recursive: true })
  mkdirSync(join(root, configEvidence, 'configuration'), { recursive: true })
  const program = join(root, 'instance-private/program'), data = join(root, 'instance-private/data'), manager = join(root, 'instance-private/home')
  const base = 'http://127.0.0.1:18021/hep/', businessOrigin = 'http://127.0.0.1:18022', postgresProject = 'fixture-db'
  const image = { id: 'sha256:' + 'a'.repeat(64), fingerprint: 'sha256:' + 'b'.repeat(64) }
  const selection = { provider: 'fixture', model: 'fixture' }
  const group = { groupId: 'fixture-group', revision: 'c'.repeat(64) }, permission = { revision: 'e'.repeat(64) }
  const installed = { ...installation, program, data, base, businessOrigin, postgresProject }
  const digest = write(`${installEvidence}/${source}`, {
    state: 'pass', arch: 'amd64', release: { id: releaseId }, checks: installationChecks(archiveSha256),
    paths: { installation: join(root, 'instance-private'), manager }, install: { image }, journey01Details: { 'installation-handoff': installed },
    journey01: ['process-recovery', 'database-recovery', 'installation-handoff'].map(id => pass(id, ['result.json'])),
  })
  const common = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', state: 'pass' }
  const sourceReport = { ...common, journeyScope: '01', runId: installedRun, evidence: installEvidence,
    batch: { release: { id: releaseId, archiveSha256, arch: 'amd64', environment } },
    journeys: [{ id: '01', state: 'pass', checkpoints: journeyContract[0].checkpoints.map(check => pass(check.id, [source])) }],
    evidenceSha256: { [source]: digest },
  }
  const installationSha = saveReport('installation.json', installEvidence, sourceReport)
  const versions = {}, evidenceSha256 = {}
  for (const [id, value] of Object.entries({ 'image-and-assistant': { image, selection }, 'models-and-mcp': { group },
    'access-and-runtime': permission, 'live-probes': { verified: true } })) {
    const name = `configuration/${id}.json`
    evidenceSha256[name] = versions[id] = write(`${configEvidence}/${name}`, value)
  }
  const configurationProof = { ...installed, manager, pid: 42, birth: '1', selection, imageId: image.id, imageFingerprint: image.fingerprint,
    mcpGroupId: group.groupId, mcpRevision: group.revision, controlRevision: permission.revision, versions }
  evidenceSha256[handoffFile] = write(`${configEvidence}/${handoffFile}`, configurationProof)
  const sourceChecks = journeyContract[1].checkpoints.map(check => pass(check.id, [`${check.id}.json`]))
  write(`${configEvidence}/configuration/result.json`, { journey: '02', state: 'pass', handoff: installation, checkpoints: sourceChecks })
  const configured = { ...common, journeyScope: '02', runId: configuredRun, evidence: configEvidence, options: { environment }, environment: { root },
    configurationHandoff: { ...installation, report: 'installation.json', sha256: installationSha },
    journeys: [{ id: '02', state: 'pass', checkpoints: sourceChecks.map(check => pass(check.id, [`configuration/${check.id}.json`])) }],
    evidenceSha256,
  }
  const configurationSha = saveReport('configuration.json', configEvidence, configured)

  const businessMock = { beforeRevision: group.revision, afterRevision: '8'.repeat(64), runtimeProjectionRevision: '9'.repeat(64) }
  const effectiveControlSha256 = '7'.repeat(64)
  const mcpEvidence = 'configuration/models-and-mcp.json', accessEvidence = 'configuration/access-and-runtime.json'
  const saveCurrentConfiguration = mock => {
    const mcpSha = write(`${configEvidence}/${mcpEvidence}`, { group, businessMock: mock })
    const accessSha = write(`${configEvidence}/${accessEvidence}`, { ...permission, effectiveControlSha256 })
    const proofSha = write(`${configEvidence}/${handoffFile}`, { ...configurationProof, mcpRevision: businessMock.afterRevision,
      effectiveControlSha256, versions: { ...versions, 'models-and-mcp': mcpSha, 'access-and-runtime': accessSha } })
    saveReport('configuration.json', configEvidence, { ...configured, evidenceSha256: { ...evidenceSha256,
      [mcpEvidence]: mcpSha, [accessEvidence]: accessSha, [handoffFile]: proofSha } })
  }
  saveCurrentConfiguration(businessMock)
  assert.equal(readInstanceHandoff(root, 'configuration.json').configuration.mcpRevision, businessMock.afterRevision)
  saveCurrentConfiguration({ ...businessMock, beforeRevision: '0'.repeat(64) })
  assert.throws(() => readInstanceHandoff(root, 'configuration.json'), /配置交接.*修订不一致/)
  write(`${configEvidence}/${mcpEvidence}`, { group })
  write(`${configEvidence}/${accessEvidence}`, permission)
  write(`${configEvidence}/${handoffFile}`, configurationProof)
  saveReport('configuration.json', configEvidence, configured)

  const options = { root, suite: 'journeys', journey: '03', handoff: 'configuration.json' }
  const noDriver = await runTests({ ...options, report: 'missing-instance-driver.json' })
  assert.equal(noDriver.state, 'blocked')
  assert.match(noDriver.journeys[0].reason, /实例验收驱动/)
  const driver = fileURLToPath(new URL('./instance-journey.mts', import.meta.url))
  const resultDirectory = journeyEvidenceFixture(t)
  const missingSource = spawnSync(process.execPath, ['--experimental-transform-types', driver, '--handoff', join(root, options.handoff),
    '--output', join(resultDirectory, 'missing-business-source')], { encoding: 'utf8', timeout: 15_000 })
  assert.ifError(missingSource.error)
  assert.equal(missingSource.status, 2, missingSource.stderr)
  const blocked = JSON.parse(readFileSync(join(resultDirectory, 'missing-business-source/result.json'), 'utf8'))
  assert.equal(blocked.state, 'blocked')
  assert.equal(blocked.checkpoints[0].id, 'selection-and-preview')
  assert.match(blocked.checkpoints[0].reason, /缺少旅程 03 所需的业务智能体 security-operations-expert/)
  await assert.rejects(runTests({ ...options, report: options.handoff }), /报告路径须与 02 交接报告不同/)
  const receipt = { journey: '03', state: 'pass', handoff: configuration,
    checkpoints: journeyContract[2].checkpoints.map(check => pass(check.id, ['proof.json'])) }
  const setDriver = value => writeFileSync(join(root, 'tests/instance-journey.mts'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const out = args[args.indexOf('--output') + 1];
    mkdirSync(out);
    console.error('阶段：selection-and-preview；仅保留在日志的私有内容');
    writeFileSync(join(out, 'proof.json'), '{}');
    writeFileSync(join(out, 'result.json'), ${JSON.stringify(JSON.stringify(value))});
    console.log(JSON.stringify(args));
  `)
  setDriver(receipt)
  const cli = fileURLToPath(new URL('../tools/hep-lab-space.mts', import.meta.url))
  const completed = spawnSync(process.execPath, [cli, 'test', 'journeys', '--root', root, '--journey', '03', '--handoff', options.handoff,
    '--report', 'instance-cli.json'], { encoding: 'utf8', timeout: 15_000 })
  assert.ifError(completed.error)
  assert.equal(completed.status, 0)
  const result = JSON.parse(completed.stdout)
  assert.equal(result.journeyScope, '03')
  assert.equal(result.instanceHandoff.runId, configuredRun)
  assert.equal(result.options.agent, 'security-operations-expert')
  assert.equal(result.options.offlineInstall, false)
  assert.deepEqual(result.results.map(row => row.suite), ['instance'])
  assert.deepEqual(result.journeys.map(row => row.id), ['03'])
  assert.ok(result.journeys[0].checkpoints.every(item => item.state === 'pass'))
  assert.match(result.evidenceSha256['instance/proof.json'], /^[0-9a-f]{64}$/)
  const args = JSON.parse(readFileSync(join(root, result.results[0].steps[0].log), 'utf8').trim().split('\n').at(-1))
  assert.deepEqual(args, ['--handoff', join(root, options.handoff), '--agent', 'security-operations-expert', '--output', join(root, result.evidence, 'instance')])
  assert.match(completed.stderr, /核对业务智能体来源并预览创建/)
  assert.doesNotMatch(completed.stderr, /仅保留在日志的私有内容/)

  setDriver({ ...receipt, handoff: { ...configuration, runId: installedRun } })
  await assert.rejects(runTests({ ...options, report: 'wrong-agent.json', agent: 'explicit-fixture' }), /固定使用 security-operations-expert/)
  const otherRun = await runTests({ ...options, report: 'wrong-stage-run.json' })
  assert.equal(otherRun.state, 'fail')
  assert.match(otherRun.journeys[0].reason, /同批工作区交接不符/)
  assert.ok(otherRun.journeys[0].checkpoints.every(check => /同批工作区交接不符/.test(check.reason)))
  write(`${configEvidence}/${handoffFile}`, { ...configurationProof, pid: 43 })
  const altered = await runTests({ ...options, report: 'altered-configuration.json' })
  assert.equal(altered.state, 'blocked')
  assert.match(altered.journeys[0].reason, /配置证据的 SHA-256 摘要不一致/)
  assert.equal(altered.results[0].steps[0].command, undefined)
  write(`${configEvidence}/${handoffFile}`, configurationProof)

  const instanceRun = 'b0e6c24d-86b1-4304-8185-96f92b2dd8b2'
  const instanceEvidence = `instance.logs/${instanceRun}`
  mkdirSync(join(root, instanceEvidence, 'instance'), { recursive: true })
  const agentId = 'security-operations-expert'
  const sessionId = 'session-b0e6c24d-86b1-4304-8185-96f92b2dd8b3', requestId = installedRun
  const asset = { verification: 'runtime-observer', digest: 'sha256:' + 'a'.repeat(64), container_id: 'b'.repeat(64) }
  const instance = { name: 'zz-test-03-private', agent_id: agentId, source_id: `business:${agentId}`, image_id: image.id,
    state: 'running', identity_mode: 'development', workspace_mode: 'workspace-write', profile: 'web',
    asset_status: { status: 'current', loaded: asset } }
  const instanceProof = { ...configuration, parentReportSha256: configurationSha,
    base, program, data, agentId, pid: 42, birth: '1', postgresContainer: 'a'.repeat(64),
    entry: `${businessOrigin}/agents/${agentId}/instances/${instance.name}/`, instance, sessionId, requestId,
    mcpRevision: group.revision, initialControlRevision: permission.revision, controlRevision: permission.revision }
  const instanceProofs = {
    'selection-and-preview': { source_id: instance.source_id }, 'instance-lifecycle': { instance },
    'native-business-session': { instance: instance.name, replyVerified: true, harnessDigest: asset.digest, harnessContainerId: asset.container_id, sessionId, requestId },
    'instance-handoff': instanceProof,
  }
  const instanceChecks = journeyContract[2].checkpoints.map(check => pass(check.id, [`${check.id}.json`]))
  const instanceDigests = Object.fromEntries(Object.entries(instanceProofs).map(([id, value]) =>
    [`instance/${id}.json`, write(`${instanceEvidence}/instance/${id}.json`, value)]))
  write(`${instanceEvidence}/instance/result.json`, { ...receipt, checkpoints: instanceChecks })
  saveReport('instance.json', instanceEvidence, { ...common, journeyScope: '03', runId: instanceRun, evidence: instanceEvidence,
    options: { environment, agent: agentId }, environment: { root },
    instanceHandoff: { ...configuration, report: 'configuration.json', sha256: configurationSha },
    journeys: [{ id: '03', state: 'pass', checkpoints: instanceChecks.map(check => pass(check.id, [`instance/${check.id}.json`])) }],
    evidenceSha256: instanceDigests,
  })
  const nextRoot = workspace(t, 'process.exit(99)')
  const nextOptions = { root: nextRoot, suite: 'journeys', journey: '04', handoff: join(root, 'instance.json') }
  const harnessReceipt = { journey: '04', state: 'pass', handoff: { ...configuration, runId: instanceRun },
    checkpoints: journeyContract[3].checkpoints.map(check => pass(check.id, ['proof.json'])) }
  writeFileSync(join(nextRoot, 'tests/harness-journey.mts'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const output = process.argv[process.argv.indexOf('--output') + 1];
    mkdirSync(output);
    writeFileSync(join(output, 'proof.json'), '{}');
    writeFileSync(join(output, 'result.json'), ${JSON.stringify(JSON.stringify(harnessReceipt))});
  `)
  const developed = await runTests({ ...nextOptions, report: 'development.json' })
  assert.equal(developed.state, 'pass')
  assert.equal(developed.harnessHandoff.runId, instanceRun)
  assert.ok(developed.journeys[0].checkpoints.every(check => check.state === 'pass'))

  const edited = 'sha256:' + 'f'.repeat(64), commit = 'a'.repeat(40), contract = '1'.repeat(64), evaluationSha256 = '2'.repeat(64)
  const loaded = { ...asset, digest: edited }
  const candidate = { commit, tree: 'b'.repeat(40), sourceId: `${instance.source_id}@${commit}`,
    ref: 'refs/hep/acceptance/j04/abc12', platformDigest: edited, assetContractSha256: contract, evaluationSha256 }
  const caseId = 'U-ASSET-001'
  const evaluation = { caseIds: [caseId], sourceId: instance.source_id,
    path: `agents/${agentId}/evaluation.md`, authoredCase: { id: caseId }, sha256: evaluationSha256 }
  const coverage = { applicableCaseIds: [caseId], pendingAssessmentCaseIds: [] }
  const developmentProofs = {
    'author-and-readback': {},
    'build-and-reload': { build: { assetContractSha256: contract }, runtime: { candidateDigest: edited } },
    'debug-and-recover': { current: { loaded }, workflow: { replyVerified: true } },
    'candidate-and-evaluation': { ...harnessReceipt.handoff, parentReportSha256: developed.harnessHandoff.sha256,
      candidate, evaluation, coverage, instance: { name: instance.name, sourceId: instance.source_id, entry: instanceProof.entry,
        imageId: instance.image_id, originalSessionId: sessionId, loaded },
      environment: { base, mcpRevision: group.revision, model: selection, effectiveControlSha256: permission.revision } },
  }
  const writeNext = (name, value) => {
    const bytes = JSON.stringify(value)
    writeFileSync(join(nextRoot, name), bytes)
    return hash(bytes)
  }
  const developmentEvidence = developed.evidence
  const developmentChecks = journeyContract[3].checkpoints.map(check => pass(check.id, [`${check.id}.json`]))
  const developmentDigests = Object.fromEntries(Object.entries(developmentProofs).map(([id, value]) =>
    [`harness/${id}.json`, writeNext(`${developmentEvidence}/harness/${id}.json`, value)]))
  writeNext(`${developmentEvidence}/harness/result.json`, { ...harnessReceipt, checkpoints: developmentChecks })
  const developmentReport = { ...developed,
    journeys: [{ id: '04', state: 'pass', checkpoints: developmentChecks.map(check => pass(check.id, [`harness/${check.id}.json`])) }],
    evidenceSha256: developmentDigests,
  }
  writeNext('development.json', developmentReport)
  writeNext(`${developmentEvidence}/report.json`, developmentReport)
  const baselineReceipt = { journey: '05', state: 'pass', handoff: { ...harnessReceipt.handoff, runId: developed.runId },
    checkpoints: journeyContract[4].checkpoints.map(check => pass(check.id, ['proof.json'])) }
  writeFileSync(join(nextRoot, 'tests/baseline-journey.mts'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const output = process.argv[process.argv.indexOf('--output') + 1];
    mkdirSync(output);
    writeFileSync(join(output, 'proof.json'), '{}');
    writeFileSync(join(output, 'result.json'), ${JSON.stringify(JSON.stringify(baselineReceipt))});
  `)
  const baselineOptions = { root: nextRoot, suite: 'journeys', journey: '05', handoff: 'development.json' }
  const baseline = await runTests({ ...baselineOptions, report: 'baseline.json' })
  assert.equal(baseline.state, 'pass')
  assert.equal(baseline.baselineHandoff.runId, developed.runId)
  assert.ok(baseline.journeys[0].checkpoints.every(check => check.state === 'pass'))
  const baselinePhase = baseline.journeys[0]
  const incompleteChecks = baselinePhase.checkpoints.map(check => check.id === 'evidence-and-review'
    ? { ...check, state: 'inconclusive' } : check)
  const trialInput = { ...baseline, state: 'inconclusive', journeys: [{ ...baselinePhase, state: 'inconclusive', checkpoints: incompleteChecks }] }
  writeNext('baseline-incomplete.json', trialInput)
  const blockedTrial = await runTests({ root: nextRoot, suite: 'journeys', journey: '06', handoff: 'baseline-incomplete.json', report: 'trial.json' })
  assert.equal(blockedTrial.state, 'blocked')
  assert.equal(blockedTrial.results[0].steps[0].command, undefined)
  assert.match(blockedTrial.journeys[0].reason, /旅程 05 单项通过报告.*evidence-and-review/)
  writeNext(`${developmentEvidence}/harness/candidate-and-evaluation.json`, {})
  const alteredCandidate = await runTests({ ...baselineOptions, report: 'baseline-tampered.json' })
  assert.equal(alteredCandidate.state, 'blocked')
  assert.match(alteredCandidate.journeys[0].reason, /开发证据的 SHA-256 摘要不一致/)
  assert.equal(alteredCandidate.results[0].steps[0].command, undefined)

  write(`${instanceEvidence}/instance/native-business-session.json`, { ...instanceProofs['native-business-session'], replyVerified: false })
  const tampered = await runTests({ ...nextOptions, report: 'development-tampered.json' })
  assert.equal(tampered.state, 'blocked')
  assert.match(tampered.journeys[0].reason, /实例证据的 SHA-256 摘要不一致/)
  assert.equal(tampered.results[0].steps[0].command, undefined)
})

test('07 保留尚未通过的 06 检查并阻止优化驱动启动', async t => {
  const root = workspace(t, 'process.exit(99)')
  const phase = journeyContract[5]
  const checkpoints = phase.checkpoints.map((check, index) => ({ id: check.id, state: index === 0 ? 'pass' : 'blocked' }))
  const source = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', state: 'blocked', journeyScope: phase.id,
    journeys: [{ id: phase.id, state: 'blocked', checkpoints }] }
  writeFileSync(join(root, 'feedback.json'), JSON.stringify(source))
  const report = await runTests({ root, suite: 'journeys', journey: '07', handoff: 'feedback.json', report: 'optimization.json',
    resumeDiagnosis: 'diagnosis-pair' })
  assert.equal(report.state, 'blocked')
  assert.equal(report.journeyScope, '07')
  assert.equal(report.results[0].steps[0].command, undefined)
  assert.match(report.journeys[0].reason, /confirm-and-persist、coverage-and-split、baseline-replay、feedback-handoff/)
})

test('08 明确列出尚未通过的 07 检查且不派发回归驱动', async t => {
  const root = workspace(t, 'process.exit(99)')
  const phase = journeyContract[6]
  const checkpoints = phase.checkpoints.map((check, index) => ({ id: check.id, state: index === 0 ? 'pass' : 'blocked' }))
  const source = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', state: 'blocked', journeyScope: phase.id,
    journeys: [{ id: phase.id, state: 'blocked', checkpoints }] }
  writeFileSync(join(root, 'optimization.json'), JSON.stringify(source))
  const report = await runTests({ root, suite: 'journeys', journey: '08', handoff: 'optimization.json', report: 'regression.json' })
  assert.equal(report.state, 'blocked')
  assert.equal(report.journeyScope, '08')
  assert.equal(report.results[0].steps[0].command, undefined)
  assert.match(report.journeys[0].reason, /candidate-generation、development-regression、recover-and-freeze/)
})

test('10 在 08 或 09 未通过时不启动托管部署或独立导出', async t => {
  const root = workspace(t, 'process.exit(99)')
  for (const phase of journeyContract.slice(7, 9)) {
    const checkpoints = phase.checkpoints.map(check => ({ id: check.id, state: 'blocked' }))
    const source = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', state: 'blocked', journeyScope: phase.id,
      journeys: [{ id: phase.id, state: 'blocked', checkpoints }] }
    const handoff = `parent-${phase.id}.json`
    writeFileSync(join(root, handoff), JSON.stringify(source))
    const progress = []
    const report = await runTests({ root, suite: 'journeys', journey: '10', handoff, report: `delivery-${phase.id}.json`,
      onProgress: message => progress.push(message) })
    assert.equal(report.state, 'blocked')
    assert.equal(report.journeyScope, '10')
    assert.equal(report.results[0].steps[0].command, undefined)
    assert.match(report.journeys[0].reason, new RegExp(`旅程 ${phase.id} 单项通过报告`))
    assert.ok(progress.some(message => message.includes(report.journeys[0].reason)))
  }
})

test('11 明确列出未通过的 10 检查，隔离交付探针不能触发运维操作', async t => {
  const root = workspace(t, 'process.exit(99)')
  const phase = journeyContract[9]
  const blocked = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: '10', state: 'blocked',
    journeys: [{ id: '10', state: 'blocked', checkpoints: phase.checkpoints.map(({ id }) => ({ id, state: 'blocked' })) }] }
  const inputs = [blocked, { journey: '10', mode: 'probe', state: 'pass', hosted: true, standalone: true }]
  for (const [index, input] of inputs.entries()) {
    const handoff = `delivery-${index}.json`
    writeFileSync(join(root, handoff), JSON.stringify(input))
    const progress = []
    const result = await runTests({ root, suite: 'journeys', journey: '11', handoff, report: `operations-${index}.json`,
      onProgress: message => progress.push(message) })
    assert.equal(result.state, 'blocked')
    assert.equal(result.results[0].steps[0].command, undefined)
    assert.match(result.journeys[0].reason, /旅程 10 单项通过报告/)
    assert.ok(progress.some(message => message.includes(result.journeys[0].reason)))
    assert.ok(result.journeys[0].checkpoints.every(check => check.reason === result.journeys[0].reason))
    assert.equal(result.journeys[0].reason.includes('standalone-offline'), index === 0)
  }
})

test('单用例和支撑套件通过不会计作全量业务评测或整条用户旅程通过', () => {
  const support = [
    ['browser', 'browser-tool-e2e'], ['instance', 'cross-workspace-instance-ports-e2e'], ['gui', 'gui-browser-e2e'],
    ['image', 'runtime-image-e2e'], ['agents', 'business-agents-e2e'],
  ].map(([suite, name]) => ({ suite, state: 'pass', steps: [{ name, state: 'pass' }] }))
  const result = summarizeJourneys([
    { suite: 'research-journeys', state: 'fail', steps: [{ name: 'research-journeys-e2e', state: 'fail' }] },
    ...support,
  ], {
    '05': { state: 'pass', checkpoints: [{ id: 'repeated-submit', state: 'pass', evidence: ['repeat.json'] }] },
    '06': { state: 'fail', reason: '反馈无法回查', checkpoints: [] },
    '08': { state: 'pass', checkpoints: [] },
    '09': { state: 'blocked', reason: '缺少训练环境', checkpoints: [] },
  })
  const phase = id => result.find(item => item.id === id)
  for (const id of ['03', '05', '08']) {
    assert.equal(phase(id).supportingState, 'pass')
    assert.equal(phase(id).state, 'blocked')
    assert.ok(phase(id).missingEvidence.length > 0)
  }
  assert.equal(phase('06').state, 'fail')
  assert.equal(phase('06').reason, '反馈无法回查')
  assert.equal(phase('09').state, 'blocked')
  assert.equal(phase('09').reason, '缺少训练环境')
})

test('复用报告路径时保留前次日志，当前报告绑定独立运行', async t => {
  const root = workspace(t, 'console.log("first")')
  const first = await runTests({ root, suite: 'assistant', report: 'same.json' })
  writeFileSync(join(root, 'tests/assistant.mts'), 'console.log("second");process.exitCode=1')
  const second = await runTests({ root, suite: 'assistant', report: 'same.json' })
  assert.notEqual(first.runId, second.runId)
  assert.notEqual(first.report.evidence, second.report.evidence)
  assert.match(readFileSync(join(root, first.results[0].steps[0].log), 'utf8'), /first\n$/)
  assert.match(readFileSync(join(root, second.results[0].steps[0].log), 'utf8'), /second\n$/)
  assert.equal(JSON.parse(readFileSync(join(root, second.report.json), 'utf8')).runId, second.runId)
  assert.equal(second.state, 'fail')
})

test('只有同次运行、逐项证据可回查的 05 至 09 子回执可用于必验阶段', t => {
  const root = workspace(t, '')
  const child = join(root, 'research-journeys')
  mkdirSync(child)
  const path = join(child, 'result.json')
  writeFileSync(join(child, 'sealed.json'), '{}')
  const now = Date.now()
  const run = { id: 'this-run', inputSha256: 'a'.repeat(64), startedAt: new Date(now - 1000).toISOString() }
  const baseline = journeyContract.find(stage => stage.id === '05')
  const completed = baseline.checkpoints.map(check => ({ id: check.id, state: 'pass', evidence: ['sealed.json'] }))
  const evidence = { runId: run.id, inputSha256: run.inputSha256, startedAt: new Date(now - 500).toISOString(),
    finishedAt: new Date(now).toISOString(), state: 'blocked', journeys: {
      '05': { state: 'pass', checkpoints: completed }, '06': { state: 'blocked', reason: '缺少反馈用例', checkpoints: [] },
      '07': { state: 'inconclusive', checkpoints: [] }, '08': { state: 'blocked', checkpoints: [] }, '09': { state: 'blocked', checkpoints: [] },
    } }
  const step = { name: 'research-journeys-e2e', command: 'research-journeys', exitCode: 2, state: 'blocked' }
  const save = value => writeFileSync(path, JSON.stringify(value))
  save(evidence)
  const observed = researchReceipts(path, run, step)
  assert.equal(observed['05'].state, 'pass')
  assert.equal(observed['06'].reason, '缺少反馈用例')
  assert.deepEqual(observed['05'].checkpoints.map(check => check.evidence), completed.map(() => ['research-journeys/sealed.json']))
  for (const invalid of [
    { runId: 'older-run' }, { inputSha256: 'b'.repeat(64) }, { startedAt: new Date(now - 5000).toISOString() },
    { finishedAt: '' }, { journeys: { '05': { state: 'pass' } } },
    { journeys: { ...evidence.journeys, '05': { state: 'pass', checkpoints: completed.slice(1) } } },
    { journeys: { E: { state: 'pass' }, F: { state: 'blocked' }, G: { state: 'inconclusive' }, H: { state: 'blocked' } } },
  ]) {
    save({ ...evidence, ...invalid })
    assert.throws(() => researchReceipts(path, run, step))
  }
  save(evidence)
  assert.throws(() => researchReceipts(path, run, { ...step, state: 'fail', exitCode: 1 }), /进程退出状态/)
  assert.deepEqual(researchReceipts(path, run, { ...step, state: 'fail', signal: 'SIGTERM', exitCode: null }), {})
  assert.throws(() => validateCheckpointReceipts([{ id: 'proof', state: 'pass', evidence: ['../other.json'] }], ['proof'], child), /同次运行目录/)
  assert.throws(() => validateCheckpointReceipts([{ id: 'proof', state: 'pass' }], ['proof'], child), /缺少可回查证据/)
})

test('阶段只有全部检查实际通过才通过，12 的结果也由本身检查决定', () => {
  const proofs = stage => journeyContract.find(row => row.id === stage).checkpoints.map(check => ({
    id: check.id, state: 'pass', evidence: ['receipt.json'],
  }))
  const supporting = journeyContract.find(item => item.id === '01').suites.map(suite => ({ suite, state: 'pass', steps: [{ name: suite, state: 'pass' }] }))
  const result = summarizeJourneys(supporting, {}, { '01': proofs('01'), '12': proofs('12') })
  for (const id of ['01', '12']) assert.equal(result.find(item => item.id === id).state, 'pass')
  assert.equal(summarizeJourneys(supporting, {}, { '01': proofs('01').slice(1) })[0].state, 'blocked')
})

test('安装和实例生命周期检查读取真实断言的证据合同', t => {
  const root = workspace(t, '')
  const directory = join(root, 'offline-install')
  mkdirSync(directory)
  const archiveSha256 = 'd'.repeat(64)
  const install = { state: 'pass', arch: 'amd64', release: { id: 'batch' }, checks: [
    { name: 'ZIP摘要同时匹配发布清单和随包sha256', ok: true, detail: { sha256: archiveSha256 } },
    ...[platformArchiveCheck, '正式外部安装器完整离线准备且未配置自启动',
      'Docker镜像事件连续采集完整结束', '完整连续采集期间未观察到包内镜像pull'].map(name => ({ name, ok: true })),
  ] }
  writeFileSync(join(directory, 'result.json'), JSON.stringify(install))
  assert.deepEqual(installationCheckpoints(root, { id: 'batch', archiveSha256, arch: 'amd64' }),
    [{ id: 'artifact-install', state: 'pass', evidence: ['offline-install/result.json'] }])
  assert.throws(() => installationCheckpoints(root, { id: 'another', archiveSha256, arch: 'amd64' }), /批次/)
  mkdirSync(join(root, 'instance-gui'))
  const report = { state: 'pass', checks: [
    '丢失受理响应并刷新页面后恢复原创建结果', '创建使用当前业务来源和持久运行身份', '停止回执可独立查询',
    '启动保持来源、端口、HOME、镜像与模型配置', '重启保持来源、端口、HOME、镜像与模型配置', '生命周期后实际加载保持当前状态',
  ].map(name => ({ name, ok: true })) }
  const path = join(root, 'instance-gui/result.json')
  writeFileSync(path, JSON.stringify(report))
  assert.deepEqual(instanceLifecycleCheckpoint(root), [{ id: 'instance-lifecycle', state: 'pass', evidence: ['instance-gui/result.json'] }])
  report.checks.pop()
  writeFileSync(path, JSON.stringify(report))
  assert.deepEqual(instanceLifecycleCheckpoint(root), [])
  mkdirSync(join(root, 'harness-reload'))
  const image = 'sha256:' + 'b'.repeat(64)
  const harnessPath = join(root, 'harness-reload/result.json')
  const harness = { state: 'pass', selected_image: { id: image }, checks: [
    '公开编辑应用后回读与实际文件一致', '未提交业务修改只提示并标记待重载', '重载返回实际装载current回执',
    '重载后保留HOME、端口、镜像及原生会话日志前缀', '重启后保留HOME、端口、镜像及原生会话日志前缀',
    '实际原生插件返回V2', '实际原生插件返回V2',
  ].map(name => ({ name, ok: true })) }
  writeFileSync(harnessPath, JSON.stringify(harness))
  assert.deepEqual(harnessReloadCheckpoint(root, image), [{ id: 'build-and-reload', state: 'pass', evidence: ['harness-reload/result.json'] }])
  assert.throws(() => harnessReloadCheckpoint(root, 'another image'), /Runtime/)
  harness.checks.pop()
  writeFileSync(harnessPath, JSON.stringify(harness))
  assert.deepEqual(harnessReloadCheckpoint(root, image), [])
})

test('评测反馈套件使用平台已登记的反馈回归入口', async t => {
  const root = workspace(t, '')
  const platform = join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support')
  mkdirSync(platform, { recursive: true })
  writeFileSync(join(platform, 'test.sh'), '#!/bin/bash\n[[ "$1" == test-feedback ]]\n', { mode: 0o755 })
  const result = await runTests({ root, suite: 'evaluation-feedback', report: 'feedback.json' })
  assert.equal(result.state, 'pass')
  assert.deepEqual(result.results[0].steps.map(step => step.name), ['evaluation-feedback-regression'])
})

test('Node 套件按实际依赖准备 Python 测试环境', async t => {
  const root = workspace(t, '')
  mkdirSync(join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support'), { recursive: true })
  writeFileSync(join(root, 'tests/python.sh'), 'export HEP_RUNNER_TEST_PYTHON_READY=1\nshift\nexec "$@"\n')
  writeFileSync(join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/test.sh'), '#!/bin/bash\nif [[ "$1" != check && "${HEP_RUNNER_TEST_PYTHON_READY:-}" != 1 ]]; then exit 9; fi\necho "$1"\n', { mode: 0o755 })
  mkdirSync(join(root, 'manager-workspace/business-agents'), { recursive: true })
  mkdirSync(join(root, 'manager-workspace/business-agents/tools'))
  writeFileSync(join(root, 'manager-workspace/business-agents/tools/with-env.sh'), '#!/bin/bash\n[[ "$1" == pnpm && "$2" == test ]] || exit 8\nexec "${HEP_NODE:-node}" --test test.mjs\n', { mode: 0o755 })
  writeFileSync(join(root, 'manager-workspace/business-agents/test.mjs'), 'import test from "node:test";import assert from "node:assert/strict";test("业务测试使用统一Python环境",()=>assert.equal(process.env.HEP_RUNNER_TEST_PYTHON_READY,"1"))')
  const result = await runTests({ root, suite: 'node', runtimeImage: 'sha256:fixture-runtime', report: 'report.json' })
  assert.equal(result.state, 'pass')
  assert.equal(result.results[0].steps.length, 7)
  assert.match(result.results[0].steps.find(step => step.name === 'lfx-native-tests').command, /platform-support\/test\.sh" "test-lfx-native"$/)
  assert.match(result.results[0].steps.find(step => step.name === 'runtime-node-tests').command, /--image.*sha256:fixture-runtime/)
  assert.equal(result.options.runtimeImage, 'sha256:fixture-runtime')
  for (const step of result.results[0].steps.slice(1)) assert.ok(step.command.includes('tests/python.sh'))
})

test('core 的导出来源不会缩窄全部 active Agent 验收', async t => {
  const root = workspace(t, 'console.log(JSON.stringify(process.argv.slice(2)))')
  for (const file of ['agents.mts', 'gui.mts', 'mock.mts', 'compositions.mts', 'image.mts', 'deploy.mts']) {
    writeFileSync(join(root, 'tests', file), 'console.log(JSON.stringify(process.argv.slice(2)))')
  }
  const result = await runTests({ root, suite: 'core', agent: 'security-operations-expert', report: 'report.json' })
  assert.equal(result.results.some(item => item.suite === 'research-journeys'), false)
  const agents = result.results.find(item => item.suite === 'agents').steps.find(item => item.name === 'business-agents-e2e')
  assert.equal(agents.state, 'pass')
  assert.ok(readFileSync(join(root, agents.log), 'utf8').endsWith('[]\n'))
  const exported = result.results.find(item => item.suite === 'export').steps.find(item => item.name === 'agent-export-browser-e2e')
  assert.equal(exported.state, 'pass')
  assert.ok(readFileSync(join(root, exported.log), 'utf8').endsWith('["security-operations-expert","--export"]\n'))
  const installs = result.results.flatMap(item => item.steps).filter(item => item.name === 'offline-zip-install-e2e')
  assert.equal(installs.length, 1)
  const installArgs = JSON.parse(readFileSync(join(root, installs[0].log), 'utf8').trim().split('\n').at(-1))
  assert.deepEqual(installArgs, ['--output', join(root, result.report.evidence, 'offline-install'), '--mcp'])
})

test('本地单元套件执行工作区登记的组合合同并提供平台依赖', async t => {
  const root = workspace(t, '')
  const program = join(root, 'harness-engineering-platform')
  const bootstrap = join(program, 'tests/support')
  const data = join(root, 'manager-workspace/harness-engineering-platform-data')
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  mkdirSync(bootstrap, { recursive: true })
  mkdirSync(join(data, '.hep'), { recursive: true })
  mkdirSync(join(data, 'mcp'))
  writeFileSync(join(data, 'mcp/package.json'), '{"name":"fixture-data-tools","private":true}\n')
  writeFileSync(join(data, 'mcp/pnpm-lock.yaml'), "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n")
  const manager = join(root, 'platform-manager-dsh-home')
  const skill = join(manager, 'skills/reviewing-agent-skills/scripts')
  mkdirSync(skill, { recursive: true })
  mkdirSync(join(manager, '.hep'), { recursive: true })
  writeFileSync(join(skill, 'package.json'), '{"name":"fixture-manager-skill","private":true}\n')
  writeFileSync(join(skill, 'pnpm-lock.yaml'), readFileSync(join(data, 'mcp/pnpm-lock.yaml')))
  writeFileSync(join(manager, '.hep/checks.json'), JSON.stringify({ test_suites: { unit: ['skill.test.mjs'] } }))
  writeFileSync(join(manager, 'skill.test.mjs'), `import assert from 'node:assert/strict'; assert.equal(process.cwd(), ${JSON.stringify(manager)})\n`)
  writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/test.sh'), '#!/bin/bash\n[[ "$1" == test-unit || "$1" == test-composition-contract ]]\n', { mode: 0o755 })
  writeFileSync(join(bootstrap, 'composition-fixtures.mjs'), 'globalThis.fixtureBootstrap = true')
  writeFileSync(join(data, '.hep/checks.json'), JSON.stringify({ test_suites: { unit: ['contract.test.mjs'] } }))
  writeFileSync(join(data, 'contract.test.mjs'), `
    import assert from 'node:assert/strict'
    import test from 'node:test'
    test('receives local context', () => {
      assert.equal(globalThis.fixtureBootstrap, true)
      assert.equal(process.env.HARNESS_PROGRAM_ROOT, ${JSON.stringify(program)})
      assert.equal(process.env.HARNESS_ASSET_ROOT, process.cwd())
    })`)
  const result = await runTests({ root, suite: 'unit', report: 'report.json' })
  assert.equal(result.state, 'pass')
  assert.deepEqual(result.results[0].steps.map(step => step.name),
    ['platform-unit-tests', 'platform-composition-tests', 'data-tool-dependencies', 'composition-contract-tests',
      'manager-skill-dependencies', 'manager-skill-tests'])
  assert.match(result.results[0].steps[2].command, /--offline.*--frozen-lockfile.*--ignore-scripts/)
})

test('编排运行套件使用登记的程序和数据根', async t => {
  const root = workspace(t, '')
  const program = join(root, 'harness-engineering-platform')
  const data = join(root, 'manager-workspace/harness-engineering-platform-data')
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/test.sh'), '#!/bin/bash\nprintf "%s\\n" "$1" "$HARNESS_PROGRAM_ROOT" "$HARNESS_ASSET_ROOT"\n', { mode: 0o755 })
  const result = await runTests({ root, suite: 'composition-runtime', report: 'report.json' })
  assert.equal(result.state, 'pass')
  const [step] = result.results[0].steps
  assert.equal(step.name, 'composition-runtime-tests')
  assert.equal(step.timeoutMs, 600_000)
  assert.ok(readFileSync(join(root, step.log), 'utf8').endsWith(`test-composition-runtime\n${program}\n${data}\n`))
})

for (const [code, expected] of [[2, 'blocked'], [1, 'fail']]) test(`安装驱动退出${code}保留${expected}边界`, async t => {
  const root = workspace(t, '')
  writeFileSync(join(root, 'tests/deploy.mts'), `console.log('fixture installation outcome');process.exitCode=${code}`)
  const result = await runTests({ root, suite: 'deploy', release: 'chosen-release', report: 'report.json' })
  const install = result.results[0].steps.find(item => item.name === 'offline-zip-install-e2e')
  assert.equal(install.state, expected)
  assert.equal(result.state, expected)
  assert.ok(install.command.includes('chosen-release'))
})

test('MCP 套件复用离线安装驱动并传递实际发布目录', async t => {
  const root = workspace(t, '')
  writeFileSync(join(root, 'tests/deploy.mts'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  const result = await runTests({ root, suite: 'mcp', release: 'chosen release', report: 'report.json' })
  const install = result.results[0].steps.find(item => item.name === 'offline-zip-install-e2e')
  assert.equal(install.state, 'pass')
  assert.equal(result.options.offlineInstall, true)
  const args = JSON.parse(readFileSync(join(root, install.log), 'utf8').trim().split('\n').at(-1))
  assert.deepEqual(args, ['--output', join(root, result.report.evidence, 'offline-install'), '--mcp', '--release', 'chosen release'])
})

test('resilience 留存平台故障矩阵报告并传播未完成状态', async t => {
  const root = workspace(t, '')
  const platform = join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support')
  mkdirSync(platform, { recursive: true })
  writeFileSync(join(platform, 'hep'), '#!/bin/bash\n' +
    '[[ "$1 $2 $3 $4" == "test resilience --json --report" && "$6 $7" == "--runtime-image fixture-image" ]] || exit 9\n' +
    'printf \'%s\\n\' \'{"complete":false,"results":[{"id":"postgres-offline","status":"pending"}]}\' > "$5"\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(root, 'tests/harness.mts'), '')
  const result = await runTests({ root, suite: 'resilience', runtimeImage: 'fixture-image', report: 'report.json' })
  const matrix = result.results[0].steps.find(step => step.name === 'platform-fault-matrix')
  assert.equal(matrix.state, 'fail')
  assert.equal(matrix.exitCode, 1)
  assert.equal(result.state, 'fail')
  const evidence = JSON.parse(readFileSync(join(root, result.report.evidence, 'platform-resilience.json'), 'utf8'))
  assert.deepEqual(evidence, { complete: false, results: [{ id: 'postgres-offline', status: 'pending' }] })
})

test('组合缺少实际服务绑定保留blocked边界，其他测试退出2仍为失败', async t => {
  const root = workspace(t, 'process.exitCode=2')
  writeFileSync(join(root, 'tests/compositions.mts'), 'console.log("缺少已配置的实际接口");process.exitCode=2')
  const compositions = await runTests({ root, suite: 'compositions', report: 'compositions.json' })
  assert.equal(compositions.state, 'blocked')
  assert.equal(compositions.results[0].steps[0].exitCode, 2)
  const assistant = await runTests({ root, suite: 'assistant', report: 'assistant.json' })
  assert.equal(assistant.state, 'fail')
})

for (const detached of [false, true]) test(`显式超时清理步骤子孙进程（detached=${detached}），保留失败日志和回执`, { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
  const root = workspace(t, `import { spawn } from 'node:child_process';import { writeFileSync } from 'node:fs';
    const child=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore',detached:${detached}});
    writeFileSync('child.pid',String(child.pid));console.log('started');setInterval(()=>{},1000);`)
  let pid
  t.after(() => { if (pid) try { process.kill(pid, 'SIGKILL') } catch {} })
  const result = await runTests({ root, suite: 'assistant', timeoutMs: 1000, report: 'report.json' })
  const step = result.results[0].steps[0]
  assert.equal(result.state, 'fail')
  assert.match(step.reason, /超时（1000ms）/)
  assert.ok(readFileSync(join(root, step.log), 'utf8').includes('started'))
  pid = Number(readFileSync(join(root, 'child.pid'), 'utf8'))
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const state = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0]
      if (state === 'Z') return
    } catch (error) { if (error.code === 'ENOENT') return; throw error }
    await new Promise(done => setTimeout(done, 30))
  }
  assert.fail(`超时步骤的子进程 ${pid} 仍在运行`)
})

test('超时清理已被重新托管的本步骤孤孙，保留同UID无标识进程', { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
  const unmarkedEnvironment = { ...process.env }; delete unmarkedEnvironment.HEP_TEST_PROCESS_SCOPE
  const neighbour = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore', env: unmarkedEnvironment })
  let pid
  t.after(() => { neighbour.kill('SIGKILL'); if (pid) try { process.kill(pid, 'SIGKILL') } catch {} })
  const launcher = `const {spawn}=require('node:child_process');const {writeFileSync}=require('node:fs');
    const child=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
    writeFileSync('child.pid',String(child.pid));child.unref();`
  const root = workspace(t, `import {spawn} from 'node:child_process';
    spawn(process.execPath,['-e',${JSON.stringify(launcher)}],{detached:true,stdio:'ignore'}).unref();setInterval(()=>{},1000);`)
  const result = await runTests({ root, suite: 'assistant', timeoutMs: 1000, report: 'report.json' })
  assert.equal(result.state, 'fail')
  assert.doesNotThrow(() => process.kill(neighbour.pid, 0))
  pid = Number(readFileSync(join(root, 'child.pid'), 'utf8'))
  for (let attempt = 0; attempt < 30; attempt++) {
    try { if (readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] === 'Z') return }
    catch (error) { if (error.code === 'ENOENT') return; throw error }
    await new Promise(done => setTimeout(done, 30))
  }
  assert.fail(`本步骤孤孙 ${pid} 仍在运行`)
})
