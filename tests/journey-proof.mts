import assert from 'node:assert/strict'
import { validSample, validMockAnswer, feedbackSha256, instructionSha256 } from './journey-answer.mts'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { checkpointEvidence } from './journey-checks.mts'
import { journeyAgentId, journeyContract } from './journey-contract.mts'
import { proofPath } from './journey-stage.mts'
import { assertJourneyLayout, verifyJourneyPluginRelease } from './journey-layout.mts'
import { journeyBusinessPluginMedia, verifyJourneyPluginRuntime } from './journey-plugin-runtime.mts'
import type { PluginReleaseMedia } from '../harness-engineering-platform/packages/host/hep-context/contracts/plugin-release-media.ts'
import { verifyWebDirectoryEvidence, type WebScope } from './journey-web-directory.mts'
import { lfxFrozenDirectory } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/lfx-python-path.ts'

export function verifyFrozenCompositionDirectories(installed: any, directoryLayout: any, repositoryPath: string,
  frozenLfxDirectories?: readonly string[]) {
  const firstChecks = installed.checks?.filter((check: any) => check.id === 'initial-install-verification'
    || frozenLfxDirectories === undefined && check.name === '首次启动安装后正式verify取得真实在线身份') ?? []
  const [initial] = firstChecks
  assert.ok(firstChecks.length === 1 && initial?.ok === true && Array.isArray(initial.detail),
    '首次实际安装的组件核验原件缺失或重复')
  const observed = directoryLayout.delegated.filter((row: any) => row?.ownerId === 'frozen-lfx-sources'
    || frozenLfxDirectories === undefined && row?.owner === '冻结组合合同')
    .map(({ path }: { path: string }) => path).sort()
  const prefix = repositoryPath + '/'
  const rows = initial.detail.filter((check: any) => check.id === 'frozen-lfx-sources')
  const expected = frozenLfxDirectories?.map(path => prefix + path).sort() ?? observed
  if (frozenLfxDirectories === undefined && !expected.length && !rows.length) return
  assert.ok(rows.length === 1 && rows[0].status === 'ok' && Array.isArray(rows[0].paths)
    && rows[0].paths.every((path: unknown) => typeof path === 'string'
      && lfxFrozenDirectory.test(path)), '缺少冻结组合合同的实际安装目录检查结果')
  const checked = rows[0].paths.map((path: string) => prefix + path).sort()
  assert.deepEqual(checked, expected, '冻结组合合同的实际安装目录与托管目录扫描记录不一致')
  assert.deepEqual(observed, expected, '托管目录扫描记录与候选冻结组合目录不一致')
}

function verifyWebDirectoryOwners(directoryLayout: any, value: unknown, scope: WebScope) {
  const receipt = verifyWebDirectoryEvidence(value, scope)
  for (const [path, id, label] of [[relative(scope.root, scope.projectWorkspace), 'instance-project-workspace', '实例持久任务文件'],
    [receipt.registration.path, 'instance-task-scratch', '单次业务任务暂存']]) {
    const rows = directoryLayout.delegated.filter((row: any) => row?.path === path)
    assert.ok(rows.length === 1 && (rows[0].ownerId ?? (rows[0].owner === label ? id : undefined)) === id,
      `Web 组件核验目录与安装扫描记录不符：${path}`)
  }
  return receipt
}

function verifyRuntimePlugins(hosted: any, delivery: any, imageId: string, binding?: PluginReleaseMedia) {
  const media = journeyBusinessPluginMedia(binding)
  if (!media) return
  const current = verifyJourneyPluginRuntime(hosted.pluginRuntime, media, { containerId: hosted.containerId, imageId }, '托管运行插件')
  const readonlyHosted = verifyJourneyPluginRuntime(hosted.readonlyWeb?.pluginRuntime, media,
    { containerId: hosted.readonlyWeb?.containerId, imageId }, '托管只读运行插件')
  assert.deepEqual(delivery.hostedPluginRuntime, current, '交付时的托管运行插件与旅程 03 的装载证据不同')
  const standalone = verifyJourneyPluginRuntime(delivery.runtime?.pluginRuntime, media,
    { containerId: delivery.runtime?.id, imageId }, '独立运行插件')
  const readonlyStandalone = verifyJourneyPluginRuntime(delivery.readonlyWeb?.pluginRuntime, media,
    { containerId: delivery.readonlyWeb?.id, imageId }, '独立只读运行插件')
  for (const receipt of [readonlyHosted, standalone, readonlyStandalone]) {
    assert.deepEqual(receipt.packages, current.packages, '托管与独立实际安装文件或插件摘要不同')
  }
}

/** 执行结束和签发时都从阶段原件回读关键业务身份，清理安装副本后仍能复验。 */
export function verifyCoreProof(directory: string, phases: any[], release: any, workspaceId: string,
  { verifyFrozenOwners = false, frozenLfxDirectories, layoutSha256, pluginMedia }: {
    verifyFrozenOwners?: boolean; frozenLfxDirectories?: readonly string[]; layoutSha256?: string; pluginMedia?: PluginReleaseMedia
  } = {}) {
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
  const { program, data, pluginRelease } = installed.journey01Details?.['installation-handoff'] ?? {}
  verifyJourneyPluginRelease(pluginRelease, pluginMedia, '旅程 01 安装交接')
  verifyRuntimePlugins(hosted, delivery, release.image.id, pluginMedia)
  const standaloneRoot = delivery.installation?.target
  assert.ok(typeof program === 'string' && isAbsolute(program) && typeof standaloneRoot === 'string' && isAbsolute(standaloneRoot),
    '目录校验须绑定同批平台安装和独立安装的实体根')
  assertJourneyLayout(hosted.directoryLayout, dirname(program), 'workspace', layoutSha256)
  assertJourneyLayout(delivery.directoryLayout, standaloneRoot, 'standalone', layoutSha256)
  const dataPath = repositoryPathsForLayout(release.directoryLayoutVersion).data
  assert.equal(data, join(dirname(program), dataPath), '旅程数据仓路径与候选目录合同不符')
  assert.match(hosted.name, /^zz-test-[a-z0-9-]+$/)
  const instance = join(data, '.hep/state/instances', hosted.name)
  if (verifyFrozenOwners || frozenLfxDirectories !== undefined) {
    verifyFrozenCompositionDirectories(installed, hosted.directoryLayout, dataPath, frozenLfxDirectories)
  }
  verifyWebDirectoryOwners(hosted.directoryLayout, hosted.directoryRuntime, { root: dirname(program), layout: 'workspace',
    home: join(instance, 'dsh-home'), projectWorkspace: join(instance, 'project-workspace'), containerId: hosted.containerId,
    mounts: hosted.directoryMounts, workspaceWritable: true })
  const readonlyHost = hosted.readonlyWeb
  assert.ok(readonlyHost?.source === hosted.source && readonlyHost.imageId === release.image.id && /^zz-test-[a-z0-9-]+$/.test(readonlyHost.name)
    && readonlyHost.name !== hosted.name && readonlyHost.containerId !== hosted.containerId, '缺少同批独立启动的托管只读 Web')
  const readonlyInstance = join(data, '.hep/state/instances', readonlyHost.name)
  verifyWebDirectoryOwners(hosted.directoryLayout, readonlyHost.directoryRuntime, { root: dirname(program), layout: 'workspace',
    home: join(readonlyInstance, 'dsh-home'), projectWorkspace: join(readonlyInstance, 'project-workspace'), containerId: readonlyHost.containerId,
    mounts: readonlyHost.directoryMounts, workspaceWritable: false })
  const standalone = { root: standaloneRoot, layout: 'standalone' as const, home: join(standaloneRoot, 'harness/dsh-home'),
    projectWorkspace: join(standaloneRoot, 'project-workspace') }
  const writable = verifyWebDirectoryOwners(delivery.directoryLayout, delivery.runtime?.directoryRuntime, { ...standalone,
    containerId: delivery.runtime?.id, mounts: delivery.runtime?.directoryMounts, workspaceWritable: true })
  const readonlyDelivery = delivery.readonlyWeb
  assert.ok(readonlyDelivery?.sourceId === delivery.runtime.sourceId && readonlyDelivery.image === release.image.id && readonlyDelivery.id !== delivery.runtime.id,
    '缺少同一独立安装重新启动的只读 Web')
  assertJourneyLayout(readonlyDelivery.directoryLayout, standaloneRoot, 'standalone', layoutSha256)
  const readonly = verifyWebDirectoryOwners(readonlyDelivery.directoryLayout, readonlyDelivery.directoryRuntime, { ...standalone,
    containerId: readonlyDelivery.id, mounts: readonlyDelivery.directoryMounts, workspaceWritable: false })
  assert.deepEqual(readonly.registration, writable.registration, '独立只读 Web 的暂存登记不是原登记')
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
  assert.ok(feedback.feedbackSha256 === feedbackSha256 && candidate.feedbackSha256 === feedbackSha256
    && candidate.instructionSha256 === instructionSha256, '反馈内容与候选指令未绑定')
  assert.ok(feedback.feedbackId && feedback.preview && feedback.sessionId === hosted.turn.sessionId
    && candidate.feedbackId === feedback.feedbackId && candidate.parent === original && candidate.commit !== original
    && /^[a-f0-9]{40}$/.test(candidate.commit) && candidate.sourceId === prefix + '@' + candidate.commit, '反馈与候选父版不符')
  for (const originalReply of [feedback, restart.session]) {
    assert.ok(hosted.turn.messageId && ['messageId', 'sessionId', 'requestId', 'replySha256'].every(key =>
      originalReply?.[key] === hosted.turn[key]), '反馈或恢复未绑定原始答复')
  }
  assert.ok([baseline, regression].every(item => item.image === release.image.id && item.imageFingerprint === release.image.fingerprint)
    && [hosted, variant, switched, restart].every(item => item.imageId === release.image.id)
    && [hosted, variant, switched].every(item => item.turn.imageId === item.imageId), '阶段运行镜像与本批次不一致')
  assert.ok([baseline, regression].every(item => /^[a-f0-9]{64}$/.test(item.candidateSha256))
    && baseline.candidateSha256 !== regression.candidateSha256
    && candidate.platformDigest === 'sha256:' + regression.candidateSha256, '业务候选摘要与评测原件不一致')
  assert.ok([hosted, switched].every(item => item.turn.invocation === 'invoked'
    && validMockAnswer(item.turn, item.turn.replySha256)
    && /^[0-9a-f]{64}$/.test(item.turn.replySha256)) && switched.turn.disclosed === true,
  '缺少目标模型调用或候选可见来源声明')
  assert.ok([baseline, regression].every(item => validSample({ ...item, state: item.reviewState })) && regression.actual.disclosed
    && regression.disclosureChange === (baseline.actual.disclosed ? '保持' : '改善'), '未通过完整复核或模拟来源判定')
  for (const sample of [baseline, regression]) assert.deepEqual(sample.actual.route, config.selection)
  assert.ok(baseline.source === source && regression.source === candidate.sourceId && baseline.runId
    && regression.runId && baseline.runId !== regression.runId && regression.baselineRunId === baseline.runId
    && baseline.casesSha256 && baseline.casesSha256 === regression.casesSha256 &&
    [baseline, regression].every(item => item.caseId === edit.evaluation.authoredCase.id && item.verdict === 'passed'
      && item.evaluationSha256 === edit.evaluation.sha256 && mock(item.actual?.mock) && item.actual?.route?.model === config.selection.model),
  '基线与候选未在同一用例上完成真实模型和 Mock 查询')
  assert.ok(variant.parent === candidate.sourceId && variant.source.startsWith(prefix + '/variants/' + variant.variantId + '@')
    && variant.turn.modelCalls === 0 && variant.turn.invocation === 'none' && variant.turn.workflowReceiptSha256, '低算力变体缺少运行证据')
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
