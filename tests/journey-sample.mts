import assert from 'node:assert/strict'
import { feedbackSha256, instructionSha256, sourceInstruction, validSample } from './journey-answer.mts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, posix } from 'node:path'
import { businessSourceSelector } from '../harness-engineering-platform/packages/host/hep-assets/src/source.ts'
import { workspaceScratchDirectory } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { groupedAssetTool, journeyAgentId as agent } from './journey-contract.mts'
import { persist } from './journey-stage.mts'
import { saved } from './journey-operations.mts'
import { freezeCandidate } from './harness-journey.mts'
import { webHarnessLayout } from './harness-journey-assets.mts'
import { executeBaselineRun, freezeBaselineRun } from './baseline-journey-run.mts'
import { firstRequiredToolsProof } from './journey-checks.mts'
import { reviewBaselineCase } from './baseline-journey-review.mts'
import { verifyBaselineMockService } from './baseline-journey-mock.mts'
import { journeyModel as model } from './configuration-settings.mts'
import { verifyRuntimeProjection } from './instance-journey-native.mts'
import { readStatus } from './journey-status.mts'
import type { openPrivatePlatform } from './configuration.mts'

type Client = Awaited<ReturnType<typeof openPrivatePlatform>>
type Platform = Client['platform']
const yaml = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const working = 'business:' + agent
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')

export async function editInstructions(platform: Platform, paragraph: string) {
  const { harness } = await platform('agents/business/detail', { source: working })
  const { instructions } = webHarnessLayout(harness)
  const read = () => platform('agents/edit/read', { experiment_id: working, path: instructions })
  const before = await read()
  assert.ok(before.editable && before.sha256 === digest(before.content) && before.path === `agents/${agent}/${instructions}`)
  const content = before.content.endsWith(paragraph + '\n') ? before.content : before.content.trimEnd() + '\n\n' + paragraph + '\n'
  if (before.content !== content) {
    const result = await platform('agents/edit/apply', { experiment_id: working,
      edits: [{ path: before.path, expected_sha256: before.sha256, content }] })
    assert.equal(result.edits[0].after_sha256, digest(content))
  }
  const after = await read()
  assert.equal(after.sha256, digest(content))
  return after.sha256
}

export async function candidate(platform: Platform, repository: string, directory: string, evaluation: any, feedback: any) {
  assert.ok(feedback.feedbackId && feedback.preview && feedback.feedbackSha256 === feedbackSha256)
  const instructions = await editInstructions(platform, sourceInstruction)
  const { harness } = await platform('agents/business/detail', { source: working })
  const contract = digest(readFileSync(join(repository, webHarnessLayout(harness).contract)))
  const frozen = await freezeCandidate(platform, repository, basename(directory), evaluation, contract)
  return { ...frozen, instructions, feedbackSha256, instructionSha256, feedbackId: feedback.feedbackId }
}

export async function evaluate(client: Client, input: { requireDisclosure: boolean; source: string; evaluation: any; release: any; data: string; path: string;
  timeoutMs: number; progress: (message: string) => void }) {
  const { platform, downloadRunEvidence } = client
  const { source, evaluation, release, path, data, timeoutMs, progress } = input
  const caseId = evaluation.authoredCase.id
  const detail = await platform('agents/business/detail', { source })
  assert.ok(detail.source_id === source && !detail.dirty && source === working + '@' + detail.commit)
  const config = await platform('mcp/configuration')
  const publishedMock = { data, mcpRevision: config.revision, runtimeProjectionRevision: verifyRuntimeProjection(data, config) }
  let frozen = saved(path)
  if (frozen) {
    assert.ok(frozen.request.source === source && frozen.preview.evaluationDocumentSha256 === evaluation.sha256)
    assert.deepEqual(frozen.caseIds, [caseId])
    assert.deepEqual(frozen.preview.requiredMcpTools, [groupedAssetTool])
    const status = await readStatus(() => platform('agents/eval/status', { run_id: frozen.preview.runId }))
    assert.equal(status.run_id, frozen.preview.runId)
    if (status.process_finished === true && ['failed', 'cancelled'].includes(status.status)) frozen = undefined
  }
  const submission = frozen ? 'resume' : 'once'
  frozen ??= await freezeBaselineRun(platform, { source, sourceRef: 'git:' + detail.commit, candidateDigest: detail.digest,
    evaluationSha256: evaluation.sha256, evaluationSource: 'current', imageId: release.image.id, imageFingerprint: release.image.fingerprint,
    cases: [caseId], model, requiredMcpTools: [groupedAssetTool], sourceDiagnosis: 'on-failure' }, () => {})
  progress(`${submission === 'once' ? '提交' : '接续'} ${caseId} · ${frozen.preview.runId}`)
  const result = await executeBaselineRun(platform, frozen, name => {
    if (name === 'baseline-operation.json') persist(path, frozen)
  }, { publishedMock, verifyEnvironment: verifyBaselineMockService, timeoutMs, submission,
    onProgress: progress, downloadEvidence: downloadRunEvidence })
  const first = firstRequiredToolsProof(result, [groupedAssetTool])
  const review = reviewBaselineCase(result.cases[0], model, undefined, groupedAssetTool)
  if (!validSample(review) || !review.actual || input.requireDisclosure && !review.actual.disclosed) {
    rmSync(path, { force: true })
    throw Error(`用例 ${caseId} 的实际 Mock 查询或答复未通过，请核对 Run ${result.runId}`)
  }
  assert.ok(review.actual.callCount === 1 && review.actual.route && result.sealed.state === 'completed')
  return { runId: result.runId, caseId, source, evaluationSha256: evaluation.sha256, casesSha256: result.sealed.evaluationCasesSha256,
    candidateSha256: result.sealed.candidateSha256, image: result.sealed.image, imageFingerprint: result.sealed.imageFingerprint,
    first, nativeJudge: review.nativeJudge, reviewState: review.state, targetUsage: review.targetUsage, independentVerdict: review.independentVerdict,
    platformVerdict: review.platformVerdict, actual: review.actual, verdict: review.independentVerdict }
}

export const codeOnlyModel = { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' } as const

export const variantCode = `import { defineWorkflow, registerCodeOnlyWorkflowAgent } from '@harness-platform/workflow-runtime'
export const name = 'zz-test-asset'
export const inject = ['agents', 'tools', 'llm', 'sessionProjections']
export function apply(ctx: any) {
  registerCodeOnlyWorkflowAgent(ctx, {
    presetId: '${agent}',
    workflow: defineWorkflow({
      id: 'zz-test-asset', toolName: 'zz_test_asset', description: '只读查询模拟资产 9106',
      inputSchema: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'], additionalProperties: false },
      async run(context) {
        if (!String(context.input.request).includes('9106')) throw Error('只接受当前样例')
        return context.callTool('${groupedAssetTool}', { assetId: 9106 })
      }
    }),
    renderResult: value => '模拟服务资产详情 ' + JSON.stringify(value)
  })
}
`

async function prepareVariantDraft(platform: Platform, data: string, directory: string, parent: any) {
  const temp = mkdtempSync(join(workspaceScratchDirectory(data, 'work'), 'operation-journey-variant-'))
  try {
    const detail = await platform('agents/business/detail', { source: parent.sourceId })
    assert.ok(detail.source_id === parent.sourceId && detail.commit === parent.commit && detail.dirty === false
      && detail.digest === parent.platformDigest && Array.isArray(detail.files))
    assert.ok(realpathSync(detail.path) === detail.path && businessSourceSelector(data, working, detail.path) === parent.sourceId,
      '父版来源须位于本工作区的固定 Git 快照')
    for (const file of detail.files) {
      assert.ok(typeof file === 'string' && file.split('/').every(part => part && part !== '.' && part !== '..')
        && !file.startsWith('variants/'), '父版文件超出允许的 Harness 路径')
      const sourceFile = join(detail.path, file), output = join(temp, file)
      const stat = lstatSync(sourceFile)
      assert.ok(stat.isFile() && realpathSync(sourceFile) === sourceFile)
      mkdirSync(dirname(output), { recursive: true })
      copyFileSync(sourceFile, output)
      chmodSync(output, stat.mode & 0o777)
    }
    const harness = yaml.load(readFileSync(join(temp, 'harness.yaml'), 'utf8'))
    harness.model_bindings = { main: codeOnlyModel }
    writeFileSync(join(temp, 'harness.yaml'), yaml.dump(harness, { lineWidth: -1, noRefs: true }))
    const { plugins, bundlePatch, mounts } = webHarnessLayout(harness)
    writeFileSync(join(temp, plugins, 'zz-test-asset.ts'), variantCode)
    const matrixPath = join(temp, plugins, 'role-tool-matrix.yaml')
    const matrix = yaml.load(readFileSync(matrixPath, 'utf8'))
    matrix.runtime_capabilities.local_tools.push('zz_test_asset')
    matrix.runtime_capabilities.local_model_routes = [{ provider: codeOnlyModel.provider, model: codeOnlyModel.model }]
    writeFileSync(matrixPath, yaml.dump(matrix, { lineWidth: -1, noRefs: true }))
    const guardPath = join(temp, plugins, harness.loadable_assets.guard)
    const guard = readFileSync(guardPath, 'utf8'), evidenceTools = 'securityOperationsRoutes(['
    assert.equal(guard.split(evidenceTools).length, 2, '隔离样例须使用父版 Guard 的主会话只读入口')
    writeFileSync(guardPath, guard.replace(evidenceTools, evidenceTools + "'zz_test_asset', "))
    const profile = join(temp, bundlePatch)
    const text = readFileSync(profile, 'utf8')
    const insert = '\n- insert:\n'
    assert.equal(text.split(insert).length, 2)
    const mount = mounts.find(({ source }) => `${plugins}/`.startsWith(source))
    assert.ok(mount, '变体插件须位于 Harness 的声明挂载中')
    const entry = posix.join(mount.target, posix.relative(mount.source, plugins), 'zz-test-asset.mjs')
    writeFileSync(profile, text.replace(insert, insert + '    - id: zz-test-asset\n      name: ' + entry + '\n'))
    mkdirSync(dirname(directory), { recursive: true })
    renameSync(temp, directory)
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

/** 只在 01 独立安装的业务仓登记变体。阶段成功后切回包内原提交。 */
export async function registerVariant(platform: Platform, repository: string, data: string, parent: any, runId: string, path: string) {
  assert.equal(realpathSync(repository), repository)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, encoding: 'utf8', timeout: 60_000 }).trim()
  const branch = 'zz-test-' + runId
  const variantId = 'VAR-' + runId.slice(0, 12)
  const target = working + '/variants/' + variantId
  const agentRoot = join(repository, 'agents', agent)
  const directory = join(agentRoot, 'variants', variantId)
  const fixed = saved(path)
  assert.equal(git('rev-parse', '--show-toplevel'), repository)
  if (git('branch', '--show-current') !== branch) {
    assert.equal(git('rev-parse', 'HEAD'), parent.parent)
    git('config', '--local', 'user.name', 'HEP Acceptance')
    git('config', '--local', 'user.email', 'hep-acceptance@localhost')
    if (git('branch', '--list', branch)) git('switch', branch)
    else git('switch', '-c', branch)
  }
  if (git('rev-parse', 'HEAD') === parent.parent) {
    // 工作树包含 07 已经固定的同一批编辑，只移动当前测试分支及其索引。
    git('reset', '--mixed', parent.commit)
  }
  if (git('rev-parse', 'HEAD') === parent.commit) {
    if (!existsSync(directory)) await prepareVariantDraft(platform, data, directory, parent)
    const { plugins } = webHarnessLayout(yaml.load(readFileSync(join(directory, 'harness.yaml'), 'utf8')))
    const input = { experiment_id: target, entry_path: join(plugins, 'zz-test-asset.ts') }
    const preview = await platform('agents/assets/build-preview', input)
    await platform('agents/assets/build', { ...input, expected_candidate_sha256: preview.candidate_sha256, expected_preview_sha256: preview.preview_sha256 })
    git('add', '--', directory)
    git('commit', '--only', '-m', '冻结隔离旅程的只读资产查询样例', '--', directory)
  }
  const commit = fixed?.commit ?? git('rev-parse', 'HEAD')
  assert.equal(git('rev-parse', commit + '^'), parent.commit)
  persist(path, { commit })
  const source = target + '@' + commit
  const result = await platform('agents/compute-variants/register', { agent_id: agent, variant_id: variantId,
    variant_name: '本机资产只读样例', compute_tier: 'low', source_id: source, parent_source_id: parent.sourceId, confirmed: true })
  assert.ok(result.source_id === source && result.parent_source_id === parent.sourceId && result.compute_tier === 'low')
  return { source, variantId, parent: parent.sourceId, restore() {
    assert.equal(git('branch', '--show-current'), branch)
    git('switch', '--detach', parent.parent)
    assert.equal(git('rev-parse', 'HEAD'), parent.parent)
  } }
}
