import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, globSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { repositoryPaths, status as workspaceStatus, verify as verifyWorkspace } from '../hep-lab-space.mts'
import { managerHome } from '../../harness-engineering-platform/platform/manager-home.mts'

export const suiteNames = ['smoke', 'unit', 'voice', 'store', 'python', 'node', 'deploy', 'image', 'instance', 'harness', 'export', 'gui', 'browser', 'mock', 'mcp', 'compositions', 'composition-runtime', 'assistant', 'agents', 'resilience', 'research-journeys'] as const
type SuiteName = (typeof suiteNames)[number] | 'core' | 'journeys'
const userJourneys = {
  A: ['smoke', 'deploy', 'store', 'resilience'],
  B: ['instance', 'gui', 'image', 'agents'],
  C: ['harness', 'assistant'],
  D: ['deploy', 'compositions', 'composition-runtime', 'assistant'],
  E: ['research-journeys', 'browser'],
  F: ['research-journeys', 'harness'],
  G: ['research-journeys', 'export'],
} as const satisfies Record<string, readonly (typeof suiteNames)[number][]>
type ResultState = 'pass' | 'fail' | 'blocked' | 'inconclusive'
type Step = { name: string, command: string, args: string[], cwd?: string, timeoutMs?: number, env?: Record<string, string>, optional?: boolean, blockedExitCode?: number, inconclusiveExitCode?: number, validateJson?: { field: string, expected: unknown } }
type StepResult = { name: string, state: ResultState, command?: string, exitCode?: number | null, signal?: string | null, durationMs?: number, timeoutMs?: number, log?: string, reason?: string }

const rootFromModule = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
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
    const log = openSync(logPath, 'w', 0o600)
    writeSync(log, `${command}\n`)
    let timedOut = false
    const childEnvironment = { ...process.env, ...step.env }
    const processScope = randomUUID()
    childEnvironment.HEP_TEST_PROCESS_SCOPE = processScope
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
    const child = spawn(executable, step.args, {
      cwd,
      env: childEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const append = (chunk: Buffer) => writeSync(log, chunk)
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    const descendants = new Map<number, string>()
    const processState = (pid: number) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
        return { start: fields[19] }
      } catch { return undefined }
    }
    const childStartedAt = child.pid && process.platform === 'linux' ? processState(child.pid)?.start : undefined
    const collectDescendants = () => {
      if (process.platform !== 'linux') return
      const marker = Buffer.from(`\0HEP_TEST_PROCESS_SCOPE=${processScope}\0`)
      for (const name of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
        const pid = Number(name)
        try {
          if (statSync(`/proc/${pid}`).uid !== process.getuid!()) continue
          const before = processState(pid)
          const environment = readFileSync(`/proc/${pid}/environ`)
          if (!before?.start || !Buffer.concat([Buffer.from([0]), environment]).includes(marker)) continue
          if (processState(pid)?.start === before.start) descendants.set(pid, before.start)
        } catch { /* 退出、权限变化及未继承标识的外部进程不作为本步骤所有。 */ }
      }
    }
    const signalTree = (signal: NodeJS.Signals) => {
      collectDescendants()
      try {
        if (process.platform === 'linux' && child.pid) {
          if (childStartedAt && processState(child.pid)?.start === childStartedAt) process.kill(-child.pid, signal)
        } else if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      for (const [pid, start] of descendants) if (processState(pid)?.start === start) {
        try { process.kill(pid, signal) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
    }
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => { timedOut = true; signalTree('SIGTERM'); killTimer = setTimeout(() => signalTree('SIGKILL'), 3000); killTimer.unref() }, timeoutMs)
    let spawnError: Error | undefined
    child.once('error', error => {
      spawnError = error
      writeSync(log, `${error.stack ?? error.message}\n`)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (timedOut) signalTree('SIGKILL')
      closeSync(log)
      let validationFailed = false
      let validationReason: string | undefined
      if (!timedOut && code === 0 && step.validateJson) {
        try {
          const parsed = JSON.parse(readFileSync(logPath, 'utf8').slice(command.length + 1))
          const actual = step.validateJson.field.split('.').reduce((value: any, key) => value?.[key], parsed)
          validationFailed = JSON.stringify(actual) !== JSON.stringify(step.validateJson.expected)
          if (validationFailed) validationReason = `JSON 字段 ${step.validateJson.field} 期望 ${JSON.stringify(step.validateJson.expected)}，实际 ${JSON.stringify(actual)}`
        } catch (error) {
          validationFailed = true
          validationReason = `无法解析 JSON 结果：${(error as Error).message}`
        }
      }
      const reason = timedOut ? `超时（${timeoutMs}ms）` : spawnError?.message ?? validationReason ?? (code === 0 ? undefined : `退出码 ${code ?? 'null'}${signal ? `，信号 ${signal}` : ''}`)
      resolveResult({ name: step.name, state: timedOut || validationFailed ? 'fail' : code === 0 ? 'pass' : code === step.blockedExitCode || step.optional ? 'blocked' : code === step.inconclusiveExitCode ? 'inconclusive' : 'fail', command, exitCode: code, signal, durationMs: Date.now() - started, timeoutMs, log: relative(root, logPath), reason })
    })
  })
}

function blockedStep(name: string, reason: string): StepResult { return { name, state: 'blocked', reason } }
function commandStep(name: string, command: string, args: string[], options: Partial<Step> = {}): Step { return { name, command, args, ...options } }
function registeredTestPaths(repository: string, suite: string) {
  const registryPath = join(repository, '.hep/checks.json')
  if (!existsSync(registryPath)) return []
  const patterns: string[] = JSON.parse(readFileSync(registryPath, 'utf8')).test_suites?.[suite] ?? []
  return globSync(patterns, { cwd: repository }).sort().map(path => join(repository, path))
}
function reportBrowserStep(platform: string, data: string, business: string, arch: string) {
  const tools = join(platform, 'runtime/adapters/dsh-container/browser-tools.mts')
  const image = JSON.parse(execFileSync(nodeExecutable(), [tools, 'inspect-tools', '--arch', arch, '--json'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  if (!image.id) throw new Error('缺少锁定的 L2 浏览器镜像')
  const files = registeredTestPaths(platform, 'test-report-browser').map(path => realpathSync(path))
  const dataRoot = realpathSync(data)
  if (!files.length || files.some(path => !path.startsWith(dataRoot + '/'))) throw new Error('浏览器报告测试须来自登记所在的数据仓')
  const targets = files.map((_, index) => `/reports/${index}.test.mjs`)
  const reportMounts = [
    ['@hep-extension/report-advice', 'HEP_REPORT_ADVICE_SHA256', 'advice.mjs'],
    ['@hep-extension/inspection-report', 'HEP_INSPECTION_REPORT_SHA256', 'inspection-report.mjs'],
    ['@hep-extension/inspection-operations', 'HEP_INSPECTION_OPERATIONS_SHA256', 'inspection-operations.mjs'],
    ['@hep-extension/report-document', 'HEP_REPORT_DOCUMENT_SHA256', 'report-document.mjs'],
  ].flatMap(([name, key, file]) => {
    const leaf = JSON.parse(execFileSync(nodeExecutable(), [join(platform, 'platform/extensions/business-module.mts'), data, name], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HARNESS_BUSINESS_AGENTS_ROOT: business },
    }))
    return ['--env', `${key}=${leaf.sha256}`, '--mount', `type=bind,src=${leaf.file},dst=/business-report/${file},readonly`]
  })
  return commandStep('report-browser-fixtures', 'docker', ['run', '--rm', '--pull', 'never', '--platform', `linux/${arch}`,
    '--network', 'none', '--read-only', '--shm-size', '256m', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--env', 'HOME=/tmp', '--env', 'HARNESS_BROWSER_EXECUTABLE=/usr/bin/chromium',
    '--env', 'HARNESS_BROWSER_MODULE=/opt/dsh/apps/web/node_modules/playwright/index.mjs',
    '--env', 'NODE_OPTIONS=--import=/report-advice-loader.mjs',
    ...reportMounts,
    '--mount', `type=bind,src=${join(platform, 'platform/testkit/report-advice-loader.mjs')},dst=/report-advice-loader.mjs,readonly`,
    ...files.flatMap((file, index) => ['--mount', `type=bind,src=${file},dst=${targets[index]},readonly`]),
    image.id, '--test', ...targets],
  { timeoutMs: 120_000 })
}
function suiteSteps(root: string, suite: SuiteName, options: { environment: string, evidenceDir: string, agent?: string, release?: string, runtimeImage?: string, includeMcp?: boolean, journeyTarget?: string, exactBatch?: boolean }): { steps: Step[], blocked: StepResult[] } {
  const steps: Step[] = [], blocked: StepResult[] = []
  const platform = join(root, repositoryPaths.platform)
  const data = join(root, repositoryPaths.data)
  const business = join(root, repositoryPaths.business_agents)
  const compositionFixtureLoader = join(platform, 'platform/plugin/src/mcp/composition-fixtures.mjs')
  const python = pythonExecutable()
  const addNodeTests = (name: string, paths: string[], cwd = root, options: Pick<Partial<Step>, 'env' | 'timeoutMs'> = {}, imports: string[] = []) => {
    const files = nodeTests(root, paths)
    if (!files.length) { blocked.push(blockedStep(name, `未找到可执行测试文件：${paths.join(', ')}`)); return }
    steps.push(commandStep(name, 'node', [...imports.flatMap(path => ['--import', path]), '--test', '--test-concurrency=1', ...files], { cwd, ...options }))
  }
  if (suite === 'smoke') {
    steps.push(commandStep('workspace-verify', 'node', ['tools/hep-lab-space.mts', 'verify', '--fast'], { validateJson: { field: 'valid', expected: true } }))
    const registryPath = join(rootFromModule, '.hep/checks.json')
    const patterns: string[] = JSON.parse(readFileSync(registryPath, 'utf8')).test_suites.smoke
    addNodeTests('control-tests', globSync(patterns, { cwd: root }).sort(), root, { timeoutMs: 900_000 })
    if (existsSync(join(business, 'tools/check_agents.py'))) steps.push(commandStep('business-check-agents', 'bash', [join(root, 'tools/test/python.sh'), '--run', 'python3', 'tools/check_agents.py', '--active-only'], { cwd: business }))
    else blocked.push(blockedStep('business-check-agents', 'business-agents/tools/check_agents.py 不存在'))
  } else if (suite === 'unit') {
    steps.push(commandStep('platform-unit-tests', join(platform, 'platform/test.sh'), ['test-unit'], { cwd: platform, timeoutMs: 30_000 }))
    steps.push(commandStep('platform-composition-tests', join(platform, 'platform/test.sh'), ['test-composition-contract'],
      { cwd: platform, env: { HARNESS_PROGRAM_ROOT: platform, HARNESS_ASSET_ROOT: data } }))
    addNodeTests('composition-contract-tests', registeredTestPaths(data, 'unit'), data,
      { env: { HARNESS_PROGRAM_ROOT: platform, HARNESS_ASSET_ROOT: data }, timeoutMs: 30_000 }, [compositionFixtureLoader])
  } else if (suite === 'voice') {
    addNodeTests('voice-local-tests', registeredTestPaths(business, 'voice'), business,
      { env: { HARNESS_PROGRAM_ROOT: platform, HARNESS_ASSET_ROOT: data, HEP_TEST_STANDARD_NODE: '1' }, timeoutMs: 30_000 }, [compositionFixtureLoader])
  } else if (suite === 'store') {
    steps.push(commandStep('postgres-integration-tests', join(platform, 'platform/test.sh'), ['test-store'],
      { cwd: platform, timeoutMs: 600_000, blockedExitCode: 2 }))
  } else if (suite === 'python') {
    steps.push(commandStep('python-tests', 'bash', ['tools/test/python.sh'], { timeoutMs: 3_600_000 }))
  } else if (suite === 'node') {
    steps.push(commandStep('plugin-typecheck', join(platform, 'platform/test.sh'), ['check'], { timeoutMs: 120_000 }))
    steps.push(commandStep('plugin-tests', 'bash', ['tools/test/python.sh', '--run', join(platform, 'platform/test.sh'), 'test-plugin'], { timeoutMs: 1_800_000 }))
    steps.push(commandStep('deploy-node-tests', 'bash', ['tools/test/python.sh', '--run', join(platform, 'platform/test.sh'), 'test-deploy'], { timeoutMs: 900_000 }))
    steps.push(commandStep('runtime-node-tests', 'bash', ['tools/test/python.sh', '--run', join(platform, 'platform/test.sh'), 'test-runtime', ...(options.runtimeImage ? ['--image', options.runtimeImage] : [])], { timeoutMs: 300_000 }))
    steps.push(commandStep('research-node-tests', 'bash', ['tools/test/python.sh', '--run', join(platform, 'platform/test.sh'), 'test-research'], { timeoutMs: 600_000 }))
    steps.push(commandStep('business-tests', 'bash', [join(root, 'tools/test/python.sh'), '--run', join(root, 'manager-workspace/business-agents/tools/with-env.sh'), 'pnpm', 'test'], { cwd: join(root, 'manager-workspace/business-agents'), timeoutMs: 900_000 }))
  } else if (suite === 'deploy' || suite === 'mcp') {
    if (options.exactBatch && !options.release) return { steps, blocked: [blockedStep('offline-zip-install-e2e', '七条旅程验收须指定当批 --release')] }
    steps.push(commandStep('offline-zip-install-e2e', 'node', ['tools/test/deploy.mts', '--output', join(options.evidenceDir, 'offline-install'),
      ...(suite === 'mcp' || options.includeMcp ? ['--mcp'] : []), ...(options.release ? ['--release', options.release] : []),
      ...(options.exactBatch ? ['--match-environment', options.environment] : [])], { timeoutMs: 3_600_000, blockedExitCode: 2 }))
    const deploy = join(platform, 'platform/dsh-deploy')
    if (!existsSync(deploy)) blocked.push(blockedStep('release-plan', '平台 dsh-deploy 不存在'))
    else steps.push(commandStep('release-plan', deploy, ['release-plan', '--program-root', platform, '--data-root', data, '--environment', options.environment], { timeoutMs: 120_000 }))
    addNodeTests('deploy-tests', ['harness-engineering-platform/platform/deploy/test/deploy.test.mjs', 'harness-engineering-platform/platform/deploy/test/install.test.mjs', 'harness-engineering-platform/platform/deploy/test/verify.test.mjs'], platform)
  } else if (suite === 'image') {
    steps.push(commandStep('runtime-image-e2e', 'node', ['tools/test/image.mts'], { timeoutMs: 1_800_000 }))
  } else if (suite === 'instance') {
    steps.push(commandStep('cross-workspace-instance-ports-e2e', 'node', ['tools/test/instance-ports.mts'], { timeoutMs: 600_000 }))
    addNodeTests('instance-tests', ['harness-engineering-platform/platform/test_lifecycle.mjs', 'harness-engineering-platform/platform/test_dsh_platform.mjs', 'harness-engineering-platform/platform/plugin/test/instances-client.test.mjs'], platform)
  } else if (suite === 'harness') {
    steps.push(commandStep('harness-native-reload-e2e', 'node', ['tools/test/harness.mts', '--mode', 'harness',
      ...(options.runtimeImage ? ['--image', options.runtimeImage] : [])], { timeoutMs: 900_000 }))
    addNodeTests('asset-tests', ['harness-engineering-platform/runtime/adapters/dsh-container/test_instance_assets.mjs', 'harness-engineering-platform/runtime/adapters/dsh-container/test_mcp_fixture.mjs', 'harness-engineering-platform/platform/deploy/test/agent-assets-update.test.mjs', 'harness-engineering-platform/platform/deploy/test/agent-linked-assets.test.mjs'], platform)
  } else if (suite === 'export') {
    steps.push(commandStep('agent-export-browser-e2e', 'node', ['tools/test/gui.mts', options.agent ?? 'security-operations-expert', '--export'], { timeoutMs: 900_000 }))
    addNodeTests('export-tests', ['harness-engineering-platform/platform/deploy/test/agent-pack.test.mjs', 'harness-engineering-platform/platform/deploy/test/agent-launcher.test.mjs', 'harness-engineering-platform/platform/deploy/test/agent-cleanup.test.mjs'], platform)
  } else if (suite === 'gui') {
    steps.push(commandStep('gui-browser-e2e', 'node', ['tools/test/gui.mts', ...(options.agent ? [options.agent] : [])], { timeoutMs: 900_000 }))
  } else if (suite === 'browser') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    try { steps.push(reportBrowserStep(platform, data, business, arch)) }
    catch (error) { blocked.push(blockedStep('report-browser-fixtures', `无法准备报告浏览器夹具：${(error as Error).message}`)) }
    try {
      const identity = options.runtimeImage ? { tag: options.runtimeImage } : JSON.parse(execFileSync(python, [join(platform, 'runtime/adapters/dsh-container/source_contract.py'), '--image-identity-for', `linux/${arch}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
      if (typeof identity.tag !== 'string' || !identity.tag) throw new Error('标准 Runtime 未提供镜像标识')
      steps.push(commandStep('browser-tool-e2e', 'node', ['--test', 'test/assistant-browser.test.mjs'], {
        cwd: join(platform, 'platform/plugin'), env: { HEP_BROWSER_TEST_IMAGE: identity.tag }, timeoutMs: 300_000,
      }))
    } catch (error) { blocked.push(blockedStep('browser-tool-e2e', `无法选择标准 Runtime：${(error as Error).message}`)) }
  } else if (suite === 'mock') {
    steps.push(commandStep('mock-service-e2e', 'node', ['tools/test/mock.mts'], { timeoutMs: 600_000 }))
  } else if (suite === 'compositions') {
    steps.push(commandStep('compositions-e2e', 'node', ['tools/test/compositions.mts', '--gui'], { timeoutMs: 900_000, blockedExitCode: 2 }))
  } else if (suite === 'composition-runtime') {
    steps.push(commandStep('composition-runtime-tests', join(platform, 'platform/test.sh'), ['test-composition-runtime'],
      { cwd: platform, env: { HARNESS_PROGRAM_ROOT: platform, HARNESS_ASSET_ROOT: data }, timeoutMs: 600_000, blockedExitCode: 2 }))
  } else if (suite === 'assistant') {
    steps.push(commandStep('assistant-e2e', 'node', ['tools/test/assistant.mts', ...(options.agent ? ['--agent', options.agent] : [])], { timeoutMs: 900_000 }))
    steps.push(commandStep('assistant-write-e2e', 'node', ['tools/test/assistant.mts', '--write-fixture'], { timeoutMs: 900_000 }))
  } else if (suite === 'agents') {
    steps.push(commandStep('business-agents-e2e', 'node', ['tools/test/agents.mts', ...(options.agent ? ['--agent', options.agent] : [])], { timeoutMs: 3_600_000 }))
  } else if (suite === 'research-journeys') {
    if (!options.journeyTarget) blocked.push(blockedStep('research-journeys-e2e', '缺少 --journey-target 指定的本机隔离平台与固定研究输入'))
    else steps.push(commandStep('research-journeys-e2e', 'node', ['tools/test/research-journeys.mts', '--target', resolve(root, options.journeyTarget),
      '--output', join(options.evidenceDir, 'research-journeys')], { timeoutMs: 7_200_000, blockedExitCode: 2, inconclusiveExitCode: 3 }))
  } else if (suite === 'resilience') {
    steps.push(commandStep('platform-fault-matrix', join(platform, 'platform/hep'),
      ['test', 'resilience', '--json', '--report', join(options.evidenceDir, 'platform-resilience.json')], {
        cwd: platform, timeoutMs: 900_000, env: options.runtimeImage ? { HARNESS_TEST_DSH_IMAGE: options.runtimeImage } : undefined,
      }))
    steps.push(commandStep('native-resilience-e2e', 'node', ['tools/test/harness.mts', '--mode', 'resilience',
      ...(options.runtimeImage ? ['--image', options.runtimeImage] : [])], { timeoutMs: 900_000 }))
    addNodeTests('resilience-tests', ['harness-engineering-platform/platform/deploy/test/agent-launcher.test.mjs', 'harness-engineering-platform/platform/deploy/test/agent-cleanup.test.mjs', 'harness-engineering-platform/platform/deploy/test/remote-update.test.mjs'], platform)
  }
  return { steps, blocked }
}

function stateFor(results: readonly { state: ResultState }[]): ResultState {
  if (results.some(result => result.state === 'fail')) return 'fail'
  if (results.some(result => result.state === 'blocked')) return 'blocked'
  if (results.some(result => result.state === 'inconclusive')) return 'inconclusive'
  return 'pass'
}

const onlineJourneySuites = new Set<SuiteName>(['agents', 'assistant', 'compositions', 'export', 'gui', 'image', 'research-journeys'])

async function journeyEnvironment(root: string, input: string | undefined): Promise<Record<string, string>> {
  if (!input) throw new Error('线上旅程步骤缺少 --journey-target 指定的本机隔离平台')
  const target = JSON.parse(readFileSync(resolve(root, input), 'utf8'))
  if (!isAbsolute(target.program || '') || !isAbsolute(target.data || '')) throw new Error('隔离程序根和数据根需使用绝对路径')
  const program = realpathSync(target.program), data = realpathSync(target.data)
  const managerWorkspace = dirname(data), business = realpathSync(join(managerWorkspace, 'business-agents'))
  const workspace = JSON.parse(readFileSync(join(data, 'workspace.json'), 'utf8')).id
  const defaultData = join(root, repositoryPaths.data)
  const defaultWorkspace = join(defaultData, 'workspace.json')
  if (!workspace || workspace !== target.workspace || existsSync(defaultData) && data === realpathSync(defaultData)
    || existsSync(defaultWorkspace) && workspace === JSON.parse(readFileSync(defaultWorkspace, 'utf8')).id) {
    throw new Error('运行目标需要与验收登记一致的独立数据根')
  }
  const { managedState, ownsPort } = await import('../../harness-engineering-platform/platform/lifecycle.mts')
  const state = managedState(data, program)
  const base = new URL(target.base)
  const bridge = networkInterfaces().docker0?.find(item => item.family === 'IPv4' && !item.internal)?.address
  if (!state || state.phase !== 'running' || !['127.0.0.1', bridge].includes(base.hostname) || base.protocol !== 'http:'
    || base.href !== new URL(state.publicUrl ?? state.url).href || !ownsPort(state.pid, state.host, state.port)) {
    throw new Error('隔离平台地址、启动状态或监听进程与目标不符')
  }
  const profile = join(managerHome(data), 'profiles/harness-platform/cordis.patch.yml')
  const profileText = existsSync(profile) ? readFileSync(profile, 'utf8') : ''
  if (!/- id:\s*hmr\b[\s\S]*?disabled:\s*true/m.test(profileText)) {
    throw new Error('验收 Profile 必须关闭 HMR，避免宿主文件监视器耗尽；请先在 cordis.patch.yml 禁用 hmr')
  }
  if (state.log && existsSync(state.log)) {
    const tail = readFileSync(state.log, 'utf8').split('\n').slice(-160).join('\n')
    if (/ENOSPC: System limit for number of file watchers|startup failed: 1 required plugin did not activate/.test(tail)) {
      throw new Error('平台最近启动日志仍含文件监视器耗尽或必需插件未激活，不能开始旅程验收')
    }
  }
  const head = (path: string) => execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim()
  if (head(program) !== head(join(root, repositoryPaths.platform)) || head(business) !== head(join(root, repositoryPaths.business_agents))) {
    throw new Error('隔离平台的程序或业务基线与本次验收工作区提交不符')
  }
  return { HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: data, HEP_DATA_ROOT: data,
    HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace }
}

export async function runTests(options: { root?: string, suite: SuiteName, report?: string, timeoutMs?: number, environment?: string, agent?: string, release?: string, runtimeImage?: string, journeyTarget?: string }) {
  if (options.release && !['core', 'deploy', 'mcp', 'journeys'].includes(options.suite)) throw new Error('--release 仅用于 deploy、mcp、core 或 journeys 套件')
  const root = resolve(options.root ?? rootFromModule)
  const startedAt = now()
  const reportPath = resolve(root, options.report ?? join('.hep-lab/evidence', `test-${Date.now()}.json`))
  const jsonPath = /\.json$/i.test(reportPath) ? reportPath : `${reportPath}.json`
  const evidenceDir = `${jsonPath.replace(/\.json$/i, '')}.logs`
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  const exactBatch = options.suite === 'journeys'
  const suites = exactBatch ? [...new Set(Object.values(userJourneys).flat())] : options.suite === 'core'
    ? suiteNames.filter(suite => suite !== 'mcp' && (suite !== 'store' || Boolean(process.env.HEP_TEST_POSTGRES_IMAGE)))
    : [options.suite]
  const results: Array<{ suite: SuiteName, state: ResultState, steps: StepResult[] }> = []
  for (const suite of suites) {
    let isolatedEnvironment: Record<string, string> | undefined
    if (exactBatch && onlineJourneySuites.has(suite)) {
      try { isolatedEnvironment = await journeyEnvironment(root, options.journeyTarget) }
      catch (error) {
        results.push({ suite, state: 'blocked', steps: [blockedStep(`${suite}-target`, (error as Error).message)] })
        continue
      }
    }
    const agent = (exactBatch || options.suite === 'core') && suite === 'agents' ? undefined : options.agent
    const plan = suiteSteps(root, suite, { environment: options.environment ?? 'lab', agent, release: options.release, runtimeImage: options.runtimeImage,
      evidenceDir, includeMcp: exactBatch || options.suite === 'core', journeyTarget: options.journeyTarget, exactBatch })
    const stepResults: StepResult[] = [...plan.blocked]
    for (const step of plan.steps) stepResults.push(await runStep(root, { ...step,
      ...(isolatedEnvironment ? { env: { ...step.env, ...isolatedEnvironment } } : {}),
      timeoutMs: options.timeoutMs ?? step.timeoutMs }, evidenceDir, 180_000))
    results.push({ suite, state: stateFor(stepResults), steps: stepResults })
  }
  let research: Record<string, { state: ResultState }> = {}
  if (exactBatch) {
    const file = join(evidenceDir, 'research-journeys', 'result.json')
    try {
      const evidence = JSON.parse(readFileSync(file, 'utf8'))
      if (evidence.finishedAt) research = evidence.journeys ?? {}
    } catch { /* 保留进程的失败或受阻状态。 */ }
  }
  const journeys = exactBatch ? Object.fromEntries(Object.entries(userJourneys).map(([id, suites]) => {
    const steps = results.filter(result => (suites as readonly string[]).includes(result.suite)).flatMap(result => result.steps)
    if (research[id] && ['pass', 'fail', 'blocked', 'inconclusive'].includes(research[id].state)) {
      const index = steps.findIndex(step => step.name === 'research-journeys-e2e')
      if (index >= 0) steps[index] = { ...steps[index], state: research[id].state }
    }
    return [id, { suites, state: stateFor(steps) }]
  })) : undefined
  const report = {
    schemaVersion: 1,
    command: 'hep-lab-space test',
    suite: options.suite,
    state: stateFor(journeys ? Object.values(journeys) : results.flatMap(result => result.steps)),
    startedAt,
    finishedAt: now(),
    options: { offlineInstall: ['core', 'deploy', 'mcp', 'journeys'].includes(options.suite), environment: options.environment ?? 'lab', agent: options.agent ?? null, release: options.release ?? null, runtimeImage: options.runtimeImage ?? null },
    environment: environmentSnapshot(root),
    cleanup: { policy: 'driver-owned', note: '真实驱动经产品入口清理自己的实例并记录 HOME、会话与未清理对象，远端安装保留。超时终止步骤进程组及继承该步骤标识的本 UID 本地进程；容器、远端和主动清空环境的服务由驱动按回执清理。' },
    results,
    ...(journeys ? { journeys } : {}),
  }
  mkdirSync(dirname(jsonPath), { recursive: true, mode: 0o700 })
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  const htmlPath = jsonPath.replace(/\.json$/i, '.html')
  const escaped = JSON.stringify(report).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  writeFileSync(htmlPath, `<!doctype html><meta charset="utf-8"><title>hep-lab test ${options.suite}</title><pre>${escaped}</pre>\n`, { mode: 0o600 })
  const summaryPath = jsonPath.replace(/\.json$/i, '.summary.md')
  const summary = [
    '# 平台验收摘要', '',
    `套件 \`${report.suite}\` 的结果为 \`${report.state}\`。`,
    `本次运行从 \`${report.startedAt}\` 至 \`${report.finishedAt}\`。`,
    `来源报告 SHA-256 为 \`${sha256(jsonPath)}\`。`, '',
    '| 套件 | 结果 | 通过 | 失败 | 受阻 | 证据不足 |',
    '|---|---|---:|---:|---:|---:|',
    ...report.results.map(result => {
      const counts = (['pass', 'fail', 'blocked', 'inconclusive'] as const)
        .map(state => result.steps.filter(step => step.state === state).length)
      return `| ${result.suite} | ${result.state} | ${counts.join(' | ')} |`
    }),
    ...('journeys' in report && report.journeys ? ['', '| 旅程 | 实际结果 | 套件 |', '|---|---|---|',
      ...Object.entries(report.journeys).map(([id, row]) => `| ${id} | ${row.state} | ${row.suites.join('、')} |`)] : []),
    '', '具体来源版本、前提及各步骤证据见同次 JSON 报告。', '',
  ].join('\n')
  writeFileSync(summaryPath, summary, { mode: 0o600 })
  return { ...report, report: { json: relative(root, jsonPath), html: relative(root, htmlPath), summary: relative(root, summaryPath), evidence: relative(root, evidenceDir) } }
}

export function isSuite(value: string | undefined): value is SuiteName { return value === 'core' || value === 'journeys' || suiteNames.some(suite => suite === value) }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const suite = process.argv[2]
  if (!isSuite(suite)) { console.error(`用法：runner.mts <${['core', 'journeys', ...suiteNames].join('|')}>`); process.exitCode = 2 }
  else runTests({ suite }).then(result => { console.log(JSON.stringify(result, null, 2)); if (result.state === 'fail') process.exitCode = 1; else if (result.state === 'blocked' || result.state === 'inconclusive') process.exitCode = 2 }).catch(error => { console.error(error); process.exitCode = 1 })
}
