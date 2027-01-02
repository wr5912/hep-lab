import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { beginOperation, resumeOperation } from './operation-registry.mts'
import { checkPackageInputs, packageWithPlan, resilienceEvidence,
  type FrozenSources, type PackageOptions } from './package.mts'
import { publicOutput, runPackageProcess, withPackageProcessRegistry } from './package-process.mts'
import { releaseResilienceReport, type ResilienceSources } from './resilience-evidence.mts'
import type { PackageArguments } from './package-arguments.mts'

type Stage = { name: string; startedAt: string; startMs?: number; endMs?: number; durationMs?: number
  status: 'running' | 'passed' | 'failed' | 'cancelled' | 'interrupted'; error?: string }
function failureStatus(cause: unknown) {
  return (cause as { cause?: { code?: string } })?.cause?.code === 'ABORT_ERR' ? 'cancelled' : 'failed'
}
type Attempt = { output: string; stages: Stage[] }
type Journal = { version: 1; options: PackageArguments; input?: unknown; attempts: Attempt[] }
const kind = 'release-package'

function resumeJournal(value: unknown): Journal {
  const row = value as Journal | undefined
  if (row?.version !== 1 || !row.options?.auto || !row.options.environment || row.options.kind !== 'all'
    || !Array.isArray(row.attempts) || !row.attempts.every(item => typeof item.output === 'string' && Array.isArray(item.stages))) {
    throw Error('缺少有效的打包阶段登记')
  }
  return row
}

export type PackageOperation = {
  output: string
  previousBundles?: string
  previousPlatform?: string
  previousResilienceReports: string[]
  log(name: string): string
  bind(input: unknown): void
  step<T>(name: string, run: () => T | Promise<T>): Promise<T>
}

export async function runPackageOperation(root: string, values: PackageArguments, safe: (message: string) => string,
  run: (options: PackageArguments, progress: PackageOperation) => Promise<unknown>) {
  const operation = values.resume ? resumeOperation(root, values.resume, kind, true) : beginOperation(root, { kind, exclusive: true })
  let journal: Journal | undefined
  const progress = () => ({ version: 1, operationId: operation.id, ...(journal && { input: journal.input, attempts: journal.attempts }) })
  console.error(`hep-lab package 批次 ${operation.id}`)
  try {
    journal = values.resume ? resumeJournal(operation.progress()) : { version: 1, options: values, attempts: [] }
    const result = await withPackageProcessRegistry(operation, () => runAttempt(root, journal!, operation, safe, run))
    operation.close('succeeded')
    const report = { ...progress(), status: 'passed', result }
    if (values.json || journal.options.json) console.log(JSON.stringify(report, null, 2))
    else console.log(`双包预检通过。批次记录 ${operation.directory}`)
    return report
  } catch (cause) {
    const error = safe((cause as Error).message)
    const status = failureStatus(cause)
    operation.close(status, { reason: error })
    if (values.json || journal?.options.json) console.log(JSON.stringify({ ...progress(), status, error }, null, 2))
    throw cause
  }
}

function previousOutputs(attempts: Attempt[]) {
  const passed = (attempt: Attempt, name: string) => attempt.stages.some(stage => stage.name === name && stage.status === 'passed')
  const previousBundles = attempts.find(attempt => passed(attempt, 'agent') && attempt.stages.some(stage => stage.name === 'verify-bundles'))?.output
  const previousPlatform = attempts.find(attempt => passed(attempt, 'platform')
    && attempt.stages.some(stage => stage.name === 'agent' && stage.status === 'failed'))?.output
  return { previousBundles, previousPlatform }
}

async function runAttempt(root: string, journal: Journal, operation: ReturnType<typeof beginOperation>, safe: (message: string) => string,
  run: (options: PackageArguments, progress: PackageOperation) => Promise<unknown>) {
  const previous = journal.attempts.slice().reverse()
  // resumeOperation 已确认旧进程的租约失效。禁止把中断后的文件当成已验证阶段。
  for (const item of previous) for (const stage of item.stages) {
    if (stage.status === 'running') stage.status = 'interrupted'
  }
  const index = journal.attempts.length + 1
  const base = resolve(root, journal.options.output ?? join(root, '.hep/releases', operation.id))
  const output = previous.length ? join(dirname(base), `${basename(base)}-retry-${index}`) : base
  const attempt: Attempt = { output, stages: [] }
  journal.attempts.push(attempt)
  const write = () => operation.saveProgress(journal)
  write()
  operation.recordRetained(output, '自动打包候选及后续预检')
  return run({ ...journal.options, output }, {
    output, ...previousOutputs(previous),
    previousResilienceReports: previous.flatMap((attempt, offset) => attempt.stages.some(
      stage => stage.name === 'resilience' && stage.status === 'passed')
      ? [join(attempt.output, releaseResilienceReport), join(operation.directory, `${index - offset - 1}-resilience-report.log`)] : []),
    log: name => join(operation.directory, `${index}-${name}.log`),
    bind(input) {
      const normalized = JSON.parse(JSON.stringify(input))
      if (journal.input !== undefined && !isDeepStrictEqual(journal.input, normalized)) throw Error('冻结来源或配置变化，请用 --auto 建立新批次')
      journal.input = normalized
      write()
    },
    async step(name, action) {
      operation.assertActive()
      const started = performance.now()
      const stage: Stage = { name, startMs: started, startedAt: new Date().toISOString(), status: 'running' }
      attempt.stages.push(stage)
      write()
      console.error(`hep-lab package ${name}`)
      try {
        const result = await action()
        stage.status = 'passed'
        return result
      } catch (cause) {
        stage.status = failureStatus(cause)
        stage.error = safe((cause as Error).message)
        throw cause
      } finally {
        stage.endMs = performance.now()
        stage.durationMs = Math.round(stage.endMs - started)
        write()
      }
    },
  })
}

export function requireResilienceReport(root: string, file: string, image: string, sources?: ResilienceSources) {
  const evidence = resilienceEvidence(root, file, false, image, sources)
  if (evidence.result.status !== 'verified') throw Error('C-ISO-03 ' + evidence.result.reason)
  return evidence
}

async function automaticResilience(root: string, frozen: FrozenSources, operation: PackageOperation) {
  const image = frozen.lock.image.id
  for (const file of operation.previousResilienceReports) {
    if (!file) continue
    const evidence = resilienceEvidence(root, file, false, image, frozen.repositories)
    if (evidence.result.status === 'verified') return evidence
  }
  await ensureRuntimeAvailable(root, frozen, operation)
  const file = operation.log('resilience-report')
  const { resilienceCancellationGraceMs } = await import('../harness-engineering-platform/tests/support/resilience-program.mts')
  const { recordWorkspaceResilience } = await import('./resilience-run.mts')
  await recordWorkspaceResilience(root, file, image, () =>
    runPackageProcess(root, join(root, 'tools/hep-lab'), ['platform', 'test', 'resilience',
      '--runtime-image', image, '--json', '--report', file],
    { log: operation.log('resilience'), terminationGraceMs: resilienceCancellationGraceMs }), frozen.repositories)
  return requireResilienceReport(root, file, image, frozen.repositories)
}

async function ensureRuntimeAvailable(root: string, frozen: FrozenSources, operation: PackageOperation) {
  try {
    await runPackageProcess(root, 'docker', ['image', 'inspect', '--format', '{{.Id}}', frozen.lock.image.id], { capture: true })
  } catch {
    await runPackageProcess(root, join(root, 'tools/hep-lab'), ['runtime', 'verify', '--environment', frozen.lock.environment, '--load'],
      { log: operation.log('runtime-load') })
  }
}

export async function preparePackageCheckSources(root: string, frozen: FrozenSources, operation: PackageOperation) {
  const program = join(root, frozen.repositories.platform.path)
  const { packageCheckSourceReady, verifyPackageWorkspaceEnvironment } = await import('./package-preflight.mts')
  verifyPackageWorkspaceEnvironment(root)
  if (!packageCheckSourceReady(program)) {
    await operation.step('prepare-check-dependencies', () => runPackageProcess(root, process.execPath,
      [join(program, 'packages/tooling/hep-deploy/build/source-build.mts'), '--platform-only', '--offline'],
      { log: operation.log('prepare-check-dependencies') }))
  }
}

export async function automaticPackage(root: string, kind: string, values: PackageOptions & PackageArguments, plan: any, frozen: FrozenSources, operation: PackageOperation,
  supplied?: ReturnType<typeof requireResilienceReport>) {
  await operation.step('input-preflight', () => checkPackageInputs(root, plan, kind, values, frozen))
  await operation.step('installation-contracts', () => runPackageProcess(root, process.execPath, ['--test',
    'harness-engineering-platform/packages/tooling/hep-deploy/test/verify.test.mjs',
    'harness-engineering-platform/packages/tooling/hep-deploy/test/installation-files.test.mjs'],
  { log: operation.log('installation-contracts') }))
  await operation.step('workspace-check', () => runPackageProcess(root, join(root, 'tools/hep-lab'),
    ['check', '--strict', '--inventory', '--json'], { log: operation.log('workspace-check') }))
  await operation.step('dsh-contract', () => runPackageProcess(root, join(root, 'tools/hep-lab'),
    ['check', '--repo', 'platform', '--point', 'B', '--id', 'C-EXT-02', '--strict', '--json'], { log: operation.log('dsh-contract') }))
  const { preflightRelease } = await import('./release.mts')
  const expected = { repositories: frozen.repositories, kind, agent: values.agent, agentPlatformUrl: values['target-platform-url'],
    journeyStandalone: Boolean(values['journey-standalone']), environment: plan.environment, arch: plan.arch,
    config: plan.config, runtime: plan.runtime, assetContract: plan.assetContract, image: plan.image }
  const verify = (path: string) => preflightRelease(root, path, message => console.error(message), expected)
  const { previousBundles, previousPlatform } = operation
  if (previousBundles && !supplied) {
    try { return await operation.step('recheck-bundles', () => verify(previousBundles)) }
    catch (error) { console.error(publicOutput((error as Error).message)) }
  }
  const evidence = supplied ?? await operation.step('resilience', () => automaticResilience(root, frozen, operation))
  const out = await packageWithPlan(root, values, plan, evidence, frozen, operation, previousPlatform)
  return operation.step('verify-bundles', () => verify(out!))
}
