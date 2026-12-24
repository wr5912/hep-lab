import assert from 'node:assert/strict'
import { installedRepositoryLayout } from './journey-layout.mts'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { buildStandaloneMedia, inspectStandaloneMedia, verifyStandaloneExportSource, verifyStandaloneProgram } from './delivery-journey-artifact.mts'
import type { readDeliveryHandoff } from './delivery-journey-handoff.mts'
import { codeOnlyVariantModel } from './instance-journey-native.mts'
import { runHostedDelivery, switchHostedDeliveryVersions } from './delivery-journey-hosted.mts'
import { runStandaloneRollback, verifyInitialStandaloneObservation, writeStandaloneAcceptanceSeed } from './delivery-journey-standalone.mts'
import { deepSeekFlash1017 } from './configuration-settings.mts'
import { testScratch } from '../tools/storage.mts'
import { isBusinessAncestor } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-git-history.ts'

type Handoff = ReturnType<typeof readDeliveryHandoff>
type Version = Handoff['selection']['version']
type Medium = Awaited<ReturnType<typeof inspectStandaloneMedia>>
type Call = (method: string, payload?: unknown) => Promise<any>
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const result = { assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false }
const tool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const instanceId = /^zz-test-10-[a-z0-9-]+$/
const containerId = /^[a-f0-9]{64}$/

function receipt(path: string) {
  const file = lstatSync(path)
  assert.ok(file.isFile() && file.size <= 4_194_304 && realpathSync(path) === path, '交付回执须为同一次验收的普通文件')
  const bytes = readFileSync(path)
  return { path, value: JSON.parse(bytes.toString('utf8')), sha256: sha(bytes) }
}

function mediaTarget(medium: Medium) {
  return { image: medium.image.id, imageFingerprint: medium.image.fingerprint,
    dependenciesSha256: medium.dependenciesSha256, configurationSha256: medium.configurationSha256 }
}

function packageIdentity(medium: Medium) {
  const { kind, mode, arch, archiveSha256, installerSha256, manifestSha256, harnessSha256 } = medium
  return { kind, mode, arch, archiveSha256, installerSha256, manifestSha256, harnessSha256, imageArchiveSha256: medium.image.archiveSha256 }
}

function observeBusiness(value: any, id: string, destination: 'hosted' | 'standalone', codeOnly = false) {
  const { sessionId, requestId } = value
  const routes = destination === 'hosted' ? value.modelRoutes : codeOnly ? [] : [value.model]
  const calls = destination === 'hosted' ? routes?.length : value.modelRequestHeaderCount
  const mock = destination === 'hosted' ? Object.fromEntries(Object.keys(result).map(key => [key, value.tool?.[key]])) : value.result
  assert.ok(containerId.test(id) && /^session-[a-z0-9-]+$/i.test(sessionId) && typeof requestId === 'string'
    && Number.isSafeInteger(calls) && (codeOnly ? calls === 0 && /^[a-f0-9]{64}$/.test(value.modelReceiptSha256 ?? '')
      && /^[a-f0-9]{64}$/.test(value.workflowReceiptSha256 ?? '')
      && (destination !== 'hosted' || value.modelCalls === 0)
      : calls > 0 && routes.every((route: unknown) => isDeepStrictEqual(route, deepSeekFlash1017)))
    && value.replyVerified === true && isDeepStrictEqual(mock, result) && value.tool?.name === tool
    && typeof value.tool.callId === 'string' && isDeepStrictEqual(value.tool.arguments, { assetId: 9106 }), '实际原生模型或 Mock 查询回执不一致')
  if (destination === 'hosted') assert.ok(value.turnEnd === 'completed' && value.modelError === false && value.calls?.length === 1
    && value.calls[0].callId === value.tool.callId && value.harnessContainerId === id)
  else assert.equal(value.completed, true)
  const digest = sha(JSON.stringify(result))
  const business = { state: 'completed', runtimeId: id, sessionId, requestId, expectationSha256: digest, resultSha256: digest }
  const capabilities = { runtimeId: id, businessRequestId: requestId, businessResultSha256: digest,
    model: codeOnly ? { state: 'not-invoked', calls: 0, tokens: 0, sessionId, requestId, receiptSha256: value.modelReceiptSha256 }
      : { state: 'completed', provider: deepSeekFlash1017.provider, name: deepSeekFlash1017.model, calls, sessionId, requestId,
        receiptSha256: sha(JSON.stringify(routes)) },
    mcp: { state: 'completed', server: 'ai-soc-master', tool, callId: value.tool.callId, readOnly: true, sessionId, requestId, resultSha256: digest } }
  return { business, capabilities }
}

async function readHosted(directory: string, version: Version, source: Handoff, platform: Call, dependencySha256: string) {
  const observed = receipt(join(directory, 'hosted-business.json'))
  const action = receipt(join(directory, 'hosted-operation.json'))
  const raw = observed.value
  const { name, operation, operation_id, model } = action.value
  assert.ok(instanceId.test(name) && ['create', 'restart'].includes(operation) && raw.business?.instance === name
    && raw.source === version.sourceId && raw.workspaceId === source.workspaceId && raw.image === source.selection.image
    && raw.sourceDigest === `sha256:${version.candidateSha256}` && /^sha256:[a-f0-9]{64}$/.test(raw.loadedDigest)
    && raw.business.sourceId === raw.source && raw.business.harnessDigest === raw.loadedDigest && raw.business.imageId === raw.image)
  const persisted = await platform('instances/operation', { name, operation, operation_id })
  assert.ok(persisted.operation_id === operation_id && persisted.state === 'responded' && persisted.result?.ok === true
    && persisted.result?.requested_source_id === version.sourceId, '托管交付缺少平台原生命周期执行回执')
  const { gatewayUrl, mcpRevision, runtimeProjectionRevision } = raw.business
  const codeOnly = source.selection.computeRoute === 'code-only' && source.selection.version.sourceId === version.sourceId
  if (codeOnly) codeOnlyVariantModel({ model_bindings: { main: model } })
  else assert.deepEqual(model, deepSeekFlash1017, '托管操作回执的模型与正式交付配置不同')
  const target = { image: raw.image, imageFingerprint: source.selection.imageFingerprint, dependenciesSha256: dependencySha256,
    configurationSha256: sha(JSON.stringify({ gatewayUrl, mcpRevision, runtimeProjectionRevision, model })) }
  const runtime = { id: raw.containerId, state: 'running', target, version, loadedDigest: raw.loadedDigest }
  return { instanceId: name, runtime, ...observeBusiness(raw.business, runtime.id, 'hosted', codeOnly), gatewayUrl,
    original: { hosted: observed.sha256, operation: action.sha256 } }
}

function readStandalone(raw: any, version: Version, medium: Medium, codeOnly = false) {
  const { installation, runtime: loaded } = raw
  assert.ok(installation?.mode === 'offline' && installation.archiveSha256 === medium.archiveSha256
    && loaded.sourceId === version.sourceId && loaded.image === medium.image.id && loaded.fingerprint === medium.image.fingerprint
    && loaded.harnessSha256 === medium.harnessSha256, '独立容器的实际装载与本次离线介质不一致')
  const runtime = { id: loaded.id, state: 'running', target: mediaTarget(medium), version }
  return { runtime, ...observeBusiness(raw.business, runtime.id, 'standalone', codeOnly), harnessSha256: medium.harnessSha256,
    installation: { state: 'installed', offline: true, package: packageIdentity(medium) } }
}

type DeliveryInput = { handoff: Handoff, medium: Medium, program: string, data: string,
  exportSha256: string, platform: Call, save: (file: string, value: unknown) => void }
type ResumeInput = DeliveryInput & { evidence: string }
type ParentRecoveryScope = { hostedInitial: string; hostedRecovery: string; standaloneRecovery: string }

function rollbackParent({ handoff }: DeliveryInput) {
  const { rollbackVersion: parent, version } = handoff.selection
  assert.ok(handoff.journey === '09' && handoff.selection.computeRoute === 'code-only' && parent,
    '低算力回退需要 09 通过报告和 08 固定父版')
  assert.deepEqual(parent, handoff.source.parent.version, '预定回退目标与正式 08 父版不一致')
  assert.equal(parent.programCommit, version.programCommit, '托管与独立回退须使用同批固定程序')
  return parent
}

async function verifiedParentMedium(input: DeliveryInput, parent: Version, archive?: string, out?: string) {
  const { program, data, medium, platform } = input
  const sourceCommit = parent.sourceRef.slice(4)
  const detail = await platform('agents/business/detail', { source: parent.sourceId })
  assert.ok(detail.id && detail.dirty === false && detail.commit === sourceCommit && detail.source_id === parent.sourceId
    && detail.digest === `sha256:${parent.candidateSha256}`, '回退父版的固定 Harness 与 08 不一致')
  const arch = medium.arch
  const preview = JSON.parse(execFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), [
    'agent-preview', '--program-root', program, '--data-root', data, '--agent-id', detail.id,
    '--source', parent.sourceId, '--arch', arch, '--mode', 'offline',
  ], { cwd: program, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(preview.experimentId, parent.sourceId)
  const source = { programRoot: program, assetRoot: data, agentId: detail.id, experimentId: parent.sourceId, arch, mode: 'offline' as const }
  const frozen = await verifyStandaloneExportSource(source, { sourceCommit, candidateSha256: parent.candidateSha256 }, preview)
  if (!archive) {
    assert.ok(out && preview.resourceReady === true && preview.issues?.length === 0, '08 固定父版的独立离线资源未就绪')
    mkdirSync(out, { mode: 0o700 })
    const scratch = testScratch()
    try {
      const seed = await writeStandaloneAcceptanceSeed({ program, data, sourceId: parent.sourceId, arch }, join(scratch, 'seed.json'))
      const generated = await buildStandaloneMedia({ ...source, out, seedFile: seed.path, expectedCandidateSha256: frozen.exportSha256, image: preview.image })
      input.save('rollback-parent-export.json', { ...generated, seedSha256: seed.sha256 })
      archive = generated.archive
    } finally { rmSync(scratch, { recursive: true, force: true }) }
  }
  const previous = await inspectStandaloneMedia(archive, { agentId: detail.id, sourceId: parent.sourceId, sourceCommit,
    candidateSha256: frozen.exportSha256, arch, image: medium.image }, preview)
  await verifyStandaloneProgram(program, previous)
  return { source: { program, data, sourceId: parent.sourceId, arch }, medium: previous, exportSha256: frozen.exportSha256 }
}

function recoveryEvidenceDirectory(directory: string) {
  mkdirSync(directory, { mode: 0o700 })
  return (file: string, value: unknown) => writeFileSync(join(directory, file),
    JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
}

export async function runParentDeliveryRecovery(input: DeliveryInput, output: string, progress: (message: string) => void, parentArchive?: string) {
  const { handoff, medium, program, data, exportSha256 } = input
  const parent = rollbackParent(input)
  progress('核对同批固定父版的独立介质')
  const previous = await verifiedParentMedium(input, parent, parentArchive, join(output, 'rollback-parent-media'))
  const scope = { hostedInitial: join(output, 'hosted-initial'), hostedRecovery: join(output, 'hosted-recovery'),
    standaloneRecovery: join(output, 'standalone-recovery') }
  const saveHosted = recoveryEvidenceDirectory(scope.hostedInitial)
  const saveRecovery = recoveryEvidenceDirectory(scope.hostedRecovery)
  const saveStages = { rollback: recoveryEvidenceDirectory(join(scope.hostedRecovery, 'rollback')),
    redeploy: recoveryEvidenceDirectory(join(scope.hostedRecovery, 'redeploy')) }
  const saveStandalone = recoveryEvidenceDirectory(scope.standaloneRecovery)
  input.save('delivery-recovery-input.json', { ...scope, parentArchive: previous.medium.archive })
  const hosted = await runHostedDelivery(handoff, saveHosted, progress)
  const sequence = await switchHostedDeliveryVersions(handoff, hosted, parent.sourceRef.slice(4),
    (stage, file, value) => {
      assert.ok(stage === 'rollback' || stage === 'redeploy', '低算力托管回退阶段无效')
      saveStages[stage](file, value)
    }, progress)
  saveRecovery('hosted-recovery-observed.json', sequence)
  const qualification = receipt(join(scope.hostedRecovery, 'rollback', 'hosted-business.json'))
  await runStandaloneRollback({
    source: { program, data, sourceId: handoff.selection.version.sourceId, arch: medium.arch, computeRoute: 'code-only' },
    medium, exportSha256,
  }, { ...previous, qualification: { path: qualification.path, sha256: qualification.sha256,
    workspaceId: handoff.workspaceId, sourceSha256: parent.candidateSha256 } }, saveStandalone, progress, { keepFinalRunning: true })
  await resumeParentDelivery(input, scope, previous.medium)
}

async function resumeParentDelivery(input: DeliveryInput, scope: ParentRecoveryScope, previous: Medium) {
  const { handoff, medium, platform } = input
  const parent = rollbackParent(input)
  const { version, image } = handoff.selection
  const rootFs = execFileSync('docker', ['image', 'inspect', '--format', '{{json .RootFS.Layers}}', image], { encoding: 'utf8', timeout: 15_000 })
  assert.ok(JSON.parse(rootFs)?.length > 0, '托管运行镜像缺少本地层回执')
  const hosted = await readHosted(scope.hostedInitial, version, handoff, platform, sha(rootFs))
  const restoredHosted = await readHosted(join(scope.hostedRecovery, 'rollback'), parent, handoff, platform, sha(rootFs))
  const redeployedHosted = await readHosted(join(scope.hostedRecovery, 'redeploy'), version, handoff, platform, sha(rootFs))
  const sequence = receipt(join(scope.hostedRecovery, 'hosted-recovery-observed.json'))
  const hostedChain = [restoredHosted, redeployedHosted]
  assert.ok(sequence.value.results?.length === 2 && hostedChain.every((entry, i) => entry.instanceId === hosted.instanceId
    && entry.gatewayUrl === hosted.gatewayUrl && entry.runtime.id === sequence.value.results[i].containerId
    && sequence.value.results[i].previousRuntimeId === (i === 0 ? hosted : hostedChain[i - 1]).runtime.id),
  '托管回退和再次部署未绑定同一入口和原生代次')
  const finalHosted = (await platform('instances/detail', { name: hosted.instanceId })).instance
  assert.ok(finalHosted.state === 'running' && finalHosted.source_id === version.sourceId
    && finalHosted.asset_status?.loaded?.container_id === redeployedHosted.runtime.id, '托管实例最终未装载冻结变体')
  const observation = receipt(join(scope.standaloneRecovery, 'standalone-rollback-observed.json'))
  const raw = observation.value
  assert.ok(raw.deployment === 'same-address-reinstall' && raw.previous?.sourceId === parent.sourceId
    && raw.previous.qualification?.state === 'pass'
    && raw.previous.qualification.workspaceId === handoff.workspaceId
    && raw.previous.qualification.sourceSha256 === parent.candidateSha256
    && new Set([raw.initial, raw.restored, raw.redeployed].map(item => item.runtime.entry)).size === 1,
  '独立回退没有绑定同一入口、已复核父版和实际离线装配')
  const standalone = readStandalone(raw.initial, version, medium, true)
  const restoredStandalone = readStandalone(raw.restored, parent, previous)
  const redeployedStandalone = readStandalone(raw.redeployed, version, medium, true)
  assert.equal(execFileSync('docker', ['container', 'inspect', '--format', '{{.State.Running}} {{.Image}}', redeployedStandalone.runtime.id],
    { encoding: 'utf8', timeout: 15_000 }).trim(), `true ${medium.image.id}`, '独立实例最终未装载冻结变体')
  const recovery = <T extends typeof restoredStandalone>(start: T, restored: T, redeployed: T) => ({
    originalRuntimeId: start.runtime.id,
    previous: { version: parent, target: restored.runtime.target, qualification: { state: 'pass', receiptSha256: handoff.source.sha256 } },
    restored: { ...restored, previousRuntimeId: start.runtime.id },
    redeployed: { ...redeployed, previousRuntimeId: restored.runtime.id },
  })
  const hostedRecovery = recovery(hosted, restoredHosted, redeployedHosted)
  const standaloneRecovery = recovery(standalone, restoredStandalone, redeployedStandalone)
  writeDeliveryProofs(input, hosted, standalone, redeployedHosted, redeployedStandalone, {
    mode: 'parent-version', hosted: hostedRecovery,
    standalone: { ...standaloneRecovery, previous: { ...standaloneRecovery.previous, package: packageIdentity(previous) } },
    observations: { hosted: sequence.sha256, standalone: observation.sha256, parentMedia: previous.archiveSha256 },
  })
}

export async function resumeDelivery(input: ResumeInput) {
  const { handoff, medium, platform, save } = input
  const scope = receipt(input.evidence).value
  const { selection } = handoff
  const { version } = selection
  if (selection.computeRoute === 'code-only') {
    assert.ok(typeof scope.parentArchive === 'string' && scope.parentArchive, '低算力回退须提供 08 固定父版的离线 ZIP')
    const { medium: previous } = await verifiedParentMedium(input, rollbackParent(input), scope.parentArchive)
    return resumeParentDelivery(input, scope, previous)
  }
  const candidates = receipt(join(scope.standaloneRecovery, 'successor-medium-verified.json'))
  const source = candidates.value.source
  const commit = source.split('@')[1]
  assert.ok(source.startsWith(version.sourceId.split('@')[0] + '@') && /^[a-f0-9]{40}$/.test(commit) && source !== version.sourceId)
  const repository = installedRepositoryLayout(dirname(input.program)).business
  assert.ok(isBusinessAncestor(repository, version.sourceRef.slice(4), commit), '恢复后的交付版本须基于已验收版本')
  const detail = await platform('agents/business/detail', { source })
  assert.ok(detail.dirty === false && detail.commit === commit && detail.source_id === source
    && detail.digest === `sha256:${candidates.value.exported.sourceSha256}` && containerId.test(detail.digest.slice(7)))
  const trialVersion = { ...version, sourceId: source, sourceRef: `git:${commit}`, candidateSha256: detail.digest.slice(7) }
  const trialMedium: Medium = candidates.value.medium
  const rootFs = execFileSync('docker', ['image', 'inspect', '--format', '{{json .RootFS.Layers}}', selection.image], { encoding: 'utf8', timeout: 15_000 })
  assert.ok(JSON.parse(rootFs)?.length > 0, '托管运行镜像缺少本地层回执')
  const hosted = await readHosted(scope.hostedInitial, version, handoff, platform, sha(rootFs))
  const hostedTrial = await readHosted(join(scope.hostedRecovery, 'trial'), trialVersion, handoff, platform, sha(rootFs))
  const hostedRestored = await readHosted(join(scope.hostedRecovery, 'rollback'), version, handoff, platform, sha(rootFs))
  const hostedRedeployed = await readHosted(join(scope.hostedRecovery, 'redeploy'), version, handoff, platform, sha(rootFs))
  const sequence = receipt(join(scope.hostedRecovery, 'hosted-recovery-observed.json'))
  const hostedChain = [hostedTrial, hostedRestored, hostedRedeployed]
  assert.ok(sequence.value.results?.length === 3 && hostedChain.every((item, i) => item.instanceId === hosted.instanceId
    && item.gatewayUrl === hosted.gatewayUrl && item.runtime.id === sequence.value.results[i].containerId
    && sequence.value.results[i].previousRuntimeId === (i === 0 ? hosted : hostedChain[i - 1]).runtime.id), '托管试用、回退和重装没有继承同一网关和实际代次')
  const finalHosted = (await platform('instances/detail', { name: hosted.instanceId })).instance
  assert.ok(finalHosted.state === 'running' && finalHosted.source_id === version.sourceId
    && finalHosted.asset_status?.loaded?.container_id === hostedRedeployed.runtime.id, '最终托管实例未运行在回退后的交付版本')
  const standaloneRaw = receipt(join(scope.standaloneRecovery, 'standalone-recovery-observed.json'))
  const { initial, changed, restored, redeployed, initialReceipts } = standaloneRaw.value
  const verified = verifyInitialStandaloneObservation({ medium, exportSha256: input.exportSha256,
    source: { program: input.program, data: input.data, sourceId: version.sourceId, arch: medium.arch } }, initialReceipts)
  assert.ok(standaloneRaw.value.state === 'pass' && isDeepStrictEqual(initial, verified.initial))
  const standalone = readStandalone(initial, version, medium)
  const standaloneTrial = readStandalone(changed, trialVersion, trialMedium)
  const standaloneRestored = readStandalone(restored, version, medium)
  const standaloneRedeployed = readStandalone(redeployed, version, medium)
  const running = execFileSync('docker', ['container', 'inspect', '--format', '{{.State.Running}} {{.Image}}', standaloneRedeployed.runtime.id], { encoding: 'utf8', timeout: 15_000 }).trim()
  assert.equal(running, `true ${medium.image.id}`, '最终独立实例没有保留可交接的实际运行代次')

  const recovery = <T extends { runtime: { id: string; target: ReturnType<typeof mediaTarget> } }>(start: T, trial: T, restored: T, redeployed: T) => ({
    originalRuntimeId: start.runtime.id,
    trial: { ...trial, version: trialVersion, target: trial.runtime.target, previousRuntimeId: start.runtime.id },
    restored: { ...restored, previousRuntimeId: trial.runtime.id },
    redeployed: { ...redeployed, previousRuntimeId: restored.runtime.id },
  })
  const hostedRecovery = recovery(hosted, hostedTrial, hostedRestored, hostedRedeployed)
  const standaloneRecovery = recovery(standalone, standaloneTrial, standaloneRestored, standaloneRedeployed)
  writeDeliveryProofs(input, hosted, standalone, hostedRedeployed, standaloneRedeployed, {
    mode: 'trial-upgrade', hosted: hostedRecovery,
    standalone: { ...standaloneRecovery, trial: { ...standaloneRecovery.trial, package: packageIdentity(trialMedium) } },
    observations: { hosted: sequence.sha256, standalone: standaloneRaw.sha256, successorMedia: candidates.sha256 },
  })
}

function writeDeliveryProofs({ handoff, medium, save }: DeliveryInput, hosted: Awaited<ReturnType<typeof readHosted>>,
  standalone: ReturnType<typeof readStandalone>, hostedRedeployed: Awaited<ReturnType<typeof readHosted>>,
  standaloneRedeployed: ReturnType<typeof readStandalone>, recovery: Record<string, unknown>) {
  const { selection, releaseId, archiveSha256, workspaceId, sha256: sourceReportSha256, runId } = handoff
  const deliveryId = randomUUID()
  const binding = { state: 'pass', deliveryId, releaseId, archiveSha256, workspaceId, sourceReportSha256, selection }
  const deliveryVersion = `${releaseId}/${selection.version.sourceRef.slice(4, 16)}`
  const proofs = {
    'release-identity': { ...binding, deliveryVersion, evaluationRun: { id: selection.runId, sealed: true, traceSha256: selection.trace.sourceSha256 },
      targets: { hosted: hosted.runtime.target, standalone: standalone.runtime.target }, standalonePackage: packageIdentity(medium) },
    'hosted-delivery': { ...binding, ...hosted }, 'standalone-offline': { ...binding, ...standalone },
    'model-and-mcp': { ...binding, hosted: hosted.capabilities, standalone: standalone.capabilities },
    'rollback-and-handoff': { ...binding, ...recovery,
      handoff: { recipient: '运行运维', deliveryVersion, hostedInstanceId: hosted.instanceId, hostedRuntimeId: hostedRedeployed.runtime.id,
        standaloneRuntimeId: standaloneRedeployed.runtime.id } },
  }
  const checkpoints = Object.keys(proofs).map(id => ({ id, state: 'pass', evidence: [`${id}.json`] }))
  const evidenceSha256 = Object.fromEntries(Object.entries(proofs).map(([id, value]) => {
    save(`${id}.json`, value)
    return [`delivery/${id}.json`, sha(JSON.stringify(value, null, 2) + '\n')]
  }))
  save('result.json', { mode: 'journey', journey: '10', state: 'pass', deliveryId, handoff: { runId, releaseId, archiveSha256, workspaceId },
    checkpoints, evidenceSha256 })
}
