import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checkpointEvidence } from './journey-checks.mts'
import { readModelScopeEvidence, readOperationsConfigurationEvidence } from './operations-journey-configuration.mts'
import { readOperationsFeedbackEvidence } from './operations-journey-feedback.mts'
import { observeOperationsTrace, operationsEntry, operationsFeedbackInputFile, type readOperationsHandoff } from './operations-journey-handoff.mts'
import { readHostedLifecycleEvidence } from './operations-journey-hosted.mts'
import { readStandaloneLifecycleEvidence } from './operations-journey-standalone.mts'

type Handoff = ReturnType<typeof readOperationsHandoff>
const digest = /^[a-f0-9]{64}$/
const imageDigest = /^sha256:[a-f0-9]{64}$/
const scenarioIds = ['module-start', 'async-reject', 'mcp-upstream', 'optional-plugin', 'model-429', 'supervisor-restart', 'evidence-disk', 'postgres-offline']

function receipt(file: string) {
  const path = resolve(file)
  assert.equal(checkpointEvidence(dirname(path), basename(path)), path)
  const bytes = readFileSync(path)
  return { path, sha256: createHash('sha256').update(bytes).digest('hex'), value: JSON.parse(bytes.toString('utf8')) }
}

export function readOperationsLifecycles(scope: { hosted: string; standalone: string }, source: Handoff) {
  return { hosted: readHostedLifecycleEvidence(resolve(scope.hosted), source), standalone: readStandaloneLifecycleEvidence(resolve(scope.standalone), source) }
}

export function readOperationsRecovery(scope: { image: string; faults: string[] }, source: Handoff) {
  const media = receipt(scope.image)
  const image = media.value
  const { imported, original, updated, rollback, archive_sha256 } = image.offline_image ?? {}
  const { hosted, standalone } = source.delivery
  // 交付可共用一个标准镜像。离线更新另用实际不同的标准镜像，并绑定交付镜像参与本轮切换。
  const deliveredImages = new Set([hosted.image, standalone.image])
  assert.ok(image.mode === 'image' && image.state === 'pass' && image.cleanup?.state === 'complete' && image.cleanup.home_preserved === true
    && image.checks?.length >= 17 && image.checks.every((item: any) => item.ok === true)
    && ['amd64', 'arm64'].includes(source.installBatch.arch) && image.selected_image?.platform === `linux/${source.installBatch.arch}`
    && original?.running === true && original.image === image.selected_image.id && original.workspace === image.workspace_id
    && [original.image, imported?.id, image.selected_image.fingerprint, imported?.fingerprint].every(value => imageDigest.test(value ?? ''))
    && (deliveredImages.has(original.image) || deliveredImages.has(imported?.id))
    && original.workspace !== source.workspaceId && digest.test(archive_sha256) && imported?.source?.kind === 'build-evidence'
    && digest.test(imported.source.evidence_sha256 ?? '') && imported.os === 'linux' && imported.arch === source.installBatch.arch
    && imported.id !== original.image && updated?.image?.image_id === imported.id
    && rollback?.image?.image_id === original.image && [updated, rollback].every(item => item.image_verified === true
      && item.home?.verified === true && item.dsh_running === true && item.asset_status?.status === 'current')
    && Array.isArray(image.retained_files) && image.retained_files.some((entry: any) => digest.test(entry.sha256)),
  '离线标准镜像缺少同批归档导入、实际切换、会话保留及回退回执')
  assert.ok(Array.isArray(scope.faults) && scope.faults.length > 0, '故障恢复缺少真实测试回执')
  const observations = new Map<string, { observedAt: number; sample: any }>()
  const reports = scope.faults.map(file => {
    const report = receipt(file)
    const observedAt = Date.parse(report.value.observedAt)
    assert.ok(report.value.schemaVersion === 1 && report.value.commit === source.selection.version.programCommit
      && Number.isFinite(observedAt) && Array.isArray(report.value.results), '故障恢复所测的程序提交与交付不同')
    for (const sample of report.value.results) {
      assert.ok(scenarioIds.includes(sample.id) && ['passed', 'failed'].includes(sample.status), '故障恢复含未知场景或结果')
      const before = observations.get(sample.id)
      if (!before || before.observedAt < observedAt) observations.set(sample.id, { observedAt, sample })
      else if (before.observedAt === observedAt) assert.deepEqual(before.sample, sample, '故障恢复原件时点冲突')
    }
    return { path: report.path, sha256: report.sha256 }
  })
  const scenarios = scenarioIds.map(id => observations.get(id)?.sample)
  const recoveryMs = scenarios.find(item => item?.id === 'supervisor-restart')?.recoveryMs
  assert.ok(scenarios.every(item => item?.status === 'passed' && Number.isSafeInteger(item.passed) && item.passed > 0)
    && Number.isSafeInteger(recoveryMs) && recoveryMs >= 0, '尚未完成全部故障恢复或缺少进程恢复时间')
  return { programCommit: source.selection.version.programCommit, reports, scenarios,
    image: { path: media.path, sha256: media.sha256, archiveSha256: archive_sha256, original: original.image, updated: imported.id, restored: rollback.image.image_id } }
}

export function readOperationsConfiguration(scope: { mcp: string; model: string }, source: Handoff) {
  return { mcp: readOperationsConfigurationEvidence(scope.mcp, source), model: readModelScopeEvidence(scope.model, source) }
}

/** 从同一次交付的真实操作原件恢复汇总，原业务请求与重建后的反馈各自绑定运行代次。 */
export function readOperationsContinuation(path: string, source: Handoff) {
  const index = receipt(path)
  const scope = index.value
  assert.ok(scope.schemaVersion === 1 && scope.sourceReportSha256 === source.sha256 && source.hostedBusiness,
    '运维证据索引缺少正式交付回执')
  const lifecycle = readOperationsLifecycles(scope.lifecycle, source)
  const business = receipt(scope.business)
  const original = business.value
  const observed = observeOperationsTrace(original.events, source.hostedBusiness)
  assert.ok(original.sourceReportSha256 === source.sha256 && original.runtimeId === source.delivery.hosted.runtimeId
    && original.sessionId === source.hostedBusiness.sessionId && operationsEntry(original.entry, source)
    && observed.current && isDeepStrictEqual(observed.current, original.current)
    && observed.delivered.startedAt >= Date.parse(lifecycle.hosted.original.container.startedAt), '运维业务回执缺少原交付代次及后续真实请求')
  const configuration = readOperationsConfiguration(scope.configuration, source)
  const recovery = readOperationsRecovery(scope.recovery, source)
  const feedback = readOperationsFeedbackEvidence(resolve(scope.feedback), source, lifecycle.hosted)
  return { index: { path: index.path, sha256: index.sha256 }, lifecycle, business: { path: business.path, sha256: business.sha256,
    trace: { entry: original.entry, sessionId: original.sessionId, runtimeId: original.runtimeId, events: observed.events }, current: observed.current },
    configuration, recovery, feedback }
}

export function operationsContinuationProofs(source: Handoff, observed: ReturnType<typeof readOperationsContinuation>) {
  const binding = { state: 'pass', sourceReportSha256: source.sha256, delivery: source.delivery }
  return {
    'business-and-observation': { ...binding, original: observed.business.path, originalSha256: observed.business.sha256,
      current: observed.business.current },
    'lifecycle-and-sessions': { ...binding, hosted: observed.lifecycle.hosted, standalone: observed.lifecycle.standalone },
    'configuration-isolation': { ...binding, evidence: observed.configuration },
    'recover-and-offline-image': { ...binding, evidence: observed.recovery },
    'operations-feedback': { ...binding, source: observed.feedback.reportPath, sourceSha256: observed.feedback.reportSha256,
      evolutionInputs: [`operations/${operationsFeedbackInputFile}`] },
  }
}
