import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { repositoryPaths } from '../tools/hep-lab-space.mts'
import { checkpointEvidence } from './journey-checks.mts'
import { journeyAgentId, journeyContract } from './journey-contract.mts'
import { proofPath } from './journey-stage.mts'
import { assertJourneyLayout, verifyJourneyMounts } from './journey-layout.mts'

function verifyFrozenCompositionDirectories(installed: any, directoryLayout: any) {
  const initial = installed.checks?.find((check: any) => check.name === '首次启动安装后正式verify取得真实在线身份')
  assert.ok(initial?.ok === true && Array.isArray(initial.detail), '缺少首次实际安装的组件核验原件')
  const expected = directoryLayout.delegated.filter((row: any) => row?.owner === '冻结组合合同')
    .map(({ path }: { path: string }) => path).sort()
  const prefix = repositoryPaths.data + '/'
  const rows = initial.detail.filter((check: any) => check.id === 'frozen-lfx-sources')
  if (!expected.length && !rows.length) return
  assert.ok(rows.length === 1 && rows[0].status === 'ok' && Array.isArray(rows[0].paths)
    && rows[0].paths.every((path: unknown) => typeof path === 'string'
      && /^mcp\/compositions\/[a-z0-9-]+\/versions\/[0-9a-f]{64}$/.test(path)), '缺少冻结组合合同的实际安装目录检查结果')
  const observed = rows[0].paths.map((path: string) => prefix + path).sort()
  assert.deepEqual(observed, expected, '冻结组合合同的实际安装目录与托管目录扫描记录不一致')
}

/** 执行结束和签发时都从阶段原件回读关键业务身份，清理安装副本后仍能复验。 */
export function verifyCoreProof(directory: string, phases: any[], release: any, workspaceId: string, { verifyFrozenOwners = false } = {}) {
  const [installed, config, hosted, edit, baseline, feedback, candidate, regression, variant, delivery, restart, switched] =
    journeyContract.map(({ id }, index) => {
      const entry = phases[index]
      assert.ok(entry?.id === id && /^[a-f0-9-]{36}$/.test(entry.runId), '旅程阶段身份无效')
      const path = `stages/${id}.logs/${entry.runId}/${proofPath(id)}`
      const record = JSON.parse(readFileSync(checkpointEvidence(directory, path), 'utf8'))
      assert.ok(record.state === 'pass' && (id === '01' || record.id === id && record.workspaceId === workspaceId
        && record.agentId === journeyAgentId), `旅程 ${id} 业务回执与同批工作区不符`)
      return record
    })
  const media = release.standalone
  const { program, data } = installed.journey01Details?.['installation-handoff'] ?? {}
  const standaloneRoot = delivery.installation?.target
  assert.ok(typeof program === 'string' && isAbsolute(program) && typeof standaloneRoot === 'string' && isAbsolute(standaloneRoot),
    '目录校验须绑定同批五仓安装和独立安装的实体根')
  assertJourneyLayout(hosted.directoryLayout, dirname(program), 'workspace')
  assertJourneyLayout(delivery.directoryLayout, standaloneRoot, 'standalone')
  if (verifyFrozenOwners) verifyFrozenCompositionDirectories(installed, hosted.directoryLayout)
  assert.equal(data, join(dirname(program), 'manager-workspace/harness-engineering-platform-data'))
  assert.match(hosted.name, /^zz-test-[a-z0-9-]+$/)
  const instance = join(data, '.hep/state/instances', hosted.name)
  verifyJourneyMounts(hosted.directoryMounts, join(instance, 'dsh-home'), join(instance, 'project-workspace'))
  verifyJourneyMounts(delivery.runtime?.directoryMounts, join(standaloneRoot, 'harness/dsh-home'), join(standaloneRoot, 'project-workspace'))
  const original = release.repositories.business_agents.commit, prefix = 'business:' + journeyAgentId
  const source = prefix + '@' + original
  assert.ok(config.image?.id === release.image.id && config.image.fingerprint === release.image.fingerprint &&
    config.selection?.provider && config.selection.model, '旅程 02 模型或标准镜像不符')
  const mock = (value: any) => value?.assetId === 9106 && value.hostname === 'mock-app' &&
    value.simulated === true && value.sideEffect === false
  for (const instance of [hosted, variant, switched]) {
    assert.ok(instance.containerId && instance.turn?.sourceId === instance.source && instance.turn?.harnessContainerId === instance.containerId
      && instance.turn.replyVerified && instance.turn.sessionId && instance.turn.requestId && mock(instance.turn.tool),
    '原生会话、实际容器或 Mock 业务结果不符')
  }
  assert.ok(hosted.source === source && edit.edited && edit.reloaded?.digest && edit.before !== edit.reloaded.digest
    && edit.evaluation?.authoredCase?.id, '旅程 03 或 04 缺少原版实例、重载或用例回读')
  assert.ok(feedback.feedbackId && feedback.preview && feedback.sessionId === hosted.turn.sessionId
    && candidate.feedbackId === feedback.feedbackId && candidate.parent === original && candidate.commit !== original
    && /^[a-f0-9]{40}$/.test(candidate.commit) && candidate.sourceId === prefix + '@' + candidate.commit, '反馈与候选父版不符')
  assert.ok(baseline.source === source && regression.source === candidate.sourceId && baseline.runId
    && regression.runId && baseline.runId !== regression.runId && regression.baselineRunId === baseline.runId
    && baseline.casesSha256 && baseline.casesSha256 === regression.casesSha256 &&
    [baseline, regression].every(item => item.caseId === edit.evaluation.authoredCase.id && item.verdict === 'passed'
      && item.evaluationSha256 === edit.evaluation.sha256 && mock(item.actual?.mock) && item.actual?.route?.model === config.selection.model),
  '基线与候选未在同一用例上完成真实模型和 Mock 查询')
  assert.ok(variant.parent === candidate.sourceId && variant.source.startsWith(prefix + '/variants/' + variant.variantId + '@')
    && variant.turn.modelCalls === 0 && variant.turn.workflowReceiptSha256, '低算力变体缺少运行证据')
  assert.ok(media?.sourceId === source && delivery.source === source && delivery.hosted === hosted.containerId
    && delivery.arch === release.arch && delivery.installation?.mode === 'offline' && delivery.installation.archiveSha256 === media.sha256
    && delivery.installerSha256 === media.installerSha256 && delivery.runtime?.image === release.image.id
    && delivery.runtime.sourceId === source && delivery.image?.id === release.image.id && delivery.image.fingerprint === release.image.fingerprint
    && /^[a-f0-9]{64}$/.test(media.runtimeSha256) && delivery.image.archiveSha256 === media.runtimeSha256
    && delivery.business?.replyVerified && mock(delivery.business.result), '独立离线安装、标准镜像原件或业务回执不符')
  assert.ok(restart.name === hosted.name && restart.source === source && restart.containerId && restart.containerId !== hosted.containerId
    && restart.session?.sessionId === hosted.turn.sessionId && restart.session.requestId === hosted.turn.requestId
    && switched.name === hosted.name && switched.previous === source && switched.source === candidate.sourceId
    && switched.containerId !== restart.containerId, '托管实例重启、会话保留或版本切换回读不符')
}
