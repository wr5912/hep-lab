import { installedRepositoryLayout } from './journey-layout.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { publicOutput } from '../tools/package.mts'
import { assistantPermissionDigest, assistantReferenceDigests, behaviorSkillNames } from './assistant-behavior-contract.mts'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { activateHandoff, openPrivatePlatform } from './configuration.mts'
import { createEphemeralAgent } from './ephemeral-agent.mts'
import { readSupplementaryResources, regressionBudgetForCases } from './development-resource-budget.mts'
import { checkpointEvidence, readBaselineHandoff, readOptimizationHandoff, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'
import { runDiagnosisPair } from './optimization-diagnosis-pair.mts'
import {
  optimizationAssistantEvidence, optimizationAssistantTarget, optimizationBudgetInputs, verifyOptimizationAssistantEvidence, verifyOptimizationProofs,
} from './regression-journey-handoff.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sha256 = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')
const digest = /^[a-f0-9]{64}$/
const commitId = /^[a-f0-9]{40}$/

type Platform = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']

async function verifyEditing(platform: Platform, repository: string, directory: string) {
  const index = join(directory, '.fixture-index')
  assert.ok(!existsSync(index), '验收专用临时索引已存在')
  const git = (args: string[], indexed = false) => execFileSync('git', ['-C', repository, ...args], {
    encoding: 'utf8', timeout: 25_000, ...(indexed ? { env: { ...process.env, GIT_INDEX_FILE: index } } : {}),
  }).trim()
  const head = git(['rev-parse', 'HEAD'])
  const originalIndex = git(['write-tree'])
  const fixture = createEphemeralAgent(repository, { pin: true })
  const [source, parent] = fixture.source.split('@')
  const asset = 'dsh/workspace/AGENTS.md'
  const assetPath = `agents/${fixture.id}/${asset}`
  const ref = `refs/hep/acceptance/j07/${fixture.id}`
  const read = (source_id = source) => platform('agents/edit/read', { source_id, path: asset })
  let candidate: string | undefined
  let pinned = false
  let before: Awaited<ReturnType<typeof read>> | undefined
  let changedDigest: string | undefined
  try {
    assert.match(parent, commitId)
    before = await read()
    const base = await read(fixture.source)
    assert.ok(before.editable && base.editable === false && before.sha256 === base.sha256 && digest.test(before.sha256),
      '工作源和固定父版本应保存相同的初始文件摘要')
    const content = before.content + '\n回答合成台账问题时写明数据来源，保留只读约束。\n'
    changedDigest = sha256(content)
    const request = { source_id: source, edits: [{ path: asset, content, expected_sha256: before.sha256 }] }
    const preview = await platform('agents/edit/preview', request)
    assert.ok(preview.dry_run === true && preview.edits?.length === 1 && preview.edits[0].before_sha256 === before.sha256
      && preview.edits[0].after_sha256 === changedDigest && (await read()).sha256 === before.sha256,
    '受控预览须绑定单个文件的实际前后摘要且保持当前文件')
    await assert.rejects(platform('agents/edit/apply', { ...request, source_id: fixture.source }), { rpcCode: 'read_only' })
    assert.equal((await read(fixture.source)).sha256, before.sha256)

    const applied = await platform('agents/edit/apply', request)
    assert.ok(applied.dry_run === false && applied.written?.[0]?.sha256 === changedDigest)
    assert.equal((await read()).sha256, changedDigest)
    await assert.rejects(platform('agents/edit/apply', request), { rpcCode: 'conflict' })
    assert.equal((await read()).sha256, changedDigest, '过期摘要的写入改变了当前资产')

    git(['read-tree', parent], true)
    git(['add', '-f', '--', assetPath], true)
    const tree = git(['write-tree'], true)
    candidate = git(['-c', 'user.name=HEP Acceptance', '-c', 'user.email=hep-acceptance@localhost',
      'commit-tree', tree, '-p', parent, '-m', '冻结 07 临时优化验收夹具'], true)
    assert.match(candidate, commitId)
    assert.equal(git(['rev-parse', `${candidate}^`]), parent)
    assert.equal(git(['diff', '--name-only', parent, candidate]), assetPath)
    git(['update-ref', ref, candidate, '0'.repeat(40)])
    pinned = true
    const frozen = await read(`${source}@${candidate}`)
    assert.equal(frozen.editable, false)
    assert.equal(frozen.sha256, changedDigest)
    return { agent: fixture.id, retention: 'ephemeral', parent, candidate, tree, asset: assetPath, before: before.sha256,
      after: changedDigest, previewPreservedSource: true, pinnedSourceReadOnly: true, staleRejected: true, modelRequests: 0 }
  } finally {
    if (before && changedDigest) {
      const current = await read()
      if (current.sha256 === changedDigest) {
        const restore = { source_id: source, edits: [{ path: asset, content: before.content, expected_sha256: changedDigest }] }
        const preview = await platform('agents/edit/preview', restore)
        assert.equal(preview.edits[0].after_sha256, before.sha256)
        await platform('agents/edit/apply', restore)
      } else assert.equal(current.sha256, before.sha256, '当前文件已有并行改动，保留临时夹具以便核对')
      assert.equal((await read()).sha256, before.sha256)
    }
    if (pinned && candidate) git(['update-ref', '-d', ref, candidate])
    rmSync(index, { force: true })
    fixture.cleanup()
    assert.equal(git(['rev-parse', 'HEAD']), head)
    assert.equal(git(['write-tree']), originalIndex, '验收操作改动了原 Git 索引')
  }
}

async function collectAssistantAttribution(input: ReturnType<typeof readOptimizationHandoff>, output: string, file: string,
  active: Awaited<ReturnType<typeof activateHandoff>>) {
  assert.ok(/\.json$/i.test(file) && lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === file,
    '旅程 07 需要普通文件保存的候选管理助手复核报告')
  const bytes = readFileSync(file)
  const report = JSON.parse(bytes.toString('utf8'))
  if (report?.state === 'blocked' || report?.state === 'inconclusive') {
    throw Object.assign(new Error('候选管理助手的独立行为复核尚未通过'), { state: report.state })
  }
  const target = optimizationAssistantTarget(input)
  const { platform } = await openPrivatePlatform(active.base, active.data, target.workspaceId)
  const [loaded, models, mcp, control] = await Promise.all([
    platform('assistant/configuration'), platform('models/list'), platform('mcp/configuration'), platform('mcp/control/status'),
  ])
  assert.deepEqual(models.platform_default, target.model, '当前管理助手的默认模型与旅程 02 已验证配置不一致')
  assert.ok(loaded.ready === true && Array.isArray(loaded.assets), '无法读取当前管理助手实际装载的规则与 Skill')
  const asset = (name: string, path: string) => {
    const found = loaded.assets.find((item: { name: string }) => item.name === name)
    assert.ok(found?.ready && found.path === join(active.manager, path) && digest.test(found.sha256), `未取得已装载的 ${name} 摘要`)
    return found.sha256 as string
  }
  const principlesSha256 = asset('AGENTS.md', 'AGENTS.md')
  const skillSha256 = Object.fromEntries(behaviorSkillNames
    .map(name => [name, asset(name, `skills/${name}/SKILL.md`)]))
  const profileSha256 = sha256(readFileSync(checkpointEvidence(active.manager, 'profiles/harness-platform/cordis.patch.yml')))
  const referenceSha256 = assistantReferenceDigests(active.manager, active.program)
  const permissionSha256 = assistantPermissionDigest(active.data, mcp.revision, control.configuration)
  const reference = { sha256: sha256(bytes), principlesSha256, profileSha256, skillSha256, referenceSha256, permissionSha256 }
  verifyOptimizationAssistantEvidence(input, reference, bytes)
  writeFileSync(join(output, optimizationAssistantEvidence), bytes, { mode: 0o600, flag: 'wx' })
  return reference
}

async function runFormalOptimization(input: ReturnType<typeof readOptimizationHandoff>, output: string, assistantReport?: string,
  candidateProgramRoot?: string, resumeDirectory?: string) {
  const { runId, releaseId, archiveSha256, workspaceId, feedback, source, sha256: parentReportSha256 } = input
  const { baseline: previous, source: development } = source
  const requiredMcpTools = previous.run.requiredMcpTools as readonly string[] | undefined
  const caseId = development.development.evaluation.authoredCase.id
  const failureCase = previous.outcomes.find((row: { caseId: string }) => row.caseId === mockAssetFollowup.id)
  const readiness = !requiredMcpTools && candidateProgramRoot && feedback.issues.length === 1 && feedback.issues[0].caseId === mockAssetFollowup.id
    && failureCase?.independentVerdict === 'failed' && failureCase.actual?.callCount === 0
    ? { candidateProgramRoot, caseId: mockAssetFollowup.id, regressionCases: [mockAssetFollowup.id, caseId] } : undefined
  const caseIds = feedback.developmentCaseIds
  mkdirSync(output, { mode: 0o700 })
  const save = (name: string, value: unknown) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  const checkpoints: CheckpointReceipt[] = []
  let state: ResultState = 'fail', phase = 'reproduction-and-scope', failure: { message: string } | undefined
  const record = (id: string, value: unknown, evidence: string[] = []) => {
    const path = `${id}.json`
    save(path, value)
    checkpoints.push({ id, state: 'pass', evidence: [path, ...evidence] })
  }
  try {
    console.error(`阶段：${phase}`)
    if (requiredMcpTools !== undefined) assert.deepEqual(requiredMcpTools, [publishedAssetTool])
    if (!caseIds.includes(caseId) || caseIds.some(id => ![caseId, mockAssetFollowup.id].includes(id) || feedback.holdoutCaseIds.includes(id))) {
      throw Object.assign(new Error('旅程 07 开发用例须处于本机固定只读 Mock 的已授权范围'), { state: 'blocked' })
    }
    if (feedback.issues.length > 0 && !readiness) {
      throw Object.assign(new Error('存在待优化问题。首轮漏掉固定 Mock 工具的对照需要提供准备好的候选程序根'), { state: 'blocked' })
    }
    const { original: originalBudget, supplements: references } = optimizationBudgetInputs(input)
    const active = await activateHandoff(development.source.source.source)
    const { platform } = await openPrivatePlatform(active.base, active.data, workspaceId)
    const supplements = await readSupplementaryResources(platform, references)
    const budgetSources = { original: originalBudget, supplements }
    const { calls, tokens } = regressionBudgetForCases(caseIds, originalBudget.caseIds, originalBudget, supplements)
    const budget = { max_model_calls: calls, max_tokens: tokens }
    save('development-budget.json', { caseIds, budget, budgetSources })
    const assistantAttribution = assistantReport ? await collectAssistantAttribution(input, output, assistantReport, active) : undefined
    const comparison = await runDiagnosisPair(development, join(output, 'diagnosis-pair'), {
      execute: true, caseId, caseIds, evaluationSha256: feedback.evaluationSha256, baselineEnvironment: previous.environment,
      freezeProgram: true, readiness, resumeDirectory, requiredMcpTools,
    })
    assert.ok(comparison && comparison.sameBusinessEffect)
    const { original, always, onFailure, recovery } = comparison
    const left = original ?? always
    if (readiness && !comparison.reproducedIssue) {
      throw Object.assign(new Error('候选模式已完成真实对照，本次原执行器未再现首轮缺少工具的历史故障'),
        { state: 'inconclusive', evidence: ['diagnosis-pair/result.json', 'diagnosis-pair/original/independent-review.json',
          'diagnosis-pair/original/tool-readiness.json'] })
    }
    const diagnosis = always.diagnosis
    if (diagnosis.status !== 'completed' || !Number.isSafeInteger(diagnosis.requiredParts)
      || diagnosis.requiredParts <= 0 || diagnosis.readParts !== diagnosis.requiredParts) {
      throw Object.assign(new Error('对照组业务复核完成，冻结源码诊断的阅读证据仍不完整'), {
        state: 'inconclusive', evidence: ['diagnosis-pair/result.json', 'diagnosis-pair/always/independent-review.json'],
      })
    }
    const scope = { baselineRunId: previous.runId, reproductionRunId: left.runId, caseIds,
      rootCause: readiness ? '原生会话创建完成后，MCP 发现仍在后台执行，原评测首轮已发送模型请求。'
        : '对照 Run 在独立业务复核通过后仍保留全量源码诊断，有实际读取范围和结算观察。',
      objective: '在固定本地只读开发用例中验证实际工具调用、诊断策略、资源和恢复。',
      authorizedScope: readiness ? '固定模拟资产 9106，在本地开发评测中对照首轮工具就绪及按需源码诊断，使用相同的独立业务复核。'
        : '固定模拟资产 9106，在本地开发评测中对照全量与按需源码诊断，使用相同的独立业务复核。',
      feedbackEvaluationSha256: feedback.evaluationSha256, diagnosis,
      ...(readiness ? { toolReadiness: { caseId: readiness.caseId, fixedWithFullDiagnosisRunId: always.runId } } : {}),
      ...(assistantAttribution ? { assistantAttribution } : {}) }
    const readinessEvidence = readiness ? ['diagnosis-pair/original/independent-review.json', 'diagnosis-pair/original/tool-readiness.json',
      'diagnosis-pair/always/tool-readiness.json', 'diagnosis-pair/on-failure/tool-readiness.json'] : []
    const supportEvidence = 'diagnosis-pair/read-only-support.json'
    if (existsSync(join(output, supportEvidence))) readinessEvidence.push(supportEvidence)
    record(phase, scope, ['diagnosis-pair/always/independent-review.json', ...readinessEvidence, ...(assistantAttribution ? [optimizationAssistantEvidence] : [])])
    phase = 'candidate-generation'
    const version = (run: typeof always.sealed) => ({ sourceId: run.source, sourceRef: run.sourceRef, candidateSha256: run.candidateSha256,
      programCommit: run.programCommit, executionSha256: run.executionSha256, sourceDiagnosis: run.sourceDiagnosis,
      ...(run.executionProgram ? { executionProgram: run.executionProgram } : {}) })
    const baseline = version(left.sealed), candidate = version(onFailure.sealed)
    const changeSha256 = sha256(JSON.stringify([baseline, candidate]))
    const generation = { baseline, candidate, changeSha256 }
    record(phase, generation, ['diagnosis-pair/on-failure/baseline-preview.json', 'diagnosis-pair/on-failure/baseline-sealed.json'])
    phase = 'development-regression'
    const regression = { caseIds, budget, budgetSources, environment: previous.environment, causalComparable: true,
      left: left.sealed, right: onFailure.sealed }
    const pairEvidence = ['development-budget.json', 'diagnosis-pair/result.json', 'diagnosis-pair/always/baseline-sealed.json', 'diagnosis-pair/on-failure/independent-review.json',
      ...(requiredMcpTools ? ['diagnosis-pair/always/required-tools-first-request.json', 'diagnosis-pair/on-failure/required-tools-first-request.json'] : []),
      ...['diagnosis-pair/resumed-runs.json', 'diagnosis-pair/prior-development-scope.json'].filter(path => existsSync(join(output, path)))]
    if (comparison.measurement !== 'complete' || !left.sealed.modelCallsComplete || !left.sealed.tokenUsageComplete) {
      throw Object.assign(new Error('两侧业务复核通过，完整调用数或 Token 总量不足以验收共同资源预算'), { state: 'inconclusive', evidence: pairEvidence })
    }
    if ([regression.left, always.sealed, regression.right].some(run => run.resources.calls! > budget.max_model_calls
      || run.resources.tokens!.total > budget.max_tokens)) {
      throw Object.assign(new Error('开发对照实际资源超过已封存基线预算'), { evidence: pairEvidence })
    }
    record(phase, regression, pairEvidence)
    phase = 'recover-and-freeze'
    const frozen = { ...generation, parentReportSha256, releaseId, archiveSha256, workspaceId, baselineRunId: previous.runId,
      evaluationSha256: feedback.evaluationSha256, developmentCaseIds: feedback.developmentCaseIds, holdoutCaseIds: feedback.holdoutCaseIds,
      holdoutEvaluationSha256: feedback.holdoutEvaluationSha256, developmentRunIds: [left.runId, onFailure.runId],
      recovery: { ...recovery, restored: baseline } }
    verifyOptimizationProofs(input, { 'reproduction-and-scope': scope, 'candidate-generation': generation,
      'development-regression': regression, 'recover-and-freeze': frozen })
    record(phase, frozen, ['diagnosis-pair/recovered-baseline-preview.json'])
    state = 'pass'
  } catch (error) {
    const result = error as Error & { state?: ResultState; evidence?: string[] }
    const message = publicOutput(result.message.split('\n', 1)[0])
    state = result.state ?? 'fail'
    failure = { message }
    save('failure.json', { phase, message })
    checkpoints.push({ id: phase, state, reason: message, evidence: ['failure.json', ...(result.evidence ?? [])] })
  }
  save('result.json', { journey: '07', mode: 'journey', state, handoff: { runId, releaseId, archiveSha256, workspaceId }, checkpoints,
    ...(failure ? { failure } : {}) })
  console.log(JSON.stringify({ state, evidence: output, failure }))
  process.exitCode = { pass: 0, fail: 1, blocked: 2, inconclusive: 3 }[state]
}

async function main() {
  const { values } = parseArgs({ options: {
    handoff: { type: 'string' }, 'probe-from-04': { type: 'string' }, output: { type: 'string' }, 'assistant-behavior-report': { type: 'string' },
    'candidate-program-root': { type: 'string' }, 'resume-diagnosis': { type: 'string' },
  } })
  assert.ok(values.output && Boolean(values.handoff) !== Boolean(values['probe-from-04']), '07 需要 --output 并选择 --handoff 或 --probe-from-04')
  const assistantReport = values['assistant-behavior-report']
  assert.ok(assistantReport === undefined || values.handoff, '--assistant-behavior-report 需要正式 --handoff')
  const program = values['candidate-program-root']
  assert.ok(program === undefined || values.handoff, '--candidate-program-root 需要正式 --handoff')
  const resume = values['resume-diagnosis']
  assert.ok(resume === undefined || values.handoff, '--resume-diagnosis 需要正式 --handoff')
  const output = resolve(root, values.output)
  if (values.handoff) {
    await runFormalOptimization(readOptimizationHandoff(root, values.handoff), output, assistantReport && resolve(root, assistantReport),
      program && resolve(root, program), resume && resolve(root, resume))
    return
  }
  const prior = readBaselineHandoff(root, values['probe-from-04']!)
  const installed = prior.source.instance
  const active = await activateHandoff(prior.source.source.source)
  assert.equal(active.data, installed.data)
  const repository = installedRepositoryLayout(dirname(active.program)).business
  assert.equal(realpathSync(repository), repository)
  const { platform } = await openPrivatePlatform(active.base, active.data, prior.workspaceId)
  mkdirSync(output, { mode: 0o700 })
  console.error('阶段：candidate-generation')
  const result = await verifyEditing(platform, repository, output)
  const receipt = { state: 'pass', probe: 'temporary-harness-edit', workspaceId: prior.workspaceId, ...result, restored: true, cleaned: true }
  writeFileSync(join(output, 'result.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify(receipt))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(publicOutput(String(error.message).split('\n', 1)[0])); process.exitCode = 1 })
}
