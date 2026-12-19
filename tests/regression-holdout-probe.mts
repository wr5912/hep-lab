import { installedRepositoryLayout } from './journey-layout.mts'
import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { checkpointEvidence, readBaselineHandoff } from './journey-checks.mts'
import { openPrivatePlatform } from './configuration.mts'
import { startBaselineMock } from './baseline-journey-mock.mts'
import { verifyBaselineCoverage, verifyLiveMcp } from './baseline-journey-coverage.mts'
import { executeBaselineRun, freezeBaselineRun } from './baseline-journey-run.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cases = ['U-MOCK-HOLDOUT-001', 'U-MOCK-HOLDOUT-002']
const holdoutSha256 = '8f1f1faf61bddb556dca1eafb35a2f0e0d2bec54fb7e050910e9913c7caac0c8'
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const progress = (message: string) => console.error(`08 独立留出 ${message}`)
type CaseEvidence = Awaited<ReturnType<typeof executeBaselineRun>>['cases'][number]

function replaceDocument(path: string, expected: Buffer, update: Buffer) {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, update, { mode: lstatSync(path).mode & 0o777, flag: 'wx' })
    assert.equal(realpathSync(path), path)
    assert.ok(readFileSync(path).equals(expected), '评测文档被其他操作修改，请核对原文件和本次回执')
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

function runtimeEvidence(item: Pick<CaseEvidence, 'caseId' | 'runtime' | 'files' | 'sources' | 'review' | 'routes'>) {
  const lines = (body: string | undefined) => {
    assert.equal(typeof body, 'string', '缺少原生评测轨迹')
    return body!.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  }
  const [session, ...entries] = lines(item.files.trace)
  assert.equal(session.event.type, 'session')
  assert.equal(session.event.id, item.runtime.load_observation?.session_id)
  assert.equal(item.runtime.load_observation?.workspace_matches, true, '封存会话未验证实际工作区装载')
  assert.ok(entries.every((row, seq) => row.session_log === session.session_log && row.event.seq === seq))
  const user = entries.filter(row => row.event.type === 'user/message' && row.event.data?.source?.kind === 'user')
  const ended = entries.filter(row => row.event.type === 'turn/end')
  assert.equal(user.length, 1)
  assert.equal(ended.length, 1)
  assert.equal(ended[0].event.data?.reason?.kind, 'completed')
  assert.ok(user[0].event.seq < ended[0].event.seq)
  const answer = JSON.parse(item.files.answer!)
  assert.equal(answer.session_id, session.event.id)
  assert.deepEqual(answer.inputs, item.runtime.frozen.inputs)
  assert.equal(answer.assistant_texts.length, 1)
  const tools = entries.filter(row => ['tool/call', 'tool/result'].includes(row.event.type))
  assert.deepEqual(lines(item.files.tools), tools)
  const toolCalls = tools.filter(row => row.event.type === 'tool/call')
  const mcpCalls = toolCalls.filter(row => row.event.data?.name !== 'skill')
  const args = (value: unknown) => typeof value === 'string' ? JSON.parse(value) : value
  assert.ok(mcpCalls.every(({ event }) => event.data?.name === 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
    && JSON.stringify(args(event.data.arguments)) === '{"assetId":9106}'), '真实调用超出固定本地只读用例')
  return { caseId: item.caseId, sessionId: session.event.id,
    nativeMcpCalls: mcpCalls.length, localSkillCalls: toolCalls.length - mcpCalls.length,
    platformVerdict: item.review?.reviewed_verdict ?? 'inconclusive', routes: item.routes,
    reply: answer.assistant_texts[0] as string, evidence: item.sources }
}

async function readHoldoutRun(directory: string, platform: Awaited<ReturnType<typeof openPrivatePlatform>>['platform'],
  download: Awaited<ReturnType<typeof openPrivatePlatform>>['downloadRunEvidence'], expected: {
    workspaceId: string; sourceId: string; candidateDigest: string; imageId: string; path: string
  }) {
  const get = (name: string) => read(checkpointEvidence(directory, name))
  const scope = get('scope.json'), sealed = get('baseline-sealed.json'), status = get('baseline-status.json')
  assert.equal(scope.workspaceId, expected.workspaceId)
  assert.equal(scope.holdoutSha256, holdoutSha256)
  assert.deepEqual(scope.caseIds, cases)
  assert.equal(sealed.source, expected.sourceId)
  assert.equal(`sha256:${sealed.candidateSha256}`, expected.candidateDigest)
  assert.equal(sealed.image, expected.imageId)
  assert.deepEqual(sealed.caseIds.toSorted(), cases)
  assert.equal(status.runId, sealed.runId)
  assert.ok(status.status === 'completed' && status.processFinished && status.cleanupComplete && sealed.sealed)
  const [view, index] = await Promise.all([platform('agents/runs/show', { run_id: sealed.runId }),
    platform('agents/runs/files', { run_id: sealed.runId })])
  assert.equal(view.run_id, sealed.runId)
  assert.equal(view.manifest.status, 'completed')
  assert.ok(index.sealed)
  const lock = JSON.parse(await download(sealed.runId, view.source.inputs_lock_path))
  assert.equal(lock.evaluation_path, expected.path)
  assert.equal(lock.evaluation_source, 'current')
  assert.equal(lock.evaluation_sha256, sealed.evaluationCasesSha256)
  assert.deepEqual(lock.evaluation_cases.map(row => row.case_id).toSorted(), cases)
  const actual = await Promise.all(sealed.cases.map(async ({ caseId, sources }) => {
    const runtime = view.cases.find(row => row.case_id === caseId)
    assert.ok(runtime && cases.includes(caseId))
    assert.deepEqual(runtime.frozen, lock.evaluation_cases.find(row => row.case_id === caseId),
      '归档用例必须与该 Run 的冻结输入一致')
    const files: CaseEvidence['files'] = {}
    for (const name of ['trace', 'tools', 'answer'] as const) {
      const proof = sources[name]
      assert.ok(proof?.complete)
      const body = await download(sealed.runId, proof.path)
      assert.equal(digest(body), proof.sha256)
      files[name] = body
    }
    return runtimeEvidence({ caseId, runtime, files, sources, review: runtime.review, routes: runtime.actual_routes })
  }))
  assert.equal(new Set(actual.map(item => item.sessionId)).size, cases.length)
  const restoration = get('restoration.json')
  assert.ok(restoration.restored && restoration.path === expected.path && restoration.sha256 === scope.originalDocumentSha256)
  assert.equal(digest(readFileSync(expected.path)), restoration.sha256)
  return { state: 'observed', evidenceMode: 'archived', ...scope, run: sealed, actual,
    mockObservations: get('mock-observations.json'), restoration,
    resourceComplete: status.modelCallsComplete === true && status.tokenUsageComplete === true,
    resourceUnknownReasons: status.modelCallsUnknownReasons, observedTokenUsage: status.observedTokenUsage }
}

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, holdout: { type: 'string' },
    output: { type: 'string' }, execute: { type: 'boolean' }, 'read-sealed': { type: 'string' } } })
  assert.ok(values.handoff && values.holdout && values.output, '需要 --handoff（04）、--holdout 和 --output。--execute 才派发真实运行')
  assert.ok(!values.execute || !values['read-sealed'], '--read-sealed 只读封存 Run')
  const handoff = readBaselineHandoff(root, values.handoff)
  const { development, workspaceId } = handoff
  const { program, data, agentId } = handoff.source.instance
  assert.equal(agentId, journeyAgentId)
  const installation = dirname(program)
  const layout = installedRepositoryLayout(installation)
  assert.ok(installation.endsWith('/offline-install/home/hep-lab') && data === layout.data)
  const base = new URL(development.environment.base)
  assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && Number(base.port) >= 1024
    && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash)
  const processIdentity = () => {
    const state = managedState(data, program)
    assert.ok(state?.phase === 'running' && state.host === base.hostname && state.port === Number(base.port)
      && new URL(state.publicUrl ?? state.url).href === base.href && ownsPort(state.pid, state.host, state.port))
    return { pid: state.pid, birth: state.birth }
  }
  const process = processIdentity()
  const holdout = realpathSync(resolve(root, values.holdout))
  assert.equal(holdout, resolve(root, values.holdout))
  const sourceFile = checkpointEvidence(holdout, 'evaluation.md')
  const manifest = read(checkpointEvidence(holdout, 'manifest.json'))
  const body = readFileSync(sourceFile, 'utf8')
  const section = body.search(/^## /m)
  assert.ok(section >= 0)
  assert.equal(digest(body), holdoutSha256, '本次诊断只执行已独立复核的固定只读 Mock 留出')
  assert.equal(manifest.evaluation_sha256, holdoutSha256, '独立留出原文与冻结摘要不符')
  assert.deepEqual(manifest.case_ids, cases)
  assert.deepEqual([...body.matchAll(/^#### (U-[A-Z0-9-]+) /gm)].map(match => match[1]), cases)
  const pendingDocument = Buffer.from(body.slice(section))
  const { platform, downloadRunEvidence } = await openPrivatePlatform(base, data, workspaceId)
  const path = join(layout.business, 'agents', agentId, 'evaluation.md')
  assert.equal(realpathSync(path), path)
  const original = readFileSync(path)
  assert.ok(cases.every(id => !original.includes(Buffer.from(id))), '留出已进入当前开发文档')
  const combined = Buffer.concat([original, Buffer.from('\n'), pendingDocument])
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const save = (name: string, data: unknown) =>
    writeFileSync(join(output, name), JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  if (values['read-sealed']) {
    progress('回读原封存 Run、原生轨迹和 Mock 调用台账')
    const { candidate, instance } = development
    const result = await readHoldoutRun(resolve(root, values['read-sealed']), platform, downloadRunEvidence, {
      workspaceId, sourceId: candidate.sourceId, candidateDigest: candidate.platformDigest, imageId: instance.imageId, path,
    })
    save('result.json', result)
    return
  }
  const mock = await startBaselineMock()
  try {
    const coverage = await verifyBaselineCoverage({ platform, target: { base, data, workspaceId }, handoff: development, mockSpecUrl: mock.specUrl })
    assert.equal(coverage.complete, true)
    assert.deepEqual(coverage.applicableCaseIds, ['U-ASSET-001'])
    assert.ok(coverage.mcpFixture)
    const environment = async () => {
      assert.deepEqual(processIdentity(), process)
      const [mcp, control, models] = await Promise.all([platform('mcp/configuration'),
        platform('mcp/control/status'), platform('models/list')])
      const liveMcpRevision = verifyLiveMcp(mcp, data, base.hostname, development.environment.mcpRevision)
      assert.equal(digest(JSON.stringify(control.configuration)), development.environment.effectiveControlSha256)
      assert.ok(models.business_default && !models.migration_required)
      return { liveMcpRevision, modelRevision: models.business_model_revision, reviewer: models.business_default }
    }
    const reference = await environment()
    const verifyEnvironment = async () => {
      assert.deepEqual(await environment(), reference)
      assert.equal(digest(readFileSync(path)), digest(combined))
    }
    const { candidate, instance } = development
    const identity = { workspaceId, holdoutSha256: digest(body), caseIds: cases, base: base.href,
      originalDocumentSha256: digest(original), temporaryDocumentSha256: digest(combined), process, mock: mock.identity }
    save('scope.json', identity)
    progress('仅向隔离文档装载两条冻结留出用例')
    const restoreDocument = () => {
      replaceDocument(path, combined, original)
      assert.ok(readFileSync(path).equals(original))
      save('restoration.json', { path, sha256: digest(original), restored: true })
    }
    writeFileSync(join(output, 'original-document.md'), original, { mode: 0o600, flag: 'wx' })
    replaceDocument(path, original, combined)
    try {
      const detail = await platform('agents/detail', { agent_id: agentId })
      assert.equal(detail.evaluation.sha256, digest(combined))
      const contracts = cases.map(id => detail.evaluation.parsed.cases[id])
      assert.ok(contracts.every(entry => entry?.inputs?.length === 1))
      await verifyEnvironment()
      progress('预览同一固定父版本与留出用例')
      const frozen = await freezeBaselineRun(platform, { source: candidate.sourceId, sourceRef: `git:${candidate.commit}`,
        candidateDigest: candidate.platformDigest, evaluationSource: 'current', evaluationSha256: digest(combined),
        imageId: instance.imageId, imageFingerprint: handoff.source.source.configuration.imageFingerprint,
        cases, model: development.environment.model, mcpFixture: coverage.mcpFixture, mockEndpoint: mock.specUrl }, save)
      assert.equal(frozen.preview.fixtureSha256, coverage.mcpProjection.fixtureSha256)
      if (!values.execute) { save('result.json', { state: 'previewed', ...identity, preview: frozen.preview }); return }
      progress(`执行 ${frozen.preview.runId}`)
      const run = await executeBaselineRun(platform, frozen, save, { verifyEnvironment, downloadEvidence: downloadRunEvidence, onProgress: progress })
      save('mock-observations.json', mock.observations())
      assert.equal(run.sealed.state, 'completed')
      assert.ok(run.sealed.cleanupComplete && run.repeated.verified)
      const lock = JSON.parse(await downloadRunEvidence(run.runId, run.view.source.inputs_lock_path))
      assert.equal(lock.evaluation_source, 'current')
      assert.equal(lock.evaluation_path, path)
      assert.deepEqual(lock.evaluation_cases, contracts)
      assert.ok(run.cases.every(item => item.runtime.contract_changed === false), '执行期当前用例与冻结输入不一致')
      const actual = run.cases.map(runtimeEvidence)
      assert.equal(new Set(actual.map(item => item.sessionId)).size, cases.length, '留出用例须使用各自的新会话')
      save('result.json', { state: 'observed', ...identity, run: run.sealed, actual,
        resourceComplete: run.status.model_calls_complete === true && run.status.token_usage_complete === true,
        resourceUnknownReasons: run.status.model_calls_unknown_reasons, observedTokenUsage: run.status.observed_token_usage })
    } finally { restoreDocument() }
  } finally { await mock.close() }
}

main().catch(error => {
  console.error(publicOutput(String(error.message).split('\n', 1)[0]))
  const source = String(error.stack).split('\n').find(line => line.includes('regression-holdout-probe.mts:'))
  if (source) console.error(publicOutput(source.trim()))
  process.exitCode = 1
})
