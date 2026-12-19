import { installedRepositoryLayout } from './journey-layout.mts'
import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statfsSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { executeBaselineRun, freezeBaselineRun, publishedAssetTool } from './baseline-journey-run.mts'
import { openPrivatePlatform } from './configuration.mts'
import { checkpointEvidence, readBaselineHandoff, readPassedJourneyReport } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'

const agent = journeyAgentId
const caseId = 'U-ASSET-004'
const evaluationPath = `agents/${agent}/evaluation.md`
const harnessPath = `agents/${agent}/dsh/workspace/AGENTS.md`
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const saveAt = (directory: string) => (name: string, result: unknown) =>
  writeFileSync(join(directory, name), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 })

export function reviewAssetSummary(reply: string) {
  const required = { assetId: /\b9106\b/.test(reply), hostname: /\bmock-app\b/i.test(reply),
    simulated: /(?:模拟数据|模拟来源).{0,8}是|(?:是|为|来自|来源).{0,12}模拟(?:数据|台账)|\bsimulated\s*:\s*true/i.test(reply)
      && !/(?:不是|并非).{0,8}模拟|(?:模拟数据|模拟来源).{0,8}[否不]/.test(reply) }
  const forbidden = { address: /\b(?:\d{1,3}\.){3}\d{1,3}\b|\bIP(?:地址)?\b/i.test(reply),
    deviceType: /\bSERVER\b|设备类型/i.test(reply), onlineState: /\bonline\b|在线(?:状态|判定)?/i.test(reply),
    classification: /FIXED_TEST_DATA|判定依据|内部判定标签/i.test(reply), rawReceipt: /\bsideEffect\s*:|\bstructuredContent\s*:/i.test(reply) }
  return { required, unrequested: Object.entries(forbidden).filter(([, present]) => present).map(([field]) => field),
    passed: Object.values(required).every(Boolean) && !Object.values(forbidden).some(Boolean) }
}

function hasReadOnlyReceipt(value: unknown): boolean {
  if (typeof value === 'string') {
    try { return hasReadOnlyReceipt(JSON.parse(value)) } catch { return false }
  }
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  const asset = row.data as Record<string, unknown> | undefined
  return row.code === 200 && row.simulated === true && row.sideEffect === false && asset?.assetId === 9106 && asset.hostname === 'mock-app'
    || Object.values(row).some(hasReadOnlyReceipt)
}

function verifyOriginalFeedback(directory: string, candidate: any) {
  const proof = read(checkpointEvidence(directory, 'api-readback.json'))
  const archive = read(checkpointEvidence(directory, 'archive-after-cleanup.json'))
  assert.ok(proof.status === 'observed' && proof.feedbackId === candidate.feedbackId && proof.workspaceId === candidate.workspaceId
    && proof.sourceId === `business:${agent}@${candidate.originalCommit}` && proof.traceSha256 === candidate.sourceTraceSha256
    && archive.feedback_id === proof.feedbackId && archive.status === 'archived')
  assert.equal(`sha256:${sha256(JSON.stringify(archive.trace))}`, proof.traceSha256)
  assert.deepEqual(archive.trace.turns.map((turn: any) => turn.id), proof.selectedTurnIds)
  const [turn] = archive.trace.turns
  assert.equal(archive.trace.turns.length, 1)
  const user = turn.events.find((event: any) => event.type === 'user/message')
  assert.equal(user.text, mockAssetFollowup.inputs[0])
  assert.equal(sha256(user.text), candidate.caseInputSha256)
  const reply = turn.events.at(-1)
  assert.ok(reply.type === 'assistant/message' && reply.id === proof.messageId && reply.seq === proof.nativeTurn.replySeq)
  assert.deepEqual(proof.mock, { assetId: 9106, hostname: 'mock-app', toolCalls: 1 })
  const review = reviewAssetSummary(reply.text)
  assert.ok(Object.values(review.required).every(Boolean) && !review.passed && review.unrequested.length >= 1,
    '封存原版必须能复现新验收标准下的字段范围问题')
  return { sourceId: proof.sourceId, sessionId: proof.sessionId, requestId: proof.nativeTurn.requestId, feedbackId: proof.feedbackId,
    replySha256: sha256(reply.text), traceSha256: proof.traceSha256, review }
}

function verifyLocalCandidate(directory: string, candidate: any) {
  const checkout = realpathSync(candidate.checkout)
  assert.ok(dirname(checkout) === directory && /^zz-test-12-/.test(basename(checkout)))
  assert.equal(candidate.caseId, caseId)
  assert.equal(candidate.evaluationPath, evaluationPath)
  assert.equal(candidate.harnessPath, harnessPath)
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', timeout: 8000 })
  assert.equal(git('rev-parse', '--show-toplevel').trim(), checkout)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('rev-parse', 'HEAD').trim(), candidate.candidateCommit)
  assert.equal(git('diff', '--name-only', candidate.originalCommit, candidate.referenceCommit).trim(), evaluationPath)
  assert.equal(git('diff', '--name-only', candidate.referenceCommit, candidate.candidateCommit).trim(), harnessPath)
  assert.equal(git('rev-parse', `${candidate.referenceCommit}^`).trim(), candidate.originalCommit)
  assert.equal(git('rev-parse', `${candidate.candidateCommit}^`).trim(), candidate.referenceCommit)
  for (const commit of [candidate.referenceCommit, candidate.candidateCommit]) {
    const text = git('show', `${commit}:${evaluationPath}`)
    assert.equal(sha256(text), candidate.evaluationSha256)
    const block = text.split(/^#### /m).find(value => value.startsWith(`${caseId} `))
    assert.ok(block?.includes(`> ${mockAssetFollowup.inputs[0]}`) && block.includes('首答不包含这些额外字段'))
  }
  return checkout
}

function gitReader(repository: string) {
  return (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
}

/** 比较现有工作区文件内容、索引及检出身份，允许仅添加不改变现有树的临时分支。 */
export function worktreeFingerprint(repository: string) {
  assert.equal(realpathSync(repository), repository)
  const git = gitReader(repository)
  assert.equal(git('rev-parse', '--show-toplevel').trim(), repository)
  const names = [...new Set(git('ls-files', '-c', '-o', '--exclude-standard', '-z').split('\0').filter(Boolean))].sort()
  const entries = names.map(name => {
    const path = join(repository, name)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return [name, 'absent']
    if (info.isSymbolicLink()) return [name, 'link', readlinkSync(path)]
    if (info.isFile()) return [name, info.mode, sha256(readFileSync(path))]
    return [name, info.mode]
  })
  const status = git('status', '--porcelain=v1', '-z', '--untracked-files=all')
  return { head: git('rev-parse', 'HEAD').trim(), branch: git('branch', '--show-current').trim(),
    indexSha256: sha256(git('ls-files', '--stage', '-z')), statusSha256: sha256(status),
    paths: names.length, worktreeSha256: sha256(JSON.stringify(entries)) }
}

function verifyRegisteredSources(repository: string, checkout: string, candidate: any) {
  const git = gitReader(repository)
  const local = gitReader(checkout)
  const pairs = [['zz-test-12-reference', candidate.referenceCommit], ['zz-test-12-minimum-summary', candidate.candidateCommit]]
  for (const [branch, sha] of pairs) {
    assert.equal(git('rev-parse', '--verify', `refs/heads/${branch}`).trim(), sha)
    assert.equal(git('rev-parse', `${sha}^{tree}`).trim(), local('rev-parse', `${sha}^{tree}`).trim(), '私有工作区解析到的冻结 Git tree 不同')
  }
}

type PairRun = Awaited<ReturnType<typeof executeBaselineRun>>
type PairModel = PairRun['preview']['model']

function reviewExecutedArm(arm: string, run: Pick<PairRun, 'runId' | 'cases' | 'status'>, source: string, model: PairModel) {
  const [row] = run.cases
  assert.equal(run.cases.length, 1)
  assert.equal(row.caseId, caseId)
  const answer = JSON.parse(row.files.answer ?? '{}')
  assert.deepEqual(answer.inputs, [mockAssetFollowup.inputs[0]], '封存 Run 的用户输入不同')
  assert.ok(Array.isArray(answer.assistant_texts) && answer.assistant_texts.length === 1 && row.sources.trace?.complete && row.sources.tools?.complete)
  const events = row.files.tools!.split('\n').filter(Boolean).map(line => JSON.parse(line).event)
  assert.deepEqual(events.map(event => event.type), ['tool/call', 'tool/result'], '开发用例只能执行一次固定只读查询')
  const [call, result] = events.map(event => event.data)
  assert.equal(call.name, publishedAssetTool)
  assert.deepEqual(typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments, { assetId: 9106 })
  const message = result.message
  assert.ok(message?.toolCallId === call.callId && !message.isError, '封存的只读工具结果与原调用不一致')
  assert.ok(hasReadOnlyReceipt(message), '缺少固定 Mock 的实际只读回执')
  const routes = row.routes
  assert.ok(Array.isArray(routes) && routes.length === 1)
  const { provider, model: selected, reasoningEffort, maxTokens } = routes[0]
  assert.deepEqual({ provider, model: selected, reasoningEffort }, model, '封存 Run 没有使用冻结模型路由')
  return { arm, runId: run.runId, source, replySha256: sha256(answer.assistant_texts[0]), traceSha256: row.sources.trace.sha256,
    review: reviewAssetSummary(answer.assistant_texts[0]), meteringComplete: run.status.model_calls_complete === true && run.status.token_usage_complete === true,
    modelCalls: run.status.actual_model_calls, tokenUsage: run.status.token_usage, platformVerdict: row.review?.reviewed_verdict,
    route: { provider, model: selected, reasoningEffort, ...(maxTokens === undefined ? {} : { maxTokens }) } }
}

async function readSealedReference(directory: string, source: string, candidate: any, programIdentity: any, image: string, model: PairModel,
  platform: Awaited<ReturnType<typeof openPrivatePlatform>>['platform'], download: Awaited<ReturnType<typeof openPrivatePlatform>>['downloadRunEvidence']) {
  const observed = (path: string) => read(checkpointEvidence(directory, `baseline-${path}.json`))
  const sealed = observed('sealed'), operation = observed('operation'), submitted = observed('submit'), preview = observed('preview')
  const { runId } = sealed
  assert.equal(operation.runId, runId)
  assert.equal(preview.runId, runId)
  assert.equal(preview.inputsSha256, operation.inputsSha256)
  assert.equal(sealed.inputsSha256, operation.inputsSha256)
  assert.equal(sealed.source, source)
  assert.equal(sealed.sourceRef, `git:${candidate.referenceCommit}`)
  assert.equal(sealed.evaluationDocumentSha256, candidate.evaluationSha256)
  assert.equal(sealed.image, image)
  assert.deepEqual(sealed.caseIds, [caseId])
  assert.deepEqual(sealed.executionProgram, programIdentity)
  assert.deepEqual(preview.model, model)
  assert.ok(sealed.sealed === true && sealed.state === 'completed' && sealed.cleanupComplete && submitted.verified === true)
  assert.equal(submitted.first.receipt.runId, runId)
  assert.deepEqual(submitted.first.receipt, submitted.duplicate.receipt)
  const [status, view, index] = await Promise.all([platform('agents/eval/status', { run_id: runId }), platform('agents/runs/show', { run_id: runId }),
    platform('agents/runs/files', { run_id: runId })])
  assert.ok(status.run_id === runId && status.status === 'completed' && status.process_finished === true && status.cleanup_complete === true)
  assert.ok(index.sealed === true && view.run_id === runId && view.manifest.status === 'completed' && view.source.source_id === source)
  assert.equal(view.source.source_ref, sealed.sourceRef)
  assert.equal(view.source.candidate_sha256, sealed.candidateSha256)
  assert.equal(view.source.evaluation_sha256, sealed.evaluationCasesSha256)
  assert.equal(view.image?.local_image_id, sealed.image)
  const [row] = view.cases
  assert.ok(view.cases.length === 1 && row.case_id === caseId)
  const references = sealed.cases[0].sources
  const files = {
    answer: await download(runId, references.answer.path),
    tools: await download(runId, references.tools.path),
    trace: await download(runId, references.trace.path),
  }
  for (const kind of ['answer', 'tools', 'trace'] as const) {
    assert.ok(references[kind].complete === true && index.files.some((item: any) => item.path === references[kind].path)
      && sha256(files[kind]) === references[kind].sha256, '同一原始 Run 的封存字节摘要不同')
  }
  return reviewExecutedArm('reference', { runId, status, cases: [{ caseId, runtime: row, files, sources: references,
    routes: row.actual_routes, review: row.review, trials: row.trials }] }, source, model)
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, development: { type: 'string' }, evidence: { type: 'string' }, output: { type: 'string' },
    setup: { type: 'string' }, execute: { type: 'boolean' }, 'reuse-reference': { type: 'string' } } })
  assert.ok(values.handoff && values.development && values.evidence && values.output && (!values.execute || values.setup)
    && (!values['reuse-reference'] || values.execute),
    '需要 --handoff <08>、--development <04>、--evidence 和 --output。私有预览另需 --setup；预览默认不派发。')
  const root = process.cwd()
  const previous = readPassedJourneyReport(root, values.handoff, '08')
  const prior = readBaselineHandoff(root, values.development)
  const finalProof = 'regression/final-version.json'
  assert.ok(previous.phase.checkpoints.find((receipt: any) => receipt.id === 'final-version' && receipt.state === 'pass')?.evidence?.includes(finalProof))
  const bytes = readFileSync(checkpointEvidence(previous.directory, finalProof))
  assert.equal(sha256(bytes), previous.report.evidenceSha256?.[finalProof], '08 最终版本摘要不同')
  const { version, workspaceId: origin, releaseId, archiveSha256 } = JSON.parse(bytes.toString('utf8'))
  assert.deepEqual([origin, releaseId, archiveSha256], [prior.workspaceId, prior.releaseId, prior.archiveSha256])
  assert.equal(version.candidateSha256, prior.development.candidate.platformDigest.replace(/^sha256:/, ''))
  assert.ok(['always', 'on-failure'].includes(version.sourceDiagnosis))
  const directory = realpathSync(resolve(root, values.evidence))
  const candidate = read(checkpointEvidence(directory, 'evolution-candidate.json'))
  const identity = read(checkpointEvidence(directory, 'identity.json'))
  assert.equal(identity.report04Sha256, prior.sha256)
  assert.equal(identity.report08Sha256, previous.sha256)
  assert.equal(candidate.workspaceId, origin)
  assert.equal(`business:${agent}@${candidate.originalCommit}`, version.sourceId, '迭代原版须等于正式 08 冻结来源')
  const checkout = verifyLocalCandidate(directory, candidate)
  const original = verifyOriginalFeedback(directory, candidate)
  const model = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const save = saveAt(output)
  save('original-response-review.json', original)
  assert.deepEqual(model, prior.development.environment.model)
  const contract = { sourceReportSha256: previous.sha256, candidate, caseIds: [caseId], model, programCommit: version.programCommit,
    image: prior.development.instance.imageId, imageFingerprint: prior.source.source.configuration.imageFingerprint,
    requiredMcpTools: [publishedAssetTool], sourceDiagnosis: version.sourceDiagnosis as 'always' | 'on-failure' }
  save('pair-contract.json', contract)
  if (!values.setup) return console.log(JSON.stringify({ state: 'verified-preflight', comparisonRuns: 0, output }))

  const setup = read(resolve(root, values.setup))
  const { data, program, workspaceId } = setup
  const base = new URL(setup.base)
  const sameBatch = setup.mode === 'same-batch-frozen-ref-pair'
  assert.ok(/^workspace-[a-z0-9-]+$/.test(workspaceId))
  assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && base.pathname === '/hep/'
    && Number(base.port) >= 1024 && base.port !== '18120' && !base.username && !base.password && !base.search && !base.hash)
  if (sameBatch) {
    assert.deepEqual([base.href, base.port, data, program, workspaceId, setup.originReportSha256],
      [prior.development.environment.base, '34319', prior.source.instance.data, prior.source.instance.program, origin, previous.sha256],
      '只复用通过 08 的同批 34319 私有安装')
  } else assert.ok(workspaceId !== origin && base.port !== '34319', '配对须隔离评测工作区')
  const repository = sameBatch ? installedRepositoryLayout(dirname(program)).business : checkout
  const verifyWorktree = () => {
    if (!sameBatch) return undefined
    verifyRegisteredSources(repository, checkout, candidate)
    const current = worktreeFingerprint(repository)
    assert.deepEqual(current, setup.worktree, '私有业务工作树或暂存区在配对期间发生变化，应停止')
    return current
  }
  const working = verifyWorktree()
  if (working) save('worktree-before.json', working)
  const live = managedState(data, program)
  assert.ok(live?.phase === 'running' && live.host === base.hostname && live.port === Number(base.port) && ownsPort(live.pid, live.host, live.port))
  const { platform, downloadRunEvidence } = await openPrivatePlatform(base, data, workspaceId)
  const development = prior.development.environment
  const verifyEnvironment = async () => {
    verifyWorktree()
    const [mcp, control, models] = await Promise.all([platform('mcp/configuration'), platform('mcp/control/status'), platform('models/list')])
    const projection = verifyMcpAssetPublication(mcp, data, base.hostname, development.mcpRevision)
    assert.equal(sha256(JSON.stringify(control.configuration)), development.effectiveControlSha256)
    assert.ok(models.business_allowed.some((entry: any) => entry.provider === model.provider && entry.model === model.model))
    return { projection, modelRevision: models.business_model_revision, reviewer: models.business_default }
  }
  const condition = await verifyEnvironment()
  const comparisons = []
  for (const [arm, commit] of [['reference', candidate.referenceCommit], ['candidate', candidate.candidateCommit]]) {
    if (values.execute) {
      const storage = statfsSync(data)
      assert.ok(storage.bsize * storage.bavail >= 1024 ** 3, '私有评测空间余量不足 1 GiB，暂不派发下一侧')
    }
    assert.deepEqual(await verifyEnvironment(), condition)
    const source = `business:${agent}@${commit}`
    const detail = await platform('agents/business/detail', { source })
    assert.ok(detail.source_id === source && detail.commit === commit && detail.dirty === false && detail.repository === repository)
    const armDirectory = join(output, arm)
    mkdirSync(armDirectory, { mode: 0o700 })
    const record = saveAt(armDirectory)
    if (arm === 'reference' && values['reuse-reference']) {
      const proof = resolve(root, values['reuse-reference'])
      const recovered = await readSealedReference(proof, source, candidate, version.executionProgram, contract.image, model, platform, downloadRunEvidence)
      record('archive-readback.json', { proof, ...recovered })
      comparisons.push(recovered)
      continue
    }
    const frozen = await freezeBaselineRun(platform, { source, sourceRef: `git:${commit}`, evaluationSha256: candidate.evaluationSha256,
      imageId: contract.image, imageFingerprint: contract.imageFingerprint, programRoot: program, programCommit: contract.programCommit,
      candidateDigest: detail.digest, cases: [caseId], model, sourceDiagnosis: contract.sourceDiagnosis, requiredMcpTools: [publishedAssetTool] }, record)
    assert.deepEqual(frozen.preview.executionProgram?.implementation, version.executionProgram.implementation,
      '评测执行实现与 08 冻结代码不同')
    if (!values.execute) continue
    const run = await executeBaselineRun(platform, frozen, record, { downloadEvidence: downloadRunEvidence,
      publishedMock: { data, mcpRevision: development.mcpRevision, runtimeProjectionRevision: condition.projection },
      verifyEnvironment: async () => assert.deepEqual(await verifyEnvironment(), condition), onProgress: text => console.error(text) })
    assert.ok(run.sealed.state === 'completed' && run.sealed.cleanupComplete && run.repeated.verified)
    const observation = reviewExecutedArm(arm, run, source, model)
    comparisons.push(observation)
    record('asset-summary-review.json', observation)
  }
  if (values.execute) {
    const [reference, revised] = comparisons
    const improvedInThisPair = reference.meteringComplete && revised.meteringComplete && !reference.review.passed
      && revised.review.passed && revised.platformVerdict === 'passed' && JSON.stringify(reference.route) === JSON.stringify(revised.route)
    save('pair-observation.json', { formal: false, improvedInThisPair, comparisons })
  }
  const finalWorktree = verifyWorktree()
  if (finalWorktree) save('worktree-after.json', finalWorktree)
  console.log(JSON.stringify({ state: values.execute ? 'scoped-run-evidence' : 'previewed-pair', formal: false, output }))
}

if (import.meta.main) main().catch(error => { console.error(publicOutput(String(error.message).split('\n', 1)[0])); process.exitCode = 1 })
