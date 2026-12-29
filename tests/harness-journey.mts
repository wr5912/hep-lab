import { installedRepositoryLayout } from './journey-layout.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { publicOutput } from '../tools/package.mts'
import { writePersistentOutput } from '../tools/storage.mts'
import { workspaceScratchDirectory } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { activateHandoff, openPrivatePlatform } from './configuration.mts'
import { authorAndReadback, buildAuthoredHarness, prepareHarnessAuthoring, rebuildDeclaredHarnessAssets, restoreAuthoredHarness, webHarnessLayout } from './harness-journey-assets.mts'
import { authorJourneyEvaluation, readJourneyEvaluation } from './harness-journey-cases.mts'
import { assertHarnessOperationsSettled, captureHarnessRuntime, rollbackHarnessRuntime, runHarnessDebug, runHarnessReload } from './harness-journey-runtime.mts'
import { readHarnessHandoff, type CheckpointReceipt } from './journey-checks.mts'
import { journeyAgentId, journeyContract } from './journey-deep.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const agentId = journeyAgentId
const sourceId = `business:${agentId}`
const progress = (message: string) => console.error(`旅程 04 ${message}`)
const describeError = (error: unknown) => publicOutput((error instanceof Error ? error.message : String(error)).split('\n', 1)[0])
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
type PlatformCall = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']
type Evaluation = Awaited<ReturnType<typeof authorJourneyEvaluation | typeof readJourneyEvaluation>>['evaluation']

export async function freezeCandidate(platform: PlatformCall, repository: string, runId: string,
  evaluation: Evaluation, assetContractSha256: string) {
  const dir = `agents/${agentId}`
  const git = (args: string[], index?: string) => execFileSync('git', args, {
    cwd: repository, timeout: 90_000, maxBuffer: 8 * 1024 * 1024,
    ...(index ? { env: { ...process.env, GIT_INDEX_FILE: index } } : {}),
  })
  const ref = `refs/hep/acceptance/j04/${runId}`
  const commitBefore = git(['rev-parse', 'HEAD']).toString().trim()
  const working = await platform('agents/business/detail', { source: sourceId })
  const { contract } = webHarnessLayout(working.harness)
  assert.equal(working.repository, repository)
  assert.equal(working.commit, commitBefore)
  assert.equal(evaluation.path, `${dir}/evaluation.md`)
  assert.equal(sha256(readFileSync(join(repository, contract))), assetContractSha256, '业务资产合同已偏离本次构建输入')
  const temporary = mkdtempSync(join(workspaceScratchDirectory(root, 'work'), 'operation-journey-index-'))
  const index = join(temporary, 'candidate.index')
  let commit: string | undefined
  let refCreated = false
  try {
    git(['read-tree', commitBefore], index)
    // 将私有包中实际运行的整份 Mock 源固定为候选，独立索引不改写原工作区待提交内容。
    git(['add', '-A', '--', dir, contract], index)
    const tree = git(['write-tree'], index).toString().trim()
    commit = git(['-c', 'user.name=HEP Acceptance', '-c', 'user.email=hep-acceptance@localhost',
      'commit-tree', tree, '-p', commitBefore, '-m', '冻结旅程 04 Mock Harness 验收候选']).toString().trim()
    assert.match(commit, /^[a-f0-9]{40}$/)
    git(['diff', '--quiet', commit, '--', dir, contract], index)
    assert.equal(sha256(git(['show', `${commit}:${contract}`])), assetContractSha256, '固定候选缺少本次构建的业务资产合同')
    assert.equal(sha256(git(['show', `${commit}:${evaluation.path}`])), evaluation.sha256, '固定候选评测文件与平台回读不一致')
    assert.equal(sha256(git(['show', `${commit}:${dir}/harness.yaml`])),
      sha256(readFileSync(join(repository, dir, 'harness.yaml'))), '固定候选装载声明与当前工作树不一致')
    git(['update-ref', ref, commit, ''])
    refCreated = true

    const selector = `${sourceId}@${commit}`
    const expectedCase = 'authoredCase' in evaluation ? evaluation.authoredCase : evaluation.referenceCase
    const [pinned, test] = await Promise.all([
      platform('agents/business/detail', { source: selector }),
      platform('agents/cases/read', { experiment_id: selector, case_id: expectedCase.id }),
    ])
    assert.equal(pinned.source_id, selector)
    assert.equal(pinned.commit, commit)
    assert.equal(pinned.dirty, false)
    assert.equal(pinned.repository, repository)
    assert.deepEqual(pinned.harness, working.harness, '固定候选与运行工作树的 Harness 声明不同')
    assert.equal(test.path, evaluation.path)
    assert.deepEqual(test.case, expectedCase)
    assert.equal(test.sha256, evaluation.sha256)
    assert.equal(git(['rev-parse', 'HEAD']).toString().trim(), commitBefore)
    return { ref, commit, tree, parent: commitBefore, sourceId: selector, platformDigest: pinned.digest, assetContractPath: contract, assetContractSha256,
      workingDigest: working.digest, retention: 'ephemeral' as const, evaluationSha256: evaluation.sha256 }
  } catch (error) {
    if (refCreated && commit) git(['update-ref', '-d', ref, commit])
    throw error
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, output: { type: 'string' } } })
  assert.ok(values.handoff && values.output, '04 需要 --handoff 和 --output')
  const parent = readHarnessHandoff(root, values.handoff)
  const { runId, releaseId, archiveSha256, workspaceId, instance: handoff, source } = parent
  const identity = { runId, releaseId, archiveSha256, workspaceId }
  const output = resolve(values.output)
  mkdirSync(output, { mode: 0o700 })
  const report: { journey: '04'; state: 'running' | 'pass' | 'fail' | 'blocked'; handoff: typeof identity;
    checkpoints: CheckpointReceipt[]; failure?: { message: string } } = {
    journey: '04', state: 'running', handoff: identity, checkpoints: [],
  }
  let operations: NonNullable<Parameters<typeof assertHarnessOperationsSettled>[1]> = []
  const save = (name: string, evidence: unknown) => {
    if (name === 'runtime-operations.json') operations = structuredClone(evidence) as typeof operations
    writePersistentOutput(root, join(output, name), JSON.stringify(evidence, null, 2) + '\n')
  }
  const checks = journeyContract[3].checkpoints
  let phase = checks[0].id
  const begin = (id: string) => { phase = id; console.error(`阶段：${id}`) }
  const record = (value: unknown, extra: string[] = []) => {
    const file = `${phase}.json`
    save(file, value)
    report.checkpoints.push({ id: phase, state: 'pass', evidence: [file, ...extra] })
    save('result.json', report)
  }
  let fixture: Awaited<ReturnType<typeof prepareHarnessAuthoring>> | undefined
  let restoreRuntime: (() => Promise<unknown>) | undefined
  let operationsSettled: (() => Promise<unknown>) | undefined

  try {
    begin('author-and-readback')
    assert.equal(handoff.agentId, agentId, '04 业务调试只接续已验收的本地 Mock')
    progress('核对 03 私有实例、业务仓、模型和本地 Mock 的实际运行身份')
    const active = await activateHandoff(source.source)
    const gatewayOrigin = new URL(handoff.entry).origin
    const target = { ...active, workspaceId, gatewayOrigin, businessOrigin: gatewayOrigin }
    const { platform } = await openPrivatePlatform(target.base, target.data, workspaceId)
    const repository = realpathSync(installedRepositoryLayout(dirname(target.program)).business)
    const [observed, connectivity, access, business] = await Promise.all([
      platform('instances/detail', { name: handoff.instance.name }), platform('mcp/configuration'),
      platform('mcp/control/status'), platform('agents/business/detail', { source: sourceId }),
    ])
    assert.equal(business.repository, repository, '当前业务仓与交接安装路径不一致')
    assert.equal(observed.instance.name, handoff.instance.name)
    assert.equal(observed.instance.source_id, sourceId)
    assert.equal(observed.instance.image_id, active.imageId)
    assert.deepEqual(observed.instance.model_policy.default, source.configuration.selection)
    assert.equal(connectivity.revision, handoff.mcpRevision, '本地 MCP 配置修订已偏离 03 交接')
    // 业务访问文件也保存实例登记。其他验收实例的启停可以改变原始写入修订。
    assert.equal(access.configuration.schemaVersion, 1, '运行权限配置缺少有效版本')
    assert.equal(access.configuration.enabled, true, '业务访问控制未启用')
    assert.match(access.revision, /^[a-f0-9]{64}$/)
    assert.equal(observed.instance.asset_status.loaded.digest, handoff.instance.asset_status.loaded.digest)
    const acceptanceId = randomUUID()
    fixture = await prepareHarnessAuthoring({ platform, agentId, runId: acceptanceId })
    const common = { platform, target, handoff, fixture, progress, save }
    const previous = await captureHarnessRuntime(common)
    operationsSettled = () => assertHarnessOperationsSettled(common, operations)
    restoreRuntime = () => rollbackHarnessRuntime(common, previous, operations)
    progress('从平台预览、保存并回读本次 Harness 资产')
    record(await authorAndReadback(fixture), ['runtime-baseline.json'])

    begin('build-and-reload')
    progress('构建、回读产物并核对实际重载与重启')
    const build = await buildAuthoredHarness(fixture)
    const declaredAssets = await rebuildDeclaredHarnessAssets(fixture)
    save('managed-build.json', { ...build, declaredAssets })
    const runtime = await runHarnessReload({ ...common, previous, assetBuild: build })
    record({ build, declaredAssets, runtime }, ['managed-build.json', 'runtime-operations.json', 'runtime-stale-reload.json'])

    begin('debug-and-recover')
    record(await runHarnessDebug({ ...common, runtime }), ['business-native-readiness.json', 'business-native-turn.json', 'workflow-request.json', 'workflow-observation.json'])

    begin('candidate-and-evaluation')
    const { evaluation, coverage } = await readJourneyEvaluation({ platform, sourceId })
    progress('冻结候选并通过平台回读固定版本和评测用例')
    const [readiness, live, finalMcp, finalAccess] = await Promise.all([
      active.assertReady(), platform('instances/detail', { name: handoff.instance.name }),
      platform('mcp/configuration'), platform('mcp/control/status'),
    ])
    assert.deepEqual(readiness, active.identity)
    assert.equal(finalMcp.revision, handoff.mcpRevision)
    assert.deepEqual(finalAccess.configuration, access.configuration, 'Harness 开发期间有效运行权限配置发生变化')
    assert.equal(live.instance.state, 'running')
    assert.equal(live.instance.asset_status.status, 'current')
    assert.equal(live.instance.asset_status.loaded.digest, runtime.candidateDigest)
    const candidate = await freezeCandidate(platform, repository, acceptanceId, evaluation, build.assetContractSha256)
    record({ ...identity, parentReportSha256: parent.sha256, candidate, evaluation,
      coverage: { ...coverage, declaredByHarness: business.harness.capabilities ?? {} },
      instance: { name: handoff.instance.name, sourceId, imageId: active.imageId, entry: handoff.entry,
        loaded: live.instance.asset_status.loaded, originalSessionId: handoff.sessionId },
      environment: { base: active.base.href, model: source.configuration.selection, mcpRevision: finalMcp.revision,
        controlRevisions: { handoff: handoff.controlRevision, initial: access.revision, final: finalAccess.revision },
        effectiveControlSha256: sha256(Buffer.from(JSON.stringify(finalAccess.configuration))) } })
    report.state = 'pass'
  } catch (error) {
    report.state = (error as { blocked?: boolean }).blocked ? 'blocked' : 'fail'
    const message = describeError(error)
    report.failure = { message }
    save('failure.json', { phase, message })
    let recovery
    if (fixture && operationsSettled && restoreRuntime) {
      console.error('阶段：restore-original-harness')
      try {
        await operationsSettled()
        recovery = { success: true, source: await restoreAuthoredHarness(fixture), runtime: await restoreRuntime() }
      } catch (cause) { recovery = { success: false, message: describeError(cause) } }
    }
    if (recovery) save('failure.json', { phase, message, recovery })
    report.checkpoints.push({ id: phase, state: report.state, reason: message, evidence: ['failure.json'] })
  } finally {
    save('result.json', report)
  }
  console.log(JSON.stringify({ state: report.state, evidence: output, failure: report.failure }))
  process.exitCode = report.state === 'pass' ? 0 : report.state === 'blocked' ? 2 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(describeError(error)); process.exitCode = 1 })
