import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { repositoryPaths, status as workspaceStatus, verify as verifyWorkspace } from '../hep-lab-space.mts'

type SuiteName = 'smoke' | 'deploy' | 'image' | 'instance' | 'harness' | 'export' | 'gui' | 'mock' | 'resilience' | 'core'
type ResultState = 'pass' | 'fail' | 'blocked' | 'inconclusive'
type Step = { name: string, command: string, args: string[], cwd?: string, timeoutMs?: number, env?: Record<string, string>, optional?: boolean, validateJson?: { field: string, expected: unknown } }
type StepResult = { name: string, state: ResultState, command?: string, exitCode?: number | null, signal?: string | null, durationMs?: number, timeoutMs?: number, log?: string, reason?: string }

const rootFromModule = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const suiteNames: SuiteName[] = ['smoke', 'deploy', 'image', 'instance', 'harness', 'export', 'gui', 'mock', 'resilience']
const now = () => new Date().toISOString()
const nodeExecutable = () => process.env.HEP_NODE || process.execPath
const pythonExecutable = () => process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10'
const commandText = (step: Step, root: string) => [step.command, ...step.args].map(value => {
  if (value.startsWith('/')) {
    const relativePath = relative(root, value)
    if (relativePath && !relativePath.startsWith('../')) value = `./${relativePath}`
  }
  return JSON.stringify(value)
}).join(' ')
const pathFor = (root: string, path: string) => resolve(root, path)
const existing = (root: string, paths: string[]) => paths.map(path => pathFor(root, path)).filter(existsSync)
const nodeTests = (root: string, paths: string[]) => existing(root, paths)
  .filter(path => /\.(?:mjs|js|test\.mjs)$/.test(path))

function sha256(path: string) {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex') } catch { return null }
}

function environmentSnapshot(root: string) {
  const snapshot: Record<string, unknown> = { root, node: process.version, platform: process.platform, arch: process.arch, startedAt: now() }
  try { snapshot.workspace = workspaceStatus(root) } catch (error) { snapshot.workspaceError = (error as Error).message }
  try { snapshot.workspaceVerification = verifyWorkspace(root) } catch (error) { snapshot.workspaceVerificationError = (error as Error).message }
  for (const file of ['.hep-lab/workspace.lock.yaml', 'hep-lab.yaml', 'manager-workspace/harness-engineering-platform-data/config/deployment.yaml']) {
    const path = join(root, file)
    if (existsSync(path)) snapshot[`sha256:${file}`] = sha256(path)
  }
  return snapshot
}

async function runStep(root: string, step: Step, evidenceDir: string, defaultTimeoutMs: number): Promise<StepResult> {
  const started = Date.now()
  const logPath = join(evidenceDir, `${step.name.replace(/[^a-zA-Z0-9._-]+/g, '_')}.log`)
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  const command = commandText(step, root)
  const cwd = step.cwd ?? root
  const timeoutMs = step.timeoutMs ?? defaultTimeoutMs
  return await new Promise(resolveResult => {
    let output = ''
    let timedOut = false
    const childEnvironment = { ...process.env, ...step.env }
    const executable = step.command === 'node'
      ? childEnvironment.HEP_NODE || childEnvironment.HARNESS_NODE || nodeExecutable()
      : step.command === 'python3'
        ? childEnvironment.HEP_PYTHON || childEnvironment.HARNESS_PYTHON || pythonExecutable()
        : step.command
    if (step.command === 'node') {
      childEnvironment.HEP_NODE = executable
      childEnvironment.HARNESS_NODE = executable
    }
    if (step.command === 'python3') {
      childEnvironment.HEP_PYTHON = executable
      childEnvironment.HARNESS_PYTHON = executable
    }
    childEnvironment.HEP_ENV_ACTIVE = '1'
    childEnvironment.HEP_ENV_VERSION = childEnvironment.HEP_ENV_VERSION || '1'
    const child = spawn(executable, step.args, {
      cwd,
      env: childEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const append = (chunk: Buffer) => { output += chunk.toString(); if (output.length > 200_000) output = output.slice(-200_000) }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000).unref() }, timeoutMs)
    child.once('error', error => {
      clearTimeout(timer)
      writeFileSync(logPath, `${command}\n${error.stack ?? error.message}\n`, { mode: 0o600 })
      resolveResult({ name: step.name, state: step.optional ? 'blocked' : 'fail', command, exitCode: null, durationMs: Date.now() - started, timeoutMs, log: relative(root, logPath), reason: error.message })
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      let validationFailed = false
      let validationReason: string | undefined
      if (!timedOut && code === 0 && step.validateJson) {
        try {
          const parsed = JSON.parse(output)
          const actual = step.validateJson.field.split('.').reduce((value: any, key) => value?.[key], parsed)
          validationFailed = JSON.stringify(actual) !== JSON.stringify(step.validateJson.expected)
          if (validationFailed) validationReason = `JSON 字段 ${step.validateJson.field} 期望 ${JSON.stringify(step.validateJson.expected)}，实际 ${JSON.stringify(actual)}`
        } catch (error) {
          validationFailed = true
          validationReason = `无法解析 JSON 结果：${(error as Error).message}`
        }
      }
      const reason = timedOut ? `超时（${timeoutMs}ms）` : validationReason ?? (code === 0 ? undefined : `退出码 ${code ?? 'null'}${signal ? `，信号 ${signal}` : ''}`)
      writeFileSync(logPath, `${command}\n${output}`, { mode: 0o600 })
      resolveResult({ name: step.name, state: timedOut || validationFailed ? 'fail' : code === 0 ? 'pass' : step.optional ? 'blocked' : 'fail', command, exitCode: code, signal, durationMs: Date.now() - started, timeoutMs, log: relative(root, logPath), reason })
    })
  })
}

function blockedStep(name: string, reason: string): StepResult { return { name, state: 'blocked', reason } }
function commandStep(name: string, command: string, args: string[], options: Partial<Step> = {}): Step { return { name, command, args, ...options } }
function preparedRuntimeArchive(root: string, platform: string): string | undefined {
  try {
    const lock = JSON.parse(readFileSync(join(root, '.hep-lab/workspace.lock.yaml'), 'utf8'))
    const arch = lock.arch === 'arm64' || lock.arch === 'amd64' ? lock.arch : process.arch === 'arm64' ? 'arm64' : 'amd64'
    const archive = join(platform, '.local/deploy-assets', arch, 'images/dsh-runtime.tar')
    return existsSync(archive) ? archive : undefined
  } catch { return undefined }
}

function suiteSteps(root: string, suite: SuiteName, options: { environment: string, offline: boolean, agent?: string }): { steps: Step[], blocked: StepResult[] } {
  const steps: Step[] = [], blocked: StepResult[] = []
  const platform = join(root, 'harness-engineering-platform')
  const data = join(root, 'manager-workspace/harness-engineering-platform-data')
  const python = pythonExecutable()
  const addNodeTests = (name: string, paths: string[], cwd = root) => {
    const files = nodeTests(root, paths)
    if (!files.length) { blocked.push(blockedStep(name, `未找到可执行测试文件：${paths.join(', ')}`)); return }
    steps.push(commandStep(name, 'node', ['--test', '--test-concurrency=1', ...files], { cwd }))
  }
  if (suite === 'smoke') {
    steps.push(commandStep('workspace-verify', 'node', ['tools/hep-lab-space.mts', 'verify', '--fast'], { validateJson: { field: 'valid', expected: true } }))
    addNodeTests('control-tests', ['tools/test/environment.test.mjs', 'tools/test/package.test.mjs', 'tools/test/repositories.test.mjs', 'tools/test/workspace.test.mjs'])
    const business = join(root, 'manager-workspace/business-agents')
    if (existsSync(join(business, 'tools/check_agents.py'))) steps.push(commandStep('business-check-agents', python, ['tools/check_agents.py'], { cwd: business }))
    else blocked.push(blockedStep('business-check-agents', 'business-agents/tools/check_agents.py 不存在'))
  } else if (suite === 'deploy') {
    if (options.offline) blocked.push(blockedStep('offline-enforcement', 'deploy 套件尚未连接真实 pull_policy/no-pull 部署入口；不会把离线标记当作通过'))
    const deploy = join(platform, 'platform/dsh-deploy')
    if (!existsSync(deploy)) blocked.push(blockedStep('release-plan', '平台 dsh-deploy 不存在'))
    else if (!preparedRuntimeArchive(root, platform)) blocked.push(blockedStep('release-plan', '缺少当前锁定架构的标准 Runtime 镜像归档；部署计划未执行'))
    else steps.push(commandStep('release-plan', deploy, ['release-plan', '--program-root', platform, '--data-root', data, '--environment', options.environment], { timeoutMs: 120_000 }))
    addNodeTests('deploy-tests', ['harness-engineering-platform/platform/deploy/test/deploy.test.mjs', 'harness-engineering-platform/platform/deploy/test/install.test.mjs', 'harness-engineering-platform/platform/deploy/test/verify.test.mjs'], platform)
  } else if (suite === 'image') {
    if (options.offline) {
      blocked.push(blockedStep('offline-enforcement', 'image 套件尚未连接真实 pull_policy/no-pull 部署入口；docker version 不能证明离线启动'))
      steps.push(commandStep('docker-version-offline', 'docker', ['version', '--format', '{{.Server.Version}} {{.Server.Arch}}'], { optional: true }))
    }
    else steps.push(commandStep('docker-version', 'docker', ['version', '--format', '{{.Server.Version}} {{.Server.Arch}}'], { optional: true }))
    const plan = join(platform, 'platform/dsh-deploy')
    if (!preparedRuntimeArchive(root, platform)) blocked.push(blockedStep('image-release-plan', '缺少当前锁定架构的标准 Runtime 镜像归档；镜像计划未执行'))
    else if (existsSync(plan)) steps.push(commandStep('image-release-plan', plan, ['release-plan', '--program-root', platform, '--data-root', data, '--environment', options.environment], { timeoutMs: 120_000 }))
    else blocked.push(blockedStep('image-release-plan', '平台 dsh-deploy 不存在'))
  } else if (suite === 'instance') {
    addNodeTests('instance-tests', ['harness-engineering-platform/platform/test_lifecycle.mjs', 'harness-engineering-platform/platform/test_dsh_platform.mjs', 'harness-engineering-platform/platform/plugin/test/instances-client.test.mjs'], platform)
  } else if (suite === 'harness') {
    addNodeTests('asset-tests', ['harness-engineering-platform/runtime/adapters/dsh-container/test_instance_assets.mjs', 'harness-engineering-platform/runtime/adapters/dsh-container/test_evaluation_source.mjs', 'harness-engineering-platform/platform/deploy/test/agent-assets-update.test.mjs', 'harness-engineering-platform/platform/deploy/test/agent-linked-assets.test.mjs'], platform)
  } else if (suite === 'export') {
    if (!options.agent) blocked.push(blockedStep('agent-export', '独立包测试需要 --agent <智能体ID>'))
    addNodeTests('export-tests', ['harness-engineering-platform/platform/deploy/test/agent-pack.test.mjs', 'harness-engineering-platform/platform/deploy/test/agent-launcher.test.mjs', 'harness-engineering-platform/platform/deploy/test/agent-cleanup.test.mjs'], platform)
  } else if (suite === 'gui') {
    const custom = process.env.HEP_GUI_TEST_CMD
    if (custom) steps.push(commandStep('gui-custom', 'bash', ['-lc', custom], { timeoutMs: 180_000 }))
    else blocked.push(blockedStep('gui', '未配置 HEP_GUI_TEST_CMD；不会把端口或静态脚本当作 GUI 通过'))
  } else if (suite === 'mock') {
    const custom = process.env.HEP_MOCK_SERVICE_TEST_CMD
    if (custom) steps.push(commandStep('mock-service-e2e', 'bash', ['-lc', custom], { timeoutMs: 300_000 }))
    else blocked.push(blockedStep('mock-service-e2e', '未配置 HEP_MOCK_SERVICE_TEST_CMD；不会把本地 Mock 服务进程存在当作业务 E2E 通过'))
  } else if (suite === 'resilience') {
    addNodeTests('resilience-tests', ['harness-engineering-platform/platform/deploy/test/agent-launcher.test.mjs', 'harness-engineering-platform/platform/deploy/test/agent-cleanup.test.mjs', 'harness-engineering-platform/platform/deploy/test/remote-update.test.mjs'], platform)
  }
  return { steps, blocked }
}

function stateFor(results: StepResult[]): ResultState {
  if (results.some(result => result.state === 'fail')) return 'fail'
  if (results.some(result => result.state === 'blocked')) return 'blocked'
  if (results.some(result => result.state === 'inconclusive')) return 'inconclusive'
  return 'pass'
}

export async function runTests(options: { root?: string, suite: SuiteName, report?: string, keepEnv?: boolean, offline?: boolean, timeoutMs?: number, environment?: string, agent?: string }) {
  const root = resolve(options.root ?? rootFromModule)
  const startedAt = now()
  const evidenceDir = resolve(root, options.report ? dirname(options.report) : '.hep-lab/evidence')
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  const suites = options.suite === 'core' ? suiteNames : [options.suite]
  const results: Array<{ suite: SuiteName, state: ResultState, steps: StepResult[] }> = []
  for (const suite of suites) {
    const plan = suiteSteps(root, suite, { environment: options.environment ?? 'lab', offline: Boolean(options.offline), agent: options.agent })
    const stepResults: StepResult[] = [...plan.blocked]
    for (const step of plan.steps) stepResults.push(await runStep(root, step, evidenceDir, options.timeoutMs ?? 180_000))
    results.push({ suite, state: stateFor(stepResults), steps: stepResults })
  }
  const report = {
    schemaVersion: 1,
    command: 'hep-lab-space test',
    suite: options.suite,
    state: stateFor(results.flatMap(result => result.steps)),
    startedAt,
    finishedAt: now(),
    options: { offline: Boolean(options.offline), keepEnv: Boolean(options.keepEnv), environment: options.environment ?? 'lab', agent: options.agent ?? null },
    environment: environmentSnapshot(root),
    cleanup: { automatic: false, policy: options.keepEnv ? 'keep-environment-requested' : 'no-created-environment', note: '当前 runner 只编排已有测试和诊断，不自动创建或清理远程部署环境；真实部署套件必须使用产品清理入口并留存回执。' },
    results,
  }
  const jsonPath = resolve(root, options.report ?? join('.hep-lab/evidence', `test-${Date.now()}.json`))
  mkdirSync(dirname(jsonPath), { recursive: true, mode: 0o700 })
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  const htmlPath = jsonPath.replace(/\.json$/i, '.html')
  const escaped = JSON.stringify(report).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  writeFileSync(htmlPath, `<!doctype html><meta charset="utf-8"><title>hep-lab test ${options.suite}</title><pre>${escaped}</pre>\n`, { mode: 0o600 })
  return { ...report, report: { json: relative(root, jsonPath), html: relative(root, htmlPath), evidence: relative(root, evidenceDir) } }
}

export function isSuite(value: string | undefined): value is SuiteName { return Boolean(value && (value === 'core' || suiteNames.includes(value as SuiteName))) }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const suite = process.argv[2]
  if (!isSuite(suite)) { console.error(`用法：runner.mts <${['core', ...suiteNames].join('|')}>`); process.exitCode = 2 }
  else runTests({ suite }).then(result => { console.log(JSON.stringify(result, null, 2)); if (result.state === 'fail') process.exitCode = 1; else if (result.state === 'blocked' || result.state === 'inconclusive') process.exitCode = 2 }).catch(error => { console.error(error); process.exitCode = 1 })
}
