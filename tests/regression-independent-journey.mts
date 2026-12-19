import { installedRepositoryLayout } from './journey-layout.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { verifyBaselineMockService } from './baseline-journey-mock.mts'
import { observeFrozenMockHoldout, reviewBaseline } from './baseline-journey-review.mts'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { openPrivatePlatform } from './configuration.mts'
import { checkpointEvidence, firstRequiredToolsProof } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { baselineRegressionMcpTools, readRegressionHandoff, regressionMcpTools } from './regression-journey-handoff.mts'
import { independentAssetBinding, privateRegressionSetupDigest, readPrivateAssessmentAssets, readPrivateRegressionSetup, regressionArms, sealPrivateRegressionProof,
  verifyIndependentRegressionArm, withinDirectory, type RegressionArm } from './regression-private-handoff.mts'
import { preparePrivateRegressionRun } from './regression-private-run.mts'
import { resolveRegressionCredential, verifyEvaluationHomeControls } from './regression-private-workspace.mts'
import { firstRequestHasTool, verifyAssetReadOnlySupport } from './read-only-support.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex')
const sameCases = (actual: string[], expected: string[]) => assert.deepEqual(actual.toSorted(), expected.toSorted())

export function prepareRegressionAssets(input: ReturnType<typeof readRegressionHandoff>, setup: string, holdout: string, development?: string) {
  const { config } = readPrivateRegressionSetup(setup, input)
  const binding = independentAssetBinding(input, config.workspaceId)
  const original = input.source.source.source.source.instance
  assert.ok(realpathSync(holdout) === holdout && ![dirname(original.data), dirname(original.program), setup]
    .some(directory => withinDirectory(directory, holdout) || withinDirectory(holdout, directory)),
  '原始留出须位于开发与执行工作区之外')
  const document = development ?? join(installedRepositoryLayout(dirname(original.program)).business, 'agents/security-operations-expert/evaluation.md')
  assert.ok(realpathSync(document) === document && lstatSync(document).isFile() && !withinDirectory(holdout, document),
    '开发评测文档须使用独立于留出的普通文件')
  assert.equal(sha256(readFileSync(document)), binding.developmentEvaluationSha256, '开发用例原始文档与 06 冻结摘要不同')
  if (lstatSync(join(setup, 'assessment-assets.json'), { throwIfNoEntry: false })) readPrivateAssessmentAssets(setup, input)
  const program = config.candidateProgram
  assert.ok(typeof program === 'string' && realpathSync(program) === program && withinDirectory(setup, program), '独立评测程序须位于独立工作区')
  const parser = 'packages/host/hep-evaluation/lib/contract.js'
  const expectedParser = input.optimization.candidate.executionProgram?.implementation[parser]
  assert.ok(expectedParser && sha256(readFileSync(checkpointEvidence(program, parser))) === expectedParser, '独立评测解析器与交接的冻结程序不同')
  const node = process.env.HEP_NODE || process.execPath
  const args = ['--data', config.data, '--program', program, '--holdout', holdout, '--origin', binding.originWorkspaceId,
    '--source', binding.sourceId, '--holdout-sha256', binding.holdoutEvaluationSha256,
    '--holdout-manifest-sha256', binding.holdoutManifestSha256, '--handoff-sha256', binding.parentReportSha256,
    ...binding.holdoutCaseIds.flatMap(id => ['--holdout-case', id])]
  const stage = (extra: string[]) => {
    try {
      return JSON.parse(execFileSync(node, [join(root, 'tests/regression-independent-asset.mts'), ...args, ...extra],
        { cwd: setup, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }))
    } catch (error) {
      throw new Error('独立评测资产未能冻结，请核对 06 清单、文件权限和用例原件', { cause: error })
    }
  }
  const heldout = stage([])
  const paired = stage(['--development', document, '--development-sha256', binding.developmentEvaluationSha256,
    ...binding.developmentCaseIds.flatMap(id => ['--development-case', id])])
  const receipt = { schemaVersion: 1, binding, heldout, paired }
  const temporary = mkdtempSync(join(setup, '.assessment-assets-'))
  try {
    const file = join(temporary, 'receipt.json')
    writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    try { linkSync(file, join(setup, 'assessment-assets.json')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  } finally { rmSync(temporary, { recursive: true }) }
  const persisted = readPrivateAssessmentAssets(setup, input)
  assert.deepEqual(persisted.assets, receipt, '私有复核目录已有另一份冻结资产，请使用对应的独立目录')
  return persisted.assets
}

async function independentRegressionRun(input: ReturnType<typeof readRegressionHandoff>, setup: string, arm: RegressionArm,
  output: string, execute: boolean) {
  const { source, optimization, workspaceId: origin, sha256: handoffDigest } = input
  const toolReadiness = input.route === 'optimized' ? input.optimization.toolReadiness : undefined
  const original = source.source
  const originalRuntime = original.source.source.instance
  const originalConfiguration = original.source.source.source.configuration
  const read = (name: string) => JSON.parse(readFileSync(checkpointEvidence(setup, name), 'utf8'))
  const { config, assets, sha256: assessmentAssetsSha256 } = readPrivateAssessmentAssets(setup, input)
  const coordinator = read('current-coordinator.json'), policyProof = read('model-policy-proof.json')
  const { data, program: coordinatorRoot, workspaceId } = config
  const base = new URL(config.base)
  assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && base.pathname === '/hep/'
    && Number(base.port) >= 1024 && !base.username && !base.password && !base.search && !base.hash
    && base.href === coordinator.base && data === coordinator.data && workspaceId === coordinator.workspaceId
    && coordinatorRoot === coordinator.program && coordinator.status === 'running')
  const stable = () => {
    const state = managedState(data, coordinatorRoot)
    assert.ok(state?.phase === 'running' && state.pid === coordinator.pid && state.birth === coordinator.birth
      && state.host === base.hostname && state.port === Number(base.port) && ownsPort(state.pid, state.host, state.port),
    '独立评测协调器与真实监听或启动回执不一致')
  }
  const setupSha256 = privateRegressionSetupDigest(setup)
  stable()
  const { platform } = await openPrivatePlatform(base, data, workspaceId)
  const verifyEnvironment = async () => {
    stable()
    assert.equal(privateRegressionSetupDigest(setup), setupSha256, '独立评测的准备回执发生改变')
    assert.equal(readPrivateAssessmentAssets(setup, input).sha256, assessmentAssetsSha256, '独立评测的冻结资产回执发生改变')
    const [mcp, control] = await Promise.all([platform('mcp/configuration'), platform('mcp/control/status')])
    assert.equal(control.configuration?.enabled, true, '独立托管评测需要启用业务运行控制')
    const revision = verifyMcpAssetPublication(mcp, data, base.hostname, mcp.revision, true)
    const mock = await verifyBaselineMockService()
    const effectiveMockSha256 = sha256(Buffer.from(JSON.stringify({ mock, control: control.configuration, groups: mcp.value.groups,
      sources: mcp.value.servers.filter((server: any) => server.enabled !== false)
        .map(({ id, url, tools }: any) => ({ id, url, tools })) })))
    return { mcp, revision, effectiveMockSha256 }
  }
  const before = await verifyEnvironment()
  const { model, reviewer } = original.baseline.environment
  const candidate = arm !== 'baseline'
  const inheritedRequiredMcpTools = baselineRegressionMcpTools(source)
  const requiredMcpTools = regressionMcpTools(input, arm)
  const selected = candidate ? optimization.candidate : optimization.baseline
  assert.ok(selected.executionProgram && selected.sourceDiagnosis, '私有评测须提供前序冻结的程序与源码诊断策略')
  const program = { ...selected.executionProgram, root: candidate ? config.candidateProgram : coordinatorRoot }
  assert.ok(typeof program.root === 'string' && program.root.startsWith(setup + '/'), '实际程序必须在独立复核工作区内')
  verifyEvaluationHomeControls(program.root, selected.executionProgram.root)
  const asset = arm === 'holdout' ? assets.heldout : assets.paired
  assert.ok(asset.workspace_id === workspaceId && asset.origin_workspace_id === origin)
  const caseIds = arm === 'holdout' ? optimization.holdoutCaseIds : [...optimization.developmentCaseIds, ...optimization.holdoutCaseIds]
  sameCases(asset.case_ids, caseIds)
  if (arm === 'holdout') assert.equal(asset.evaluation_sha256, optimization.holdoutEvaluationSha256)
  const modelPolicyPath = checkpointEvidence(setup, 'model-policy.json')
  assert.ok(policyProof.verified === true && policyProof.modelPolicyPath === modelPolicyPath
    && policyProof.modelPolicySha256 === sha256(readFileSync(modelPolicyPath))
    && policyProof.inputFingerprint === policyProof.expectedInputFingerprint
    && policyProof.reviewPolicyDigest === policyProof.expectedReviewPolicyDigest, '私有模型策略与 07 已实际验证的输入不同')
  const modelEnvironment = await resolveRegressionCredential(originalRuntime.program, originalConfiguration.manager, originalRuntime.data)
  assert.ok(typeof modelEnvironment.DEEPSEEK_API_KEY === 'string' && modelEnvironment.DEEPSEEK_API_KEY.length > 0,
    '私有评测缺少已授权的原生 DeepSeek 凭据')
  const progress = (message: string) => console.error('08 独立回归 ' + message)
  mkdirSync(output, { mode: 0o700 })
  const save = (name: string, content: unknown) => writeFileSync(join(output, name), JSON.stringify(content, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  try {
    const run = await preparePrivateRegressionRun({ data, environment: { ...process.env,
      HARNESS_PLATFORM_SERVICE_ROOT: coordinatorRoot, ...modelEnvironment }, workspaceId, originWorkspaceId: origin,
      node: process.env.HEP_NODE || process.execPath, modelPolicyPath, reviewPolicySha256: policyProof.reviewPolicyDigest, program,
      source: selected.sourceId, sourceRef: selected.sourceRef, candidateSha256: selected.candidateSha256,
      asset: { manifestSha256: asset.manifest_sha256, evaluationSha256: asset.evaluation_sha256 },
      caseIds, model, reviewer, imageId: config.image, imageFingerprint: config.imageFingerprint,
      sourceDiagnosis: selected.sourceDiagnosis,
      ...(requiredMcpTools ? { requiredMcpTools } : {}),
    }, { onProgress: progress })
    save('preview.json', { arm, parentReportSha256: handoffDigest, assessmentAssetsSha256, privateMcpRevision: before.revision, ...run.preview })
    if (!execute) return
    const actual = await run.execute({ onProgress: progress })
    const after = await verifyEnvironment()
    assert.equal(after.revision, before.revision)
    assert.equal(after.effectiveMockSha256, before.effectiveMockSha256)
    const privateExecution = { workspaceId, originWorkspaceId: origin, setupSha256,
      modelPolicySha256: run.preview.modelPolicySha256, runtimeMcpRevision: before.revision,
      effectiveMockSha256: before.effectiveMockSha256, verifiedStable: true }
    const review = actual.reviewInput
    const requiredToolsFirstRequest = inheritedRequiredMcpTools && firstRequiredToolsProof({
      runId: review.run.runId, cases: [...review.run.cases],
    }, inheritedRequiredMcpTools)
    save('sealed.json', { sealed: { ...actual.sealed, privateExecution, ...(requiredToolsFirstRequest ? { requiredToolsFirstRequest } : {}) },
      process: actual.process })
    const reserved = review.run.cases.filter(item => optimization.holdoutCaseIds.includes(item.caseId))
    sameCases(reserved.map(item => item.caseId), optimization.holdoutCaseIds)
    const observations = reserved.map(item => observeFrozenMockHoldout(item, model,
      !candidate && toolReadiness ? 'baseline' : 'candidate'))
    const sessions = new Set(observations.map(item => item.sessionId))
    assert.equal(sessions.size, reserved.length, '留出用例应各用一个新的原生会话')
    save('holdout-observation.json', { runId: actual.sealed.runId, cases: observations })
    if (arm !== 'holdout') {
      const developed = review.run.cases.filter(item => optimization.developmentCaseIds.includes(item.caseId))
      sameCases(developed.map(item => item.caseId), optimization.developmentCaseIds)
      const detail = await platform('agents/detail', { agent_id: 'security-operations-expert', source_id: selected.sourceId })
      const support = verifyAssetReadOnlySupport({ data, base, workspaceId, groups: after.mcp.value.groups, candidatePath: detail.path,
        profilePatch: detail.harness.loadable_assets.profile_patch.split('/').at(-1) })
      const independent = reviewBaseline({ run: { ...review.run, cases: developed }, frozen: { ...review.frozen, caseIds: optimization.developmentCaseIds },
        onlyPublishedAsset: true, readOnlySupport: support }, original.source.development.evaluation.authoredCase.id)
      save('development-review.json', independent)
      if (toolReadiness) {
        const caseId = toolReadiness.caseId
        const item = developed.find(row => row.caseId === caseId)
        const sessionId = independent.cases.find(row => row.caseId === caseId)?.actual?.sessionId
        assert.ok(item && sessionId)
        save('tool-readiness.json', { caseId, sessionId, firstToolVisible: firstRequestHasTool(item.files.trace, sessionId, publishedAssetTool) })
      }
    }
    save('result.json', { state: 'observed', arm, runId: actual.sealed.runId, reviewed: false })
  } catch (error) {
    save('failure.json', { arm, state: (error as { state?: string }).state ?? 'fail',
      message: publicOutput(String((error as Error).message)).split('\n', 1)[0] })
    throw error
  }
}

export async function runIndependentRegressionArms(output: string,
  execute: (arm: RegressionArm, directory: string) => Promise<void>, reuse: (arm: RegressionArm, directory: string) => void) {
  if (!lstatSync(output, { throwIfNoEntry: false })) mkdirSync(output, { mode: 0o700 })
  const identity = lstatSync(output)
  assert.ok(identity.isDirectory() && realpathSync(output) === output && identity.uid === process.getuid?.()
    && !(identity.mode & 0o077), '三臂回执须使用私有实体目录')
  for (const arm of regressionArms) {
    const path = join(output, arm)
    if (lstatSync(path, { throwIfNoEntry: false })) reuse(arm, path)
    else await execute(arm, path)
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === 'prepare-assets' || args[0] === 'run-all') {
    const { values } = parseArgs({ args: args.slice(1), options: { handoff: { type: 'string' }, setup: { type: 'string' },
      holdout: { type: 'string' }, development: { type: 'string' }, output: { type: 'string' }, execute: { type: 'boolean' } } })
    const { handoff, setup, holdout, development, output, execute } = values
    assert.ok(handoff && setup && holdout, '冻结独立资产需要 --handoff、--setup 和 --holdout')
    assert.ok(args[0] === 'run-all' ? output && execute : !output && !execute, '三臂独立执行使用 run-all --output <运行目录> --execute')
    const input = readRegressionHandoff(root, handoff)
    const setupDirectory = resolve(root, setup)
    const assets = prepareRegressionAssets(input, setupDirectory, resolve(root, holdout),
      development ? resolve(root, development) : undefined)
    if (args[0] === 'prepare-assets') console.log(JSON.stringify(assets))
    else {
      const directory = resolve(root, output!)
      const armed = (arm: RegressionArm, path: string) => { verifyIndependentRegressionArm(setupDirectory, path, arm, input) }
      await runIndependentRegressionArms(directory, (arm, path) => independentRegressionRun(input, setupDirectory, arm, path, true), armed)
      console.log(JSON.stringify({ state: 'observed', directory, arms: regressionArms }))
    }
    return
  }
  if (args[0] === 'seal-proof') {
    const { values } = parseArgs({ args: args.slice(1), options: { handoff: { type: 'string' }, setup: { type: 'string' },
      runs: { type: 'string' }, review: { type: 'string' }, 'development-report': { type: 'string' }, output: { type: 'string' } } })
    const { handoff, setup, runs, review, 'development-report': developmentReport, output } = values
    assert.ok(handoff && setup && runs && review && developmentReport && output,
      'seal-proof 需要 --handoff、--setup、--runs、--review、--development-report 和 --output')
    const input = readRegressionHandoff(root, handoff)
    console.log(JSON.stringify(sealPrivateRegressionProof(root, input, { setup, runs, review, developmentReport, output })))
    return
  }
  const { values } = parseArgs({ args, options: { handoff: { type: 'string' }, setup: { type: 'string' }, arm: { type: 'string' },
    output: { type: 'string' }, execute: { type: 'boolean' } } })
  const { handoff, setup, arm, output, execute } = values
  assert.ok(handoff && setup && output && (arm === 'baseline' || arm === 'candidate' || arm === 'holdout'),
    '08 独立执行需要 --handoff、--setup、--arm baseline|candidate|holdout 和 --output')
  await independentRegressionRun(readRegressionHandoff(root, handoff), resolve(root, setup), arm, resolve(root, output), Boolean(execute))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(publicOutput(String((error as Error).message)).split('\n', 1)[0])
    process.exitCode = 1
  })
}
