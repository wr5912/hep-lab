import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { runTests } from './runner.mts'
import { temporaryDirectory } from '../../harness-engineering-platform/platform/testkit/index.mts'

function workspace(t, source) {
  const root = temporaryDirectory(t, 'hep-runner-')
  mkdirSync(join(root, 'tools/test'), { recursive: true })
  writeFileSync(join(root, 'tools/test/assistant.mts'), source)
  return root
}

test('步骤日志完整保存开头与结尾，不因输出超过200KB截断', async t => {
  const root = workspace(t, 'process.stdout.write("first\\n" + "x".repeat(250000) + "\\nlast\\n")')
  const result = await runTests({ root, suite: 'assistant', report: 'report.json' })
  assert.equal(result.state, 'pass')
  const log = readFileSync(join(root, result.results[0].steps[0].log), 'utf8')
  assert.ok(log.includes('\nfirst\n'))
  assert.ok(log.endsWith('\nlast\n'))
  assert.ok(log.length > 250000)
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
  writeFileSync(join(root, 'tools/test/research-journeys.mts'), 'console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 3')
  const observed = await runTests({ root, suite: 'research-journeys', journeyTarget: 'target.json', report: 'observed.json' })
  assert.equal(observed.state, 'inconclusive')
  assert.match(observed.results[0].steps[0].command, /--target.*target\.json/)
})

test('七条旅程缺少隔离平台时不会启动在线驱动', async t => {
  const root = workspace(t, 'process.exit(99)')
  const result = await runTests({ root, suite: 'journeys', report: 'journeys.json' })
  assert.deepEqual(Object.keys(result.journeys), ['A', 'B', 'C', 'D', 'E', 'F', 'G'])
  for (const suite of ['agents', 'assistant', 'compositions', 'export', 'gui', 'image', 'research-journeys']) {
    const entry = result.results.find(item => item.suite === suite)
    assert.equal(entry.state, 'blocked')
    assert.deepEqual(entry.steps.map(step => step.name), [`${suite}-target`])
    assert.match(entry.steps[0].reason, /--journey-target/)
    assert.equal(entry.steps[0].command, undefined)
  }
  assert.notEqual(result.state, 'pass')
})

test('Node 套件的跨语言测试统一经过现有 Python 测试环境入口', async t => {
  const root = workspace(t, '')
  mkdirSync(join(root, 'harness-engineering-platform/platform'), { recursive: true })
  writeFileSync(join(root, 'tools/test/python.sh'), 'export HEP_RUNNER_TEST_PYTHON_READY=1\nshift\nexec "$@"\n')
  writeFileSync(join(root, 'harness-engineering-platform/platform/test.sh'), '#!/bin/bash\nif [[ "$1" != check && "${HEP_RUNNER_TEST_PYTHON_READY:-}" != 1 ]]; then exit 9; fi\necho "$1"\n', { mode: 0o755 })
  mkdirSync(join(root, 'manager-workspace/business-agents'), { recursive: true })
  mkdirSync(join(root, 'manager-workspace/business-agents/tools'))
  writeFileSync(join(root, 'manager-workspace/business-agents/tools/with-env.sh'), '#!/bin/bash\n[[ "$1" == pnpm && "$2" == test ]] || exit 8\nexec "${HEP_NODE:-node}" --test test.mjs\n', { mode: 0o755 })
  writeFileSync(join(root, 'manager-workspace/business-agents/test.mjs'), 'import test from "node:test";import assert from "node:assert/strict";test("业务测试使用统一Python环境",()=>assert.equal(process.env.HEP_RUNNER_TEST_PYTHON_READY,"1"))')
  const result = await runTests({ root, suite: 'node', runtimeImage: 'sha256:fixture-runtime', report: 'report.json' })
  assert.equal(result.state, 'pass')
  assert.equal(result.results[0].steps.length, 6)
  assert.match(result.results[0].steps.find(step => step.name === 'runtime-node-tests').command, /--image.*sha256:fixture-runtime/)
  assert.equal(result.options.runtimeImage, 'sha256:fixture-runtime')
  for (const step of result.results[0].steps.slice(1)) assert.ok(step.command.includes('tools/test/python.sh'))
})

test('core 的导出来源不会缩窄全部 active Agent 验收', async t => {
  const root = workspace(t, 'console.log(JSON.stringify(process.argv.slice(2)))')
  for (const file of ['agents.mts', 'gui.mts', 'mock.mts', 'compositions.mts', 'image.mts', 'deploy.mts']) {
    writeFileSync(join(root, 'tools/test', file), 'console.log(JSON.stringify(process.argv.slice(2)))')
  }
  const result = await runTests({ root, suite: 'core', agent: 'security-operations-expert', report: 'report.json' })
  const agents = result.results.find(item => item.suite === 'agents').steps.find(item => item.name === 'business-agents-e2e')
  assert.equal(agents.state, 'pass')
  assert.ok(readFileSync(join(root, agents.log), 'utf8').endsWith('[]\n'))
  const exported = result.results.find(item => item.suite === 'export').steps.find(item => item.name === 'agent-export-browser-e2e')
  assert.equal(exported.state, 'pass')
  assert.ok(readFileSync(join(root, exported.log), 'utf8').endsWith('["security-operations-expert","--export"]\n'))
  const installs = result.results.flatMap(item => item.steps).filter(item => item.name === 'offline-zip-install-e2e')
  assert.equal(installs.length, 1)
  const installArgs = JSON.parse(readFileSync(join(root, installs[0].log), 'utf8').trim().split('\n').at(-1))
  assert.deepEqual(installArgs, ['--output', join(root, 'report.logs/offline-install'), '--mcp'])
})

test('本地单元套件执行工作区登记的组合合同并提供平台依赖', async t => {
  const root = workspace(t, '')
  const program = join(root, 'harness-engineering-platform')
  const bootstrap = join(program, 'platform/mcp/security-operations')
  const data = join(root, 'manager-workspace/harness-engineering-platform-data')
  mkdirSync(bootstrap, { recursive: true })
  mkdirSync(join(data, '.hep'), { recursive: true })
  writeFileSync(join(program, 'platform/test.sh'), '#!/bin/bash\n[[ "$1" == test-unit || "$1" == test-composition-contract ]]\n', { mode: 0o755 })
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
  assert.deepEqual(result.results[0].steps.map(step => step.name), ['platform-unit-tests', 'platform-composition-tests', 'composition-contract-tests'])
})

test('编排运行套件使用登记的程序和数据根', async t => {
  const root = workspace(t, '')
  const program = join(root, 'harness-engineering-platform')
  const data = join(root, 'manager-workspace/harness-engineering-platform-data')
  mkdirSync(join(program, 'platform'), { recursive: true })
  writeFileSync(join(program, 'platform/test.sh'), '#!/bin/bash\nprintf "%s\\n" "$1" "$HARNESS_PROGRAM_ROOT" "$HARNESS_ASSET_ROOT"\n', { mode: 0o755 })
  const result = await runTests({ root, suite: 'composition-runtime', report: 'report.json' })
  assert.equal(result.state, 'pass')
  const [step] = result.results[0].steps
  assert.equal(step.name, 'composition-runtime-tests')
  assert.equal(step.timeoutMs, 600_000)
  assert.ok(readFileSync(join(root, step.log), 'utf8').endsWith(`test-composition-runtime\n${program}\n${data}\n`))
})

for (const [code, expected] of [[2, 'blocked'], [1, 'fail']]) test(`安装驱动退出${code}保留${expected}边界`, async t => {
  const root = workspace(t, '')
  writeFileSync(join(root, 'tools/test/deploy.mts'), `console.log('fixture installation outcome');process.exitCode=${code}`)
  const result = await runTests({ root, suite: 'deploy', release: 'chosen-release', report: 'report.json' })
  const install = result.results[0].steps.find(item => item.name === 'offline-zip-install-e2e')
  assert.equal(install.state, expected)
  assert.equal(result.state, expected)
  assert.ok(install.command.includes('chosen-release'))
})

test('MCP 套件复用离线安装驱动并传递实际发布目录', async t => {
  const root = workspace(t, '')
  writeFileSync(join(root, 'tools/test/deploy.mts'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  const result = await runTests({ root, suite: 'mcp', release: 'chosen release', report: 'report.json' })
  const install = result.results[0].steps.find(item => item.name === 'offline-zip-install-e2e')
  assert.equal(install.state, 'pass')
  assert.equal(result.options.offlineInstall, true)
  const args = JSON.parse(readFileSync(join(root, install.log), 'utf8').trim().split('\n').at(-1))
  assert.deepEqual(args, ['--output', join(root, 'report.logs/offline-install'), '--mcp', '--release', 'chosen release'])
})

test('resilience 留存平台故障矩阵报告并传播未完成状态', async t => {
  const root = workspace(t, '')
  const platform = join(root, 'harness-engineering-platform/platform')
  mkdirSync(platform, { recursive: true })
  writeFileSync(join(platform, 'hep'), '#!/bin/bash\n' +
    '[[ "$1 $2 $3 $4" == "test resilience --json --report" && "$HARNESS_TEST_DSH_IMAGE" == "fixture-image" ]] || exit 9\n' +
    'printf \'%s\\n\' \'{"complete":false,"results":[{"id":"postgres-offline","status":"pending"}]}\' > "$5"\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(root, 'tools/test/harness.mts'), '')
  const result = await runTests({ root, suite: 'resilience', runtimeImage: 'fixture-image', report: 'report.json' })
  const matrix = result.results[0].steps.find(step => step.name === 'platform-fault-matrix')
  assert.equal(matrix.state, 'fail')
  assert.equal(matrix.exitCode, 1)
  assert.equal(result.state, 'fail')
  const evidence = JSON.parse(readFileSync(join(root, 'report.logs/platform-resilience.json'), 'utf8'))
  assert.deepEqual(evidence, { complete: false, results: [{ id: 'postgres-offline', status: 'pending' }] })
})

test('组合缺少实际服务绑定保留blocked边界，其他测试退出2仍为失败', async t => {
  const root = workspace(t, 'process.exitCode=2')
  writeFileSync(join(root, 'tools/test/compositions.mts'), 'console.log("缺少已配置的实际接口");process.exitCode=2')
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
