import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { publicOutput } from '../package.mts'
import { deriveFixture, verifyBaselineCatalog, verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { startBaselineMock, verifyBaselineMockService } from './baseline-journey-mock.mts'
import { reviewBaseline } from './baseline-journey-review.mts'
import { executeBaselineRun, freezeBaselineRun, publishedAssetTool } from './baseline-journey-run.mts'
import { activateHandoff, openPrivatePlatform } from './configuration.mts'
import { launchJourneyBrowser, lockedBrowser } from './journey-browser.mts'
import { firstRequiredToolsProof, verifyBaselineToolSource, readBaselineHandoff, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { journeyContract } from './journey-contract.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const checks = journeyContract[4].checkpoints
const browserDriver = fileURLToPath(new URL('./baseline-journey-browser.mjs', import.meta.url))
const progress = (message: string) => console.error(`旅程 05 ${message}`)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const describe = (error: unknown) => publicOutput((error instanceof Error ? error.message : String(error)).split('\n', 1)[0])
const exitCodes = { pass: 0, fail: 1, blocked: 2, inconclusive: 3 } as const

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, output: { type: 'string' } } })
  assert.ok(values.handoff && values.output, '05 需要 --handoff 和 --output')
  const parent = readBaselineHandoff(root, values.handoff)
  const { runId, releaseId, archiveSha256, workspaceId, development } = parent
  const identity = { runId, releaseId, archiveSha256, workspaceId }
  const output = resolve(values.output)
  mkdirSync(output, { mode: 0o700 })
  const report: { journey: '05'; state: 'running' | ResultState; handoff: typeof identity;
    checkpoints: CheckpointReceipt[]; failure?: { message: string } } = {
    journey: '05', state: 'running', handoff: identity, checkpoints: [],
  }
  const saved = new Set<string>()
  const save = (name: string, value: unknown) => {
    assert.match(name, /^[a-z0-9-]+\.json$/)
    const file = join(output, name), temporary = `${file}.tmp`
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, file)
    saved.add(name)
  }
  let phase = checks[0].id
  const begin = (id: string) => { phase = id; console.error(`阶段：${id}`) }
  const record = (value: unknown, evidence: string[] = [], state: ResultState = 'pass', reason?: string) => {
    const file = `${phase}.json`
    save(file, value)
    for (const name of evidence) assert.ok(saved.has(name), `缺少本次基线证据 ${name}`)
    report.checkpoints.push({ id: phase, state, evidence: [file, ...evidence], ...(reason ? { reason } : {}) })
    save('result.json', report)
  }
  let mock: Awaited<ReturnType<typeof startBaselineMock>> | undefined

  try {
    begin('coverage-and-freeze')
    const previous = parent.source.instance
    assert.equal(previous.agentId, 'security-operations-expert-mock', '05 仅接续批准的本机 Mock 候选')
    if (development.evaluation.selection !== 'fast') {
      throw Object.assign(new Error('当前 05 需要包含快评目录的 04 交接'), { blocked: true })
    }
    const active = await activateHandoff(parent.source.source.source)
    assert.equal(active.base.href, development.environment.base)
    assert.equal(active.imageId, development.instance.imageId)
    const target = { ...active, workspaceId }
    const { platform, downloadRunEvidence } = await openPrivatePlatform(active.base, active.data, workspaceId)
    const checkEnvironment = async () => {
      const [mcp, access, models] = await Promise.all([
        platform('mcp/configuration'), platform('mcp/control/status'), platform('models/list'),
      ])
      assert.equal(mcp.revision, development.environment.mcpRevision, 'MCP 设置已偏离 04 固定环境')
      assert.equal(digest(access.configuration), development.environment.effectiveControlSha256, '运行权限已偏离 04 固定环境')
      const model = development.environment.model
      assert.ok(models.business_allowed?.some((entry: any) => entry.provider === model.provider && entry.model === model.model),
        '04 固定模型已从业务允许范围移除')
      const reviewer = models.business_default
      assert.ok(reviewer && !models.migration_required && models.business_allowed.some((entry: any) =>
        entry.provider === reviewer.provider && entry.model === reviewer.model),
        '业务默认评审模型不在当前可用模型范围中，请先通过私有平台「设置 → 模型」确认允许的业务默认模型')
      return { mcpRevision: mcp.revision, effectiveControlSha256: digest(access.configuration),
        modelRevision: models.business_model_revision, model, reviewer }
    }
    const { fixtureInput, ...catalog } = await verifyBaselineCatalog({ platform, target, handoff: development })
    assert.equal(catalog.complete, true, '全部冻结用例须有逐项适用性判断')
    if (!catalog.applicableCaseIds.length) {
      save('baseline-coverage.json', catalog)
      throw Object.assign(new Error('当前 Mock 资产详情接线缺少适用的快评用例，逐项缺口已保存'), { blocked: true })
    }
    const environment = await checkEnvironment()
    const imageRole = execFileSync('docker', ['image', 'inspect', '--format',
      '{{index .Config.Labels "io.hep.runtime-role"}}', active.imageId], { encoding: 'utf8', timeout: 10_000 }).trim()
    assert.ok(['managed', 'standalone'].includes(imageRole), '04 的标准镜像缺少可核验的 Runtime 用途')
    let fixture: Awaited<ReturnType<typeof deriveFixture>> | undefined
    if (imageRole === 'standalone') {
      mock = await startBaselineMock()
      fixture = await deriveFixture(fixtureInput.candidatePath, fixtureInput.profilePatch, target.data, mock.specUrl, fixtureInput.bridge)
    }
    const localService = await verifyBaselineMockService()
    const localMock = mock?.identity ?? localService
    const verifyPublication = async () => {
      const config = await platform('mcp/configuration')
      assert.equal(verifyMcpAssetPublication(config, target.data, fixtureInput.bridge, environment.mcpRevision),
        catalog.environment.runtimeProjectionRevision, '04 发布的只读 Mock 投影发生变化')
      assert.deepEqual(await verifyBaselineMockService(), localService, '04 发布的只读 Mock 身份发生变化')
    }
    await verifyPublication()
    const publicCoverage = { ...catalog, ...(fixture ? { mcpProjection: fixture.mcpProjection } : {}) }
    save('baseline-coverage.json', publicCoverage)
    const programCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: active.program, encoding: 'utf8', timeout: 8000 }).trim()
    const frozen = await freezeBaselineRun(platform, {
      source: development.candidate.sourceId, sourceRef: `git:${development.candidate.commit}`, candidateDigest: development.candidate.platformDigest,
      evaluationSha256: development.evaluation.sha256, imageId: active.imageId,
      imageFingerprint: parent.source.source.configuration.imageFingerprint, programCommit, programRoot: active.program, sourceDiagnosis: 'always',
      cases: catalog.applicableCaseIds, model: environment.model, mcpFixture: fixture?.mcpFixture, mockEndpoint: mock?.specUrl,
      requiredMcpTools: [publishedAssetTool],
    }, save)
    assert.equal(frozen.preview.fixtureSha256, fixture?.mcpProjection.fixtureSha256, '实际评测预览的 MCP 投影与本地已核验映射不同')
    verifyBaselineToolSource(imageRole, frozen.preview, publicCoverage, localMock)
    record({ candidate: development.candidate, coverage: publicCoverage, environment, preview: frozen.preview,
      localMock, imageRole }, ['baseline-coverage.json', 'baseline-preview.json'])

    begin('full-baseline')
    const browserRuntime = await lockedBrowser(active.program, active.arch)
    const browserEvidence = join(output, 'browser')
    mkdirSync(browserEvidence, { mode: 0o700 })
    const run = await executeBaselineRun(platform, frozen, save, { onProgress: progress, downloadEvidence: downloadRunEvidence,
      submitInBrowser: async ({ request, preview, previewResult, requestSha256 }) => {
        const account = JSON.parse(readFileSync(join(active.data, '.hep/state/credentials/admin.json'), 'utf8'))
        const receipt = await launchJourneyBrowser(browserDriver, browserEvidence, {
          base: active.base.href, account, request, preview, previewResult, requestSha256,
        }, browserRuntime)
        save('baseline-browser-recovery.json', { ...receipt, browserRuntime })
      },
      ...(imageRole === 'managed' ? { publishedMock: { data: target.data, mcpRevision: environment.mcpRevision,
        runtimeProjectionRevision: catalog.environment.runtimeProjectionRevision } } : {}),
      verifyEnvironment: async () => {
        assert.deepEqual(await checkEnvironment(), environment, '评测预览后运行配置发生变化')
        await verifyPublication()
      } })
    const executed = run.sealed.state === 'completed'
    const runEvidence = ['baseline-status.json', 'baseline-sealed.json', 'baseline-browser-recovery.json']
    if (executed && frozen.preview.requiredMcpTools) {
      save('required-tools-first-request.json', firstRequiredToolsProof(run, frozen.preview.requiredMcpTools))
      runEvidence.push('required-tools-first-request.json')
    }
    record({ ...run.sealed, ...(mock ? { mockObservations: mock.observations() } : {}) }, runEvidence,
      executed ? 'pass' : 'fail', executed ? undefined : '真实 Run 结束但未完成全部适用用例')

    begin('repeated-submit')
    const repeated = run.repeated.verified
    record(run.repeated, ['baseline-submit.json'], repeated ? 'pass' : 'inconclusive',
      repeated ? undefined : '可通过状态接口找回原 Run，缺少重复提交接口的原回执')

    begin('evidence-and-review')
    const review = reviewBaseline({ run, frozen: { ...frozen, reviewer: environment.reviewer },
      onlyPublishedAsset: true }, development.evaluation.referenceCase.id)
    const reviewReason = review.state === 'pass' ? undefined : review.reasons?.join('。') || '基线缺少完整的判定、资源或原始轨迹'
    record(review, [], review.state, reviewReason)

    begin('baseline-handoff')
    if (!executed || !repeated || review.state !== 'pass') {
      const state = !executed || review.state === 'fail' ? 'fail' : 'inconclusive'
      const reason = reviewReason ?? '真实基线存在尚未完成的必验检查'
      record({ runId: run.runId, candidate: development.candidate, reason }, [], state, reason)
      report.state = state
    } else {
      const [final, readiness] = await Promise.all([checkEnvironment(), active.assertReady()])
      assert.deepEqual(final, environment, '评测执行条件发生变化')
      assert.deepEqual(readiness, active.identity, '评测期间同批安装的实际进程或数据库身份变化')
      await verifyPublication()
      record({ ...identity, parentReportSha256: parent.sha256, runId: run.runId, developmentRunId: parent.runId,
        candidate: development.candidate, evaluation: development.evaluation, run: run.sealed,
        resources: review.resources, outcomes: review.cases, coverage: publicCoverage, environment,
        instance: development.instance, knownIssues: review.reasons ?? [], mock: localMock })
      report.state = 'pass'
    }
  } catch (error) {
    const expected = (error as { blocked?: boolean; state?: ResultState }).state
    report.state = expected === 'blocked' || expected === 'inconclusive' ? expected : (error as { blocked?: boolean }).blocked ? 'blocked' : 'fail'
    const message = describe(error)
    report.failure = { message }
    save('failure.json', { phase, message })
    if (!report.checkpoints.some(check => check.id === phase)) {
      const evidence = [...saved].filter(name => name === 'failure.json' || name.startsWith('baseline-'))
      report.checkpoints.push({ id: phase, state: report.state, reason: message, evidence })
    }
  } finally {
    if (mock) {
      save('mock-observations.json', { ...mock.identity, observations: mock.observations() })
      await mock.close()
    }
    save('result.json', report)
  }
  console.log(JSON.stringify({ state: report.state, evidence: output, failure: report.failure }))
  process.exitCode = exitCodes[report.state as ResultState]
}

main().catch(error => { console.error(describe(error)); process.exitCode = 1 })
