import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { businessIdentity, businessIdentityPath } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { checkpointEvidence, readPassedJourneyReport, scopedDriverCheckpoints, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { readVariantHandoff, variantJourneyCheckpoints } from './variant-journey-handoff.mts'

const digest = /^[a-f0-9]{64}$/
const commit = /^[a-f0-9]{40}$/
const imageDigest = /^sha256:[a-f0-9]{64}$/
const runId = /^run-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value)
const caseIds = (value: unknown): value is string[] => Array.isArray(value) && new Set(value).size === value.length
  && value.every(id => typeof id === 'string' && /^U-[A-Z0-9-]+$/.test(id))
const sameCases = (actual: unknown, expected: string[]) =>
  caseIds(actual) && isDeepStrictEqual(actual.toSorted(), expected.toSorted())

type VariantSource = ReturnType<typeof readVariantHandoff>
type Version = VariantSource['parent']['version']
type Selection = VariantSource['parent'] & { computeRoute?: 'code-only'; rollbackVersion?: Version }
type Proofs = Record<'confirmed-parent-and-budget' | 'variant-generation' | 'full-paired-equivalence' | 'independent-robustness' | 'budget-and-freeze', any>

function versionIdentity(value: Version | undefined) {
  if (!value || !text(value.sourceRef) || !text(value.sourceId)) return false
  const revision = value.sourceRef.slice(4)
  try {
    return value.sourceRef.startsWith('git:') && commit.test(revision) && value.sourceId.startsWith('business:')
      && businessIdentity(value.sourceId).tag === revision && value.sourceId.endsWith(`@${revision}`)
      && matches(value.candidateSha256, digest) && matches(value.programCommit, commit) && matches(value.executionSha256, digest)
  } catch { return false }
}

function completed(run: any, version: Version, cases: string[], evaluationSha256: string) {
  const usage = run?.resources
  return matches(run?.runId, runId) && run.state === 'completed' && run.sealed === true && run.cleanupComplete === true
    && run.source === version.sourceId && run.sourceRef === version.sourceRef && run.candidateSha256 === version.candidateSha256
    && run.programCommit === version.programCommit && run.executionSha256 === version.executionSha256
    && sameCases(run.caseIds, cases) && run.evaluationDocumentSha256 === evaluationSha256 && matches(run.evaluationCasesSha256, digest)
    && matches(run.inputsSha256, digest) && matches(run.trace?.sourceSha256, digest) && count(run.trace.observedEvents) && run.trace.observedEvents > 0
    && matches(run.image, imageDigest) && matches(run.imageFingerprint, imageDigest) && run.review === 'completed'
    && run.modelCallsComplete === true && run.tokenUsageComplete === true && count(usage?.calls)
    && count(usage.tokens?.input) && count(usage.tokens?.output) && count(usage.tokens?.total)
    && usage.tokens.total === usage.tokens.input + usage.tokens.output
}

/** 只从 09 的同次正式证据选择实际评测通过的冻结变体。 */
export function verifyVariantDeliveryProofs(source: VariantSource, proofs: Proofs): Selection {
  const { parent, releaseId, archiveSha256, workspaceId, sha256: parentReportSha256 } = source
  const scope = proofs['confirmed-parent-and-budget']
  const generation = proofs['variant-generation']
  const full = proofs['full-paired-equivalence']
  const robustness = proofs['independent-robustness']
  const frozen = proofs['budget-and-freeze']
  if (!scope || !generation || !full || !robustness || !frozen) throw new Error('旅程 09 缺少同次生成、评测或冻结证据')
  const { budget } = scope
  if (scope.parentReportSha256 !== parentReportSha256 || scope.parentRunId !== parent.runId
    || !isDeepStrictEqual(scope.parentVersion, parent.version) || !text(scope.computeRoute)
    || !count(budget?.max_model_calls) || !count(budget?.max_tokens)) {
    throw new Error('旅程 09 算力路线、预算或已复核父版与 08 交接不一致')
  }
  const { version, evaluationSha256 } = frozen
  if (!versionIdentity(version) || isDeepStrictEqual(version, parent.version)
    || generation.parentRunId !== parent.runId || generation.parentTraceSha256 !== parent.trace.sourceSha256
    || !isDeepStrictEqual(generation.version, version) || !matches(generation.conversionSha256, digest)
    || !caseIds(generation.tuningCaseIds) || generation.localValidation !== true) {
    throw new Error('旅程 09 缺少与父版轨迹相符的变体生成及局部验证')
  }
  const identity = businessIdentity(version.sourceId)
  const targetResources = { calls: 0, tokens: { input: 0, output: 0, total: 0 } }
  if (identity.variantId && (identity.id !== businessIdentity(parent.version.sourceId).id
    || generation.generation?.sourceId !== version.sourceId || generation.loaded?.sourceId !== version.sourceId
    || generation.generation?.sourcePath !== businessIdentityPath(identity) || generation.loaded?.sourcePath !== businessIdentityPath(identity)
    || scope.computeRoute !== 'code-only' || generation.generation?.sha256 !== generation.conversionSha256 || !text(generation.loaded?.containerId)
    || !isDeepStrictEqual(frozen.targetResources, targetResources) || budget.max_model_calls !== 0 || budget.max_tokens !== 0)) {
    throw new Error('旅程 09 的嵌套变体来源、实际装载或零模型预算不一致')
  }
  const { left, right } = full
  if (!caseIds(full.caseIds) || !parent.caseIds.every(id => full.caseIds.includes(id))
    || !caseIds(full.addedCaseIds) || !full.addedCaseIds.every(id => full.caseIds.includes(id) && !parent.caseIds.includes(id))
    || !sameCases(full.caseIds, [...parent.caseIds, ...full.addedCaseIds])
    || !matches(evaluationSha256, digest) || !isDeepStrictEqual(full.environment, parent.environment)
    || full.causalComparable !== true || !completed(left, parent.version, full.caseIds, evaluationSha256)
    || !completed(right, version, full.caseIds, evaluationSha256) || left.image !== parent.image
    || left.imageFingerprint !== parent.imageFingerprint || left.evaluationCasesSha256 !== right.evaluationCasesSha256
    || left.verdict !== 'passed' || right.verdict !== 'passed') {
    throw new Error('旅程 09 未完成父版与变体的全量可比评测或资源计量')
  }
  const { holdout, exceptions, stability } = robustness
  const verifies = (group: any, minimum: number) => caseIds(group?.caseIds) && group.caseIds.length > 0
    && group.caseIds.every((id: string) => full.caseIds.includes(id))
    && Array.isArray(group.runs) && group.runs.length >= minimum
    && group.runs.every(run => completed(run, version, group.caseIds, evaluationSha256) && run.verdict === 'passed'
      && run.image === right.image && run.imageFingerprint === right.imageFingerprint
      && run.evaluationCasesSha256 === group.runs[0].evaluationCasesSha256)
  if (!verifies(holdout, 1) || !verifies(exceptions, 1) || !verifies(stability, 2)
    || !parent.holdoutCaseIds.every(id => holdout.caseIds.includes(id))
    || holdout.caseIds.some((id: string) => generation.tuningCaseIds.includes(id))) {
    throw new Error('旅程 09 缺少与调优隔离的留出、异常或稳定性通过 Run')
  }
  const holdoutRunIds = holdout.runs.map(run => run.runId as string)
  const repeatRunIds = stability.runs.map(run => run.runId as string)
  const exceptionRunIds = exceptions.runs.map(run => run.runId as string)
  const observed = [left.runId, right.runId, ...holdoutRunIds, ...repeatRunIds, ...exceptionRunIds]
  const distinct = [parent.baselineRunId, parent.runId, ...parent.repeatRunIds, ...parent.holdoutRunIds, ...observed]
  const observedTarget = identity.variantId ? right.targetResources : right.resources
  if (new Set(distinct).size !== distinct.length || frozen.parentReportSha256 !== parentReportSha256
    || frozen.releaseId !== releaseId || frozen.archiveSha256 !== archiveSha256 || frozen.workspaceId !== workspaceId
    || frozen.parentRunId !== left.runId || frozen.runId !== right.runId || !sameCases(frozen.caseIds, full.caseIds)
    || frozen.evaluationCasesSha256 !== right.evaluationCasesSha256 || !isDeepStrictEqual(frozen.trace, right.trace)
    || !isDeepStrictEqual(frozen.resources, right.resources) || !isDeepStrictEqual(frozen.budget, budget)
    || !observedTarget || observedTarget.calls > budget.max_model_calls || observedTarget.tokens.total > budget.max_tokens
    || identity.variantId && ![right, ...holdout.runs, ...exceptions.runs, ...stability.runs].every(run =>
      isDeepStrictEqual(run.targetResources, targetResources) && run.modelCallsByRole?.target === 0)
    || !text(frozen.reviewedBy) || frozen.equivalence !== 'passed' || frozen.noCriticalRegression !== true) {
    throw new Error('旅程 09 冻结变体未绑定独立评估、真实资源预算及等效性结论')
  }
  return { version, ...(identity.variantId ? { computeRoute: 'code-only' as const, rollbackVersion: parent.version } : {}),
    runId: right.runId, baselineRunId: left.runId, repeatRunIds, holdoutRunIds,
    caseIds: full.caseIds, holdoutCaseIds: holdout.caseIds, evaluationSha256, evaluationCasesSha256: right.evaluationCasesSha256,
    trace: right.trace, resources: right.resources, environment: full.environment, image: right.image, imageFingerprint: right.imageFingerprint }
}

/** 核对 09 的逐项验点路径和摘要，含 runner 原始报告的引用。 */
export function readVariantDeliveryProofs(
  directory: string, phase: { checkpoints: CheckpointReceipt[] }, evidenceSha256: Record<string, string> | undefined,
  source: VariantSource,
): Proofs {
  const { checkpoints } = variantJourneyCheckpoints(directory, source, 'pass')
  const evidence = new Map<string, Buffer>()
  const proofs = {} as Proofs
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find(row => row.id === check.id)
    const main = `variant/${check.id}.json`
    if (!recorded?.evidence?.includes(main) || !isDeepStrictEqual(recorded.evidence, check.evidence)) {
      throw new Error(`旅程 09 检查 ${check.id} 缺少同次原始证据`)
    }
    for (const name of recorded.evidence) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (sha256(bytes) !== evidenceSha256?.[name]) throw new Error(`旅程 09 证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
    proofs[check.id as keyof Proofs] = JSON.parse(evidence.get(main)!.toString('utf8'))
  }
  if (evidence.size !== Object.keys(evidenceSha256 ?? {}).length) throw new Error('旅程 09 摘要集合与同次证据不一致')
  return proofs
}

export function readDeliveryHandoff(root: string, file: string) {
  const input = resolve(root, file)
  if (!/\.json$/i.test(input) || !lstatSync(input, { throwIfNoEntry: false })?.isFile() || realpathSync(input) !== input) {
    throw new Error('旅程 10 需要普通文件保存的 08 或 09 单项通过报告')
  }
  const scope = JSON.parse(readFileSync(input, 'utf8'))?.journeyScope
  if (scope === '08') {
    const source = readVariantHandoff(root, file)
    const { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment } = source
    const selection: Selection = source.parent
    return { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment, journey: '08' as const, selection, source }
  }
  if (scope !== '09') throw new Error('旅程 10 需要当前合同的旅程 08 或 09 单项通过报告')
  const { path, runId, report, phase, directory, reportRoot, sha256 } = readPassedJourneyReport(root, file, '09')
  const upstream = report.variantHandoff
  if (!text(upstream?.report) || resolve(reportRoot, upstream.report) === path) throw new Error('旅程 09 报告缺少正式 08 父版交接')
  const source = readVariantHandoff(reportRoot, upstream.report)
  const { releaseId, archiveSha256, workspaceId, environment } = source
  if (upstream.sha256 !== source.sha256 || upstream.runId !== source.runId || upstream.releaseId !== releaseId
    || upstream.archiveSha256 !== archiveSha256 || upstream.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 09 引用的 08 父版报告或同批工作区身份发生变化')
  }
  const proofs = readVariantDeliveryProofs(directory, phase, report.evidenceSha256, source)
  const selection = verifyVariantDeliveryProofs(source, proofs)
  return { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment, journey: '09' as const, selection, source }
}

type DeliveryHandoff = ReturnType<typeof readDeliveryHandoff>
const destinations = ['hosted', 'standalone'] as const
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const session = /^session-[a-z0-9-]+$/i

function targetIdentity(value: any) {
  return matches(value?.image, imageDigest) && matches(value.imageFingerprint, imageDigest)
    && matches(value.dependenciesSha256, digest) && matches(value.configurationSha256, digest)
}

function runtimeIdentity(value: any, version: Version, target: any) {
  return matches(value?.id, digest) && value.state === 'running' && targetIdentity(value.target)
    && isDeepStrictEqual(value.target, target) && isDeepStrictEqual(value.version, version)
}

function businessResult(value: any, runtimeId: string) {
  return value?.state === 'completed' && value.runtimeId === runtimeId && matches(value.sessionId, session)
    && text(value.requestId) && matches(value.expectationSha256, digest) && matches(value.resultSha256, digest)
}

function packageIdentity(value: any) {
  return value?.kind === 'standalone-agent' && value.mode === 'offline' && ['amd64', 'arm64'].includes(value.arch)
    && matches(value.archiveSha256, digest) && matches(value.installerSha256, digest)
    && matches(value.manifestSha256, digest) && matches(value.harnessSha256, digest) && matches(value.imageArchiveSha256, digest)
}

function offlineInstallation(observation: any, artifact: any) {
  return observation?.installation?.state === 'installed' && observation.installation.offline === true
    && isDeepStrictEqual(observation.installation.package, artifact) && observation.harnessSha256 === artifact.harnessSha256
}

/** 核对托管容器、独立介质及原生业务回执和同次冻结证据。 */
function verifyDeliveryProofs(read: (id: string) => any, expected: DeliveryHandoff, deliveryId: string) {
  const { selection, releaseId, archiveSha256, workspaceId, sha256: sourceReportSha256 } = expected
  const release = read('release-identity')
  const hosted = read('hosted-delivery')
  const standalone = read('standalone-offline')
  const capabilities = read('model-and-mcp')
  const rollback = read('rollback-and-handoff')
  for (const proof of [release, hosted, standalone, capabilities, rollback]) {
    if (proof?.state !== 'pass' || proof.failure !== undefined || proof.deliveryId !== deliveryId
      || proof.sourceReportSha256 !== sourceReportSha256 || proof.releaseId !== releaseId || proof.archiveSha256 !== archiveSha256
      || proof.workspaceId !== workspaceId || !isDeepStrictEqual(proof.selection, selection)) {
      throw new Error('旅程 10 交付回执与本次已评测交接不一致')
    }
  }
  const { version } = selection
  const targets = release.targets
  const installedPackage = release.standalonePackage
  if (!text(release.deliveryVersion) || release.evaluationRun?.id !== selection.runId || release.evaluationRun.sealed !== true
    || release.evaluationRun.traceSha256 !== selection.trace.sourceSha256 || !targetIdentity(targets?.hosted)
    || !targetIdentity(targets?.standalone) || targets.hosted.image !== selection.image
    || targets.hosted.imageFingerprint !== selection.imageFingerprint || targets.standalone.image !== selection.image
    || targets.standalone.imageFingerprint !== selection.imageFingerprint || !packageIdentity(installedPackage)) {
    throw new Error('旅程 10 未冻结实际评测、运行依赖、配置或独立交付介质')
  }
  if (!text(hosted.instanceId) || !runtimeIdentity(hosted.runtime, version, targets.hosted)
    || !businessResult(hosted.business, hosted.runtime.id)) {
    throw new Error('旅程 10 缺少冻结版本的托管实际装载和业务回执')
  }
  if (!runtimeIdentity(standalone.runtime, version, targets.standalone) || !businessResult(standalone.business, standalone.runtime.id)
    || !offlineInstallation(standalone, installedPackage) || standalone.runtime.id === hosted.runtime.id
    || standalone.business.sessionId === hosted.business.sessionId
    || standalone.business.expectationSha256 !== hosted.business.expectationSha256) {
    throw new Error('旅程 10 独立介质、离线安装、实际装载或业务预期与本次交付不一致')
  }

  const deliveries = { hosted, standalone }
  const runtimeIds = new Set([hosted.runtime.id, standalone.runtime.id])
  const sessionIds = new Set([hosted.business.sessionId, standalone.business.sessionId])
  const requestIds = new Set([hosted.business.requestId, standalone.business.requestId])
  const low = selection.computeRoute === 'code-only'
  if (low ? rollback.mode !== 'parent-version' || !versionIdentity(selection.rollbackVersion)
    : rollback.mode !== undefined && rollback.mode !== 'trial-upgrade') throw new Error('旅程 10 回退方式无法核实')
  const trialUpgrade = rollback.mode === 'trial-upgrade'
  const expectedModel = selection.environment.model
  const confirmsModel = (model: any, business: any, zero: boolean) =>
    model?.sessionId === business.sessionId && model.requestId === business.requestId && matches(model.receiptSha256, digest)
    && (zero ? model.state === 'not-invoked' && model.calls === 0 && model.tokens === 0
      : model.state === 'completed' && text(model.provider) && text(model.name) && count(model.calls) && model.calls > 0
      && (!expectedModel || model.provider === expectedModel.provider && model.name === expectedModel.model))
  for (const destination of destinations) {
    const { runtime, business } = deliveries[destination]
    const evidence = capabilities[destination]
    const { model, mcp } = evidence ?? {}
    if (evidence?.runtimeId !== runtime.id || evidence.businessRequestId !== business.requestId
      || evidence.businessResultSha256 !== business.resultSha256 || !confirmsModel(model, business, low)
      || mcp?.state !== 'completed' || !text(mcp.server) || !text(mcp.tool) || !text(mcp.callId) || mcp.readOnly !== true
      || mcp.sessionId !== business.sessionId || mcp.requestId !== business.requestId || !matches(mcp.resultSha256, digest)) {
      throw new Error(`旅程 10 缺少 ${destination} 的真实模型、MCP 和业务关联回执`)
    }
    const { originalRuntimeId, previous, trial, restored, redeployed } = rollback[destination] ?? {}
    const other = trialUpgrade ? trial : previous
    const originalTarget = targets[destination]
    if (originalRuntimeId !== runtime.id || !versionIdentity(other?.version)
      || (low ? !isDeepStrictEqual(other.version, selection.rollbackVersion) : other.version.sourceId.split('@')[0] !== version.sourceId.split('@')[0])
      || other.version.sourceId === version.sourceId
      || !runtimeIdentity(restored?.runtime, trialUpgrade ? version : previous.version, trialUpgrade ? originalTarget : previous.target)
      || !businessResult(restored.business, restored.runtime.id)
      || !runtimeIdentity(redeployed?.runtime, version, targets[destination]) || !businessResult(redeployed.business, redeployed.runtime.id)
      || restored.business.expectationSha256 !== business.expectationSha256 || redeployed.business.expectationSha256 !== business.expectationSha256
      || new Set([...runtimeIds, restored.runtime.id, redeployed.runtime.id]).size !== runtimeIds.size + 2) {
      throw new Error(`旅程 10 缺少 ${destination} 已核对版本的实际回退、业务复验或重复部署`)
    }
    if (trialUpgrade) {
      const rounds = [trial.business, restored.business, redeployed.business]
      if (trial.version.programCommit !== version.programCommit || trial.version.executionSha256 !== version.executionSha256
        || trial.version.candidateSha256 === version.candidateSha256 || !runtimeIdentity(trial.runtime, trial.version, trial.target)
        || !businessResult(trial.business, trial.runtime.id) || trial.business.expectationSha256 !== business.expectationSha256
        || new Set([...runtimeIds, trial.runtime.id, restored.runtime.id, redeployed.runtime.id]).size !== runtimeIds.size + 3
        || new Set([...sessionIds, ...rounds.map(round => round.sessionId)]).size !== sessionIds.size + 3
        || new Set([...requestIds, ...rounds.map(round => round.requestId)]).size !== requestIds.size + 3
        || trial.previousRuntimeId !== runtime.id || restored.previousRuntimeId !== trial.runtime.id
        || redeployed.previousRuntimeId !== restored.runtime.id) {
        throw new Error(`旅程 10 缺少 ${destination} 从后继试用回退的实际运行代次或业务回执`)
      }
      runtimeIds.add(trial.runtime.id)
      for (const round of rounds) {
        sessionIds.add(round.sessionId)
        requestIds.add(round.requestId)
      }
    } else if (previous.qualification?.state !== 'pass' || !matches(previous.qualification.receiptSha256, digest)
      || (low && (!confirmsModel(restored.capabilities?.model, restored.business, false)
        || !confirmsModel(redeployed.capabilities?.model, redeployed.business, true)
        || restored.previousRuntimeId !== runtime.id || redeployed.previousRuntimeId !== restored.runtime.id
        || new Set([...sessionIds, restored.business.sessionId, redeployed.business.sessionId]).size !== sessionIds.size + 2
        || new Set([...requestIds, restored.business.requestId, redeployed.business.requestId]).size !== requestIds.size + 2))) {
      throw new Error(`旅程 10 缺少 ${destination} 回退目标的既有资格回执`)
    }
    if (low) {
      for (const round of [restored, redeployed]) {
        sessionIds.add(round.business.sessionId)
        requestIds.add(round.business.requestId)
      }
    }
    if (destination === 'standalone' && (!packageIdentity(other.package)
      || other.package.archiveSha256 === installedPackage.archiveSha256
      || other.package.imageArchiveSha256 !== installedPackage.imageArchiveSha256
      || (trialUpgrade && !offlineInstallation(trial, trial.package))
      || !offlineInstallation(restored, trialUpgrade ? installedPackage : previous.package)
      || !offlineInstallation(redeployed, installedPackage))) {
      throw new Error('旅程 10 独立回退与重复部署未使用已核对的离线介质')
    }
    runtimeIds.add(restored.runtime.id).add(redeployed.runtime.id)
  }
  if (trialUpgrade && !isDeepStrictEqual(rollback.hosted.trial.version, rollback.standalone.trial.version)) {
    throw new Error('旅程 10 两种部署的后继试用来源不一致')
  }
  const { handoff } = rollback
  if (!text(handoff?.recipient) || handoff.deliveryVersion !== release.deliveryVersion
    || !text(handoff.hostedInstanceId) || handoff.hostedInstanceId !== rollback.hosted.redeployed.instanceId
    || !matches(rollback.hosted.redeployed.runtime.loadedDigest, imageDigest)
    || handoff.hostedRuntimeId !== rollback.hosted.redeployed.runtime.id
    || handoff.standaloneRuntimeId !== rollback.standalone.redeployed.runtime.id) {
    throw new Error('旅程 10 运维交接缺少两种方式最终装载的交付版本')
  }
  return { version: release.deliveryVersion as string, hosted: { instanceId: handoff.hostedInstanceId as string,
    runtimeId: handoff.hostedRuntimeId as string, image: targets.hosted.image as string,
    loadedDigest: rollback.hosted.redeployed.runtime.loadedDigest as string },
    standalone: { runtimeId: handoff.standaloneRuntimeId as string, image: targets.standalone.image as string,
      archiveSha256: installedPackage.archiveSha256 as string, harnessSha256: installedPackage.harnessSha256 as string } }
}

export function deliveryJourneyCheckpoints(directory: string, expected: DeliveryHandoff, state: ResultState) {
  const result = scopedDriverCheckpoints(directory, expected, state, '10', 'delivery')
  if (state === 'pass') {
    const driver = JSON.parse(readFileSync(checkpointEvidence(directory, 'delivery/result.json'), 'utf8'))
    if (driver.mode !== 'journey' || !matches(driver.deliveryId, uuid)
      || result.checkpoints.some(check => !check.evidence?.includes(`delivery/${check.id}.json`))) {
      throw new Error('旅程 10 缺少同次正式托管和独立交付证据')
    }
    const evidence = new Map<string, Buffer>()
    for (const name of new Set(result.checkpoints.flatMap(check => check.evidence ?? []))) {
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (sha256(bytes) !== driver.evidenceSha256?.[name]) throw new Error(`旅程 10 证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
    if (evidence.size !== Object.keys(driver.evidenceSha256 ?? {}).length) throw new Error('旅程 10 摘要集合与同次证据不一致')
    const delivery = verifyDeliveryProofs(id => JSON.parse(evidence.get(`delivery/${id}.json`)!.toString('utf8')), expected, driver.deliveryId)
    return { ...result, delivery }
  }
  return result
}
