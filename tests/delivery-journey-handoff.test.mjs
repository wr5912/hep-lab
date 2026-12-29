import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { harnessDigest } from '../harness-engineering-platform/packages/tooling/hep-deploy/agent/layout.mts'
import { zipCreate } from '../harness-engineering-platform/packages/tooling/hep-deploy/fsutil.mts'
import { standaloneAdapterFiles } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/runtime-role.mts'
import { standaloneRuntimeAdapterPath } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/standalone-runtime-adapter.mts'
import { inspectStandaloneMedia, verifyStandaloneExportSource } from './delivery-journey-artifact.mts'
import { journeyContract, journeyContractVersion } from './journey-deep.mts'
import { deliveryJourneyCheckpoints, readDeliveryHandoff, readVariantDeliveryProofs, verifyVariantDeliveryProofs } from './delivery-journey-handoff.mts'

const checks = phase => journeyContract.find(row => row.id === phase).checkpoints.map(row => row.id)
const sha = char => char.repeat(64)
const runId = number => `run-aaaaaaaa-aaaa-4aaa-8aaa-${String(number).padStart(12, '0')}`
const identity = { runId: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000008', releaseId: 'delivery-test-batch',
  archiveSha256: sha('7'), workspaceId: 'workspace-delivery' }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-delivery-handoff-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (relative, value) => {
    const path = join(root, relative)
    const bytes = Buffer.from(JSON.stringify(value))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
    return createHash('sha256').update(bytes).digest('hex')
  }
  return { root, write }
}

function report(phase, state = 'pass') {
  return { schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: phase, state,
    runId: phase === '08' ? identity.runId : 'bbbbbbbb-bbbb-4bbb-8bbb-000000000009',
    journeys: [{ id: phase, state, checkpoints: checks(phase).map(id => ({ id, state })) }] }
}

test('10 对 08 和 09 走各自正式门禁，拒绝未完成和局部证据', t => {
  const { root, write } = fixture(t)
  write('08.json', report('08', 'blocked'))
  write('09.json', report('09', 'blocked'))
  write('hosted-probe.json', { state: 'pass', report: '08.json', hosted: true })
  assert.throws(() => readDeliveryHandoff(root, '08.json'), /旅程 08 单项通过报告.*full-paired-regression.*final-version/)
  assert.throws(() => readDeliveryHandoff(root, '09.json'), /旅程 09 单项通过报告.*confirmed-parent-and-budget.*budget-and-freeze/)
  assert.throws(() => readDeliveryHandoff(root, 'hosted-probe.json'), /旅程 08 或 09 单项通过报告/)
})

test('10 独立导出的准备制品可以扩大装载集合，仍要核对冻结源码和完整文件摘要', async t => {
  const { root } = fixture(t)
  const programRoot = join(root, 'program')
  const sourceCommit = 'd'.repeat(40)
  const sourceSha256 = sha('a'), exportSha256 = sha('b')
  const files = [{ sourcePath: 'harness.yaml', sha256: sha('c') }, { sourcePath: 'dsh/managed/plugin.js', sha256: sha('e') }]
  const writeModule = (relative, body) => {
    const path = join(programRoot, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
  }
  writeModule('packages/tooling/hep-deploy/agent/snapshot.mts', `export const inspectAgentSnapshot = () => (${JSON.stringify({
    git: { commit: sourceCommit, dirty: false }, candidate: join(root, 'assets'), candidateSha256: exportSha256, files,
  })})`)
  writeModule('packages/host/hep-assets/contracts/candidate-files.ts',
    `export const candidateDigest = (_, excluded) => excluded.includes('variants') ? ${JSON.stringify(sourceSha256)} : ''`)
  const input = { programRoot, assetRoot: root, agentId: 'fixture', experimentId: `business:fixture@${sourceCommit}`, arch: 'amd64', mode: 'offline' }
  const expected = { sourceCommit, candidateSha256: sourceSha256 }
  const preview = { candidateSha256: exportSha256, files: files.map(file => ({ path: `harness/${file.sourcePath}`, sha256: file.sha256 })) }
  assert.deepEqual(await verifyStandaloneExportSource(input, expected, preview), { sourceSha256, exportSha256, fileCount: 2 })
  await assert.rejects(verifyStandaloneExportSource(input, { ...expected, candidateSha256: exportSha256 }, preview), /Git 源码与实际评测不同/)
  await assert.rejects(verifyStandaloneExportSource(input, expected, { ...preview, files: preview.files.slice(0, 1) }), /文件范围/)
})

for (const home of [undefined, 'dsh', 'dsh-home']) test(`10 核对${home ?? '旧版'}离线介质的冻结资产并拒绝摘要重写后的漂移`, async t => {
  const nativeHome = Boolean(home)
  const { root, write } = fixture(t)
  const name = 'fixture-agent-retained-offline'
  const zip = join(root, name + '.zip')
  const agentId = 'fixture-agent'
  const sourceCommit = 'c'.repeat(40)
  const sourceId = `business:${agentId}@${sourceCommit}`
  const candidateSha256 = sha('f')
  const imageArchive = 'images/dsh-runtime.tar'
  const image = { id: `sha256:${sha('a')}`, fingerprint: `sha256:${sha('b')}`, arch: 'amd64', role: 'managed',
    archive: imageArchive, archiveSha256: write(`staging/${imageArchive}`, { original: 'platform' }) }
  for (const entry of ['dsh-dev', 'runtime/dsh-dev.mjs', 'runtime/node/bin/node', 'runtime/bootstrap-docker.sh',
    ...[...standaloneAdapterFiles, 'package.json', 'runtime-environment.mts', 'web/build.outputs.json']
      .map(file => join(standaloneRuntimeAdapterPath, file)),
    'config/seed/environment.llm-api-key', 'host-resources/docker/tool']) {
    write(`staging/${entry}`, {})
  }
  const sourceFile = 'harness/harness.yaml'
  const definition = nativeHome
    ? { schema_version: home === 'dsh-home' ? '3.0' : '2.0', loadable_assets: { home, profile: 'web', preset_id: agentId } }
    : { declaration: '冻结资产' }
  const original = write(`staging/${sourceFile}`, definition)
  const profile = `harness/${home}/profiles/web`, bundle = `${profile}/harness-bundle`
  const patch = nativeHome ? 'cordis.patch.yml' : 'fixture.patch.yml'
  const patchFile = nativeHome ? `${bundle}/${patch}` : `harness/dsh/managed/${patch}`
  const patchSha256 = write(`staging/${patchFile}`, { profile: '测试' })
  const paths = { profilePatch: patchFile, ...(nativeHome ? {
    home: `harness/${home}`, managed: `${bundle}/plugins`, presets: `${bundle}/presets`,
    profileManifest: `${profile}/package.json`, preset: `${bundle}/presets/${agentId}/agent.cordis.yml`,
  } : {}) }
  const nativeFiles = nativeHome ? [`harness/${home}/AGENTS.md`, paths.profileManifest, `${profile}/cordis.patch.yml`,
    `${bundle}/package.json`, paths.preset].map(path => ({ path, sha256: write(`staging/${path}`, {}) })) : []
  if (nativeHome) write('staging/harness/knowledge/offline/index.json', { sources: [] })
  const seed = { agentId, experimentId: sourceId, sourceDigest: candidateSha256, profile: 'web', profilePatch: patch, presetId: agentId }
  write('staging/config/seed/standalone.json', seed)
  const baseEnv = `AGENT_ID=${agentId}\nAGENT_ARCH=amd64\nAGENT_PROFILE=web\nIMAGE_ID=${image.id}\nIMAGE_FINGERPRINT=${image.fingerprint}\n`
  const writeLaunch = (env = baseEnv) => writeFileSync(join(root, 'staging/config/deployment.env'), env)
  writeLaunch()
  write('staging/runtime-dependencies.validation.json', { status: 'passed', role: image.role, scope: 'selected',
    image: image.id, fingerprint: image.fingerprint, agents: [agentId] })
  write('install.sh', { entry: 'test' })
  const archive = (manifestPaths = paths) => {
    const harnessSha256 = harnessDigest(join(root, 'staging/harness'))
    write('staging/manifest.json', { schemaVersion: 3, kind: 'standalone-agent', package: { name, arch: 'amd64', mode: 'offline' },
      source: { agentId, experimentId: sourceId, commit: sourceCommit, candidateSha256, dirty: false, harnessSha256,
        profile: 'web', paths: manifestPaths }, image, runtimeAdapterSha256: `sha256:${sha('9')}` })
    zipCreate(join(root, 'staging'), zip)
    const sha256 = createHash('sha256').update(readFileSync(zip)).digest('hex')
    writeFileSync(zip + '.sha256', `${sha256}  ${name}.zip\n`)
    return { sha256, harnessSha256 }
  }
  const first = archive()
  const expected = { agentId, sourceId, sourceCommit, candidateSha256, arch: 'amd64', image }
  const preview = { image, files: [{ path: sourceFile, sha256: original }, { path: patchFile, sha256: patchSha256 }, ...nativeFiles] }
  if (home !== 'dsh-home') {
    await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /须使用 Harness v3/)
    return
  }
  const actual = await inspectStandaloneMedia(zip, expected, preview)
  assert.equal(actual.archiveSha256, first.sha256)
  assert.equal(actual.harnessSha256, first.harnessSha256)
  assert.equal(actual.nativeHome, nativeHome)
  assert.equal(actual.runtimeAdapterSha256, `sha256:${sha('9')}`)
  assert.equal(actual.image.archiveSha256, image.archiveSha256)
  assert.match(actual.configurationSha256, /^[a-f0-9]{64}$/)
  await assert.rejects(inspectStandaloneMedia(zip, { ...expected, sourceCommit: 'd'.repeat(40) }, preview), /来源、提交或候选摘要/)
  write(`staging/${imageArchive}`, { original: 'modified' })
  archive()
  await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /镜像归档.*实际字节不同/)
  write(`staging/${imageArchive}`, { original: 'platform' })
  archive()
  if (nativeHome) {
    write('staging/runtime/standalone-adapter/legacy.mts', {})
    archive()
    await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /已退役的运行适配器/)
    rmSync(join(root, 'staging/runtime/standalone-adapter'), { recursive: true })
    archive({ ...paths, profilePatch: `${profile}/cordis.patch.yml` })
    await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /原生 HOME、Profile 或 Bundle/)
  }
  write('staging/config/seed/standalone.json', { ...seed, sourceDigest: sha('e') })
  archive()
  await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /配置种子的固定来源/)
  write('staging/config/seed/standalone.json', seed)
  writeLaunch(baseEnv.replace(image.id, `sha256:${sha('e')}`))
  archive()
  await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /部署配置的智能体、架构、Profile 或镜像/)
  writeLaunch(baseEnv + 'AGENT_HARNESS_ROOT=/different/release/harness\n')
  archive()
  await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /部署配置指向包内冻结 Harness 以外/)
  writeLaunch()
  write(`staging/${sourceFile}`, { ...definition, declaration: '内容漂移' })
  archive()
  await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /Harness 文件与正式冻结来源/)
  writeFileSync(zip + '.sha256', `${first.sha256}  ${name}.zip\n`)
  await assert.rejects(inspectStandaloneMedia(zip, expected, preview), /ZIP 字节与随包 SHA-256 不符/)
})

test('10 的 09 路线校验原始报告和 08 父版，不能只填 09 通过状态', t => {
  const { root, write } = fixture(t)
  const next = report('09')
  const evidence = `09.logs/${next.runId}`
  const submitted = { ...next, evidence, variantHandoff: { report: '08.json' } }
  write('09.json', submitted)
  write(`${evidence}/report.json`, { ...submitted, variantHandoff: { report: 'unrelated-08.json' } })
  assert.throws(() => readDeliveryHandoff(root, '09.json'), /同次原始报告不一致/)
  write(`${evidence}/report.json`, submitted)
  write('08.json', report('08', 'blocked'))
  assert.throws(() => readDeliveryHandoff(root, '09.json'), /旅程 08 单项通过报告/)
})

function proofFixture() {
  const makeVersion = (agent, revision, change) => ({ sourceId: `business:${agent}@${revision.repeat(40)}`,
    sourceRef: `git:${revision.repeat(40)}`, candidateSha256: sha(change), programCommit: 'e'.repeat(40), executionSha256: sha('8') })
  const version = makeVersion('fixture-base', 'a', '1')
  const candidate = makeVersion('fixture-variant', 'b', '2')
  const evaluationSha256 = sha('8')
  const environment = { mcpRevision: sha('a'), evaluator: 'fixture' }
  const developmentCaseIds = ['U-READ-001']
  const holdoutCaseIds = ['U-READ-002']
  const addedCaseIds = ['U-READ-003']
  const baseCases = [...developmentCaseIds, ...holdoutCaseIds]
  const allCases = [...baseCases, ...addedCaseIds]
  const image = `sha256:${sha('6')}`
  const imageFingerprint = `sha256:${sha('9')}`
  const trace = { sourceSha256: sha('2'), observedEvents: 5 }
  const resources = { calls: 1, tokens: { input: 10, output: 15, total: 25 } }
  const source = { ...identity, sha256: sha('e'), parent: { version, runId: runId(2), baselineRunId: runId(1),
    repeatRunIds: [runId(3), runId(4)], holdoutRunIds: [runId(5)], caseIds: baseCases, holdoutCaseIds,
    environment, image, imageFingerprint, trace, resources } }
  const use = (fixed, number, cases, key) => ({ runId: runId(number), state: 'completed', sealed: true, cleanupComplete: true,
    source: fixed.sourceId, sourceRef: fixed.sourceRef, candidateSha256: fixed.candidateSha256, programCommit: fixed.programCommit,
    executionSha256: fixed.executionSha256, image, imageFingerprint, caseIds: cases, evaluationDocumentSha256: evaluationSha256,
    evaluationCasesSha256: sha(key), inputsSha256: sha('b'), trace, resources, review: 'completed', verdict: 'passed',
    modelCallsComplete: true, tokenUsageComplete: true })
  const budget = { max_model_calls: 1, max_tokens: 25 }
  const proofs = {
    'confirmed-parent-and-budget': { parentReportSha256: source.sha256, parentRunId: source.parent.runId, parentVersion: version,
      computeRoute: 'code-only', budget },
    'variant-generation': { parentRunId: source.parent.runId, parentTraceSha256: trace.sourceSha256, version: candidate,
      conversionSha256: sha('a'), tuningCaseIds: developmentCaseIds, localValidation: true },
    'full-paired-equivalence': { caseIds: allCases, addedCaseIds, environment, causalComparable: true,
      left: use(version, 6, allCases, '9'), right: use(candidate, 7, allCases, '9') },
    'independent-robustness': {
      holdout: { caseIds: holdoutCaseIds, runs: [use(candidate, 8, holdoutCaseIds, '1')] },
      exceptions: { caseIds: addedCaseIds, runs: [use(candidate, 9, addedCaseIds, '2')] },
      stability: { caseIds: developmentCaseIds, runs: [use(candidate, 10, developmentCaseIds, '3'), use(candidate, 11, developmentCaseIds, '3')] },
    },
    'budget-and-freeze': { ...identity, parentReportSha256: source.sha256, version: candidate,
      parentRunId: runId(6), runId: runId(7), caseIds: allCases, evaluationSha256, evaluationCasesSha256: sha('9'), trace, resources, budget,
      reviewedBy: '独立复核', equivalence: 'passed', noCriticalRegression: true },
  }
  return { proofs, source }
}

test('10 的变体选择绑定父版、完整等效评测、独立场景与冻结预算', () => {
  const { source, proofs } = proofFixture()
  const selection = verifyVariantDeliveryProofs(source, proofs)
  assert.equal(selection.version.sourceId, proofs['variant-generation'].version.sourceId)
  assert.equal(selection.runId, runId(7))
  assert.deepEqual(selection.repeatRunIds, [runId(10), runId(11)])
  assert.deepEqual(selection.holdoutRunIds, [runId(8)])
  const alter = (mutation, error) => {
    const changed = structuredClone(proofs)
    mutation(changed)
    assert.throws(() => verifyVariantDeliveryProofs(source, changed), error)
  }
  alter(p => { p['confirmed-parent-and-budget'].parentReportSha256 = sha('0') }, /08 交接不一致/)
  alter(p => { p['variant-generation'].parentTraceSha256 = sha('0') }, /父版轨迹/)
  alter(p => { p['full-paired-equivalence'].right.tokenUsageComplete = false }, /资源计量/)
  alter(p => { p['independent-robustness'].stability.runs.pop() }, /稳定性通过 Run/)
  alter(p => { p['variant-generation'].tuningCaseIds.push('U-READ-002') }, /与调优隔离/)
  alter(p => { p['budget-and-freeze'].version = { ...p['budget-and-freeze'].version, executionSha256: sha('0') } }, /变体生成/)
  alter(p => { p['budget-and-freeze'].workspaceId = 'another-workspace' }, /冻结变体/)
  alter(p => { p['confirmed-parent-and-budget'].budget.max_tokens = 20; p['budget-and-freeze'].budget.max_tokens = 20 }, /真实资源预算/)
})

test('10 逐项核对 09 同次正式回执和 SHA-256 证据集合', t => {
  const { root, write } = fixture(t)
  const { source, proofs } = proofFixture()
  const checkpoints = checks('09').map(id => ({ id, state: 'pass', evidence: [`${id}.json`] }))
  const phase = { checkpoints: checkpoints.map(check => ({ ...check, evidence: [`variant/${check.evidence[0]}`] })) }
  const hashes = Object.fromEntries(phase.checkpoints.map(check => [check.evidence[0], write(check.evidence[0], proofs[check.id])]))
  write('variant/result.json', { journey: '09', state: 'pass', mode: 'journey', handoff: source, checkpoints })
  assert.deepEqual(readVariantDeliveryProofs(root, phase, hashes, source), proofs)
  assert.throws(() => readVariantDeliveryProofs(root, phase, { ...hashes, 'variant/extra.json': sha('1') }, source), /摘要集合/)
  write('variant/budget-and-freeze.json', { ...proofs['budget-and-freeze'], equivalence: 'failed' })
  assert.throws(() => readVariantDeliveryProofs(root, phase, hashes, source), /SHA-256 摘要不一致/)
  write('variant/result.json', { journey: '09', state: 'pass', mode: 'probe', handoff: source, checkpoints })
  assert.throws(() => readVariantDeliveryProofs(root, phase, hashes, source), /缺少同次正式生成/)
})

test('10 接收固定目录的低算力变体，独立评审用量单列', () => {
  const { source, proofs } = proofFixture()
  const generation = proofs['variant-generation'], frozen = proofs['budget-and-freeze'], scope = proofs['confirmed-parent-and-budget']
  const paired = proofs['full-paired-equivalence'], robustness = proofs['independent-robustness']
  const sourceId = `business:fixture-base/variants/VAR-test@${'b'.repeat(40)}`
  const sourcePath = 'agents/fixture-base/variants/VAR-test'
  generation.version.sourceId = sourceId
  generation.generation = { sourceId, sourcePath, sha256: generation.conversionSha256 }
  generation.loaded = { sourceId, sourcePath, containerId: sha('e') }
  const targetResources = { calls: 0, tokens: { input: 0, output: 0, total: 0 } }
  const budget = { max_model_calls: 0, max_tokens: 0 }
  scope.budget = frozen.budget = budget
  frozen.targetResources = targetResources
  for (const run of [paired.right, ...Object.values(robustness).flatMap(group => group.runs)]) {
    run.source = sourceId
    run.targetResources = targetResources
    run.modelCallsByRole = { target: 0, judge: 1, analysis: 0 }
  }
  assert.equal(verifyVariantDeliveryProofs(source, proofs).version.sourceId, sourceId)
  robustness.holdout.runs[0].modelCallsByRole.target = 1
  assert.throws(() => verifyVariantDeliveryProofs(source, proofs), /真实资源预算/)
})

function deliveryFixture(t) {
  const { root, write } = fixture(t)
  const { source, proofs } = proofFixture()
  const expected = { ...identity, sha256: sha('f'), selection: verifyVariantDeliveryProofs(source, proofs) }
  const { selection } = expected
  const { version } = selection
  const previousCommit = 'c'.repeat(40)
  const previousVersion = { ...version, sourceId: `${version.sourceId.split('@')[0]}@${previousCommit}`, sourceRef: `git:${previousCommit}` }
  const deliveryId = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000010'
  const deliveryVersion = 'delivery-test-batch-v2'
  const binding = { state: 'pass', deliveryId, sourceReportSha256: expected.sha256,
    releaseId: expected.releaseId, archiveSha256: expected.archiveSha256, workspaceId: expected.workspaceId, selection }
  const targets = {
    hosted: { image: selection.image, imageFingerprint: selection.imageFingerprint,
      dependenciesSha256: sha('1'), configurationSha256: sha('2') },
    standalone: { image: selection.image, imageFingerprint: selection.imageFingerprint,
      dependenciesSha256: sha('5'), configurationSha256: sha('6') },
  }
  const standalonePackage = { kind: 'standalone-agent', mode: 'offline', arch: 'amd64', archiveSha256: sha('1'),
    installerSha256: sha('2'), manifestSha256: sha('3'), harnessSha256: sha('4'), imageArchiveSha256: sha('5') }
  const previousPackage = { ...standalonePackage, archiveSha256: sha('9'), harnessSha256: sha('8') }
  const observed = (id, target, loaded = version) => {
    const runtime = { id: String(id).padStart(64, '0'), state: 'running', target, version: loaded }
    const business = { state: 'completed', runtimeId: runtime.id, sessionId: `session-probe-${id}`,
      requestId: `request-${id}`, expectationSha256: sha('e'), resultSha256: sha('d') }
    return { runtime, business }
  }
  const hosted = observed(1, targets.hosted)
  const standalone = observed(2, targets.standalone)
  const installed = artifact => ({ installation: { state: 'installed', offline: true, package: artifact }, harnessSha256: artifact.harnessSha256 })
  const capabilities = ({ runtime, business }) => ({ runtimeId: runtime.id, businessRequestId: business.requestId,
    businessResultSha256: business.resultSha256, model: { state: 'completed', provider: 'verified-provider', name: 'verified-model',
      calls: 1, sessionId: business.sessionId, requestId: business.requestId, receiptSha256: sha('5') },
    mcp: { state: 'completed', server: 'readonly-service', tool: 'get-record', callId: business.requestId,
      readOnly: true, sessionId: business.sessionId, requestId: business.requestId, resultSha256: sha('6') } })
  const recovery = (initial, id) => {
    const target = initial.runtime.target
    return { originalRuntimeId: initial.runtime.id,
      previous: { version: previousVersion, target, qualification: { state: 'pass', receiptSha256: sha('f') } },
      restored: observed(id, target, previousVersion), redeployed: observed(id + 1, target) }
  }
  const hostedRecovery = recovery(hosted, 3)
  hostedRecovery.redeployed.instanceId = 'hosted-instance-after-redeploy'
  hostedRecovery.redeployed.runtime.loadedDigest = `sha256:${sha('3')}`
  const standaloneRecovery = recovery(standalone, 5)
  standaloneRecovery.previous.package = previousPackage
  Object.assign(standaloneRecovery.restored, installed(previousPackage))
  Object.assign(standaloneRecovery.redeployed, installed(standalonePackage))
  const receipts = {
    'release-identity': { ...binding, deliveryVersion, evaluationRun: { id: selection.runId, sealed: true, traceSha256: selection.trace.sourceSha256 },
      targets, standalonePackage },
    'hosted-delivery': { ...binding, instanceId: 'hosted-instance-test', ...hosted },
    'standalone-offline': { ...binding, ...installed(standalonePackage), ...standalone },
    'model-and-mcp': { ...binding, hosted: capabilities(hosted), standalone: capabilities(standalone) },
    'rollback-and-handoff': { ...binding, hosted: hostedRecovery, standalone: standaloneRecovery,
      handoff: { recipient: 'operations', deliveryVersion, hostedInstanceId: hostedRecovery.redeployed.instanceId, hostedRuntimeId: hostedRecovery.redeployed.runtime.id,
        standaloneRuntimeId: standaloneRecovery.redeployed.runtime.id } },
  }
  const checkpoints = checks('10').map(id => ({ id, state: 'pass', evidence: [`${id}.json`] }))
  const submit = (documents = receipts, changes = {}) => {
    const evidenceSha256 = Object.fromEntries(checkpoints.map(entry => {
      const file = `delivery/${entry.evidence[0]}`
      return [file, write(file, documents[entry.id])]
    }))
    write('delivery/result.json', { journey: '10', state: 'pass', handoff: identity, mode: 'journey', deliveryId,
      checkpoints, evidenceSha256, ...changes })
  }
  return { root, write, expected, receipts, submit }
}

test('10 核对同次交付的两个运行方式，拒绝局部探针、空回执和篡改', t => {
  const { root, write, expected, receipts, submit } = deliveryFixture(t)
  submit(receipts, { mode: 'probe' })
  assert.throws(() => deliveryJourneyCheckpoints(root, expected, 'pass'), /缺少同次正式托管和独立交付/)
  submit({ ...receipts, 'hosted-delivery': {} })
  assert.throws(() => deliveryJourneyCheckpoints(root, expected, 'pass'), /交付回执与本次已评测交接不一致/)
  submit()
  const accepted = deliveryJourneyCheckpoints(root, expected, 'pass')
  assert.equal(accepted.checkpoints.length, checks('10').length)
  assert.equal(accepted.delivery.hosted.instanceId, 'hosted-instance-after-redeploy')
  assert.equal(accepted.delivery.hosted.loadedDigest, receipts['rollback-and-handoff'].hosted.redeployed.runtime.loadedDigest)
  write('delivery/hosted-delivery.json', { ...receipts['hosted-delivery'], instanceId: 'unrelated' })
  assert.throws(() => deliveryJourneyCheckpoints(root, expected, 'pass'), /SHA-256 摘要不一致/)
  submit({ ...receipts, 'release-identity': { ...receipts['release-identity'], sourceReportSha256: sha('0') } })
  assert.throws(() => deliveryJourneyCheckpoints(root, expected, 'pass'), /交付回执与本次已评测交接不一致/)
  write('delivery/result.json', { journey: '10', state: 'blocked', handoff: identity, checkpoints: [], failure: { message: '待正式交接' } })
  assert.deepEqual(deliveryJourneyCheckpoints(root, expected, 'blocked'), { checkpoints: [], reason: '待正式交接' })
})

test('10 强制两种部署实际装载、各自模型和工具成功、回退与再次部署', t => {
  const { root, expected, receipts, submit } = deliveryFixture(t)
  function rejects(mutation, error) {
    const changed = structuredClone(receipts)
    mutation(changed)
    submit(changed)
    assert.throws(() => deliveryJourneyCheckpoints(root, expected, 'pass'), error)
  }
  rejects(r => { r['release-identity'].evaluationRun.sealed = false }, /未冻结实际评测/)
  rejects(r => { r['release-identity'].targets.standalone.image = `sha256:${sha('0')}` }, /未冻结实际评测/)
  rejects(r => { r['hosted-delivery'].runtime.id = r['standalone-offline'].runtime.id }, /托管实际装载/)
  rejects(r => { r['standalone-offline'].installation.offline = false }, /离线安装/)
  rejects(r => { r['standalone-offline'].harnessSha256 = sha('0') }, /离线安装/)
  rejects(r => { r['model-and-mcp'].hosted.model.calls = 0 }, /hosted 的真实模型/)
  rejects(r => { r['model-and-mcp'].standalone.mcp.state = 'failed' }, /standalone 的真实模型/)
  rejects(r => { r['model-and-mcp'].standalone.mcp.sessionId = r['model-and-mcp'].hosted.mcp.sessionId }, /standalone 的真实模型/)
  rejects(r => { r['model-and-mcp'].hosted.model.requestId = 'other-request' }, /hosted 的真实模型/)
  rejects(r => { r['rollback-and-handoff'].hosted.previous.version = expected.selection.version }, /hosted 已核对版本的实际回退/)
  rejects(r => { r['rollback-and-handoff'].standalone.restored.installation.package = r['release-identity'].standalonePackage }, /独立回退/)
  rejects(r => { r['rollback-and-handoff'].handoff.hostedRuntimeId = r['hosted-delivery'].runtime.id }, /运维交接/)
})

test('10 低算力交付要求零模型实证并回退到 08 固定父版', t => {
  const { root, expected, receipts, submit } = deliveryFixture(t)
  const selection = expected.selection, rollback = receipts['rollback-and-handoff']
  selection.version.sourceId = `business:fixture-variant/variants/VAR-code@${selection.version.sourceRef.slice(4)}`
  selection.computeRoute = 'code-only'
  selection.rollbackVersion = rollback.hosted.previous.version
  rollback.mode = 'parent-version'
  for (const destination of ['hosted', 'standalone']) {
    const stage = rollback[destination]
    const capability = receipts['model-and-mcp'][destination].model
    Object.assign(capability, { state: 'not-invoked', calls: 0, tokens: 0 })
    stage.restored.previousRuntimeId = stage.originalRuntimeId
    stage.redeployed.previousRuntimeId = stage.restored.runtime.id
    const observation = (round, model) => ({ model: { ...model, sessionId: round.business.sessionId, requestId: round.business.requestId } })
    stage.restored.capabilities = observation(stage.restored, { ...capability, state: 'completed', calls: 1 })
    stage.redeployed.capabilities = observation(stage.redeployed, capability)
  }
  submit()
  assert.equal(deliveryJourneyCheckpoints(root, expected, 'pass').checkpoints.length, checks('10').length)
  receipts['model-and-mcp'].standalone.model.tokens = 1
  submit()
  assert.throws(() => deliveryJourneyCheckpoints(root, expected, 'pass'), /standalone 的真实模型/)
  receipts['model-and-mcp'].standalone.model.tokens = 0
  rollback.hosted.previous.version = { ...selection.rollbackVersion, candidateSha256: sha('1') }
  submit()
  assert.throws(() => deliveryJourneyCheckpoints(root, expected, 'pass'), /hosted 已核对版本的实际回退/)
})

test('10 验证从后继试用回退到本次已核对交付版本的两条实际运行链', t => {
  const { root, expected, receipts, submit } = deliveryFixture(t)
  const rollback = receipts['rollback-and-handoff']
  rollback.mode = 'trial-upgrade'
  for (const [destination, extra] of [['hosted', '11'], ['standalone', '12']]) {
    const item = rollback[destination]
    const { previous, restored, redeployed, originalRuntimeId } = item
    const trialVersion = { ...previous.version, candidateSha256: sha('0') }
    item.trial = { ...structuredClone(restored), version: trialVersion, target: previous.target,
      previousRuntimeId: originalRuntimeId, package: previous.package }
    item.trial.runtime.version = trialVersion
    restored.runtime.version = expected.selection.version
    restored.previousRuntimeId = item.trial.runtime.id
    restored.runtime.id = extra.padStart(64, '0')
    restored.business.runtimeId = restored.runtime.id
    restored.business.sessionId = `session-probe-${extra}`
    restored.business.requestId = `request-${extra}`
    redeployed.previousRuntimeId = restored.runtime.id
    if (destination === 'standalone') {
      restored.installation.package = receipts['release-identity'].standalonePackage
      restored.harnessSha256 = restored.installation.package.harnessSha256
    }
    delete item.previous
  }
  submit(receipts)
  assert.equal(deliveryJourneyCheckpoints(root, expected, 'pass').checkpoints.length, checks('10').length)
  rollback.hosted.restored.previousRuntimeId = rollback.hosted.originalRuntimeId
  submit(receipts)
  assert.throws(() => deliveryJourneyCheckpoints(root, expected, 'pass'), /后继试用回退的实际运行代次/)
})
