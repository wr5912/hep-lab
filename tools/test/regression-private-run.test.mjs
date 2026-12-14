import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { preparePrivateRegressionRun } from './regression-private-run.mts'
import { verifyEvaluationHomeControls } from './regression-private-workspace.mts'
import { prepareRegressionAssets, runIndependentRegressionArms } from './regression-independent-journey.mts'
import { readPrivateAssessmentAssets, sealPrivateRegressionProof, verifyPrivateDevelopmentReview } from './regression-private-handoff.mts'

test('08 无人执行依次准备全部三臂，停止后可沿用已核验的完成臂', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-regression-arms-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const calls = []
  const output = join(root, 'arms')
  const execute = async (arm, path) => {
    calls.push(arm)
    assert.equal(path, join(output, arm))
    mkdirSync(path)
    if (arm === 'candidate') throw Error('独立候选中断')
  }
  const reuse = arm => {
    calls.push('resume:' + arm)
    if (arm === 'candidate') throw Error('候选尚无封存原件')
  }
  await assert.rejects(runIndependentRegressionArms(output, execute, reuse), /独立候选中断/)
  assert.deepEqual(calls, ['baseline', 'candidate'])
  calls.length = 0
  await assert.rejects(runIndependentRegressionArms(output, execute, reuse), /候选尚无封存原件/)
  assert.deepEqual(calls, ['resume:baseline', 'resume:candidate'])
  rmSync(join(output, 'candidate'), { recursive: true })
  calls.length = 0
  await runIndependentRegressionArms(output, async arm => { calls.push(arm) }, reuse)
  assert.deepEqual(calls, ['resume:baseline', 'candidate', 'holdout'])
})

test('08 自动索引拒绝缺失私有原件，保留旧版索引', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-regression-proof-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const output = join(root, 'proof.json')
  const input = { sha256: 'a'.repeat(64), workspaceId: 'workspace-origin' }
  const options = { setup: join(root, 'private'), runs: join(root, 'runs'), review: join(root, 'assessment.json'),
    developmentReport: join(root, 'development.json'), output }
  writeFileSync(options.review, '{}')
  assert.throws(() => sealPrivateRegressionProof(root, input, options), /private/)
  assert.equal(existsSync(output), false)
  writeFileSync(output, '前次有效索引')
  assert.throws(() => sealPrivateRegressionProof(root, input, options), /private/)
  assert.equal(readFileSync(output, 'utf8'), '前次有效索引')
})

test('08 按需源码诊断对照只复核真实的业务结果和本次冻结的工具证据', () => {
  const caseId = 'U-ASSET-002', runId = 'run-paired', sessionId = 'session-paired'
  const row = { caseId, independentVerdict: 'passed', platformVerdict: 'passed', actual: { sessionId, callCount: 1 } }
  const review = { runId, state: 'pass', cases: [row] }
  verifyPrivateDevelopmentReview(review, runId, [caseId], 'baseline')
  verifyPrivateDevelopmentReview(review, runId, [caseId], 'candidate')
  const readiness = { caseId, receipt: { caseId, sessionId, firstToolVisible: false } }
  assert.throws(() => verifyPrivateDevelopmentReview(review, runId, [caseId], 'candidate', readiness), /缺少所需工具/)
  assert.throws(() => verifyPrivateDevelopmentReview(review, runId, [caseId], 'candidate', {
    caseId, receipt: { ...readiness.receipt, sessionId: 'old-session', firstToolVisible: true },
  }), /本次开发用例的原生会话/)
  verifyPrivateDevelopmentReview(review, runId, [caseId], 'candidate', {
    caseId, receipt: { ...readiness.receipt, firstToolVisible: true },
  })
  const observedFailure = { ...review, cases: [{ ...row, independentVerdict: 'failed', platformVerdict: 'failed',
    actual: { sessionId, callCount: 0 } }] }
  assert.throws(() => verifyPrivateDevelopmentReview(observedFailure, runId, [caseId], 'baseline'), /未经复核的失败/)
  verifyPrivateDevelopmentReview(observedFailure, runId, [caseId], 'baseline', readiness)
})

test('08 独立准备同时支持 06 和 07 冻结交接，重复准备保留同一份回执', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-regression-assessment-'))
  const hash = content => createHash('sha256').update(content).digest('hex')
  const setup = join(root, 'private'), installation = join(setup, 'installation')
  const program = join(installation, 'harness-engineering-platform'), candidateProgram = join(installation, 'execution-candidate')
  const originProgram = join(root, 'origin', 'harness-engineering-platform')
  const originData = join(root, 'origin', 'manager-workspace', 'harness-engineering-platform-data')
  const data = join(installation, 'manager-workspace', 'harness-engineering-platform-data')
  t.after(() => {
    const assets = join(data, '.hep/state/independent-evaluation')
    if (existsSync(assets)) for (const directory of readdirSync(assets)) chmodSync(join(assets, directory), 0o700)
    rmSync(root, { recursive: true, force: true })
  })
  const holdout = join(root, 'reviewer-input'), development = join(root, 'development.md')
  const parserPath = 'packages/host/hep-evaluation/lib/contract.js'
  for (const directory of [setup, data, holdout, join(candidateProgram, 'packages/host/hep-evaluation/lib'), program]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  const parser = readFileSync(fileURLToPath(new URL('../../harness-engineering-platform/' + parserPath, import.meta.url)))
  writeFileSync(join(candidateProgram, parserPath), parser)
  const image = 'sha256:' + '9'.repeat(64), imageFingerprint = 'sha256:' + '8'.repeat(64)
  const workspaceId = 'workspace-private', originId = 'workspace-origin'
  const sourceId = 'business:security-operations-expert-mock@' + 'a'.repeat(40)
  const writeJson = (file, value, mode = 0o600) => writeFileSync(file, JSON.stringify(value) + '\n', { mode })
  writeJson(join(setup, 'setup.json'), { data, program, candidateProgram, workspaceId, originId, source: sourceId, image, imageFingerprint })
  writeJson(join(data, 'workspace.json'), { schemaVersion: 1, id: workspaceId,
    privateEvaluation: { origin_workspace_id: originId, authorized_manifests: {} } })
  const document = (caseId, input) => `# 评测\n\n## 场景\n\n#### ${caseId} 核对样例\n\n**用户输入**\n\n> ${input}\n\n**预期**\n\n回读固定记录。\n`
  const heldoutDocument = document('U-RESERVED-001', '查看样例乙')
  const developmentDocument = document('U-DEVELOPMENT-001', '查看样例甲')
  writeFileSync(join(holdout, 'evaluation.md'), heldoutDocument, { mode: 0o400 })
  writeFileSync(development, developmentDocument, { mode: 0o600 })
  const originalManifest = join(holdout, 'manifest.json')
  writeJson(originalManifest, { evaluation_file: 'evaluation.md', evaluation_sha256: hash(heldoutDocument), case_ids: ['U-RESERVED-001'] }, 0o400)
  const holdoutManifestSha256 = hash(readFileSync(originalManifest))
  const input = { route: 'optimized', workspaceId: originId, sha256: 'f'.repeat(64),
    source: { feedback: { holdoutManifestSha256 }, source: { baseline: { run: { image, imageFingerprint } },
      source: { source: { instance: { data: originData, program: originProgram } } } } },
    optimization: { baseline: { sourceId }, candidate: { sourceId, executionProgram: { implementation: { [parserPath]: hash(parser) } } },
      evaluationSha256: hash(developmentDocument), holdoutEvaluationSha256: hash(heldoutDocument),
      developmentCaseIds: ['U-DEVELOPMENT-001'], holdoutCaseIds: ['U-RESERVED-001'] } }

  const first = prepareRegressionAssets(input, setup, holdout, development)
  assert.equal(first.binding.holdoutManifestSha256, holdoutManifestSha256)
  assert.equal(first.heldout.evaluation_sha256, hash(heldoutDocument))
  assert.deepEqual(first.paired.case_ids, ['U-DEVELOPMENT-001', 'U-RESERVED-001'])
  assert.notEqual(first.heldout.authorization_sha256, first.paired.authorization_sha256)
  const receipt = join(setup, 'assessment-assets.json')
  const identity = statSync(receipt, { bigint: true })
  assert.deepEqual(prepareRegressionAssets(input, setup, holdout, development), first)
  assert.deepEqual(prepareRegressionAssets({ ...input, route: 'no-optimization' }, setup, holdout, development), first)
  assert.equal(statSync(receipt, { bigint: true }).mtimeNs, identity.mtimeNs)
  assert.equal(statSync(receipt, { bigint: true }).ino, identity.ino)
  assert.throws(() => readPrivateAssessmentAssets(setup, { ...input, sha256: 'e'.repeat(64) }), /当前交接不一致/)
  assert.throws(() => readPrivateAssessmentAssets(setup, { ...input, source: { ...input.source,
    feedback: { holdoutManifestSha256: 'b'.repeat(64) } } }), /原始留出/)

  chmodSync(originalManifest, 0o600)
  assert.throws(() => prepareRegressionAssets(input, setup, holdout, development), /文件权限/)
  chmodSync(originalManifest, 0o400)
  const tampered = { ...first, paired: { ...first.paired, authorization_sha256: 'c'.repeat(64) } }
  writeJson(receipt, tampered)
  assert.throws(() => readPrivateAssessmentAssets(setup, input), /原始冻结清单/)
})

test('08 在启动之前拒绝共享 inode 的锁定 HOME 控制文件', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-regression-home-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const origin = join(root, 'origin'), isolated = join(root, 'isolated')
  const controls = program => join(program, 'runtime/adapters/dsh-container/verification-home-controls')
  for (const program of [origin, isolated]) mkdirSync(controls(program), { recursive: true })
  for (const name of ['locked-user.patch.yml', 'locked-global.AGENTS.md', 'locked-bootstrap.env', 'web-profile.package.json']) {
    writeFileSync(join(controls(origin), name), name)
    writeFileSync(join(controls(isolated), name), name)
  }
  verifyEvaluationHomeControls(isolated, origin)
  const file = 'locked-user.patch.yml'
  rmSync(join(controls(isolated), file))
  linkSync(join(controls(origin), file), join(controls(isolated), file))
  assert.throws(() => verifyEvaluationHomeControls(isolated, origin), /独立普通文件/)
  assert.throws(() => verifyEvaluationHomeControls(origin), /独立普通文件/)
})

function writeSealedRun(preview, { workspace_id, imageId, names, trialStatus }) {
  const { execFileSync } = require('node:child_process')
  const { createHash } = require('node:crypto')
  const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
  const { join, resolve } = require('node:path')
  const arg = flag => process.argv[process.argv.indexOf(flag) + 1]
  const run_id = arg('--run-id'), base = 'evolution/runs/' + run_id, data = arg('--repo')
  const path = join(data, base), model = arg('--model'), source_id = preview.source_id, case_id = preview.case_ids[0]
  const program = resolve(__dirname, '../../..')
  const commit = execFileSync('git', ['-C', program, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
  const write = (name, value) => writeFileSync(join(path, name), JSON.stringify(value))
  const casePath = 'evidence/' + case_id + '/'
  const lifecycle = { instance_owned: true, instance_stopped: true, cleanup_complete: true }
  const summary = { run_id, review_status: 'completed', effective_verdict: 'inconclusive', source_verification: { status: 'matched' } }
  mkdirSync(join(path, casePath), { recursive: true })
  mkdirSync(join(path, 'evidence/analysis'))
  write('execution.json', { ...lifecycle, run_id, workspace_id, asset_root: data, status: 'completed',
    request_sha256: process.env.HARNESS_EVAL_REQUEST_SHA256, deadline_at: process.env.HARNESS_EVAL_DEADLINE_AT })
  const snapshot = 'evidence/analysis/model-policy.json'
  write(snapshot, {})
  write('inputs.lock.json', { run_id, source_id, source_ref: preview.source_ref, candidate_sha256: '7'.repeat(64),
    model, executor: 'api', review_mode: 'ai', source_diagnosis_mode: preview.source_diagnosis, asset_origin: { workspace_id },
    evaluation_cases: [{ case_id }], evaluation_sha256: preview.independent_evaluation.evaluation_sha256,
    independent_evaluation: preview.independent_evaluation, program_origin: { root: program, commit },
    evaluation_implementation: Object.fromEntries(names.map(name => [name, sha256(readFileSync(join(__dirname, name)))])),
    review_contract: { model_route: { provider: 'deepseek-official', model }, model_policy_sha256: sha256('{}'),
      model_policy_snapshot: { path: snapshot, sha256: sha256('{}') } } })
  write(casePath + 'checks.json', { completed: false, error_code: 'evaluation-tools-timeout' })
  write(casePath + 'response.json', {})
  for (const name of ['trace.jsonl', 'tools.jsonl']) writeFileSync(join(path, casePath, name), '')
  write('results.jsonl', { case_id, execution_status: trialStatus, verdict: 'inconclusive' })
  write('summary.json', summary)
  write('analysis.json', {})
  writeFileSync(join(path, 'report.md'), '# Synthetic test\n')
  write('run.yaml', { run_id, source_id, status: 'completed',
    ...Object.fromEntries(Object.entries({ results: 'results.jsonl', summary: 'summary.json', report: 'report.md', analysis: 'analysis.json' })
      .map(([key, name]) => [key + '_sha256', sha256(readFileSync(join(path, name)))])),
    image: { local_image_id: imageId, image_build_fingerprint: preview.image_build_fingerprint } })
  process.stdout.write(JSON.stringify({ ...lifecycle, run_id, experiment_id: preview.experiment_id, executor: 'api',
    summary: base + '/summary.json', report: base + '/report.md', review_status: summary.review_status, verdict: summary.effective_verdict }))
  process.exitCode = 1
}

function fixture(t, trialStatus) {
  const root = mkdtempSync(join(tmpdir(), 'hep-regression-private-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), programRoot = join(root, 'program')
  const adapter = join(programRoot, 'runtime/adapters/dsh-container')
  mkdirSync(data, { mode: 0o700 })
  mkdirSync(adapter, { recursive: true })
  const commit = 'a'.repeat(40)
  const manifestSha256 = '1'.repeat(64), evaluationSha256 = '2'.repeat(64), inputsSha256 = '3'.repeat(64)
  const originWorkspaceId = 'workspace-origin', workspaceId = 'workspace-private'
  const imageId = 'sha256:' + '4'.repeat(64), imageFingerprint = 'sha256:' + '5'.repeat(64)
  const sourceDiagnosis = 'on-failure', agent = 'security-operations-expert-mock', caseIds = ['U-TEST-FIXED-001']
  const source = 'business:' + agent + '@' + commit, sourceRef = 'git:' + commit
  const knownPreview = { experiment_id: agent, source_id: source, source_ref: sourceRef,
    preflight_scope: 'source-cases-and-model-policy', requested_mode: 'full', selection_mode: 'explicit', executor: 'api', review_mode: 'ai',
    source_diagnosis: sourceDiagnosis, image_build_fingerprint: imageFingerprint, inputs_sha256: inputsSha256, case_ids: caseIds,
    missing_env_names: [], case_schedule: { concurrency: 1, parallel_cases: [] },
    independent_evaluation: { manifest_sha256: manifestSha256, evaluation_sha256: evaluationSha256, origin_workspace_id: originWorkspaceId,
      authorization_sha256: '6'.repeat(64) } }
  const policy = join(data, 'model-policy.json')
  writeFileSync(policy, '{}', { mode: 0o600 })
  const names = ['dsh-eval.mts', 'dsh-eval-api.mjs', 'run-record.mts']
  const requireImport = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const __dirname = import.meta.dirname"
  writeFileSync(join(adapter, names[1]), '')
  writeFileSync(join(adapter, names[2]), trialStatus ? `
    ${requireImport}
    const { readFileSync } = require('node:fs')
    const run_id = process.argv.at(-1), run_path = 'evolution/runs/' + run_id
    const read = name => JSON.parse(readFileSync(run_path + '/' + name, 'utf8'))
    const { image, ...manifest } = read('run.yaml'), trial = read('results.jsonl')
    const raw_evidence = Object.fromEntries(['trace.jsonl', 'tools.jsonl', 'response.json'].map(name =>
      [name, { present: true, path: run_path + '/evidence/' + trial.case_id + '/' + name }]))
    process.stdout.write(JSON.stringify({ run_id, run_path, image, manifest, summary: read('summary.json'),
      cases: [{ case_id: trial.case_id, trials: [trial], raw_evidence }] }))
  ` : '')
  writeFileSync(join(adapter, names[0]), [
    requireImport,
    "const assert = require('node:assert/strict')",
    "const args = process.argv.slice(2), arg = flag => args[args.indexOf(flag) + 1]",
    "assert.equal(process.env.HEP_EVALUATION_PG_ENABLED, 'false')",
    "assert.equal(process.env.HEP_DATA_ROOT, arg('--repo'))",
    "assert.equal(arg('--independent-evaluation'), " + JSON.stringify(manifestSha256) + ")",
    "assert.equal(arg('--case'), " + JSON.stringify(caseIds[0]) + ")",
    "if (args.includes('--dry-run')) process.stdout.write(" + JSON.stringify(JSON.stringify(knownPreview)) + ")",
    "else { assert.equal(arg('--expected-inputs-sha256'), " + JSON.stringify(inputsSha256) + ");",
    trialStatus
      ? '(' + writeSealedRun.toString() + ')(' + JSON.stringify(knownPreview) + ', '
        + JSON.stringify({ workspace_id: workspaceId, imageId, names, trialStatus }) + ') }'
      : "process.stderr.write('PRIVATE_SYNTHETIC_TEXT'); process.exitCode = 2 }",
  ].join('\n'))
  const git = (...args) => execFileSync('git', ['-C', programRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture')
  const model = { provider: 'deepseek-official', model: 'test-model' }
  return { data, workspaceId, originWorkspaceId, source, sourceRef, imageId, imageFingerprint, sourceDiagnosis, caseIds, model, reviewer: model,
    candidateSha256: '7'.repeat(64), asset: { manifestSha256, evaluationSha256 }, node: process.execPath,
    environment: { ...process.env, HEP_ENV_ACTIVE: '1' }, modelPolicyPath: policy,
    program: { root: programRoot, commit: git('rev-parse', 'HEAD'), implementation: Object.fromEntries(names.map(name =>
      [name, createHash('sha256').update(readFileSync(join(adapter, name))).digest('hex')])) } }
}

test('08 私有预览绑定实际 CLI 摘要并保留原 Run 身份和安全的失败信息', async t => {
  const prepared = await preparePrivateRegressionRun(fixture(t))
  assert.equal(prepared.preview.runCreated, false)
  assert.equal(prepared.preview.inputsSha256, '3'.repeat(64))
  await assert.rejects(prepared.execute(), error => {
    assert.equal(error.state, 'inconclusive')
    assert.match(error.message, new RegExp(prepared.preview.runId))
    assert.equal(error.processReceipt.exitCode, 2)
    assert.equal(error.processReceipt.stderrBytes, 22)
    assert.doesNotMatch(JSON.stringify(error), /PRIVATE_SYNTHETIC_TEXT/)
    return true
  })
  await assert.rejects(prepared.execute(), /只能启动一次/)
})

test('08 私有评测冻结后拒绝执行文件发生变化', async t => {
  const input = fixture(t)
  const prepared = await preparePrivateRegressionRun(input)
  writeFileSync(join(input.program.root, 'runtime/adapters/dsh-container/dsh-eval-api.mjs'), 'changed')
  await assert.rejects(prepared.execute(), /07 冻结摘要不同/)
})

test('08 私有 Run 已封存但工具就绪超时，保留原 Run 和用例错误', async t => {
  const input = fixture(t, 'error')
  const prepared = await preparePrivateRegressionRun(input)
  const [caseId] = input.caseIds
  await assert.rejects(prepared.execute(), error => {
    assert.equal(error.state, 'inconclusive', error.message)
    assert.equal(error.message, `私有评测用例 ${caseId} 未执行完成（evaluation-tools-timeout） ${prepared.preview.runId}`)
    assert.equal(error.processReceipt.exitCode, 1)
    return true
  })
  const run = join(input.data, 'evolution', 'runs', prepared.preview.runId)
  assert.equal(JSON.parse(readFileSync(join(run, 'execution.json'), 'utf8')).run_id, prepared.preview.runId)
  for (const name of ['judge.json', 'judge-trace.jsonl']) assert.equal(existsSync(join(run, 'evidence', caseId, name)), false)
  await assert.rejects(prepared.execute(), /留出 Run 已存在，须回查原 Run/)
})

test('08 私有 Run 的用例完成时仍要求原评审证据', async t => {
  const prepared = await preparePrivateRegressionRun(fixture(t, 'completed'))
  await assert.rejects(prepared.execute(), /私有 Run 缺少所需证据文件/)
})
