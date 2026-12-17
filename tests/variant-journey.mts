import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { openPrivatePlatform } from './configuration.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { observeVariantContinuation, observeVariantEnvironment, readVariantEvidenceIndex } from './variant-journey-continuation.mts'
import { generateLowComputeVariant } from './variant-journey-generation.mts'
import { readVariantHandoff } from './variant-journey-handoff.mts'
import { qualifyGeneratedVariant } from './variant-journey-load.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

type ParentVersion = ReturnType<typeof readVariantHandoff>['parent']
const sha256Pattern = /^[a-f0-9]{64}$/

export async function observeVariantParent(platform: (method: string, payload: unknown) => Promise<any>, parent: ParentVersion) {
  const { runId, version, resources } = parent
  // 这里只读父 Run 的元数据，训练输入另行授权，留出轨迹不进入生成流程。
  const [run, index, status] = await Promise.all([
    platform('agents/runs/show', { run_id: runId }),
    platform('agents/runs/files', { run_id: runId }),
    platform('agents/eval/status', { run_id: runId }),
  ])
  assert.equal(run.run_id, runId)
  assert.equal(run.manifest.status, 'completed')
  assert.equal(run.source.source_id, version.sourceId)
  assert.equal(run.source.source_ref, version.sourceRef)
  assert.equal(run.source.candidate_sha256, version.candidateSha256)
  assert.equal(run.source.program_origin?.commit, version.programCommit)
  assert.equal(run.source.evaluation_sha256, parent.evaluationCasesSha256)
  assert.equal(run.image?.local_image_id, parent.image)
  assert.equal(run.image?.image_build_fingerprint, parent.imageFingerprint)
  assert.deepEqual(run.cases.map((item: { case_id: string }) => item.case_id).toSorted(), parent.caseIds.toSorted())
  assert.ok(run.summary.review_status === 'completed' && run.summary.effective_verdict === 'passed', '父 Run 的封存业务复核未通过')
  const inputsPath = run.source.inputs_lock_path
  assert.ok(index.sealed === true && typeof inputsPath === 'string'
    && inputsPath.startsWith(`evolution/runs/${runId}/`) && index.files.some(({ path }: { path: string }) => path === inputsPath),
  '父 Run 缺少可回查的冻结输入索引')
  assert.ok(status.run_id === runId && status.status === 'completed' && status.process_finished === true
    && status.cleanup_complete === true && status.model_calls_complete === true && status.token_usage_complete === true,
  '父 Run 缺少已封存的运行状态、清理或全量资源计量')
  assert.equal(status.actual_model_calls, resources.calls)
  assert.deepEqual(status.token_usage, { input_tokens: resources.tokens.input,
    output_tokens: resources.tokens.output, total_tokens: resources.tokens.total })
  return { runId, source: version.sourceId, evaluationCasesSha256: parent.evaluationCasesSha256,
    inputsPath, fileCount: index.files.length, resources, developmentRunIds: parent.repeatRunIds }
}

export function observeArchivedVariantParent(archive: ReturnType<typeof readVariantHandoff>['parentArchive'], parent: ParentVersion) {
  const { runId, version, resources, privateExecution } = parent
  assert.ok(privateExecution && archive?.workspaceId === privateExecution.workspaceId, '独立父 Run 的封存工作区与 08 不符')
  assert.equal(archive.runId, runId)
  assert.equal(archive.inputsPath, `evolution/runs/${runId}/inputs.lock.json`)
  assert.match(archive.inputsFileSha256, sha256Pattern)
  assert.match(archive.manifestSha256, sha256Pattern)
  assert.match(archive.fileIndex?.sha256, sha256Pattern)
  assert.ok(Number.isSafeInteger(archive.fileIndex.count) && archive.fileIndex.count > 0, '缺少 08 核对的原件索引')
  return { runId, source: version.sourceId, evaluationCasesSha256: parent.evaluationCasesSha256,
    storage: 'independent-archive', archiveWorkspaceId: privateExecution.workspaceId, inputsPath: archive.inputsPath,
    inputsFileSha256: archive.inputsFileSha256, manifestSha256: archive.manifestSha256, fileIndexSha256: archive.fileIndex.sha256,
    fileCount: archive.fileIndex.count, resources, developmentRunIds: parent.repeatRunIds }
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, output: { type: 'string' }, 'variant-evidence': { type: 'string' } } })
  assert.ok(values.handoff && values.output, '09 需要 --handoff 与 --output')
  const input = readVariantHandoff(root, values.handoff)
  const { runId, releaseId, archiveSha256, workspaceId, sha256, parent } = input
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const save = (file: string, data: unknown) => writeFileSync(join(output, file), JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  console.error('阶段：confirmed-parent-and-budget')
  save('parent.json', { runId, reportSha256: sha256, releaseId, archiveSha256, workspaceId, parent })
  const evidence = ['parent.json']
  const stop = (reason: string, state: 'blocked' | 'fail' = 'blocked', parentConfirmed = false, generationEvidence: string[] = []) => {
    const checkpoints = parentConfirmed ? [
      { id: 'confirmed-parent-and-budget', state: 'pass', evidence },
      { id: 'variant-generation', state, reason, ...(generationEvidence.length ? { evidence: generationEvidence } : {}) },
      { id: 'full-paired-equivalence', state: 'blocked', reason: '待对冻结父版与低算力候选执行全部适用用例。' },
      { id: 'independent-robustness', state: 'blocked', reason: '待独立执行留出、异常和重复场景。' },
      { id: 'budget-and-freeze', state: 'blocked', reason: '待确认实际业务效果与零模型预算，再冻结版本。' },
    ] : [{ id: 'confirmed-parent-and-budget', state, reason, evidence }]
    save('result.json', { journey: '09', mode: 'journey', state, handoff: { runId, releaseId, archiveSha256, workspaceId },
      checkpoints, failure: { message: reason } })
    process.exitCode = state === 'blocked' ? 2 : 1
  }
  const budget = { parentReportSha256: sha256, parentRunId: parent.runId, parentVersion: parent.version,
    route: 'low', executionMode: 'code-only', computeRoute: 'code-only', requiresGpu: false,
    budget: { variantModelCalls: 0, variantTotalTokens: 0, max_model_calls: 0, max_tokens: 0 }, parentResources: parent.resources }
  const blockedAfterParent = (reason: string, state: 'blocked' | 'fail' = 'blocked', generationEvidence: string[] = []) => {
    save('confirmed-parent-and-budget.json', budget)
    evidence.push('confirmed-parent-and-budget.json')
    stop(reason, state, true, generationEvidence)
  }
  const baseline = input.source.source.source
  const { data, program } = baseline.source.source.instance
  const base = new URL(baseline.source.development.environment.base)
  const open = () => {
    const state = managedState(data, program)
    assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && base.pathname === '/hep/'
      && Number(base.port) >= 1024 && base.port !== '18120' && !base.username && !base.password && !base.search && !base.hash
      && state?.phase === 'running' && state.host === base.hostname && state.port === Number(base.port)
      && new URL(state.publicUrl ?? state.url).href === base.href && ownsPort(state.pid, state.host, state.port),
    '08 交接的同批私有平台当前不可用')
    return openPrivatePlatform(base, data, workspaceId)
  }
  let client: Awaited<ReturnType<typeof openPrivatePlatform>> | undefined
  if (parent.privateExecution) {
    try {
      save('parent-run-receipt.json', observeArchivedVariantParent(input.parentArchive, parent))
      evidence.push('parent-run-receipt.json')
    } catch (error) {
      stop(publicOutput((error as Error).message).split('\n', 1)[0], 'fail')
      return
    }
  } else {
    try { client = await open() }
    catch (error) { stop(publicOutput((error as Error).message).split('\n', 1)[0]); return }
    try {
      save('parent-run-receipt.json', await observeVariantParent(client.platform, parent))
      evidence.push('parent-run-receipt.json')
    } catch (error) { stop(publicOutput((error as Error).message).split('\n', 1)[0], 'fail'); return }
  }
  if (!client) {
    try { client = await open() }
    catch (error) { blockedAfterParent(publicOutput((error as Error).message).split('\n', 1)[0]); return }
  }
  if (!values['variant-evidence']) {
    const generationEvidence: string[] = []
    try {
      console.error('阶段：在同批私有平台生成纯代码低算力变体')
      const environment = await observeVariantEnvironment(client.platform, { data, base }, parent)
      const saveGeneration = (file: string, proof: unknown) => { save(file, proof); generationEvidence.push(file) }
      const generation = await generateLowComputeVariant(client, data, input, saveGeneration)
      assert.deepEqual(await observeVariantEnvironment(client.platform, { data, base }, parent), environment, '09 自动生成期间验收环境发生变化')
      console.error('阶段：实际装载低算力变体，验证本地只读资产与零模型计量')
      await qualifyGeneratedVariant(client.platform, { data, base, workspaceId, modelSelection: baseline.source.development.environment.model,
        image: parent.image, imageFingerprint: parent.imageFingerprint },
      { sourceId: generation.sourceId, assetSha256: generation.conversion.assetSha256 }, saveGeneration)
      assert.deepEqual(await observeVariantEnvironment(client.platform, { data, base }, parent), environment, '09 局部验证期间验收环境发生变化')
    } catch (error) {
      blockedAfterParent(publicOutput((error as Error).message).split('\n', 1)[0], 'fail', generationEvidence)
      return
    }
    blockedAfterParent('低算力变体已完成固定登记、正式装载和零模型只读探针，尚待全量配对、独立复验及封存复核。', 'blocked', generationEvidence)
    return
  }
  let proofs
  try {
    console.error('阶段：回查变体生成、装载和独立评测')
    const index = readVariantEvidenceIndex(resolve(root, values['variant-evidence']), input)
    proofs = await observeVariantContinuation(client, { data, base }, input, index)
  } catch (error) { blockedAfterParent(publicOutput((error as Error).message).split('\n', 1)[0], 'fail'); return }
  const checkpoints = Object.entries(proofs).map(([id, proof]) => {
    const file = id + '.json'
    save(file, id === 'confirmed-parent-and-budget' ? { ...budget, ...proof } : proof)
    return { id, state: 'pass', evidence: id === 'confirmed-parent-and-budget' ? [...evidence, file] : [file] }
  })
  save('result.json', { journey: '09', mode: 'journey', state: 'pass', handoff: { runId, releaseId, archiveSha256, workspaceId }, checkpoints })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(publicOutput(String(error.message).split('\n', 1)[0]))
    process.exitCode = 2
  })
}
