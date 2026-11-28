import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { inspectStandaloneMedia } from './delivery-journey-artifact.mts'
import type { readDeliveryHandoff } from './delivery-journey-handoff.mts'
import { verifyInitialStandaloneObservation } from './delivery-journey-standalone.mts'
import { deepSeekFlash1017 } from './configuration-settings.mts'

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
  return { kind, mode, arch, archiveSha256, installerSha256, manifestSha256, harnessSha256 }
}

function observeBusiness(value: any, id: string, destination: 'hosted' | 'standalone') {
  const { sessionId, requestId } = value
  const routes = destination === 'hosted' ? value.modelRoutes : [value.model]
  const calls = destination === 'hosted' ? routes?.length : value.modelRequestHeaderCount
  const mock = destination === 'hosted' ? Object.fromEntries(Object.keys(result).map(key => [key, value.tool?.[key]])) : value.result
  assert.ok(containerId.test(id) && /^session-[a-z0-9-]+$/i.test(sessionId) && typeof requestId === 'string'
    && Number.isSafeInteger(calls) && calls > 0 && routes.every((route: unknown) => isDeepStrictEqual(route, deepSeekFlash1017))
    && value.replyVerified === true && isDeepStrictEqual(mock, result) && value.tool?.name === tool
    && typeof value.tool.callId === 'string' && isDeepStrictEqual(value.tool.arguments, { assetId: 9106 }), '实际原生模型或 Mock 查询回执不一致')
  if (destination === 'hosted') assert.ok(value.turnEnd === 'completed' && value.modelError === false && value.calls?.length === 1
    && value.calls[0].callId === value.tool.callId && value.harnessContainerId === id)
  else assert.equal(value.completed, true)
  const digest = sha(JSON.stringify(result))
  const business = { state: 'completed', runtimeId: id, sessionId, requestId, expectationSha256: digest, resultSha256: digest }
  const capabilities = { runtimeId: id, businessRequestId: requestId, businessResultSha256: digest,
    model: { state: 'completed', provider: deepSeekFlash1017.provider, name: deepSeekFlash1017.model, calls, sessionId, requestId,
      receiptSha256: sha(JSON.stringify(routes)) },
    mcp: { state: 'completed', server: 'ai-soc-master', tool, callId: value.tool.callId, readOnly: true, sessionId, requestId, resultSha256: digest } }
  return { business, capabilities }
}

async function readHosted(directory: string, version: Version, source: Handoff, platform: Call, dependencySha256: string) {
  const observed = receipt(join(directory, 'hosted-business.json'))
  const action = receipt(join(directory, 'hosted-operation.json'))
  const raw = observed.value
  const { name, operation, operation_id } = action.value
  assert.ok(instanceId.test(name) && ['create', 'restart'].includes(operation) && raw.business?.instance === name
    && raw.source === version.sourceId && raw.workspaceId === source.workspaceId && raw.image === source.selection.image
    && raw.sourceDigest === `sha256:${version.candidateSha256}` && /^sha256:[a-f0-9]{64}$/.test(raw.loadedDigest)
    && raw.business.sourceId === raw.source && raw.business.harnessDigest === raw.loadedDigest && raw.business.imageId === raw.image)
  const persisted = await platform('instances/operation', { name, operation, operation_id })
  assert.ok(persisted.operation_id === operation_id && persisted.state === 'responded' && persisted.result?.ok === true
    && persisted.result?.requested_source_id === version.sourceId, '托管交付缺少平台原生命周期执行回执')
  const { gatewayUrl, mcpRevision, runtimeProjectionRevision } = raw.business
  const target = { image: raw.image, imageFingerprint: source.selection.imageFingerprint, dependenciesSha256: dependencySha256,
    configurationSha256: sha(JSON.stringify({ gatewayUrl, mcpRevision, runtimeProjectionRevision, model: deepSeekFlash1017 })) }
  const runtime = { id: raw.containerId, state: 'running', target, version, loadedDigest: raw.loadedDigest }
  return { instanceId: name, runtime, ...observeBusiness(raw.business, runtime.id, 'hosted'), gatewayUrl,
    original: { hosted: observed.sha256, operation: action.sha256 } }
}

function readStandalone(raw: any, version: Version, medium: Medium) {
  const { installation, runtime: loaded } = raw
  assert.ok(installation?.mode === 'offline' && installation.archiveSha256 === medium.archiveSha256
    && loaded.sourceId === version.sourceId && loaded.image === medium.image.id && loaded.fingerprint === medium.image.fingerprint
    && loaded.harnessSha256 === medium.harnessSha256, '独立容器的实际装载与本次离线介质不一致')
  const runtime = { id: loaded.id, state: 'running', target: mediaTarget(medium), version }
  return { runtime, ...observeBusiness(raw.business, runtime.id, 'standalone'), harnessSha256: medium.harnessSha256,
    installation: { state: 'installed', offline: true, package: packageIdentity(medium) } }
}

export async function resumeDelivery(input: { evidence: string, handoff: Handoff, medium: Medium, program: string, data: string,
  exportSha256: string, platform: Call, save: (file: string, value: unknown) => void }) {
  const { handoff, medium, platform, save } = input
  const scope = receipt(input.evidence).value
  const { selection, releaseId, archiveSha256, workspaceId, sha256: sourceReportSha256, runId } = handoff
  const { version } = selection
  const candidates = receipt(join(scope.standaloneRecovery, 'successor-medium-verified.json'))
  const source = candidates.value.source
  const commit = source.split('@')[1]
  assert.ok(source.startsWith(version.sourceId.split('@')[0] + '@') && /^[a-f0-9]{40}$/.test(commit) && source !== version.sourceId)
  execFileSync('git', ['merge-base', '--is-ancestor', version.sourceRef.slice(4), commit], { cwd: join(input.data, '../business-agents'), timeout: 8000 })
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

  const deliveryId = randomUUID()
  const binding = { state: 'pass', deliveryId, releaseId, archiveSha256, workspaceId, sourceReportSha256, selection }
  const deliveryVersion = `${releaseId}/${version.sourceRef.slice(4, 16)}`
  const recovery = <T extends { runtime: { id: string; target: ReturnType<typeof mediaTarget> } }>(start: T, trial: T, restored: T, redeployed: T) => ({
    originalRuntimeId: start.runtime.id,
    trial: { ...trial, version: trialVersion, target: trial.runtime.target, previousRuntimeId: start.runtime.id },
    restored: { ...restored, previousRuntimeId: trial.runtime.id },
    redeployed: { ...redeployed, previousRuntimeId: restored.runtime.id },
  })
  const hostedRecovery = recovery(hosted, hostedTrial, hostedRestored, hostedRedeployed)
  const standaloneRecovery = recovery(standalone, standaloneTrial, standaloneRestored, standaloneRedeployed)
  const proofs = {
    'release-identity': { ...binding, deliveryVersion, evaluationRun: { id: selection.runId, sealed: true, traceSha256: selection.trace.sourceSha256 },
      targets: { hosted: hosted.runtime.target, standalone: standalone.runtime.target }, standalonePackage: packageIdentity(medium) },
    'hosted-delivery': { ...binding, ...hosted }, 'standalone-offline': { ...binding, ...standalone },
    'model-and-mcp': { ...binding, hosted: hosted.capabilities, standalone: standalone.capabilities },
    'rollback-and-handoff': { ...binding, mode: 'trial-upgrade', hosted: hostedRecovery,
      standalone: { ...standaloneRecovery, trial: { ...standaloneRecovery.trial, package: packageIdentity(trialMedium) } },
      observations: { hosted: sequence.sha256, standalone: standaloneRaw.sha256, successorMedia: candidates.sha256 },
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
