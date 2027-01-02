import { persistentOutput, testScratch, writePersistentOutput } from '../tools/storage.mts'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, globSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { repositoryPathsFor, status as workspaceStatus, verifyWorkspaceLayout } from '../tools/hep-lab-space.mts'
import { readWorkspaceLock } from '../tools/workspace-lock.mts'
import { publicOutput } from '../tools/package.mts'
import { managerHome } from '../harness-engineering-platform/packages/host/hep-context/contracts/manager-home.ts'
import { journeyAgentId, journeyContract as userJourneys, journeyContractVersion, type JourneyDefinition, type JourneyId } from './journey-deep.mts'
import { baselineJourneyCheckpoints, checkpointEvidence, configurationCheckpoints, feedbackJourneyCheckpoints, harnessJourneyCheckpoints, harnessReloadCheckpoint, installationCheckpoints, instanceJourneyCheckpoints, instanceLifecycleCheckpoint, journeyHandoffFields, optimizationJourneyCheckpoints, readBaselineHandoff, readConfigurationHandoff, readFeedbackHandoff, readHarnessHandoff, readInstanceHandoff, readOptimizationHandoff, readPassedJourneyReport, resultStates,
  validateCheckpointReceipts, verifiedPlatformArchive, verifyJourneyChainHandoff, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { readRegressionHandoff, regressionJourneyCheckpoints } from './regression-journey-handoff.mts'
import { readVariantHandoff, variantJourneyCheckpoints } from './variant-journey-handoff.mts'
import { readDeliveryHandoff, deliveryJourneyCheckpoints } from './delivery-journey-handoff.mts'
import { readOperationsHandoff, operationsJourneyCheckpoints } from './operations-journey-handoff.mts'
import { readEvolutionHandoff, evolutionJourneyCheckpoints } from './evolution-journey-handoff.mts'
import { journeyContract as coreJourneys, journeyContractVersion as currentVersion } from './journey-contract.mts'
import { verifyCoreProof } from './journey-proof.mts'
import { installedRepositoryLayout, readJourneyPluginRelease, verifyJourneyInstallationSources } from './journey-layout.mts'
import { executeStage, persist } from './journey-stage.mts'
import { openJourneyProgress } from './journey-progress.mts'
import type { ChainPhase } from './journey-chain-resume.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { readJourneyMcpSnapshot, switchJourneyMcpAddresses } from './journey-mcp-addresses.mts'

import { suiteNames } from './suite-names.mts'

export { suiteNames }
type SuiteName = (typeof suiteNames)[number] | 'core' | 'journeys'
const researchJourneyIds = ['05', '06', '07', '08', '09'] as const
type ResearchReceipt = { state: ResultState; reason?: string; checkpoints: CheckpointReceipt[] }
type InstallCandidatePreparer = typeof import('./journey-install-candidate.mts').prepareInstallCandidate
type RunIdentity = { id: string; startedAt: string; inputSha256: string }
type Step = { idle?: boolean, name: string, command: string, args: string[], cwd?: string, timeoutMs?: number, env?: Record<string, string>, optional?: boolean, blockedExitCode?: number, inconclusiveExitCode?: number, validateJson?: { field: string, expected: unknown } }
type StepResult = { name: string, state: ResultState, command?: string, exitCode?: number | null, signal?: string | null, durationMs?: number, timeoutMs?: number, log?: string, reason?: string }
type SuiteResult = { suite: SuiteName | 'configuration', state: ResultState, steps: StepResult[] }
type TestProgress = (message: string) => void

export function writeTestProgress(message: string): void {
  const line = stripVTControlCharacters(message).replace(/[\p{Cc}\u2028\u2029]/gu, ' ')
  process.stderr.write(`hep-lab test ${line}\n`)
}

const resultLabels: Record<ResultState, string> = { pass: '通过', fail: '失败', blocked: '受阻', inconclusive: '证据不足' }
const installLabels = new Map([
  ['流式计算ZIP摘要', '校验安装包摘要'],
  ['release-checksum', '校验安装包摘要'],
  ['zip-content', '核对安装包内容、架构和版本'],
  ['docker-ready', '检查 Docker 和 Compose'],
  ['offline-install', '执行离线安装'],
  ['install-extract', '解压安装介质'],
  ['install-verify', '核对文件摘要和目标架构'],
  ['install-files', '安装平台程序、工作区与配置'],
  ['install-runtime', '安装离线依赖'],
  ['install-image', '准备标准 Runtime 镜像'],
  ['install-prepare', '配置平台运行环境'],
  ['install-database', '初始化私有 PostgreSQL'],
  ['platform-start', '启动私有平台'],
  ['platform-stop', '停止私有平台'],
  ['platform-restart', '重启私有平台'],
  ['process-recovery', '验证平台进程故障恢复'],
  ['database-recovery', '验证 PostgreSQL 故障恢复'],
  ['private-postgres-stop', '模拟 PostgreSQL 故障'],
  ['private-postgres-recover', '恢复 PostgreSQL'],
  ['installation-handoff', '核对安装交接'],
  ['stop-private-postgres', '清理私有 PostgreSQL'],
])
const configurationLabels = new Map([
  ['resume-installation', '恢复 01 的私有平台和 PostgreSQL'],
  ['image-and-assistant', '核对标准镜像与管理助手'],
  ['models-and-mcp', '配置模型、MCP 服务与分组'],
  ['access-and-runtime', '验证权限与运行参数'],
  ['live-probes', '验证真实模型请求和 MCP 工具调用'],
  ['configuration-handoff', '生成配置交接回执'],
])
const instanceLabels = new Map([
  ['selection-and-preview', '核对业务智能体来源并预览创建'],
  ['instance-lifecycle', '创建实例并验证启停重启'],
  ['native-business-session', '在实例原生会话执行真实业务任务'],
  ['instance-handoff', '生成业务实例交接回执'],
])
const harnessLabels = new Map([
  ['author-and-readback', '预览、保存并回读 Harness 资产'],
  ['build-and-reload', '构建 Harness 并核对重载及重启'],
  ['debug-and-recover', '验证失败恢复和原生业务效果'],
  ['candidate-and-evaluation', '冻结版本和初始评测用例'],
  ['restore-original-harness', '回查执行回执并恢复原 Harness'],
])
const baselineLabels = new Map([
  ['coverage-and-freeze', '核对适用用例覆盖并冻结评测输入'],
  ['full-baseline', '执行全部适用用例并核对封存结果'],
  ['repeated-submit', '复查重复提交的原 Run 回执'],
  ['evidence-and-review', '核对逐用例原始证据并独立复核'],
  ['baseline-handoff', '生成基线、覆盖缺口和试用交接'],
])
const feedbackLabels = new Map([
  ['native-feedback', '在开发实例核对原生评分、所选轮次和轨迹'],
  ['confirm-and-persist', '核对业务确认与正式用例回读'],
  ['coverage-and-split', '核对新增覆盖、开发集和独立留出集'],
  ['baseline-replay', '核对新增开发用例在原版本的补充基线'],
  ['feedback-handoff', '生成用例、覆盖及问题交接'],
])
const optimizationLabels = new Map([
  ['reproduction-and-scope', '核对待优化的问题、固定父版本和授权范围'],
  ['candidate-generation', '核对优化候选及改动来源'],
  ['development-regression', '核对开发集回归和资源预算'],
  ['recover-and-freeze', '核对失败恢复与固定候选'],
])
const regressionLabels = new Map([
  ['full-paired-regression', '核对全量配对回归'],
  ['key-scenario-repeat', '核对关键场景复验'],
  ['independent-holdout', '核对独立留出'],
  ['quality-and-attribution', '复核业务质量和归因'],
  ['final-version', '核对最终版本与交接'],
])
const variantLabels = new Map([
  ['confirmed-parent-and-budget', '核对已复核父版和算力预算'],
  ['variant-generation', '核对轨迹输入与变体生成'],
  ['full-paired-equivalence', '核对父版与变体全量配对'],
  ['independent-robustness', '核对留出、异常和稳定性'],
  ['budget-and-freeze', '核对资源预算、冻结与交接'],
])
const deliveryLabels = new Map([
  ['release-identity', '核对评测与交付的冻结来源'],
  ['hosted-delivery', '验证托管部署和业务回复'],
  ['standalone-offline', '验证独立离线安装和业务回复'],
  ['model-and-mcp', '核对两种上线方式的真实模型和工具'],
  ['rollback-and-handoff', '核对回退及运维交接'],
])
const operationsLabels = new Map([
  ['business-and-observation', '回查交付实例、业务运行与轨迹'],
  ['lifecycle-and-sessions', '验证生命周期操作及原生会话恢复'],
  ['configuration-isolation', '核对模型与 MCP 配置作用域及在途请求'],
  ['recover-and-offline-image', '验证故障恢复与离线更新标准镜像'],
  ['offline-component-updates', '核对两仓离线独立更新及实际装载'],
  ['operations-feedback', '核对运维反馈与正式版本交接'],
])
const progressLabels = new Map([['offline-zip-install-e2e', installLabels], ['configuration-e2e', configurationLabels],
  ['instance-journey-e2e', instanceLabels], ['harness-journey-e2e', harnessLabels], ['baseline-journey-e2e', baselineLabels],
  ['feedback-journey-e2e', feedbackLabels], ['optimization-journey-e2e', optimizationLabels],
  ['regression-journey-e2e', regressionLabels], ['variant-journey-e2e', variantLabels],
  ['delivery-journey-e2e', deliveryLabels], ['operations-journey-e2e', operationsLabels]])

// 只提取驱动的已知阶段，子命令实际输出和路径保留在本次日志。
function driverProgress(labels: Map<string, string>, publish: TestProgress, idle = false) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  return (chunk: Buffer) => {
    const lines = (pending + decoder.write(chunk)).split('\n')
    pending = lines.pop() ?? ''
    if (pending.length > 4096) pending = ''
    for (const line of lines) {
      if (idle && /^(进展|通过)：/.test(line)) {
        publish(publicOutput(line.slice(3, 300)))
        continue
      }
      const id = /^阶段：([a-z0-9-]+|流式计算ZIP摘要)(?:；|\r?$)/.exec(line)?.[1]
      if (!id) continue
      const label = labels.get(id) ?? (labels === installLabels && /^deployment-verify-\d+$/.test(id) ? '验证实际安装状态' : undefined)
      if (label) publish(label)
    }
  }
}

const rootFromModule = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const now = () => new Date().toISOString()
const nodeExecutable = () => process.env.HEP_NODE || process.execPath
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
  .filter(path => /\.(?:mjs|js|mts)$/.test(path))

function sha256(path: string) {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex') } catch { return null }
}

async function environmentSnapshot(root: string) {
  const snapshot: Record<string, unknown> = { root, node: process.version, platform: process.platform, arch: process.arch, startedAt: now() }
  try { snapshot.workspace = workspaceStatus(root) } catch (error) { snapshot.workspaceError = (error as Error).message }
  try {
    const { layout, ...report } = await verifyWorkspaceLayout(root, true)
    snapshot.workspaceVerification = { ...report, layout: { ok: layout.ok, issues: layout.issues } }
  } catch (error) { snapshot.workspaceVerificationError = (error as Error).message }
  for (const file of ['.hep/workspace.lock.yaml', '.hep/state/hep-lab.yaml', join(repositoryPathsFor(root).data, 'config/deployment.yaml')]) {
    const path = join(root, file)
    if (existsSync(path)) snapshot[`sha256:${file}`] = sha256(path)
  }
  return snapshot
}

async function runStep(root: string, step: Step, evidenceDir: string, defaultTimeoutMs: number, onProgress?: TestProgress): Promise<StepResult> {
  const started = Date.now()
  const safeName = step.name.replace(/[^a-zA-Z0-9._-]+/g, '_')
  const logName = safeName === step.name ? safeName : `${safeName}-${createHash('sha256').update(step.name).digest('hex').slice(0, 16)}`
  const logPath = join(evidenceDir, `${logName}.log`)
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  const command = commandText(step, root)
  const cwd = step.cwd ?? root
  const timeoutMs = step.timeoutMs ?? defaultTimeoutMs
  return await new Promise(resolveResult => {
    const log = openSync(logPath, 'w', 0o600)
    writeSync(log, `${command}\n`)
    let timedOut = false
    let phase = '', lastProgress = started
    const logRef = relative(root, logPath)
    const progress = (message: string) => { lastProgress = Date.now(); onProgress?.(`${step.name} ${message}`) }
    progress(`开始，日志 ${logRef}`)
    const heartbeat = onProgress ? setInterval(() => {
      if (Date.now() - lastProgress >= 15_000) progress(`${phase ? `${phase}，` : ''}运行中（已用时 ${Math.floor((Date.now() - started) / 1000)} 秒）`)
    }, 15_000) : undefined
    const childEnvironment = { ...process.env, ...step.env }
    const processScope = randomUUID()
    childEnvironment.HEP_TEST_PROCESS_SCOPE = processScope
    const executable = step.command === 'node'
      ? childEnvironment.HEP_NODE || childEnvironment.HARNESS_NODE || nodeExecutable()
      : step.command
    if (step.command === 'node') {
      childEnvironment.HEP_NODE = executable
      childEnvironment.HARNESS_NODE = executable
    }
    const child = spawn(executable, step.args, {
      cwd,
      env: childEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const stdout = step.validateJson ? Buffer.allocUnsafe(4 * 1024 * 1024) : undefined
    let stdoutLength = 0
    let stdoutExceeded = false
    const showPhase = (message: string) => {
      if (step.idle && phase !== message) timer.refresh()
      phase = message
      progress(message)
    }
    const labels = step.idle ? progressLabels.get(step.name) ?? new Map() : onProgress ? progressLabels.get(step.name) : undefined
    const stdoutProgress = labels ? driverProgress(labels, showPhase, step.idle) : undefined
    const stderrProgress = labels ? driverProgress(labels, showPhase, step.idle) : undefined
    child.stdout.on('data', (chunk: Buffer) => {
      writeSync(log, chunk)
      if (stdout && !stdoutExceeded) {
        stdoutExceeded = chunk.length > stdout.length - stdoutLength
        if (!stdoutExceeded) stdoutLength += chunk.copy(stdout, stdoutLength)
      }
      stdoutProgress?.(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      writeSync(log, chunk)
      stderrProgress?.(chunk)
    })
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
    const interrupt = () => {
      signalTree('SIGTERM')
      killTimer ??= setTimeout(() => signalTree('SIGKILL'), 5000)
    }
    if (step.idle) {
      process.once('SIGTERM', interrupt)
      process.once('SIGINT', interrupt)
    }
    let spawnError: Error | undefined
    child.once('error', error => {
      spawnError = error
      writeSync(log, `${error.stack ?? error.message}\n`)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      process.off('SIGTERM', interrupt)
      process.off('SIGINT', interrupt)
      if (heartbeat) clearInterval(heartbeat)
      if (killTimer) clearTimeout(killTimer)
      if (timedOut) signalTree('SIGKILL')
      closeSync(log)
      let validationFailed = false
      let validationReason: string | undefined
      if (!timedOut && code === 0 && step.validateJson && stdout) {
        try {
          if (stdoutExceeded) throw new Error('stdout 超过 4 MiB')
          const parsed = JSON.parse(stdout.toString('utf8', 0, stdoutLength))
          const actual = step.validateJson.field.split('.').reduce((value: any, key) => value?.[key], parsed)
          validationFailed = JSON.stringify(actual) !== JSON.stringify(step.validateJson.expected)
          if (validationFailed) validationReason = `JSON 字段 ${step.validateJson.field} 期望 ${JSON.stringify(step.validateJson.expected)}，实际 ${JSON.stringify(actual)}`
        } catch (error) {
          validationFailed = true
          validationReason = `无法解析 JSON 结果：${(error as Error).message}`
        }
      }
      const reason = timedOut ? `${step.idle ? '单步无进展' : ''}超时（${timeoutMs}ms）` : spawnError?.message ?? validationReason ?? (code === 0 ? undefined : `退出码 ${code ?? 'null'}${signal ? `，信号 ${signal}` : ''}`)
      const state = timedOut || validationFailed ? 'fail' : code === 0 ? 'pass' : code === step.blockedExitCode || step.optional ? 'blocked' : code === step.inconclusiveExitCode ? 'inconclusive' : 'fail'
      const durationMs = Date.now() - started
      progress(`${resultLabels[state]}（${(durationMs / 1000).toFixed(1)} 秒）${state === 'pass' ? '' : `，详见 ${logRef}`}`)
      resolveResult({ name: step.name, state, command, exitCode: code, signal, durationMs, timeoutMs, log: logRef, reason })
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

function missingPluginTestDependencies(repository: string) {
  const manifests = ['package.json', ...globSync('packages/*/*/package.json', { cwd: repository })]
  return manifests.flatMap(path => {
    const manifest = join(repository, path)
    const document = JSON.parse(readFileSync(manifest, 'utf8'))
    const lookup = createRequire(manifest)
    const dependencies = Object.keys({ ...document.devDependencies, ...document.peerDependencies })
    return dependencies.filter(name => {
      try { lookup.resolve(name); return false } catch { return true }
    })
  })
}
function lockedBrowserTools(platform: string, arch: string) {
  const tools = join(platform, 'packages/runtime/hep-business-runtime/adapter/browser-tools.mts')
  const image = JSON.parse(execFileSync(nodeExecutable(), [tools, 'inspect-tools', '--arch', arch, '--json'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  if (!/^sha256:[a-f0-9]{64}$/.test(image?.id) || typeof image?.tag !== 'string' || !image.tag) {
    throw new Error('缺少锁定的 L2 浏览器镜像')
  }
  return { id: image.id as string, tag: image.tag as string }
}

async function reportBrowserStep(platform: string, data: string, business: string, arch: string, imageId: string) {
  const files = registeredTestPaths(platform, 'test-report-browser').map(path => realpathSync(path))
  const dataRoot = realpathSync(data)
  if (!files.length || files.some(path => !path.startsWith(dataRoot + '/'))) throw new Error('浏览器报告测试须来自登记所在的数据仓')
  const targets = files.map((_, index) => `/reports/${index}.test.mjs`)
  const resolveModule = createRequire(join(platform, 'packages/host/hep-assets/package.json'))
  const moduleFile = realpathSync(resolveModule.resolve('@harness-engineering-platform/hep-assets/business-module'))
  if (!moduleFile.startsWith(realpathSync(platform) + sep)) throw new Error('浏览器报告合同须来自所选程序根')
  const { businessModule } = await import(pathToFileURL(moduleFile).href) as typeof import('../harness-engineering-platform/packages/host/hep-assets/contracts/business-module.ts')
  const reportMounts = [
    ['@hep-extension/report-advice', 'HEP_REPORT_ADVICE_SHA256', 'advice.mjs'],
    ['@hep-extension/inspection-report', 'HEP_INSPECTION_REPORT_SHA256', 'inspection-report.mjs'],
    ['@hep-extension/inspection-operations', 'HEP_INSPECTION_OPERATIONS_SHA256', 'inspection-operations.mjs'],
    ['@hep-extension/report-document', 'HEP_REPORT_DOCUMENT_SHA256', 'report-document.mjs'],
  ].flatMap(([name, key, file]) => {
    const leaf = businessModule(data, name, business)
    return ['--env', `${key}=${leaf.sha256}`, '--mount', `type=bind,src=${leaf.file},dst=/business-report/${file},readonly`]
  })
  return commandStep('report-browser-fixtures', 'docker', ['run', '--rm', '--pull', 'never', '--platform', `linux/${arch}`,
    '--network', 'none', '--read-only', '--shm-size', '256m', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--env', 'HOME=/tmp', '--env', 'HARNESS_BROWSER_EXECUTABLE=/usr/bin/chromium',
    '--env', 'HARNESS_BROWSER_MODULE=/opt/dsh/apps/web/node_modules/playwright/index.mjs',
    '--env', 'NODE_OPTIONS=--import=/report-advice-loader.mjs',
    ...reportMounts,
    '--mount', `type=bind,src=${join(platform, 'tests/support/report-advice-loader.mjs')},dst=/report-advice-loader.mjs,readonly`,
    ...files.flatMap((file, index) => ['--mount', `type=bind,src=${file},dst=${targets[index]},readonly`]),
    imageId, '--test', ...targets],
  { timeoutMs: 120_000 })
}
async function suiteSteps(root: string, suite: SuiteName, options: { environment: string, evidenceDir: string, run: RunIdentity, targetSha256?: string | null, agent?: string, release?: string, runtimeImage?: string, includeMcp?: boolean, journeyTarget?: string, exactBatch?: boolean, onlyInstall?: boolean, scratchRoot?: string }): Promise<{ steps: Step[], blocked: StepResult[] }> {
  const steps: Step[] = [], blocked: StepResult[] = []
  const repositoryPaths = repositoryPathsFor(root)
  const platform = join(root, repositoryPaths.platform)
  const data = join(root, repositoryPaths.data)
  const business = join(root, repositoryPaths.business_agents)
  const compositionFixtureLoader = join(platform, 'tests/support/composition-fixtures.mjs')
  const addNodeTests = (name: string, paths: string[], cwd = root, options: Pick<Partial<Step>, 'env' | 'timeoutMs'> = {}, imports: string[] = []) => {
    const files = nodeTests(root, paths)
    if (!files.length) { blocked.push(blockedStep(name, `未找到可执行测试文件：${paths.join(', ')}`)); return }
    steps.push(commandStep(name, 'node', [...imports.flatMap(path => ['--import', path]), '--test', '--test-concurrency=1', ...files], { cwd, ...options }))
  }
  if (suite === 'smoke') {
    const businessCommit = readWorkspaceLock(root)?.repositories?.business_agents?.commit
    const validateJson = businessCommit ? { field: 'repositories.business_agents.commit', expected: businessCommit }
      : { field: 'valid', expected: true }
    steps.push(commandStep('workspace-verify', 'node', ['tools/hep-lab-space.mts', 'verify', '--fast'], { validateJson }))
    const registryPath = join(rootFromModule, '.hep/checks.json')
    const patterns: string[] = JSON.parse(readFileSync(registryPath, 'utf8')).test_suites.smoke
    const files = globSync(patterns, { cwd: root }).sort()
    if (!files.length) blocked.push(blockedStep('control-tests', `未找到可执行测试文件：${patterns.join(', ')}`))
    for (const file of files) addNodeTests(`control-tests/${file}`, [file], root, { timeoutMs: 900_000 })
    if (existsSync(join(business, 'tools/check_agents.py'))) steps.push(commandStep('business-check-agents', 'node',
      [join(root, 'tools/check-business-assets.mts'), '--root', root, '--active-only', ...(businessCommit ? ['--commit', businessCommit] : [])]))
    else blocked.push(blockedStep('business-check-agents', 'business-agents/tools/check_agents.py 不存在'))
  } else if (suite === 'unit') {
    steps.push(commandStep('platform-unit-tests', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), ['test-unit'], { cwd: platform, timeoutMs: 600_000 }))
    steps.push(commandStep('platform-composition-tests', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), ['test-composition-contract'],
      { cwd: platform, env: { HARNESS_PROGRAM_ROOT: platform, HARNESS_ASSET_ROOT: data } }))
    const dataTools = join(data, 'mcp')
    if (existsSync(join(dataTools, 'package.json'))) {
      steps.push(commandStep('data-tool-dependencies', process.env.HEP_PNPM || 'pnpm',
        ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'], { cwd: dataTools, timeoutMs: 60_000 }))
    }
    addNodeTests('composition-contract-tests', registeredTestPaths(data, 'unit'), data,
      { env: { HARNESS_PROGRAM_ROOT: platform, HARNESS_ASSET_ROOT: data }, timeoutMs: 300_000 }, [compositionFixtureLoader])
    const manager = join(root, repositoryPaths.platform_manager_dsh_home)
    const managerTests = registeredTestPaths(manager, 'unit')
    if (managerTests.length) {
      const skill = join(manager, 'skills/reviewing-agent-skills/scripts')
      steps.push(commandStep('manager-skill-dependencies', process.env.HEP_PNPM || 'pnpm',
        ['install', '--offline', '--frozen-lockfile', '--prod', '--ignore-scripts'], { cwd: skill, timeoutMs: 60_000 }))
      addNodeTests('manager-skill-tests', managerTests, manager, { timeoutMs: 120_000 })
    }
  } else if (suite === 'voice') {
    const tests = nodeTests(root, registeredTestPaths(business, 'voice'))
    if (tests.length) steps.push(commandStep('voice-local-tests', 'node', [join(root, 'tests/voice.mts'), ...tests],
      { cwd: business, timeoutMs: 300_000 }))
    else blocked.push(blockedStep('voice-local-tests', '未找到登记的语音测试文件'))
  } else if (suite === 'store') {
    steps.push(commandStep('postgres-integration-tests', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), ['test-store'],
      { cwd: platform, timeoutMs: 600_000, blockedExitCode: 2 }))
  } else if (suite === 'python') {
    steps.push(commandStep('python-tests', 'bash', ['tests/python.sh'], { timeoutMs: 3_600_000 }))
  } else if (suite === 'node') {
    steps.push(commandStep('plugin-typecheck', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), ['check'], { timeoutMs: 120_000 }))
    steps.push(commandStep('plugin-tests', 'bash', ['tests/python.sh', '--run', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), 'test-plugin'], { timeoutMs: 1_800_000 }))
    steps.push(commandStep('lfx-native-tests', 'bash', ['tests/python.sh', '--run', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), 'test-lfx-native'], { timeoutMs: 600_000 }))
    steps.push(commandStep('deploy-node-tests', 'bash', ['tests/python.sh', '--run', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), 'test-deploy'], { timeoutMs: 900_000 }))
    steps.push(commandStep('runtime-node-tests', 'bash', ['tests/python.sh', '--run', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), 'test-runtime', ...(options.runtimeImage ? ['--image', options.runtimeImage] : [])], { timeoutMs: 300_000 }))
    steps.push(commandStep('research-node-tests', 'bash', ['tests/python.sh', '--run', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), 'test-research'], { timeoutMs: 600_000 }))
    steps.push(commandStep('business-tests', 'bash', [join(root, 'tests/python.sh'), '--run', join(root, 'manager-workspace/business-agents/tools/with-env.sh'), 'pnpm', 'test'], { cwd: join(root, 'manager-workspace/business-agents'), timeoutMs: 900_000 }))
    for (const role of ['platform_plugins', 'business_plugins'] as const) {
      const path = repositoryPaths[role]
      if (!path) continue
      const repository = join(root, path)
      const files = registeredTestPaths(repository, 'node')
      const missing = missingPluginTestDependencies(repository)
      if (missing.length) blocked.push(blockedStep(role, `缺少插件仓锁定依赖：${missing.join('、')}`))
      else addNodeTests(role, files, repository, { timeoutMs: 300_000 })
    }
  } else if (suite === 'deploy' || suite === 'mcp') {
    if (options.exactBatch && !options.release) return { steps, blocked: [blockedStep('offline-zip-install-e2e', '01–12 旅程验收须指定当批 --release')] }
    steps.push(commandStep('offline-zip-install-e2e', 'node', ['tests/deploy.mts', '--output', join(options.evidenceDir, 'offline-install'),
      ...(suite === 'mcp' || options.includeMcp ? ['--mcp'] : []), ...(options.release ? ['--release', options.release] : []),
      ...(options.scratchRoot ? ['--scratch-root', options.scratchRoot] : []),
      ...(options.exactBatch ? ['--match-environment', options.environment, '--journey-install'] : [])], { timeoutMs: 3_600_000, blockedExitCode: 2 }))
    if (options.onlyInstall) return { steps, blocked }
    const deploy = join(platform, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
    if (!existsSync(deploy)) blocked.push(blockedStep('release-plan', '平台 dsh-deploy 不存在'))
    else steps.push(commandStep('release-plan', deploy, ['release-plan', '--program-root', platform, '--data-root', data, '--environment', options.environment], { timeoutMs: 120_000 }))
    addNodeTests('deploy-tests', ['harness-engineering-platform/packages/tooling/hep-deploy/test/deploy.test.mjs', 'harness-engineering-platform/packages/tooling/hep-deploy/test/install.test.mjs', 'harness-engineering-platform/packages/tooling/hep-deploy/test/verify.test.mjs'], platform)
  } else if (suite === 'image') {
    steps.push(commandStep('runtime-image-e2e', 'node', ['tests/image.mts'], { timeoutMs: 1_800_000 }))
  } else if (suite === 'instance') {
    steps.push(commandStep('cross-workspace-instance-ports-e2e', 'node', ['tests/instance-ports.mts'], { timeoutMs: 600_000 }))
    const required = ['harness-engineering-platform/tests/platform/lifecycle.test.mjs',
      'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/test/applied-platform.test.mjs',
      'harness-engineering-platform/packages/client/hep-platform-client/tests/instances-client.test.mjs']
    const missing = required.filter(file => !statSync(join(root, file), { throwIfNoEntry: false })?.isFile())
    if (missing.length) blocked.push(blockedStep('instance-tests', `实例套件缺少必验文件：${missing.join(', ')}`))
    else addNodeTests('instance-tests', required, platform)
  } else if (suite === 'harness') {
    steps.push(commandStep('harness-native-reload-e2e', 'node', ['tests/harness.mts', '--mode', 'harness',
      ...(options.exactBatch ? ['--output', join(options.evidenceDir, 'harness-reload')] : []),
      ...(options.runtimeImage ? ['--image', options.runtimeImage] : [])], { timeoutMs: 900_000 }))
    addNodeTests('asset-tests', ['harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/test_instance_assets.mjs', 'harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/test_mcp_fixture.mjs', 'harness-engineering-platform/packages/tooling/hep-deploy/test/agent-assets-update.test.mjs'], platform)
  } else if (suite === 'export') {
    steps.push(commandStep('agent-export-browser-e2e', 'node', ['tests/gui.mts', options.agent ?? journeyAgentId, '--export'], { timeoutMs: 900_000 }))
    addNodeTests('export-tests', ['harness-engineering-platform/packages/tooling/hep-deploy/test/agent-pack.test.mjs', 'harness-engineering-platform/packages/tooling/hep-deploy/test/agent-launcher.test.mjs', 'harness-engineering-platform/packages/tooling/hep-deploy/test/agent-cleanup.test.mjs'], platform)
  } else if (suite === 'gui') {
    steps.push(commandStep('gui-browser-e2e', 'node', ['tests/gui.mts',
      ...(options.exactBatch ? [options.agent ?? journeyAgentId, '--output', join(options.evidenceDir, 'instance-gui')] : options.agent ? [options.agent] : [])],
    { timeoutMs: 900_000 }))
  } else if (suite === 'browser') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    try {
      const image = lockedBrowserTools(platform, arch)
      try { steps.push(await reportBrowserStep(platform, data, business, arch, image.id)) }
      catch (error) { blocked.push(blockedStep('report-browser-fixtures', `无法准备报告浏览器夹具：${(error as Error).message}`)) }
      steps.push(commandStep('browser-tool-e2e', 'node', ['--experimental-transform-types', '--test', 'tests/platform/hep-assistant-tools/assistant-browser.test.mjs'], {
        cwd: platform, env: { HEP_BROWSER_TEST_IMAGE: image.tag }, timeoutMs: 300_000,
      }))
    } catch (error) {
      const reason = `无法选择锁定的浏览器工具镜像：${(error as Error).message}`
      blocked.push(blockedStep('report-browser-fixtures', reason), blockedStep('browser-tool-e2e', reason))
    }
  } else if (suite === 'mock') {
    steps.push(commandStep('mock-service-e2e', 'node', ['tests/mock.mts'], { timeoutMs: 600_000 }))
  } else if (suite === 'compositions') {
    steps.push(commandStep('compositions-e2e', 'node', ['tests/compositions.mts', '--gui'], { timeoutMs: 900_000, blockedExitCode: 2 }))
  } else if (suite === 'composition-runtime') {
    steps.push(commandStep('composition-runtime-tests', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), ['test-composition-runtime'],
      { cwd: platform, env: { HARNESS_PROGRAM_ROOT: platform, HARNESS_ASSET_ROOT: data }, timeoutMs: 600_000, blockedExitCode: 2 }))
  } else if (suite === 'assistant') {
    steps.push(commandStep('assistant-e2e', 'node', ['tests/assistant.mts', ...(options.agent ? ['--agent', options.agent] : [])], { timeoutMs: 900_000 }))
    steps.push(commandStep('assistant-write-e2e', 'node', ['tests/assistant.mts', '--write-fixture'], { timeoutMs: 900_000 }))
  } else if (suite === 'agents') {
    steps.push(commandStep('business-agents-e2e', 'node', ['tests/agents.mts', ...(options.agent ? ['--agent', options.agent] : [])], { timeoutMs: 3_600_000 }))
  } else if (suite === 'evaluation-feedback') {
    steps.push(commandStep('evaluation-feedback-regression', join(platform, 'packages/tooling/hep-deploy/platform-support/test.sh'), ['test-feedback'],
      { cwd: platform, timeoutMs: 180_000 }))
    if (options.journeyTarget) {
      const agent = JSON.parse(readFileSync(resolve(root, options.journeyTarget), 'utf8')).feedback?.agent
      if (typeof agent !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agent)) {
        blocked.push(blockedStep('evaluation-feedback-tab', '缺少阶段 06 的反馈目标智能体'))
      } else {
        steps.push(commandStep('evaluation-feedback-tab', 'node', ['tests/gui.mts', agent, '--evaluation-feedback'],
          { timeoutMs: 180_000 }))
      }
    }
  } else if (suite === 'research-journeys') {
    if (!options.journeyTarget || !options.targetSha256) blocked.push(blockedStep('research-journeys-e2e', '缺少可读取的 --journey-target 隔离平台与固定研究输入'))
    else steps.push(commandStep('research-journeys-e2e', 'node', ['tests/research-journeys.mts', '--target', resolve(root, options.journeyTarget),
      '--output', join(options.evidenceDir, 'research-journeys'), '--run-id', options.run.id,
      '--input-sha256', options.run.inputSha256, '--target-sha256', options.targetSha256],
    { timeoutMs: 7_200_000, blockedExitCode: 2, inconclusiveExitCode: 3 }))
  } else if (suite === 'resilience') {
    steps.push(commandStep('platform-fault-matrix', join(platform, 'packages/tooling/hep-deploy/platform-support/hep'),
      ['test', 'resilience', '--json', '--report', join(options.evidenceDir, 'platform-resilience.json'),
        ...(options.runtimeImage ? ['--runtime-image', options.runtimeImage] : [])], {
        // 矩阵串行执行，整步预算覆盖各场景超时之和及制品准备。
        cwd: platform, timeoutMs: 3_000_000,
      }))
    steps.push(commandStep('native-resilience-e2e', 'node', ['tests/harness.mts', '--mode', 'resilience',
      ...(options.runtimeImage ? ['--image', options.runtimeImage] : [])], { timeoutMs: 900_000 }))
    addNodeTests('resilience-tests', [
      'harness-engineering-platform/packages/tooling/hep-deploy/test/agent-launcher.test.mjs',
      'harness-engineering-platform/packages/tooling/hep-deploy/test/agent-cleanup.test.mjs',
      'harness-engineering-platform/packages/tooling/hep-deploy/test/platform-update-manifest.test.mjs',
    ], platform, { timeoutMs: 900_000 })
  }
  return { steps, blocked }
}

function stateFor(results: readonly { state: ResultState }[]): ResultState {
  if (results.some(result => result.state === 'fail')) return 'fail'
  if (results.some(result => result.state === 'blocked')) return 'blocked'
  if (results.some(result => result.state === 'inconclusive')) return 'inconclusive'
  return 'pass'
}

export function researchReceipts(file: string, run: RunIdentity, step: StepResult): Record<string, ResearchReceipt> {
  const processStates: ResultState[] = ['pass', 'fail', 'blocked', 'inconclusive']
  if (!step.command || step.signal || step.reason?.startsWith('超时')
    || processStates[step.exitCode ?? -1] !== step.state) return {}
  const evidence = JSON.parse(readFileSync(file, 'utf8'))
  const start = Date.parse(evidence.startedAt), end = Date.parse(evidence.finishedAt)
  if (evidence.runId !== run.id || evidence.inputSha256 !== run.inputSha256
    || !(start >= Date.parse(run.startedAt) && end >= start && end <= Date.now())) {
    throw new Error('研究子回执的运行 ID、冻结输入或时间范围与本次验收不符')
  }
  const receipts = researchJourneyIds.map(id => evidence.journeys?.[id])
  if (receipts.some(receipt => !resultStates.includes(receipt?.state))
    || Object.keys(evidence.journeys).length !== researchJourneyIds.length
    || stateFor(receipts) !== step.state || evidence.state !== step.state) {
    throw new Error('研究子回执不完整，或汇总结果与进程退出状态不符')
  }
  return Object.fromEntries(researchJourneyIds.map((id, index) => {
    const receipt = receipts[index]
    const required = userJourneys.find(row => row.id === id)!.checkpoints.map(check => check.id)
    const checkpoints = validateCheckpointReceipts(receipt.checkpoints, required, dirname(file), dirname(dirname(file)))
    if (receipt.state === 'pass' && (checkpoints.length !== required.length || stateFor(checkpoints) !== 'pass')) {
      throw new Error(`研究阶段 ${id} 缺少全部必验检查的通过回执`)
    }
    return [id, { state: receipt.state, checkpoints, ...(typeof receipt.reason === 'string' ? { reason: receipt.reason } : {}) }]
  }))
}

export function summarizeJourneys(results: readonly SuiteResult[], research: Record<string, ResearchReceipt>, observedByJourney: Partial<Record<string, CheckpointReceipt[]>> = {}, definitions: readonly JourneyDefinition[] = userJourneys) {
  return definitions.map(({ id, title, suites, checkpoints: required }) => {
    const steps = results.filter(result => suites.includes(result.suite))
      .flatMap(result => result.steps.map(step => step.name === 'research-journeys-e2e' && research[id] ? research[id] : step))
    const supportingState = steps.length ? stateFor(steps) : 'inconclusive'
    const observed = observedByJourney[id] ?? research[id]?.checkpoints ?? []
    const installation = id === '01' ? results.find(result => result.suite === 'deploy')?.steps : undefined
    const installationReason = installation?.find(step => step.name === 'installation-checkpoints')?.reason
      ?? installation?.find(step => step.name === 'installation-candidate' && step.state !== 'pass')?.reason
      ?? installation?.find(step => step.name === 'offline-zip-install-e2e' && step.state !== 'pass')?.reason
    const scoped = handoffJourneys[id as HandoffJourney]
    const handoffStep = scoped && results.find(result => result.suite === scoped.suite)?.steps.find(step =>
      step.name === scoped.name || step.name === `${scoped.output}-handoff`)
    const handoffReason = handoffStep?.state !== 'pass' ? handoffStep?.reason : undefined
    const checkpoints = required.map<CheckpointReceipt & { description: string }>(check => {
      const receipt = observed.find(item => item.id === check.id)
      if (receipt) return { ...check, ...receipt }
      const hasDriver = id === '01' || handoffStep || (researchJourneyIds as readonly string[]).includes(id)
        || (id === '03' && check.id === 'instance-lifecycle') || (id === '04' && check.id === 'build-and-reload')
      return { ...check, state: 'blocked' as const,
        reason: installationReason ?? handoffReason ?? (hasDriver ? '缺少本次验收的实际检查回执' : '当前验收驱动尚未接入此检查') }
    })
    const state = stateFor(suites.length ? [{ state: steps.length ? supportingState : 'blocked' }, ...checkpoints] : checkpoints)
    const reason = steps.find(step => step.state === supportingState && step.reason)?.reason
    return { id, title, required: true as const, suites, supportingState, state, checkpoints,
      missingEvidence: checkpoints.filter(check => check.state !== 'pass').map(check => check.description), ...(reason ? { reason } : {}) }
  })
}

const onlineJourneySuites = new Set<SuiteName>(['agents', 'assistant', 'compositions', 'export', 'gui', 'image', 'evaluation-feedback', 'research-journeys'])

type JourneyTarget = { base: string, program: string, data: string, workspace: string }

async function journeyEnvironment(root: string, target: JourneyTarget) {
  if (!isAbsolute(target.program || '') || !isAbsolute(target.data || '')) throw new Error('隔离程序根和数据根需使用绝对路径')
  const program = realpathSync(target.program), data = realpathSync(target.data)
  const installation = dirname(program)
  const { data: dataPath, business: businessPath } = installedRepositoryLayout(installation)
  if (data !== dataPath) throw new Error('私有数据根与安装目录合同不符')
  const business = realpathSync(businessPath), managerWorkspace = dirname(business)
  const workspace = JSON.parse(readFileSync(join(data, 'workspace.json'), 'utf8')).id
  const defaultData = join(root, repositoryPathsFor(root).data)
  const defaultWorkspace = join(defaultData, 'workspace.json')
  if (!workspace || workspace !== target.workspace || existsSync(defaultData) && data === realpathSync(defaultData)
    || existsSync(defaultWorkspace) && workspace === JSON.parse(readFileSync(defaultWorkspace, 'utf8')).id) {
    throw new Error('运行目标需要与验收登记一致的独立数据根')
  }
  const { managedState, ownsPort } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts')
  const state = managedState(data, program)
  const base = new URL(target.base)
  const localHost = base.hostname === '127.0.0.1' || base.hostname === dockerBridgeAddress()
  if (!state || state.phase !== 'running' || !localHost || base.protocol !== 'http:'
    || base.href !== new URL(state.publicUrl ?? state.url).href || !ownsPort(state.pid, state.host, state.port)) {
    throw new Error('隔离平台地址、启动状态或监听进程与目标不符')
  }
  const manager = realpathSync(managerHome(data))
  const processHome = readFileSync(`/proc/${state.pid}/environ`, 'utf8').split('\0').find(value => value.startsWith('DSH_HOME='))?.slice('DSH_HOME='.length)
  if (!processHome || realpathSync(processHome) !== manager) throw new Error('实际平台进程未加载该验收管理助手 HOME')
  const profile = join(manager, 'profiles/harness-platform/cordis.patch.yml')
  const profileText = existsSync(profile) ? readFileSync(profile, 'utf8') : ''
  const { privateJourneyHmrDisabled } = await import('./deploy.mts')
  if (!privateJourneyHmrDisabled(profileText)) {
    throw new Error('验收 Profile 必须关闭 HMR，避免宿主文件监视器耗尽；请先在 cordis.patch.yml 禁用 hmr')
  }
  if (state.log && existsSync(state.log)) {
    const tail = readFileSync(state.log, 'utf8').split('\n').slice(-160).join('\n')
    if (/ENOSPC: System limit for number of file watchers|startup failed: \d+ required plugin/.test(tail)) {
      throw new Error('平台最近启动日志仍含文件监视器耗尽或必需插件未激活，不能开始旅程验收')
    }
  }
  const repositoryRoots = { workspace: installation, platform: program, data, platform_manager_dsh_home: manager, business_agents: business }
  const revisions = Object.fromEntries(Object.entries(repositoryRoots).map(([key, path]) => [
    key, execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim(),
  ]))
  const currentRevisions = workspaceStatus(root).repositories
  for (const [key, commit] of Object.entries(revisions)) {
    if (!/^[a-f0-9]{40}$/.test(commit) || commit !== currentRevisions[key]?.commit) {
      throw new Error(`隔离平台的 ${key} 与验收工作区提交不符`)
    }
  }
  return { data, program, revisions, profileSha256: sha256(profile), workspace, pid: state.pid, birth: state.birth,
    env: { HARNESS_PROGRAM_ROOT: program, HEP_ROOT: program, HARNESS_ASSET_ROOT: data, HEP_DATA_ROOT: data,
      HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace, HARNESS_MANAGER_DSH_HOME: manager } }
}

async function finalJourneyEnvironment(root: string, target: JourneyTarget) {
  const { env, ...online } = await journeyEnvironment(root, target)
  const pluginRelease = readJourneyPluginRelease(online.program, online.data)
  return { ...online, ...(pluginRelease && { pluginRelease }) }
}

function checkedBundleIdentity(evidenceDir: string, batch: { id: string; archiveSha256: string }) {
  const installed = JSON.parse(readFileSync(join(evidenceDir, 'offline-install/result.json'), 'utf8'))
  const checksum = installed.checks?.find((check: any) => check.name === 'ZIP摘要同时匹配发布清单和随包sha256')
  if (installed.release?.id !== batch.id || !checksum?.ok || checksum.detail?.sha256 !== batch.archiveSha256
    || !installed.checks?.some(verifiedPlatformArchive)) {
    throw new Error('同批平台 ZIP 尚缺经过校验的来源与摘要回执')
  }
  return JSON.parse(readFileSync(join(evidenceDir, 'offline-install/bundle.manifest.json'), 'utf8'))
}

function explainInstallExit(evidenceDir: string, release: { id: string, arch: string }, step: StepResult | undefined) {
  // 父进程记录的超时、信号及校验失败优先。
  if (!step?.command || step.signal || ![1, 2].includes(step.exitCode ?? 0)
    || step.reason !== `退出码 ${step.exitCode}`) return
  const path = 'offline-install/result.json'
  if (!existsSync(join(evidenceDir, path))) return
  const report = JSON.parse(readFileSync(checkpointEvidence(evidenceDir, path), 'utf8'))
  if (report.state !== step.state || report.arch !== release.arch
    || (report.release ? report.release.id !== release.id : step.state !== 'blocked')) return
  const details = [report.failure?.message, report.cleanup_failure].filter((value): value is string =>
    typeof value === 'string' && !!value.trim())
  if (details.length) step.reason = details.join('；')
}

const handoffJourneys = {
  '02': { previous: '01', previousLabel: '私有安装', driver: 'tests/configuration.mts', name: 'configuration-e2e',
    output: 'configuration', suite: 'configuration', label: '配置', read: readConfigurationHandoff, checkpoints: configurationCheckpoints },
  '03': { previous: '02', previousLabel: '基础配置', driver: 'tests/instance-journey.mts', name: 'instance-journey-e2e',
    output: 'instance', suite: 'instance', label: '实例', read: readInstanceHandoff, checkpoints: instanceJourneyCheckpoints },
  '04': { previous: '03', previousLabel: '开发实例', driver: 'tests/harness-journey.mts', name: 'harness-journey-e2e',
    output: 'harness', suite: 'harness', label: 'Harness 开发', read: readHarnessHandoff, checkpoints: harnessJourneyCheckpoints },
  '05': { previous: '04', previousLabel: '固定 Harness 与用例', driver: 'tests/baseline-journey.mts', name: 'baseline-journey-e2e',
    output: 'baseline', suite: 'research-journeys', label: '基线评测', read: readBaselineHandoff, checkpoints: baselineJourneyCheckpoints },
  '06': { previous: '05', previousLabel: '质量与资源基线', driver: 'tests/feedback-journey.mts', name: 'feedback-journey-e2e',
    output: 'feedback', suite: 'evaluation-feedback', label: '业务试用', read: readFeedbackHandoff, checkpoints: feedbackJourneyCheckpoints },
  '07': { previous: '06', previousLabel: '业务确认与开发集', driver: 'tests/optimization-journey.mts', name: 'optimization-journey-e2e',
    output: 'optimization', suite: 'research-journeys', label: '受控优化', read: readOptimizationHandoff, checkpoints: optimizationJourneyCheckpoints },
  '08': { previous: '07', previousLabel: '固定优化候选', driver: 'tests/regression-journey.mts', name: 'regression-journey-e2e',
    output: 'regression', suite: 'research-journeys', label: '全量回归与复核', read: readRegressionHandoff, checkpoints: regressionJourneyCheckpoints },
  '09': { previous: '08', previousLabel: '全量回归与版本复核', driver: 'tests/variant-journey.mts', name: 'variant-journey-e2e',
    output: 'variant', suite: 'research-journeys', label: '算力变体生成与等效性验证',
    read: readVariantHandoff, checkpoints: variantJourneyCheckpoints },
  '10': { previous: '08 或 09', previousLabel: '拟交付版本', driver: 'tests/delivery-journey.mts', name: 'delivery-journey-e2e',
    output: 'delivery', suite: 'deploy', label: '版本定型与交付',
    read: readDeliveryHandoff, checkpoints: deliveryJourneyCheckpoints },
  '11': { previous: '10', previousLabel: '正式版本与运行实例', driver: 'tests/operations-journey.mts', name: 'operations-journey-e2e',
    output: 'operations', suite: 'instance', label: '业务运行与运维保障',
    read: readOperationsHandoff, checkpoints: operationsJourneyCheckpoints },
  '12': { previous: '11', previousLabel: '正式运维版本与运行反馈', driver: 'tests/evolution-journey.mts', name: 'evolution-journey-e2e',
    output: 'evolution', suite: 'instance', label: '持续演进与再次交付',
    read: readEvolutionHandoff, checkpoints: evolutionJourneyCheckpoints },
} as const
type HandoffJourney = keyof typeof handoffJourneys
type ScopedHandoff = ReturnType<(typeof handoffJourneys)[HandoffJourney]['read']>

async function runHandoffDriver(root: string, evidenceDir: string, journey: HandoffJourney, handoff: ScopedHandoff,
  options: { agent?: string, feedbackReview?: string, holdout?: string, standaloneArchive?: string, rollbackArchive?: string, deliveryRecoveryEvidence?: string, assistantBehaviorReport?: string,
    candidateProgramRoot?: string, resumeDiagnosis?: string, resumeRegression?: string, regressionProof?: string, variantEvidence?: string, componentUpdateEvidence?: string, operationsEvidence?: string, iterationEvidence?: string, timeoutMs?: number, onProgress?: TestProgress }): Promise<{ step: StepResult; checkpoints?: CheckpointReceipt[] }> {
  const { agent, feedbackReview, holdout, standaloneArchive, rollbackArchive, deliveryRecoveryEvidence, assistantBehaviorReport, candidateProgramRoot, resumeDiagnosis, resumeRegression, regressionProof, variantEvidence, componentUpdateEvidence, operationsEvidence, iterationEvidence, timeoutMs, onProgress } = options
  const { driver, name, output, label, previous, read, checkpoints: validate } = handoffJourneys[journey]
  if (!existsSync(join(root, driver))) return { step: blockedStep(name, `缺少旅程 ${journey} ${label}验收驱动 ${driver}`) }
  const defaultTimeout = journey === '07' && candidateProgramRoot ? 4_800_000 : 1_800_000
  const step = await runStep(root, commandStep(name, 'node', [driver, '--handoff', handoff.path,
    ...(agent ? ['--agent', agent] : []), ...(feedbackReview ? ['--feedback-review', resolve(root, feedbackReview)] : []),
    ...(holdout ? ['--holdout', resolve(root, holdout)] : []),
    ...(standaloneArchive ? ['--standalone-archive', resolve(root, standaloneArchive)] : []),
    ...(rollbackArchive ? ['--rollback-archive', resolve(root, rollbackArchive)] : []),
    ...(deliveryRecoveryEvidence ? ['--delivery-recovery-evidence', resolve(root, deliveryRecoveryEvidence)] : []),
    ...(assistantBehaviorReport ? ['--assistant-behavior-report', resolve(root, assistantBehaviorReport)] : []),
    ...(candidateProgramRoot ? ['--candidate-program-root', resolve(root, candidateProgramRoot)] : []),
    ...(resumeDiagnosis ? ['--resume-diagnosis', resolve(root, resumeDiagnosis)] : []),
    ...(resumeRegression ? ['--resume-regression', resolve(root, resumeRegression)] : []),
    ...(regressionProof ? ['--regression-proof', resolve(root, regressionProof)] : []),
    ...(variantEvidence ? ['--variant-evidence', resolve(root, variantEvidence)] : []),
    ...(componentUpdateEvidence ? ['--component-update-evidence', resolve(root, componentUpdateEvidence)] : []),
    ...(operationsEvidence ? ['--operations-evidence', resolve(root, operationsEvidence)] : []),
    ...(iterationEvidence ? ['--iteration-evidence', resolve(root, iterationEvidence)] : []),
    '--output', join(evidenceDir, output)],
    { blockedExitCode: 2, inconclusiveExitCode: 3 }), evidenceDir, timeoutMs ?? defaultTimeout, onProgress)
  const receiptPath = join(evidenceDir, output, 'result.json')
  if (!step.signal && resultStates[step.exitCode ?? -1] === step.state && (step.state === 'pass' || existsSync(receiptPath))) {
    try {
      if (read(root, handoff.path).sha256 !== handoff.sha256) throw new Error(`验收期间旅程 ${previous} 的源报告发生变化`)
      const { checkpoints, reason } = validate(evidenceDir, handoff, step.state)
      if (reason && step.state !== 'pass') step.reason = reason
      return { step, checkpoints }
    } catch (error) {
      step.state = 'fail'
      step.reason = `旅程 ${journey} 子回执无效：${(error as Error).message}`
    }
  }
  return { step }
}

async function chainMcpAddresses(installation: ReturnType<typeof readConfigurationHandoff> | undefined, direction: 'mock' | 'restore') {
  if (!installation?.installation.paths?.installation) return undefined
  const scope = { installation: installation.installation.paths.installation, workspaceId: installation.workspaceId }
  if (!readJourneyMcpSnapshot(scope)) return undefined
  const { activateHandoff, openPrivatePlatform } = await import('./configuration.mts')
  const { verifyRuntimeProjection } = await import('./instance-journey-native.mts')
  const target = await activateHandoff(installation)
  const { platform } = await openPrivatePlatform(target.base, target.data, scope.workspaceId)
  const result = await switchJourneyMcpAddresses(platform, scope, direction)
  await target.assertReady()
  return { ...result.evidence, runtimeProjectionRevision: verifyRuntimeProjection(target.data, result.readback) }
}

export async function runJourneyChain(
  root: string, evidenceDir: string, startedAt: string,
  batch: { id: string; archiveSha256: string } | undefined, batchError: string | undefined,
  execute: (id: JourneyId, report: string, handoff?: string) => Promise<{
    runId: string; state: ResultState; startedAt: string; finishedAt: string; results: SuiteResult[];
    journeys?: ReturnType<typeof summarizeJourneys>; evidenceSha256?: Record<string, string>
  }>,
  publish?: TestProgress, resume = false, signal?: AbortSignal,
) {
  const journeys: ReturnType<typeof summarizeJourneys> = []
  const results: SuiteResult[] = []
  const phases: ChainPhase[] = []
  let stop = !batch ? { state: 'blocked' as ResultState, reason: batchError ?? '同批验收需要 --release 指定已构建的候选包' } : undefined
  let installation: ReturnType<typeof readConfigurationHandoff> | undefined
  let previous: string | undefined
  let previousFinished = Date.parse(startedAt)
  for (const definition of coreJourneys) {
    const { id } = definition
    if (!stop && signal?.aborted) stop = { state: 'fail', reason: '旅程收到中断，已保存断点' }
    const missing = () => summarizeJourneys([], {}, {
      [id]: definition.checkpoints.map(check => ({ id: check.id, state: 'blocked', reason: stop!.reason })),
    }, [definition])[0]
    if (stop) {
      journeys.push({ ...missing(), state: 'blocked', supportingState: 'blocked', reason: stop.reason })
      continue
    }
    const outer = join(evidenceDir, 'stages', `${id}.json`)
    try {
      const localReport = relative(evidenceDir, outer)
      const saved = resume && existsSync(outer) ? JSON.parse(readFileSync(checkpointEvidence(evidenceDir, localReport), 'utf8')) : undefined
      const reuse = saved?.state === 'pass'
      if (resume && !reuse && Number(id) >= 3) {
        const addresses = await chainMcpAddresses(installation, 'mock')
        if (addresses) publish?.('续跑前已重新接入本机 Mock')
      }
      if (!reuse) resume = false
      publish?.(`${reuse ? '复用已通过的' : '同批验收'} ${id}/12 ${definition.title}`)
      const child = reuse ? saved : await execute(id, outer, previous)
      const reportBytes = readFileSync(checkpointEvidence(evidenceDir, localReport))
      const directory = join(evidenceDir, 'stages', `${id}.logs`, child.runId)
      const start = Date.parse(child.startedAt), end = Date.parse(child.finishedAt)
      const row = child.journeys?.[0]
      if (child.journeys?.length !== 1 || row?.id !== id || row.state !== child.state
        || !(start >= previousFinished && end >= start && end <= Date.now())
        || !reportBytes.equals(readFileSync(checkpointEvidence(directory, 'report.json')))) {
        throw new Error('单项报告、检查范围或运行时间与本次同批验收不符')
      }
      const checkpoints = row.checkpoints.map(check => ({ ...check, ...(check.evidence ? {
        evidence: check.evidence.map(path => {
          const file = checkpointEvidence(directory, path)
          if (sha256(file) !== child.evidenceSha256?.[path]) throw new Error(`旅程 ${id} 证据摘要变化：${path}`)
          return relative(evidenceDir, file)
        }),
      } : {}) }))
      const digest = createHash('sha256').update(reportBytes).digest('hex')
      if (child.state === 'pass') {
        const verified = readPassedJourneyReport(root, outer, id, currentVersion)
        if (verified.sha256 !== digest) throw new Error('读取期间单项报告发生变化')
        if (id === '01') {
          installation = readConfigurationHandoff(root, outer, currentVersion)
          if (installation.releaseId !== batch!.id || installation.archiveSha256 !== batch!.archiveSha256) throw new Error('安装与指定批次不符')
        } else {
          const prior = phases.at(-1)!
          verifyJourneyChainHandoff(root, id, verified.report, { ...prior, path: previous! }, installation!)
        }
      } else {
        const failure = row.checkpoints.find(check => check.state !== 'pass' && check.reason)?.reason ?? row.reason
        const detail = failure ? ` · ${publicOutput(failure).split('\n', 1)[0]}` : ''
        stop = { state: child.state, reason: `旅程 ${id} ${resultLabels[child.state]}${detail}，详见 ${relative(root, outer)}` }
        publish?.(`同批验收停止 · ${stop.reason}`)
      }
      journeys.push({ ...row, checkpoints })
      results.push(...child.results)
      phases.push({ id, runId: child.runId, report: localReport, sha256: digest })
      previous = outer
      previousFinished = end
    } catch (error) {
      stop = { state: 'fail', reason: `旅程 ${id} 同批证据校验失败：${(error as Error).message}` }
      journeys.push({ ...missing(), state: 'fail', supportingState: 'fail', reason: stop.reason })
      publish?.(stop.reason)
    }
  }
  return { journeys, results, phases, installation, state: stop?.state ?? 'pass' as const }
}

type TestOptions = { root?: string, suite: SuiteName, report?: string, timeoutMs?: number, environment?: string, agent?: string, release?: string, runtimeImage?: string, journey?: string, journeyTarget?: string, handoff?: string, chain?: boolean, restart?: boolean, scratchRoot?: string, feedbackReview?: string, holdout?: string, standaloneArchive?: string, rollbackArchive?: string, deliveryRecoveryEvidence?: string, assistantBehaviorReport?: string, candidateProgramRoot?: string, resumeDiagnosis?: string, resumeRegression?: string, regressionProof?: string, variantEvidence?: string, componentUpdateEvidence?: string, operationsEvidence?: string, iterationEvidence?: string, onProgress?: TestProgress }

export async function runTests(options: TestOptions, prepareCandidate?: InstallCandidatePreparer) {
  if (options.restart && !options.chain) throw Error('--restart 仅用于 test journeys --chain')
  if (options.suite === 'journeys' && options.agent !== undefined && options.agent !== journeyAgentId) {
    throw Error(`旅程测试固定使用 ${journeyAgentId}`)
  }
  if (!options.chain) return runTestsWithProgress(options, prepareCandidate)
  if (options.suite !== 'journeys' || options.journey !== undefined || options.journeyTarget !== undefined
    || options.handoff !== undefined || options.agent !== undefined || options.runtimeImage !== undefined) {
    throw new Error('--chain 仅用于 test journeys [--release <候选包>]，工作区与运行时由阶段 01 安装')
  }
  const root = resolve(options.root ?? rootFromModule)
  const candidate = createHash('sha256').update(resolve(root, options.release ?? '.')).digest('hex').slice(0, 12)
  const report = resolve(root, options.report ?? join('.hep/evidence', `journeys-${candidate}.json`))
  persistentOutput(root, report)
  const jsonPath = /\.json$/i.test(report) ? report : report + '.json'
  for (const option of ['feedbackReview', 'holdout', 'assistantBehaviorReport', 'candidateProgramRoot', 'resumeDiagnosis', 'resumeRegression',
    'regressionProof', 'variantEvidence', 'rollbackArchive', 'deliveryRecoveryEvidence', 'componentUpdateEvidence', 'operationsEvidence', 'iterationEvidence'] as const) {
    if (options[option] !== undefined) throw Error(`${option} 仅用于单项深度诊断`)
  }
  const progress = openJourneyProgress(root, jsonPath.replace(/\.json$/i, '.logs'), options.restart === true)
  const cancellation = new AbortController()
  const interrupt = () => cancellation.abort(Error('旅程收到中断，已保存断点'))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    if (progress.previousRunId && progress.previousRunId !== progress.runId) {
      const { cleanupJourneyRuntime } = await import('./journey-cleanup.mts')
      await cleanupJourneyRuntime({ root, directory: join(jsonPath.replace(/\.json$/i, '.logs'), progress.previousRunId), apply: true })
    }
    return await runTestsWithProgress({ ...options, root, report: jsonPath }, prepareCandidate, progress, cancellation.signal)
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    progress.release()
  }
}

async function runTestsWithProgress(options: TestOptions, prepareCandidate?: InstallCandidatePreparer,
  progress?: ReturnType<typeof openJourneyProgress>, signal?: AbortSignal) {
  if (options.release && !['core', 'deploy', 'mcp', 'journeys'].includes(options.suite)) throw new Error('--release 仅用于 deploy、mcp、core 或 journeys 套件')
  const onlyInstall = options.journey === '01'
  const handoffJourney = options.journey && Object.hasOwn(handoffJourneys, options.journey) ? options.journey as HandoffJourney : undefined
  const handoffSpec = handoffJourney ? handoffJourneys[handoffJourney] : undefined
  if (options.scratchRoot !== undefined && (options.suite !== 'journeys' || !onlyInstall && !options.chain)) {
    throw new Error('--scratch-root 仅用于 test journeys --journey 01 或 --chain')
  }
  if (options.scratchRoot === '') throw new Error('--scratch-root 需要目录路径')
  if (options.feedbackReview !== undefined && !options.chain && handoffJourney !== '06') throw new Error('--feedback-review 仅用于 test journeys --journey 06 或 --chain')
  if (options.holdout !== undefined && !options.chain && handoffJourney !== '06' && handoffJourney !== '08') {
    throw new Error('--holdout 仅用于 test journeys --journey 06、08 或 --chain')
  }
  if (options.standaloneArchive !== undefined && !options.chain && handoffJourney !== '10') {
    throw new Error('--standalone-archive 仅用于 test journeys --journey 10 或 --chain')
  }
  if (options.rollbackArchive !== undefined && (options.suite !== 'journeys' || handoffJourney !== '10'
    || !options.rollbackArchive || options.deliveryRecoveryEvidence !== undefined)) {
    throw new Error('--rollback-archive 用于 test journeys --journey 10 执行低算力变体回退')
  }
  if (options.deliveryRecoveryEvidence !== undefined && (!options.chain && handoffJourney !== '10' || !options.standaloneArchive)) {
    throw new Error('--delivery-recovery-evidence 需要 test journeys --journey 10 和 --standalone-archive')
  }
  if (options.operationsEvidence !== undefined && !options.chain && handoffJourney !== '11') throw new Error('--operations-evidence 仅用于 test journeys --journey 11')
  if (options.iterationEvidence !== undefined && !options.chain && (handoffJourney !== '12' || !options.handoff)) {
    throw new Error('--iteration-evidence 需要 test journeys --journey 12 和 --handoff')
  }
  if (options.assistantBehaviorReport !== undefined && !options.chain && handoffJourney !== '07') {
    throw new Error('--assistant-behavior-report 仅用于 test journeys --journey 07')
  }
  if (options.candidateProgramRoot !== undefined && !options.chain && handoffJourney !== '07') {
    throw new Error('--candidate-program-root 仅用于 test journeys --journey 07')
  }
  if (options.resumeDiagnosis !== undefined && !options.chain && (handoffJourney !== '07' || !options.handoff)) {
    throw new Error('--resume-diagnosis 需要 test journeys --journey 07 和 --handoff')
  }
  if (options.regressionProof !== undefined && !options.chain && handoffJourney !== '08') {
    throw new Error('--regression-proof 仅用于 test journeys --journey 08')
  }
  if (options.resumeRegression !== undefined && (!options.chain && (handoffJourney !== '08' || !options.handoff) || options.regressionProof)) {
    throw new Error('--resume-regression 需要 test journeys --journey 08 和 --handoff，并单独执行')
  }
  if (options.variantEvidence !== undefined && !options.chain && (handoffJourney !== '09' || !options.handoff)) {
    throw new Error('--variant-evidence 需要 test journeys --journey 09 和 --handoff，并单独执行')
  }
  if (options.componentUpdateEvidence !== undefined && (options.suite !== 'journeys' || !options.chain && handoffJourney !== '11')) {
    throw new Error('--component-update-evidence 仅用于 test journeys --journey 11 或 --chain')
  }
  if (options.journey !== undefined && (options.suite !== 'journeys' || (!onlyInstall && !handoffSpec))) throw new Error('单项验收入口为 test journeys --journey 01 至 12')
  if (onlyInstall && options.journeyTarget !== undefined) throw new Error('阶段 01 由驱动创建私有安装')
  if (options.handoff !== undefined && !handoffSpec) throw new Error('--handoff 仅用于 --journey 02 至 12')
  if (handoffSpec && (options.release !== undefined || options.journeyTarget !== undefined || options.runtimeImage !== undefined || handoffJourney !== '03' && options.agent !== undefined)) {
    throw new Error(`旅程 ${handoffJourney} 的发布批次、工作区和 Runtime 来自 ${handoffSpec.previous} 报告，请使用 --handoff`)
  }
  const instanceAgent = handoffJourney === '03' ? (options.agent ?? journeyAgentId) : undefined
  const root = resolve(options.root ?? rootFromModule)
  const scratchRoot = options.scratchRoot === undefined ? undefined : resolve(root, options.scratchRoot)
  const { onProgress } = options
  const scope = onlyInstall ? '01' : handoffJourney
  const stage = scope ? ` 旅程 ${scope}` : ''
  onProgress?.(`开始 ${options.suite}${stage}，正在核对工作区`)
  const environment = await environmentSnapshot(root)
  const targetSha256 = options.journeyTarget ? sha256(resolve(root, options.journeyTarget)) : null
  const exactBatch = options.suite === 'journeys'
  const reportPath = resolve(root, options.report ?? join('.hep/evidence', `test-${Date.now()}.json`))
  persistentOutput(root, reportPath)
  const jsonPath = /\.json$/i.test(reportPath) ? reportPath : `${reportPath}.json`
  const attemptId = randomUUID()
  const startedAt = progress?.startedAt ?? now()
  const runId = progress?.runId ?? attemptId
  for (const [external, failure] of [
    [options.assistantBehaviorReport, '旅程 07 报告路径须与管理助手复核报告不同'],
    [options.componentUpdateEvidence, '旅程 11 报告路径须与两仓更新证据不同'],
    [options.iterationEvidence, '旅程 12 报告路径须与演进证据不同'],
  ] as const) {
    if (!external) continue
    const source = resolve(root, external)
    const input = existsSync(source) ? realpathSync(source) : source
    const output = existsSync(jsonPath) ? realpathSync(jsonPath) : jsonPath
    if (input === output) throw new Error(failure)
  }
  if (handoffSpec && options.handoff) {
    const prior = resolve(root, options.handoff)
    const destination = existsSync(jsonPath) ? realpathSync(jsonPath) : jsonPath
    const previousEvidence = relative(`${prior.replace(/\.json$/i, '')}.logs`, destination)
    if (jsonPath === prior || destination === prior || (!isAbsolute(previousEvidence) && previousEvidence !== '..' && !previousEvidence.startsWith('../'))) {
      throw new Error(`旅程 ${handoffJourney} 的报告路径须与 ${handoffSpec.previous} 交接报告不同，且位于前序运行证据目录之外`)
    }
  }
  const evidenceDir = join(`${jsonPath.replace(/\.json$/i, '')}.logs`, runId)
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  const finalizationPath = join(evidenceDir, 'runtime-finalization.json')
  if (progress?.resume && existsSync(join(evidenceDir, 'runtime-cleanup.json')) && !existsSync(finalizationPath)) {
    throw Error('本轮隔离安装已清理，请使用 --restart 开始新一轮')
  }
  const priorInstall = join(evidenceDir, 'stages/01.json')
  if (progress?.resume && existsSync(priorInstall) && !existsSync(finalizationPath)) {
    const prior = JSON.parse(readFileSync(checkpointEvidence(evidenceDir, 'stages/01.json'), 'utf8'))
    if (prior.state === 'pass') {
      const installed = readConfigurationHandoff(root, priorInstall, currentVersion)
      const restored = await chainMcpAddresses(installed, 'restore')
      if (restored) onProgress?.('已核对上次运行的原 MCP 配置')
    }
  }
  let candidate: Awaited<ReturnType<InstallCandidatePreparer>> | undefined
  let preparationFailure: StepResult | undefined
  let handoff: ScopedHandoff | undefined
  let handoffFailure: string | undefined
  if (handoffSpec) {
    onProgress?.(`正在核对旅程 ${handoffSpec.previous} ${handoffSpec.previousLabel}交接`)
    try {
      if (!options.handoff) throw new Error(`旅程 ${handoffJourney} 需要 --handoff 指定旅程 ${handoffSpec.previous} 的通过报告`)
      const source = handoffSpec.read(root, options.handoff)
      if (options.environment !== undefined && options.environment !== source.environment) throw new Error(`验收环境与旅程 ${handoffSpec.previous} 交接不符`)
      handoff = source
    } catch (error) {
      handoffFailure = (error as Error).message
      onProgress?.(`旅程 ${handoffSpec.previous} 交接受阻 · ${publicOutput(handoffFailure).split('\n', 1)[0]}`)
    }
  }
  const candidateLog = join(evidenceDir, 'candidate-build.log')
  if (onlyInstall) {
    onProgress?.('正在核对指定候选包')
    try {
      if (!options.release) throw Object.assign(Error('旅程 01 需要 --release 指定已准备的候选包'), { state: 'blocked' })
      const prepare = prepareCandidate ?? (await import('./journey-install-candidate.mts')).prepareInstallCandidate
      candidate = await prepare({ root, environment: options.environment, release: options.release, evidenceDir, timeoutMs: options.timeoutMs, onProgress })
      onProgress?.(`候选包已${candidate.reused ? '复用并验证' : '构建并验证'}`)
    } catch (error) {
      const failure = error as Error & { state?: 'fail' | 'blocked' }
      preparationFailure = { name: 'installation-candidate', state: failure.state ?? (options.release ? 'blocked' : 'fail'),
        reason: failure.message, ...(existsSync(candidateLog) ? { log: relative(root, candidateLog) } : {}) }
      onProgress?.(`候选包准备${resultLabels[preparationFailure.state]}${preparationFailure.log ? `，详见 ${preparationFailure.log}` : ''}`)
    }
  }
  const releaseRef = onlyInstall ? candidate?.release : options.release
  const batch = exactBatch && releaseRef ? await import('./deploy.mts').then(async ({ selectRelease }) => {
    const release = selectRelease(root, releaseRef)
    const expectedEnvironment = options.environment ?? candidate?.environment ?? (options.chain ? release.snapshot.environment : 'lab')
    if (typeof expectedEnvironment !== 'string' || !expectedEnvironment || release.snapshot.environment !== expectedEnvironment) throw new Error('验收环境与所选发布批次不符')
    if (!/^[a-f0-9]{64}$/.test(release.artifact.sha256)) throw new Error('验收发布缺少 ZIP 摘要')
    const { standalone, pluginMedia } = options.chain
      ? await (await import('./journey-media.mts')).journeyMedia(root, release, options.standaloneArchive) : {}
    const frozenLfxDirectories = options.chain
      ? (await import('../tools/release-directory-evidence.mts')).requireFrozenLfxDirectoryList(
        release.manifest.directoryCheckEvidence?.frozenLfxDirectories)
      : undefined
    if (onlyInstall) {
      const missing = [release.archive, release.archive + '.sha256', release.installer].filter(path => !statSync(path, { throwIfNoEntry: false })?.isFile())
      if (missing.length) throw new Error(`候选批次缺少安装所需文件：${missing.map(path => relative(root, path)).join('、')}`)
    }
    return { pluginMedia, frozenLfxDirectories, release: { standalone, id: release.manifest.id, arch: release.snapshot.arch, environment: release.snapshot.environment,
      directoryLayoutVersion: release.snapshot.directoryLayoutVersion, image: release.manifest.image, archiveSha256: release.artifact.sha256,
      manifestSha256: sha256(join(release.directory, 'release.manifest.yaml')), repositories: release.manifest.repositories } }
  }).catch(error => ({ error: (error as Error).message })) : undefined
  const release = batch && 'release' in batch ? batch.release : undefined
  const batchError = batch && 'error' in batch ? batch.error : undefined
  if (release && progress) progress.bind({ id: release.id, archiveSha256: release.archiveSha256,
    manifestSha256: release.manifestSha256, environment: release.environment, version: currentVersion, standalone: release.standalone })
  const testEnvironment = options.environment ?? handoff?.environment ?? candidate?.environment ?? (options.chain ? release?.environment : undefined) ?? 'lab'
  const inputSha256 = createHash('sha256').update(JSON.stringify({ options, environment, targetSha256, batch, candidate, handoff })).digest('hex')
  const run = { id: runId, startedAt, inputSha256 }
  const definitions = onlyInstall ? [{ ...userJourneys[0], suites: ['deploy'] as const }]
    : handoffSpec ? [{ ...userJourneys[Number(handoffJourney) - 1], suites: [handoffSpec.suite] }] : userJourneys
  const suites: readonly SuiteName[] = handoffSpec || options.chain ? [] : onlyInstall ? ['deploy']
    : exactBatch ? [...new Set(userJourneys.flatMap(journey => [...journey.suites]))] : options.suite === 'core'
    ? suiteNames.filter(suite => suite !== 'mcp' && suite !== 'research-journeys' && (suite !== 'store' || Boolean(process.env.HEP_TEST_POSTGRES_IMAGE)))
    : [options.suite]
  const results: SuiteResult[] = []
  const observedByJourney: Partial<Record<string, CheckpointReceipt[]>> = {}
  let preflightError = batchError
  if (release && options.chain && !existsSync(finalizationPath)) {
    try {
      const { journeyPreflight } = await import('./journey-media.mts')
      await journeyPreflight()
    } catch (error) { preflightError = publicOutput((error as Error).message) }
  }
  const chain = options.chain ? await runJourneyChain(root, evidenceDir, startedAt, preflightError ? undefined : release, preflightError,
    async (id, file, handoff) => {
      if ((id === '01' || id === '10') && progress?.resume) {
        const { cleanupJourneyRuntime } = await import('./journey-cleanup.mts')
        await cleanupJourneyRuntime({ root, directory: evidenceDir, apply: true, onlyFailedInstall: id === '01', onlyFailedStandalone: id === '10' })
      }
      signal?.throwIfAborted()
      return executeStage({ root, release, candidate: options.release!, id, file, handoff, scratchRoot, timeoutMs: options.timeoutMs },
        (name, args, output, idle) => runStep(root, { name, command: 'node', args, idle: true, blockedExitCode: 2, inconclusiveExitCode: 3 },
          output, idle, onProgress))
    }, onProgress, progress?.resume, signal) : undefined
  if (handoffJourney && handoffSpec) {
    const result: Awaited<ReturnType<typeof runHandoffDriver>> = handoff
      ? await runHandoffDriver(root, evidenceDir, handoffJourney, handoff, { ...options, agent: instanceAgent })
      : { step: blockedStep(`${handoffSpec.output}-handoff`, handoffFailure!) }
    results.push({ suite: handoffSpec.suite, state: result.step.state, steps: [result.step] })
    if (result.checkpoints) observedByJourney[handoffJourney] = result.checkpoints
  }
  let online: Awaited<ReturnType<typeof finalJourneyEnvironment>> | undefined
  let chainIdentityError: string | undefined
  const finalized = chain?.state === 'pass' && existsSync(finalizationPath)
    ? JSON.parse(readFileSync(checkpointEvidence(evidenceDir, 'runtime-finalization.json'), 'utf8')) : undefined
  if (chain) {
    results.push(...chain.results)
    if (chain.state === 'pass') {
      try {
        const target = chain.installation?.installation.journey01Details['installation-handoff']
        const actual = finalized?.online ?? await finalJourneyEnvironment(root, { ...target, workspace: chain.installation!.workspaceId })
        if (actual.workspace !== chain.installation!.workspaceId) throw Error('终验工作区与隔离安装不符')
        const expected = Object.fromEntries(Object.entries(release!.repositories).map(([key, value]) => [key, value.commit]))
        const pluginMedia = batch && 'release' in batch ? batch.pluginMedia : undefined
        verifyJourneyInstallationSources(actual, expected, pluginMedia)
        const frozenLfxDirectories = batch && 'release' in batch ? batch.frozenLfxDirectories : undefined
        verifyCoreProof(evidenceDir, chain.phases, release, actual.workspace, { pluginMedia, frozenLfxDirectories })
        online = actual
      } catch (error) {
        chainIdentityError = (error as Error).message
        results.push({ suite: 'deploy', state: 'fail', steps: [{ name: 'chain-platform-identity', state: 'fail', reason: chainIdentityError }] })
        onProgress?.(`同批隔离平台终验失败 · ${chainIdentityError}`)
      }
    }
  }
  let mcpAddressRestore: { state: ResultState; evidence: string; sha256: string } | undefined
  let mcpAddressRestoreError: string | undefined
  if (chain?.installation) {
    const proofPath = 'mcp-address-restoration.json'
    const switched = chain.journeys[1]?.checkpoints.some(check => check.id === 'models-and-mcp' && check.state === 'pass')
    let proof: Record<string, unknown>
    try {
      const priorRestore = finalized && JSON.parse(readFileSync(checkpointEvidence(evidenceDir, proofPath), 'utf8'))
      if (finalized && (priorRestore.state !== 'pass' || finalized.restoreSha256 !== sha256(join(evidenceDir, proofPath)))) {
        throw Error('已保存的 MCP 恢复回执发生变化')
      }
      const result = priorRestore ?? await chainMcpAddresses(chain.installation, 'restore')
      if (!result && (switched || chain.state === 'pass')) throw Error('旅程已切换 MCP 地址，缺少恢复快照')
      proof = result ? { state: 'pass', ...result } : { state: 'blocked', reason: '本轮尚未切换 MCP 地址' }
      if (result) onProgress?.('已恢复原 MCP 配置并核对运行投影')
    } catch (error) {
      const reason = publicOutput((error as Error).message)
      mcpAddressRestoreError = `MCP 地址恢复失败 · ${reason}`
      proof = { state: 'fail', reason }
      results.push({ suite: 'configuration', state: 'fail', steps: [{ name: 'restore-mcp-addresses', state: 'fail', reason }] })
      onProgress?.(mcpAddressRestoreError)
    }
    const file = join(evidenceDir, proofPath)
    writePersistentOutput(root, file, JSON.stringify(proof, null, 2) + '\n')
    mcpAddressRestore = { state: proof.state as ResultState, evidence: proofPath, sha256: sha256(file)! }
  }
  let cleanupError: string | undefined
  if (chain?.state === 'pass' && online && mcpAddressRestore?.state === 'pass' && !chainIdentityError) {
    try {
      persist(finalizationPath, { online, restoreSha256: mcpAddressRestore.sha256 }, root)
      const { cleanupJourneyRuntime } = await import('./journey-cleanup.mts')
      await cleanupJourneyRuntime({ root, directory: evidenceDir, apply: true, onProgress })
      onProgress?.('已清理私有运行资源，保留签发证据')
    } catch (error) {
      cleanupError = publicOutput((error as Error).message)
      results.push({ suite: 'deploy', state: 'fail', steps: [{ name: 'journey-cleanup', state: 'fail', reason: cleanupError }] })
      onProgress?.(`清理失败 · ${cleanupError}`)
    }
  }
  for (const suite of suites) {
    if (exactBatch && !release) {
      const reason = batchError ?? '12 条旅程需要 --release 当批候选包及 --journey-target 隔离平台'
      const step = preparationFailure ?? blockedStep(`${suite}-target`, reason)
      results.push({ suite, state: step.state, steps: [step] })
      continue
    }
    let isolatedEnvironment: Record<string, string> | undefined
    if ((exactBatch || (suite === 'evaluation-feedback' && options.journeyTarget)) && onlineJourneySuites.has(suite)) {
      try {
        if (options.journeyTarget && targetSha256 !== sha256(resolve(root, options.journeyTarget))) throw new Error('隔离目标已变化，请重新执行验收')
        if (!options.journeyTarget) throw new Error('线上旅程步骤缺少 --journey-target 指定的本机隔离平台')
        const { env, ...actual } = await journeyEnvironment(root, JSON.parse(readFileSync(resolve(root, options.journeyTarget), 'utf8')))
        if (exactBatch && release) {
          for (const [key, commit] of Object.entries(actual.revisions)) {
            if (commit !== release.repositories?.[key]?.commit) throw new Error(`在线验收的 ${key} 与冻结发布不符`)
          }
          const manifest = checkedBundleIdentity(evidenceDir, release)
          const { inspectRuntimeImage, selectedRuntimeImage } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/runtime-image.mts')
          const image = manifest.image
          const selected = selectedRuntimeImage(actual.data)
          const { image: installed } = inspectRuntimeImage(actual.program, actual.data, image.id)
          if (release.image?.id !== image.id || selected?.id !== image.id || installed.arch !== manifest.package?.arch
            || !installed.fingerprint || installed.fingerprint !== image.fingerprint) {
            throw new Error('隔离工作区所选 Runtime 与冻结发布的不可变 ID、架构或指纹不符')
          }
          if (online && JSON.stringify(online) !== JSON.stringify(actual)) throw new Error('在线工作区或平台进程在验收期间变化')
          online = actual
          env.HEP_JOURNEY_RUNTIME_IMAGE = installed.id
        }
        isolatedEnvironment = env
      }
      catch (error) {
        results.push({ suite, state: 'blocked', steps: [blockedStep(`${suite}-target`, (error as Error).message)] })
        continue
      }
    }
    const agent = (exactBatch || options.suite === 'core') && suite === 'agents' ? undefined : options.agent
    const runtimeImage = release?.image?.id ?? options.runtimeImage
    const plan = await suiteSteps(root, suite, { environment: testEnvironment, agent, release: releaseRef, runtimeImage,
      evidenceDir, run, targetSha256, includeMcp: !onlyInstall && (exactBatch || options.suite === 'core'), journeyTarget: options.journeyTarget, exactBatch, onlyInstall, scratchRoot })
    const stepResults: StepResult[] = [...plan.blocked]
    const scratch = ['smoke', 'unit', 'python', 'node', 'voice'].includes(suite) ? testScratch(root) : undefined
    try {
      for (const step of plan.steps) stepResults.push(await runStep(root, { ...step,
        env: { ...step.env, ...isolatedEnvironment, ...(scratch ? { TMPDIR: scratch } : {}) },
        timeoutMs: options.timeoutMs ?? step.timeoutMs }, evidenceDir, 180_000, onProgress))
    } finally { if (scratch) rmSync(scratch, { recursive: true, force: true }) }
    results.push({ suite, state: stateFor(stepResults), steps: stepResults })
  }
  let research: Record<string, ResearchReceipt> = {}
  const researchResult = results.find(result => result.suite === 'research-journeys')
  const researchStep = researchResult?.steps.find(step => step.name === 'research-journeys-e2e' && step.command)
  if (exactBatch && researchResult && researchStep) {
    const file = join(evidenceDir, 'research-journeys', 'result.json')
    try { research = researchReceipts(file, run, researchStep) }
    catch (error) {
      if (researchStep.state === 'pass') {
        researchStep.state = researchResult.state = 'fail'
        researchStep.reason = `研究子回执无效：${(error as Error).message}`
      }
    }
  }
  const deployResult = results.find(result => result.suite === 'deploy')
  if (exactBatch && !chain && release && deployResult) {
    try {
      observedByJourney['01'] = installationCheckpoints(evidenceDir, release)
      explainInstallExit(evidenceDir, release, deployResult.steps.find(step => step.name === 'offline-zip-install-e2e'))
    }
    catch (error) {
      deployResult.state = 'fail'
      deployResult.steps.push({ name: 'installation-checkpoints', state: 'fail', reason: (error as Error).message })
    }
  }
  const guiResult = results.find(result => result.suite === 'gui')
  if (exactBatch && !chain && guiResult?.state === 'pass') {
    try { observedByJourney['03'] = instanceLifecycleCheckpoint(evidenceDir) }
    catch (error) {
      guiResult.state = 'fail'
      guiResult.steps.push({ name: 'instance-lifecycle-checkpoint', state: 'fail', reason: (error as Error).message })
    }
  }
  const harnessResult = results.find(result => result.suite === 'harness')
  if (exactBatch && !chain && release?.image?.id && harnessResult?.state === 'pass') {
    try { observedByJourney['04'] = harnessReloadCheckpoint(evidenceDir, release.image.id) }
    catch (error) {
      harnessResult.state = 'fail'
      harnessResult.steps.push({ name: 'harness-reload-checkpoint', state: 'fail', reason: (error as Error).message })
    }
  }
  const journeys = chain?.journeys ?? (exactBatch ? summarizeJourneys(results, research, observedByJourney, definitions) : undefined)
  const evidencePaths = new Set(journeys?.flatMap(row => row.checkpoints.flatMap(check => check.evidence ?? [])))
  const evidenceSha256 = Object.fromEntries([...evidencePaths].sort().map(path => {
    const hash = sha256(checkpointEvidence(evidenceDir, path))
    if (!hash) throw new Error(`验收证据无法计算摘要：${path}`)
    return [path, hash]
  }))
  const report = {
    schemaVersion: exactBatch ? 3 : 1,
    ...(exactBatch ? { journeyContractVersion: options.chain ? currentVersion : journeyContractVersion, evidenceSha256 } : {}),
    ...(scope ? { journeyScope: scope } : {}),
    ...(handoff && handoffJourney ? { [journeyHandoffFields[handoffJourney]]: { report: relative(root, handoff.path), sha256: handoff.sha256, runId: handoff.runId,
      releaseId: handoff.releaseId, archiveSha256: handoff.archiveSha256, workspaceId: handoff.workspaceId } } : {}),
    ...(candidate ? { installCandidate: { ...candidate, ...(existsSync(candidateLog) ? { log: relative(root, candidateLog) } : {}) } } : {}),
    runId,
    inputSha256,
    evidence: relative(root, evidenceDir),
    command: 'hep-lab-space test',
    suite: options.suite,
    state: cleanupError || chainIdentityError || mcpAddressRestore?.state === 'fail' ? 'fail' as const : chain?.state ?? stateFor(journeys ?? results.flatMap(result => result.steps)),
    startedAt,
    finishedAt: now(),
    options: { offlineInstall: !handoffSpec && ['core', 'deploy', 'mcp', 'journeys'].includes(options.suite), environment: testEnvironment, agent: options.chain ? journeyAgentId : instanceAgent ?? options.agent ?? null, release: releaseRef ?? options.release ?? null, runtimeImage: options.runtimeImage ?? null,
      ...(handoffJourney === '07' && options.resumeDiagnosis ? { resumeDiagnosis: resolve(root, options.resumeDiagnosis) } : {}),
      ...(handoffJourney === '08' && options.resumeRegression ? { resumeRegression: resolve(root, options.resumeRegression) } : {}),
      ...(scratchRoot ? { scratchRoot } : {}) },
    environment,
    ...(exactBatch ? { batch: release ? { release } : batch, online } : {}),
    ...(chain ? { journeyChain: chain.phases } : {}),
    ...(mcpAddressRestore ? { mcpAddressRestore } : {}),
    cleanup: { policy: 'driver-owned', note: '真实驱动经产品入口清理自己的实例并记录 HOME、会话与未清理对象，远端安装保留。超时终止步骤进程组及继承该步骤标识的本 UID 本地进程；容器、远端和主动清空环境的服务由驱动按回执清理。' },
    results,
    ...(journeys ? { journeys } : {}),
  }
  mkdirSync(dirname(jsonPath), { recursive: true, mode: 0o700 })
  const json = JSON.stringify(report, null, 2) + '\n'
  writePersistentOutput(root, join(evidenceDir, 'report.json'), json)
  writePersistentOutput(root, jsonPath, json)
  const htmlPath = jsonPath.replace(/\.json$/i, '.html')
  const escaped = JSON.stringify(report).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  writePersistentOutput(root, htmlPath, `<!doctype html><meta charset="utf-8"><title>hep-lab test ${options.suite}</title><pre>${escaped}</pre>\n`)
  const summaryPath = jsonPath.replace(/\.json$/i, '.summary.md')
  const installationSummary = onlyInstall ? journeys?.[0]?.reason : undefined
  const summary = [
    '# 平台验收摘要', '',
    `套件 \`${report.suite}\` 的结果为 \`${report.state}\`。`,
    ...(scope ? [`本次范围为旅程 ${scope}。`] : []),
    ...(candidate ? [`当前源码候选包 ${candidate.reused ? '已复用' : '已构建'}，环境为 \`${candidate.environment}\`。`,
      `源码摘要为 \`${candidate.sourceSha256}\`。`] : []),
    `本次运行从 \`${report.startedAt}\` 至 \`${report.finishedAt}\`。`,
    `运行 ID 为 \`${runId}\`。报告 SHA-256 为 \`${createHash('sha256').update(json).digest('hex')}\`。`, '',
    ...(chain && report.state !== 'pass' ? [
      '## 同批验收停止原因', '',
      ...[chain.journeys.find(row => row.state !== 'pass')?.reason, chainIdentityError, mcpAddressRestoreError, cleanupError]
        .flatMap(reason => reason ? reason.split(/\r?\n/).map(line => `> ${line}`) : []), '',
    ] : []),
    '| 套件 | 结果 | 通过 | 失败 | 受阻 | 证据不足 |',
    '|---|---|---:|---:|---:|---:|',
    ...report.results.map(result => {
      const counts = (['pass', 'fail', 'blocked', 'inconclusive'] as const)
        .map(state => result.steps.filter(step => step.state === state).length)
      return `| ${result.suite} | ${result.state} | ${counts.join(' | ')} |`
    }),
    ...('journeys' in report && report.journeys ? ['', '| 旅程 | 端到端验收 | 支撑结果 | 支撑套件 | 待补证据 |', '|---|---|---|---|---|',
      ...report.journeys.map(row =>
        `| ${row.id} ${row.title} | ${row.state} | ${row.supportingState} | ${row.suites.join('、') || '—'} | ${row.missingEvidence.join('；') || '—'} |`)] : []),
    ...(installationSummary ? ['', '## 安装验收诊断', '', ...installationSummary.split(/\r?\n/).map(line => `> ${line}`)] : []),
    '', '具体来源版本、前提及各步骤证据见同次 JSON 报告。', '',
  ].join('\n')
  writePersistentOutput(root, summaryPath, summary)
  onProgress?.(`${options.suite}${stage} ${resultLabels[report.state]}，结果 ${relative(root, jsonPath)}`)
  return { ...report, report: { json: relative(root, jsonPath), html: relative(root, htmlPath), summary: relative(root, summaryPath), evidence: relative(root, evidenceDir) } }
}

export function isSuite(value: string | undefined): value is SuiteName { return value === 'core' || value === 'journeys' || suiteNames.some(suite => suite === value) }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const suite = process.argv[2]
  if (!isSuite(suite)) { console.error(`用法：runner.mts <${['core', 'journeys', ...suiteNames].join('|')}>`); process.exitCode = 2 }
  else runTests({ suite, onProgress: writeTestProgress }).then(result => { console.log(JSON.stringify(result, null, 2)); if (result.state === 'fail') process.exitCode = 1; else if (result.state === 'blocked' || result.state === 'inconclusive') process.exitCode = 2 }).catch(error => { console.error(error); process.exitCode = 1 })
}
