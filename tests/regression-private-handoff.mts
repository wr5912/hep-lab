import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { testScratch } from '../tools/storage.mts'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { checkProgramOrigin } from './baseline-journey-run.mts'
import { baselineReviewEvidenceNames } from './baseline-journey-review.mts'
import { checkpointEvidence, firstRequiredToolsProof } from './journey-checks.mts'
import { journeyContractVersion } from './journey-deep.mts'
import { baselineRegressionMcpTools, readRegressionHandoff, regressionMcpTools } from './regression-journey-handoff.mts'
import { verifyRegressionProofs } from './variant-journey-handoff.mts'

const sha256 = (content: Buffer) => createHash('sha256').update(content).digest('hex')
const runIdPattern = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const sameCases = (actual: string[], expected: string[]) => assert.deepEqual(actual.toSorted(), expected.toSorted())
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const readReceipt = (directory: string, name: string) => read(checkpointEvidence(directory, name))
const digestPattern = /^[a-f0-9]{64}$/
type RegressionHandoff = ReturnType<typeof readRegressionHandoff>
type FrozenIndependentAsset = {
  workspace_id: string, origin_workspace_id: string, manifest_sha256: string, authorization_sha256: string,
  evaluation_sha256: string, case_ids: string[],
}

export function withinDirectory(parent: string, path: string) {
  const part = relative(parent, path)
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith('../'))
}

function privateDirectory(path: string) {
  const state = lstatSync(path)
  assert.ok(realpathSync(path) === path && state.isDirectory() && state.uid === process.getuid?.() && !(state.mode & 0o077),
    '独立评测须使用复核者拥有的私有实体目录')
}

function privateBytes(directory: string, file: string) {
  const path = checkpointEvidence(directory, file)
  const state = lstatSync(path)
  assert.ok(state.uid === process.getuid?.() && !(state.mode & 0o077), '独立评测回执文件权限不符')
  return readFileSync(path)
}

export function readPrivateRegressionSetup(setup: string, input: RegressionHandoff) {
  privateDirectory(setup)
  const config = readReceipt(setup, 'setup.json')
  const { data, program, workspaceId } = config
  const original = input.source.source
  const installation = [join(setup, 'home/hep-lab'), join(setup, 'installation')]
    .find(path => join(path, 'harness-engineering-platform') === program)
  assert.ok(installation && data === join(installation, 'manager-workspace/harness-engineering-platform-data')
    && config.originId === input.workspaceId && typeof workspaceId === 'string' && workspaceId !== input.workspaceId
    && config.source === input.optimization.candidate.sourceId && config.image === original.baseline.run.image
    && config.imageFingerprint === original.baseline.run.imageFingerprint,
  '独立评测环境须归属当前冻结批次及实际本机镜像')
  const development = dirname(original.source.source.instance.data)
  assert.ok(!withinDirectory(development, setup) && !withinDirectory(setup, development), '独立评测环境须位于开发工作区之外')
  privateDirectory(data)
  const descriptor = JSON.parse(privateBytes(data, 'workspace.json').toString('utf8'))
  assert.ok(descriptor.id === workspaceId && descriptor.privateEvaluation?.origin_workspace_id === input.workspaceId
    && descriptor.privateEvaluation?.authorized_manifests && typeof descriptor.privateEvaluation.authorized_manifests === 'object',
  '独立评测工作区身份或授权登记不符')
  return { config, descriptor }
}

export function independentAssetBinding(input: RegressionHandoff, workspaceId: string) {
  const { optimization } = input
  const holdoutManifestSha256 = input.source.feedback.holdoutManifestSha256
  assert.ok(typeof holdoutManifestSha256 === 'string' && digestPattern.test(holdoutManifestSha256), '06 正式交接缺少原始留出清单摘要')
  assert.equal(optimization.baseline.sourceId, optimization.candidate.sourceId, '配对评测须使用同一份冻结 Harness')
  return { parentReportSha256: input.sha256, originWorkspaceId: input.workspaceId, workspaceId,
    sourceId: optimization.candidate.sourceId, holdoutManifestSha256,
    holdoutEvaluationSha256: optimization.holdoutEvaluationSha256, developmentEvaluationSha256: optimization.evaluationSha256,
    holdoutCaseIds: optimization.holdoutCaseIds, developmentCaseIds: optimization.developmentCaseIds }
}

export function readPrivateAssessmentAssets(setup: string, input: RegressionHandoff) {
  const { config, descriptor } = readPrivateRegressionSetup(setup, input)
  const bytes = privateBytes(setup, 'assessment-assets.json')
  const assets = JSON.parse(bytes.toString('utf8')) as { schemaVersion: number, binding: ReturnType<typeof independentAssetBinding>,
    heldout: FrozenIndependentAsset, paired: FrozenIndependentAsset }
  const binding = independentAssetBinding(input, descriptor.id)
  assert.equal(assets.schemaVersion, 1, '请用 prepare-assets 准备本批独立评测资产')
  assert.deepEqual(assets.binding, binding, '独立评测资产与 06 原始留出和当前交接不一致')
  for (const kind of ['heldout', 'paired'] as const) {
    const asset = assets[kind]
    const heldout = kind === 'heldout'
    const development = heldout ? null : binding.developmentEvaluationSha256
    assert.ok(asset.workspace_id === binding.workspaceId && asset.origin_workspace_id === binding.originWorkspaceId
      && digestPattern.test(asset.manifest_sha256) && digestPattern.test(asset.evaluation_sha256)
      && Array.isArray(asset.case_ids), '独立评测资产回执的工作区、摘要或用例无效')
    sameCases(asset.case_ids, heldout ? binding.holdoutCaseIds : [...binding.developmentCaseIds, ...binding.holdoutCaseIds])
    if (heldout) assert.equal(asset.evaluation_sha256, binding.holdoutEvaluationSha256, '仅留出文档与 06 原件不同')
    else assert.notEqual(asset.evaluation_sha256, binding.holdoutEvaluationSha256, '全量配对文档缺少开发用例')
    const authorization = sha256(Buffer.from(JSON.stringify([binding.parentReportSha256, binding.holdoutManifestSha256,
      binding.sourceId, development, asset.case_ids])))
    assert.equal(asset.authorization_sha256, authorization, '独立评测授权未绑定原始冻结清单及本次交接')
    assert.equal(descriptor.privateEvaluation.authorized_manifests[asset.manifest_sha256], authorization, '独立评测授权登记已改变')
    const manifest = privateBytes(config.data, `.hep/state/independent-evaluation/${asset.manifest_sha256}/manifest.json`)
    assert.equal(sha256(manifest), asset.manifest_sha256, '独立评测已登记清单发生变化')
    assert.deepEqual(JSON.parse(manifest.toString('utf8')), { schema_version: 1, workspace_id: asset.workspace_id,
      origin_workspace_id: asset.origin_workspace_id, authorization_sha256: authorization, source_ids: [binding.sourceId],
      evaluation_sha256: asset.evaluation_sha256, case_ids: asset.case_ids }, '独立评测已登记清单与冻结资产不同')
  }
  return { config, descriptor, assets, sha256: sha256(bytes) }
}

function readKeyRepeats(root: string, path: string, input: ReturnType<typeof readRegressionHandoff>) {
  assert.ok(realpathSync(path) === path && lstatSync(path).isFile() && path.endsWith('.json'))
  const content = readFileSync(path), report = JSON.parse(content.toString('utf8'))
  assert.ok(report.schemaVersion === 3 && report.journeyContractVersion === journeyContractVersion && report.suite === 'journeys'
    && report.journeyScope === '08' && /^[0-9a-f-]{36}$/.test(report.runId)
    && report.journeys?.length === 1)
  assert.equal(report.regressionHandoff?.sha256, input.sha256)
  assert.equal(report.regressionHandoff?.runId, input.runId)
  assert.equal(report.regressionHandoff?.workspaceId, input.workspaceId)
  assert.equal(report.regressionHandoff?.releaseId, input.releaseId)
  assert.equal(report.regressionHandoff?.archiveSha256, input.archiveSha256)
  assert.equal(report.options?.environment, input.environment)
  const directory = path.slice(0, -5) + '.logs/' + report.runId
  assert.equal(resolve(report.environment?.root ?? root, report.evidence), directory)
  assert.ok(content.equals(readFileSync(checkpointEvidence(directory, 'report.json'))), '原工作区复验报告与同次原件不一致')
  const entry = report.journeys?.find((journey: any) => journey.id === '08')?.checkpoints?.find((check: any) => check.id === 'key-scenario-repeat')
  const name = 'regression/key-scenario-repeat.json'
  assert.ok(entry?.state === 'pass' && entry.evidence?.includes(name), '原工作区尚未完成关键场景复验')
  const bytes = readFileSync(checkpointEvidence(directory, name))
  assert.equal(sha256(bytes), report.evidenceSha256?.[name], '关键场景原复验回执已变化')
  const repeats = JSON.parse(bytes.toString('utf8'))
  const required = baselineRegressionMcpTools(input.source)
  if (required) verifyOriginRequiredTools(input, repeats, required)
  return repeats
}

export const regressionArms = ['baseline', 'candidate', 'holdout'] as const
export type RegressionArm = typeof regressionArms[number]

type DevelopmentRepeats = { caseIds: string[]; runs: any[] }

function withOriginRepeatFiles<T>(input: RegressionHandoff, repeats: DevelopmentRepeats, readFiles: (directory: string) => T, listing = false): T {
  assert.ok(repeats.caseIds.length && repeats.caseIds.every(id => input.optimization.developmentCaseIds.includes(id)
    && !input.optimization.holdoutCaseIds.includes(id)), '原工作区读取仅用于冻结的开发复验')
  const ids = repeats.runs.map(run => {
    assert.match(run.runId, runIdPattern)
    assert.equal(run.independentEvaluation, undefined)
    sameCases(run.caseIds, repeats.caseIds)
    return run.runId as string
  })
  assert.ok(ids.length && new Set(ids).size === ids.length)
  checkpointEvidence(installation, 'tools/hep-env.sh')
  checkpointEvidence(program, 'packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts')
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(HEP_|HARNESS_|DSH_|PYTHONHOME$|PYTHONPATH$|NODE_PATH$)/.test(key)))
  const store = (...args: string[]) => JSON.parse(execFileSync('/bin/bash', ['-c',
    'source ./tools/hep-env.sh --inherit && exec "$HEP_NODE" ./harness-engineering-platform/packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts "$@"',
    'journey-08-evaluation-store', ...args, '--data-root', data], {
    cwd: installation, timeout: 60_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
    env: { ...inherited, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
      XDG_CACHE_HOME: join(home, '.cache'), XDG_RUNTIME_DIR: join(home, '.runtime'), DBUS_SESSION_BUS_ADDRESS: undefined },
  }))
  const postgres = store('mode')
  assert.equal(typeof postgres, 'boolean', '评测仓未返回确定的存储方式')
  if (!postgres) return readFiles(data)
  const projection = testScratch()
  try {
    const saved = store('view', '--destination', projection, ...ids.flatMap(id => ['--run', id]), ...(listing ? ['--listing'] : []))
    assert.deepEqual(saved.missing, [], '评测 PostgreSQL 归档缺少本次开发复验')
    return readFiles(projection)
  } finally { rmSync(projection, { recursive: true, force: true }) }
}

export function originRegressionInputDigests(input: RegressionHandoff, repeats: DevelopmentRepeats) {
  return withOriginRepeatFiles(input, repeats, directory => new Map<string, string>(repeats.runs.map(run => {
    const file = `evolution/runs/${run.runId}/inputs.lock.json`
    assert.equal(run.inputsPath, file)
    return [run.runId, sha256(readFileSync(checkpointEvidence(directory, file)))]
  })), true)
}

export function verifyOriginRequiredTools(input: RegressionHandoff, repeats: DevelopmentRepeats, required: readonly string[]) {
  withOriginRepeatFiles(input, repeats, directory => {
    for (const run of repeats.runs) verifyRawRequiredTools(directory, run, required)
  })
}

export function verifyRawRequiredTools(data: string, sealed: any, required: readonly string[]) {
  assert.match(sealed.runId, runIdPattern)
  assert.equal(sealed.inputsPath, `evolution/runs/${sealed.runId}/inputs.lock.json`)
  const base = join(data, 'evolution/runs', sealed.runId)
  const rawFile = (name: string) => readFileSync(checkpointEvidence(base, name))
  const inputBytes = rawFile('inputs.lock.json')
  if (sealed.inputsFileSha256 !== undefined) assert.equal(sha256(inputBytes), sealed.inputsFileSha256, '原始输入锁与封存摘要不同')
  const lock = JSON.parse(inputBytes.toString('utf8'))
  assert.equal(lock.run_id, sealed.runId)
  assert.equal(lock.source_id, sealed.source)
  assert.equal(lock.source_ref, sealed.sourceRef)
  sameCases(lock.evaluation_cases.map((row: any) => row.case_id), sealed.caseIds)
  assert.deepEqual(lock.required_mcp_tools, required, '回归输入锁中的首轮必需工具与 05 不同')
  sameCases(sealed.cases.map((item: any) => item.caseId), sealed.caseIds)
  const cases = sealed.cases.map(({ caseId, sources }: any) => {
    assert.match(caseId, /^U-[A-Z0-9-]+$/)
    const rawEvidence = (kind: 'trace' | 'checks') => {
      const relative = `evidence/${caseId}/${baselineReviewEvidenceNames[kind]}`
      const bytes = rawFile(relative)
      const reference = sources[kind]
      assert.ok(reference?.complete === true && reference.path === `evolution/runs/${sealed.runId}/${relative}`
        && reference.bytes === bytes.length && reference.sha256 === sha256(bytes), '首轮工具原始证据与封存摘要不同')
      return bytes.toString('utf8')
    }
    const checks = JSON.parse(rawEvidence('checks'))
    assert.equal(checks.case_id, caseId)
    return { caseId, runtime: { load_observation: { session_id: checks.session_id } },
      files: { trace: rawEvidence('trace') }, sources }
  })
  assert.deepEqual(firstRequiredToolsProof({ runId: sealed.runId, cases }, required), sealed.requiredToolsFirstRequest,
    '首轮工具回执与同次原生会话实际首条请求不同')
}

function attestRun(data: string, directory: string, arm: RegressionArm, input: RegressionHandoff, assetsSha256: string,
  asset: FrozenIndependentAsset) {
  const preview = readReceipt(directory, 'preview.json')
  const { sealed } = readReceipt(directory, 'sealed.json')
  const recorded = readReceipt(directory, 'result.json')
  assert.ok(preview.arm === arm && recorded.arm === arm && recorded.state === 'observed'
    && preview.parentReportSha256 === input.sha256 && preview.assessmentAssetsSha256 === assetsSha256 && runIdPattern.test(sealed.runId)
    && preview.runId === sealed.runId && recorded.runId === sealed.runId
    && preview.inputsSha256 === sealed.inputsSha256 && preview.imageId === sealed.image
    && preview.imageFingerprint === sealed.imageFingerprint && preview.executionSha256 === sealed.executionSha256
    && preview.modelPolicySha256 === sealed.privateExecution?.modelPolicySha256
    && preview.privateMcpRevision === sealed.privateExecution?.runtimeMcpRevision
    && sealed.privateExecution?.verifiedStable === true, '独立评测预览、实际执行和封存身份不一致')
  assert.deepEqual(preview.asset, sealed.independentEvaluation)
  assert.deepEqual(preview.asset, { manifestSha256: asset.manifest_sha256, evaluationSha256: asset.evaluation_sha256 })
  const requiredTools = regressionMcpTools(input, arm)
  assert.deepEqual(preview.requiredMcpTools, requiredTools, '独立预览的工具门槛与 07 冻结范围不同')
  assert.deepEqual(sealed.requiredMcpTools, requiredTools, '独立 Run 的工具门槛与 07 冻结范围不同')
  const run = join(data, 'evolution/runs', sealed.runId)
  const rawFile = (name: string) => readFileSync(checkpointEvidence(run, name))
  assert.equal(sha256(rawFile('run.yaml')), sealed.manifestSha256)
  assert.equal(sha256(rawFile('inputs.lock.json')), sealed.inputsFileSha256)
  for (const name of ['results.jsonl', 'summary.json', 'report.md', 'analysis.json']) {
    assert.equal(sha256(rawFile(name)), sealed.sealFiles?.[name], '私有 Run 封存证据字节已变化')
  }
  const status = JSON.parse(rawFile('execution.json').toString('utf8'))
  assert.ok(status.run_id === sealed.runId && status.workspace_id === sealed.workspaceId && status.status === 'completed'
    && status.asset_root === data && status.instance_owned === true && status.instance_stopped === true
    && status.cleanup_complete === true && status.request_sha256 === sealed.requestSha256, '私有 Run 最终回执不完整')
  const summary = JSON.parse(rawFile('summary.json').toString('utf8'))
  const lock = JSON.parse(rawFile('inputs.lock.json').toString('utf8'))
  assert.ok(summary.run_id === sealed.runId && summary.review_status === sealed.review && summary.effective_verdict === sealed.verdict
    && summary.source_verification?.status === 'matched' && lock.run_id === sealed.runId
    && lock.review_contract?.model_policy_sha256 === sealed.reviewPolicySha256,
  '私有 Run 的源回执、模型策略或业务判定与封存内容不一致')
  const selected = arm === 'baseline' ? input.optimization.baseline : input.optimization.candidate
  assert.equal(lock.source_diagnosis_mode ?? 'always', selected.sourceDiagnosis, '私有 Run 的源码诊断策略与冻结版本不同')
  assert.deepEqual(preview.executionProgram, sealed.executionProgram, '私有 Run 的实际程序与预览不同')
  checkProgramOrigin(sealed.executionProgram, lock)
  assert.deepEqual(lock.independent_evaluation, { manifest_sha256: asset.manifest_sha256, evaluation_sha256: asset.evaluation_sha256,
    origin_workspace_id: asset.origin_workspace_id, authorization_sha256: asset.authorization_sha256 },
  '私有 Run 未用本次授权的冻结评测资产')
  assert.deepEqual(lock.required_mcp_tools, requiredTools, '封存输入的工具门槛与 07 冻结范围不同')
  const inherited = baselineRegressionMcpTools(input.source)
  if (inherited) verifyRawRequiredTools(data, sealed, inherited)
  sameCases(sealed.cases.map((item: any) => item.caseId), sealed.caseIds)
  for (const row of sealed.cases) {
    assert.match(row.caseId, /^U-[A-Z0-9-]+$/)
    for (const [kind, filename] of Object.entries(baselineReviewEvidenceNames)) {
      const relative = 'evidence/' + row.caseId + '/' + filename
      const reference = row.sources[kind], bytes = rawFile(relative)
      assert.ok(reference?.complete === true && reference.path === 'evolution/runs/' + sealed.runId + '/' + relative
        && reference.bytes === bytes.length && reference.sha256 === sha256(bytes), '私有 Run 的逐案原始证据不一致')
    }
  }
  const holdout = readReceipt(directory, 'holdout-observation.json')
  assert.equal(holdout.runId, sealed.runId)
  for (const row of holdout.cases) {
    const declared = sealed.cases.find((item: any) => item.caseId === row.caseId)
    const allowedBaselineFailure = input.route === 'optimized' && input.optimization.toolReadiness
      && arm === 'baseline' && row.platformVerdict === 'failed'
    assert.ok(declared && Number.isSafeInteger(row.callCount) && row.callCount >= 0
      && (allowedBaselineFailure || row.callCount > 0 && row.platformVerdict === 'passed' && row.exactReadVerified === true),
    '留出用例缺少与版本对应的只读业务回执')
    for (const kind of ['trace', 'answer']) {
      const reference = row.evidence[kind], stored = declared.sources[kind]
      assert.ok(stored?.complete === true && Number.isSafeInteger(stored.bytes)
        && reference?.path === stored.path && reference.sha256 === stored.sha256, '留出观察与封存证据引用不一致')
      const prefix = 'evolution/runs/' + sealed.runId + '/'
      assert.ok(reference.path.startsWith(prefix))
      const bytes = rawFile(reference.path.slice(prefix.length))
      assert.ok(bytes.length === stored.bytes && sha256(bytes) === reference.sha256, '留出会话证据已发生变化')
    }
  }
  return { sealed, holdout, directory }
}

export function verifyPrivateDevelopmentReview(result: any, runId: string, caseIds: string[], arm: Exclude<RegressionArm, 'holdout'>,
  readiness?: { caseId: string; receipt: { caseId: string; sessionId: string; firstToolVisible: boolean } }) {
  assert.equal(result.runId, runId)
  assert.equal(result.state, 'pass')
  sameCases(result.cases.map((row: any) => row.caseId), caseIds)
  if (readiness) {
    const row = result.cases.find((item: any) => item.caseId === readiness.caseId)
    const { receipt } = readiness
    assert.ok(row?.actual?.sessionId && receipt.caseId === row.caseId && receipt.sessionId === row.actual.sessionId
      && typeof receipt.firstToolVisible === 'boolean', '首轮工具回执未绑定本次开发用例的原生会话')
    if (arm === 'candidate') assert.equal(receipt.firstToolVisible, true, '候选首轮请求缺少所需工具')
  }
  assert.ok(result.cases.every((row: any) => row.independentVerdict === 'passed'
    || arm === 'baseline' && readiness && row.caseId === readiness.caseId && row.independentVerdict === 'failed'
    && row.platformVerdict === 'failed' && row.actual?.callCount === 0 && readiness.receipt.firstToolVisible === false),
  '全量配对的开发集出现未经复核的失败')
}

export function verifyIndependentRegressionArm(setup: string, directory: string, arm: RegressionArm, input: RegressionHandoff) {
  privateDirectory(directory)
  const { config, assets, sha256: digest } = readPrivateAssessmentAssets(setup, input)
  const result = attestRun(config.data, directory, arm, input, digest, arm === 'holdout' ? assets.heldout : assets.paired)
  assert.equal(result.sealed.privateExecution?.setupSha256, privateRegressionSetupDigest(setup), '已完成臂的隔离环境与当前准备回执不同')
  return result
}

export function privateRegressionSetupDigest(setup: string) {
  return sha256(Buffer.concat(['setup.json', 'current-coordinator.json', 'managed-preflight.json', 'model-policy-proof.json']
    .map(name => readFileSync(checkpointEvidence(setup, name)))))
}

type RegressionProofBinding = {
  parentReportSha256: string, originWorkspaceId: string, setup: string, review: string, reviewSha256?: string, developmentReport: string,
} & Record<RegressionArm, string>

export function readPrivateRegressionProof(root: string, file: string, input: RegressionHandoff) {
  return verifyPrivateRegressionProof(root, file, read(file), input)
}

export function sealPrivateRegressionProof(root: string, input: RegressionHandoff,
  paths: { setup: string, runs: string, review: string, developmentReport: string, output: string }) {
  const setup = resolve(root, paths.setup)
  const runs = resolve(root, paths.runs)
  const output = resolve(root, paths.output)
  const review = resolve(root, paths.review)
  const binding: RegressionProofBinding = { parentReportSha256: input.sha256, originWorkspaceId: input.workspaceId,
    setup, baseline: join(runs, 'baseline'), candidate: join(runs, 'candidate'), holdout: join(runs, 'holdout'),
    review, reviewSha256: sha256(readFileSync(review)), developmentReport: resolve(root, paths.developmentReport) }
  const proofs = verifyPrivateRegressionProof(root, output, binding, input)
  const parent = dirname(output)
  const temporary = mkdtempSync(join(parent, '.regression-proof-'))
  const bytes = Buffer.from(JSON.stringify(binding, null, 2) + '\n')
  try {
    const file = join(temporary, 'proof.json')
    writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' })
    try { linkSync(file, output) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = lstatSync(output)
      assert.ok(existing.isFile() && realpathSync(output) === output && existing.uid === process.getuid?.()
        && !(existing.mode & 0o077) && readFileSync(output).equals(bytes), '已有索引与本次复核绑定不同')
    }
  } finally { rmSync(temporary, { recursive: true }) }
  return { file: output, sha256: sha256(bytes), checkpoints: Object.keys(proofs) }
}

function verifyPrivateRegressionProof(root: string, file: string, binding: RegressionProofBinding, input: RegressionHandoff) {
  assert.equal(binding.parentReportSha256, input.sha256)
  assert.equal(binding.originWorkspaceId, input.workspaceId)
  const { source, optimization, workspaceId, releaseId, archiveSha256 } = input
  const setup = resolve(root, binding.setup)
  const { config: { data }, descriptor, assets: { binding: assetBinding, heldout, paired },
    sha256: assessmentAssetsSha256 } = readPrivateAssessmentAssets(setup, input)
  const setupSha256 = privateRegressionSetupDigest(setup)
  const cases = [...optimization.developmentCaseIds, ...optimization.holdoutCaseIds]
  const readiness = input.route === 'optimized' ? input.optimization.toolReadiness : undefined
  const baseline = attestRun(data, resolve(root, binding.baseline), 'baseline', input, assessmentAssetsSha256, paired)
  const candidate = attestRun(data, resolve(root, binding.candidate), 'candidate', input, assessmentAssetsSha256, paired)
  const reserved = attestRun(data, resolve(root, binding.holdout), 'holdout', input, assessmentAssetsSha256, heldout)
  const reviewBytes = readFileSync(resolve(dirname(file), binding.review))
  if (binding.reviewSha256 !== undefined) assert.equal(sha256(reviewBytes), binding.reviewSha256, '独立复核报告在签出后发生变化')
  const review = JSON.parse(reviewBytes.toString('utf8'))
  assert.ok(review.parentReportSha256 === input.sha256 && review.holdoutEvaluationSha256 === optimization.holdoutEvaluationSha256
    && typeof review.reviewedBy === 'string' && review.reviewedBy.trim(), '缺少独立评测者的逐用例复核')
  const arms = [baseline, candidate, reserved]
  assert.ok(arms.every(arm => arm.sealed.privateExecution?.setupSha256 === setupSha256), '各侧封存绑定的实际隔离环境不同')
  assert.equal(new Set(arms.map(arm => arm.sealed.workspaceId)).size, 1)
  assert.equal(candidate.sealed.workspaceId, descriptor.id)
  sameCases(review.runs.map((run: any) => run.runId), arms.map(arm => arm.sealed.runId))
  for (const arm of arms) {
    sameCases(arm.holdout.cases.map((row: any) => row.caseId), optimization.holdoutCaseIds)
    const assessment = review.runs.find((run: any) => run.runId === arm.sealed.runId)
    sameCases(assessment.cases.map((row: any) => row.caseId), optimization.holdoutCaseIds)
    assert.ok(arm.holdout.cases.every((item: any) => assessment.cases.some((row: any) => row.caseId === item.caseId
      && (row.verdict === 'passed' && item.exactReadVerified === true
        || readiness && arm === baseline && row.verdict === 'failed' && item.platformVerdict === 'failed') && row.assetReadTurn === item.assetReadTurn
      && row.traceSha256 === item.evidence.trace.sha256 && row.answerSha256 === item.evidence.answer.sha256)),
    '独立业务结论与同次留出轨迹或业务范围不一致')
  }
  for (const [name, arm] of [['baseline', baseline], ['candidate', candidate]] as const) {
    verifyPrivateDevelopmentReview(readReceipt(arm.directory, 'development-review.json'), arm.sealed.runId, optimization.developmentCaseIds, name,
      readiness ? { caseId: readiness.caseId, receipt: readReceipt(arm.directory, 'tool-readiness.json') } : undefined)
    assert.equal(arm.sealed.independentEvaluation.manifestSha256, paired.manifest_sha256)
  }
  assert.equal(reserved.sealed.independentEvaluation.manifestSha256, heldout.manifest_sha256)
  const repeats = readKeyRepeats(root, resolve(root, binding.developmentReport), input)
  const { sealed: left } = baseline, { sealed: right } = candidate
  const proofs = {
    'full-paired-regression': { caseIds: cases, environment: source.source.baseline.environment, causalComparable: true,
      developmentEvaluationSha256: optimization.evaluationSha256, holdoutEvaluationSha256: optimization.holdoutEvaluationSha256,
      holdoutManifestSha256: assetBinding.holdoutManifestSha256, assessmentAssetsSha256,
      evaluationDocumentSha256: paired.evaluation_sha256, privateExecution: right.privateExecution, left, right },
    'key-scenario-repeat': repeats,
    'independent-holdout': { caseIds: optimization.holdoutCaseIds, holdoutEvaluationSha256: optimization.holdoutEvaluationSha256,
      holdoutManifestSha256: assetBinding.holdoutManifestSha256, assessmentAssetsSha256, runs: [reserved.sealed] },
    'quality-and-attribution': { runIds: [left.runId, right.runId, reserved.sealed.runId, ...repeats.runs.map((item: any) => item.runId)],
      reviewedBy: review.reviewedBy, attribution: readiness || baselineRegressionMcpTools(input.source)
        ? '冻结相同 Harness、模型和本地只读权限，核对首轮工具就绪、开发回归和独立留出。'
        : '冻结相同 Harness、模型和本地只读权限，核对源码诊断策略、开发回归和独立留出。',
      independentReview: true, noCriticalRegression: true, coverageComplete: true, verdict: 'passed' },
    'final-version': { version: optimization.candidate, baseline: optimization.baseline, parentReportSha256: input.sha256,
      releaseId, archiveSha256, workspaceId, evaluationSha256: paired.evaluation_sha256, caseIds: cases,
      runId: right.runId, baselineRunId: left.runId, evaluationCasesSha256: right.evaluationCasesSha256,
      trace: right.trace, resources: right.resources },
  }
  verifyRegressionProofs(input, proofs)
  return proofs
}
