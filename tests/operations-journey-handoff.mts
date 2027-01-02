import assert from 'node:assert/strict'
import { repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { businessIdentity } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { CODE_ONLY_MODEL, CODE_ONLY_PROVIDER, isCodeOnlyModelRoute } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/workflow-model-route.ts'
import { selectRelease } from './deploy.mts'
import { operationsContinuationProofs, readOperationsContinuation } from './operations-journey-evidence.mts'
import { deliveryJourneyCheckpoints, readDeliveryHandoff } from './delivery-journey-handoff.mts'
import { checkpointEvidence, readConfigurationHandoff, readPassedJourneyReport, scopedDriverCheckpoints, type CheckpointReceipt, type ResultState } from './journey-checks.mts'
import { journeyAgentId, journeyContract } from './journey-deep.mts'
import { componentAssetStages, componentExtensionPlugin, readComponentAssetPlan } from './operations-journey-component-observer.mts'
import { codeOnlyAssetReplyMatches, confirmCodeOnlyAssetTurn } from './instance-journey-native.mts'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const mockServer = 'ai-soc-master'
const mockTool = 'get_soc_asset_by_asset_id'
const mockName = `mcp__${mockServer}__${mockTool}`
export const operationsTraceFile = 'business-native-trace.json'
export const operationsObservationFile = 'delivery-observation.json'
export const componentUpdateObservationFile = 'component-updates-observation.json'
export const componentUpdateCheckpoint = 'offline-component-updates'
export const operationsFeedbackFile = 'operations-feedback.json'
export const operationsFeedbackInputFile = 'feedback-input.json'
export const operationsFeedbackArchiveFile = 'feedback-selected-trace.json'
const componentUpdateBlockedReason = '已核对两仓独立更新和冷启动，尚缺业务更新目标资产的实际运行装载回执'

const missingOperationsEvidence: Record<(typeof journeyContract)[10]['checkpoints'][number]['id'], string> = {
  'business-and-observation': '仍需回查正式交付实例的实际装载与交付后独立只读业务 Trace',
  'lifecycle-and-sessions': '缺少同一交付实例启停、重启、重载、删除再建和原生会话恢复的操作回执',
  'configuration-isolation': '缺少同一交付实例变更模型与 MCP 前后实际生效范围、已有会话和在途请求的对照',
  'recover-and-offline-image': '缺少同一交付批次的故障恢复、离线镜像导入、切换及实际回退回执',
  'offline-component-updates': '未提供同批两仓离线更新及实际装载证据',
  'operations-feedback': '仍需回查正式运行代次、独立业务回复及用户所选轮次的原生反馈',
}

export function operationsPendingCheckpoints(): CheckpointReceipt[] {
  return journeyContract[10].checkpoints.map(({ id }) => ({ id, state: 'blocked', reason: missingOperationsEvidence[id] }))
}

export function readOperationsHandoff(root: string, file: string) {
  const { path, runId, report, phase, directory, reportRoot, sha256: reportSha256 } = readPassedJourneyReport(root, file, '10')
  const parent = report.deliveryHandoff
  if (typeof parent?.report !== 'string' || !parent.report || resolve(reportRoot, parent.report) === path) {
    throw new Error('旅程 10 报告缺少正式 08 或 09 交接')
  }
  const source = readDeliveryHandoff(reportRoot, parent.report)
  const { releaseId, archiveSha256, workspaceId, environment } = source
  if (parent.sha256 !== source.sha256 || parent.runId !== source.runId || parent.releaseId !== releaseId
    || parent.archiveSha256 !== archiveSha256 || parent.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 10 引用的上游报告或同批工作区身份发生变化')
  }
  const { checkpoints, delivery } = deliveryJourneyCheckpoints(directory, source, 'pass')
  const evidence = new Map<string, Buffer>()
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((item: CheckpointReceipt) => item.id === check.id)
    if (!isDeepStrictEqual(recorded?.evidence, check.evidence)) throw new Error(`旅程 10 检查 ${check.id} 的交接证据与原始回执不同`)
    for (const name of check.evidence ?? []) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (sha256(bytes) !== report.evidenceSha256?.[name]) {
        throw new Error(`旅程 10 交付证据的 SHA-256 摘要不一致：${name}`)
      }
      evidence.set(name, bytes)
    }
  }
  if (!delivery || evidence.size !== Object.keys(report.evidenceSha256 ?? {}).length) {
    throw new Error('旅程 10 缺少两种交付方式的正式运维回执')
  }
  const regression = source.source.source
  const harness = regression.source.source.source
  const { data, program } = harness.source.instance
  const { installation, installationEvidence } = harness.source.source.source
  const capabilities = JSON.parse(evidence.get('delivery/model-and-mcp.json')!.toString('utf8'))
  const rollback = JSON.parse(evidence.get('delivery/rollback-and-handoff.json')!.toString('utf8'))
  const redeployment = rollback.hosted.redeployed
  const redeployed = redeployment.business
  const { id: agentId } = businessIdentity(source.selection.version.sourceId)
  const codeOnly = source.selection.computeRoute === 'code-only'
  const deliveredAt = typeof report.finishedAt === 'string' ? Date.parse(report.finishedAt) : NaN
  assert.ok(Number.isFinite(deliveredAt), '旅程 10 缺少有效的交付完成时间')
  const model = (receipt: any) => codeOnly ? { provider: CODE_ONLY_PROVIDER, name: CODE_ONLY_MODEL }
    : { provider: receipt.model.provider as string, name: receipt.model.name as string }
  const readOnlyMock = (receipt: any) => receipt.mcp.server === mockServer
    && [mockTool, mockName].includes(receipt.mcp.tool) && receipt.mcp.readOnly === true
  const hostedBusiness = (agentId === journeyAgentId || agentId.startsWith('zz-test-')) && readOnlyMock(capabilities.hosted)
    ? { agentId, sessionId: redeployed.sessionId as string, requestId: redeployed.requestId as string,
      model: model(capabilities.hosted), deliveredAt,
      entry: redeployment.gatewayUrl as string | undefined,
      original: redeployment.original as { hosted: string, operation: string } | undefined }
    : undefined
  const standalone = rollback.standalone.redeployed.business
  const standaloneBusiness = { agentId, sessionId: standalone.sessionId as string, requestId: standalone.requestId as string,
    model: model(capabilities.standalone), deliveredAt }
  return { path, runId, releaseId, archiveSha256, workspaceId, environment, sha256: reportSha256,
    selection: source.selection, delivery, hostedBusiness, standaloneBusiness, standaloneRecoverySha256: rollback.observations?.standalone as string | undefined,
    platform: { base: harness.development.environment.base, data, program,
      mcpRevision: harness.development.environment.mcpRevision },
    installBatch: { archive: installation.release.archive as string, arch: installation.arch as string,
      evidence: installationEvidence, root: installation.paths.installation as string,
      browserImage: installation.install.browserTools?.id as string | undefined,
      repositories: installation.release.repositories as Record<string, { commit: string }> } }
}

type OperationsHandoff = ReturnType<typeof readOperationsHandoff>
type ExecutedCommand = { label: string; executable: string; args: string[]; log: string; code: number | null }
type ComponentEvidenceIdentity = Pick<OperationsHandoff, 'archiveSha256' | 'releaseId' | 'workspaceId' | 'environment' | 'installBatch'>
const commitPattern = /^[a-f0-9]{40}$/
const digestPattern = /^[a-f0-9]{64}$/
const componentNames = ['business-agents', 'harness-engineering-platform-data'] as const
const repositoryKeys = ['platform', 'platform_manager_dsh_home', 'data', 'business_agents'] as const

function parseCommandReceipt(raw: string) {
  try { return JSON.parse(raw) }
  catch {
    const offset = raw.lastIndexOf('\n{')
    if (offset < 0) throw new Error('离线更新原始命令没有 JSON 回执')
    return JSON.parse(raw.slice(offset + 1))
  }
}

type RetentionStage = { name: string; verification: string; eventCount: number }

/** 冷启动和回滚均以原生会话原件复核已有记录，随组件回执输出文件摘要。 */
export function readComponentSessionRetention(directory: string, installation: string | undefined,
  session: { id: string; title: string }, stages: readonly RetentionStage[]) {
  assert.ok(typeof session.id === 'string' && session.id.startsWith('session-')
    && typeof session.title === 'string' && session.title.length > 0 && stages.length > 0, '组件更新缺少原生会话身份或阶段')
  const baseline = 'session-events-before.json'
  const read = (root: string, path: string) => {
    const bytes = readFileSync(checkpointEvidence(root, path))
    const events = JSON.parse(bytes.toString('utf8'))
    assert.ok(Array.isArray(events) && events.length > 0 && events.every((event, index) =>
      Number.isSafeInteger(event?.seq) && (index === 0 || events[index - 1].seq < event.seq))
      && events.some(event => event.type === 'session/title' && event.data?.title === session.title), `组件更新原生会话事件异常：${path}`)
    return { sha256: sha256(bytes), events, indexed: new Map(events.map(event => [event.seq, event])) }
  }
  const before = read(directory, baseline)
  const original = installation ? read(installation, baseline) : undefined
  assert.ok(!original || original.events.every(event => isDeepStrictEqual(before.indexed.get(event.seq), event)),
    '组件演练前会话没有保留原安装事件')
  const seen = new Set<number>()
  const receipts = stages.map(({ name, verification, eventCount }) => {
    const match = /^deployment-verify-(\d+)$/.exec(verification)
    const ordinal = match ? Number(match[1]) + 1 : Number.NaN
    assert.ok(Number.isSafeInteger(ordinal) && !seen.has(ordinal), `组件阶段的原生会话证据序号无效或重复：${name}`)
    seen.add(ordinal)
    const file = `session-events-${ordinal}.json`
    const observed = read(directory, file)
    assert.equal(observed.events.length, eventCount, `组件阶段原生会话事件数量不符：${name}`)
    assert.ok(before.events.every(event => isDeepStrictEqual(observed.indexed.get(event.seq), event)), `组件阶段没有保留会话基线：${name}`)
    return { name, file, sha256: observed.sha256, eventCount }
  })
  return { sessionId: session.id, beforeSha256: before.sha256, ...(original ? { originalBaselineSha256: original.sha256 } : {}), stages: receipts }
}

/** 正式运维阶段复核同批安装介质和实际执行日志。Git 推进只证明候选写入。 */
export function readComponentUpdateEvidence(root: string, file: string, expected: ComponentEvidenceIdentity) {
  const path = resolve(root, file), directory = dirname(path)
  const bytes = readFileSync(checkpointEvidence(directory, 'result.json'))
  if (path !== checkpointEvidence(directory, 'result.json')) throw new Error('组件更新证据须指向隔离安装原始 result.json')
  const report = JSON.parse(bytes.toString('utf8'))
  const { installBatch, releaseId, archiveSha256, workspaceId, environment } = expected
  const release = selectRelease(root, installBatch.archive, installBatch.arch)
  const requireEvidence = (ok: unknown, message: string) => { if (!ok) throw new Error(message) }
  const checked = (name: string) => report.checks?.find((item: { name: string; ok: boolean }) => item.name === name && item.ok === true)
  const resume = report.resume_components
  const source = resume ? readConfigurationHandoff(root, resume.report) : undefined
  const installationReport = source?.installation ?? report
  const installedCheck = (name: string) => installationReport.checks?.find((item: { name: string; ok: boolean }) => item.name === name && item.ok === true)
  if (source) {
    const handoff = installationReport.journey01Details?.['installation-handoff']
    const database = installationReport.journey01Details?.['database-recovery']
    requireEvidence(resume.reportSha256 === source.sha256 && resume.runId === source.runId && source.releaseId === releaseId
      && source.archiveSha256 === archiveSha256 && source.workspaceId === workspaceId && source.environment === environment
      && resume.workspaceId === workspaceId && resume.installationEvidence === source.installationEvidence
      && resume.installationSha256 === sha256(readFileSync(source.installationEvidence))
      && resume.platform?.before?.base === handoff?.base && resume.platform?.after?.base === handoff?.base
      && Number.isSafeInteger(resume.platform?.before?.pid) && Number.isSafeInteger(resume.platform?.after?.pid)
      && typeof resume.platform?.before?.birth === 'string' && Boolean(resume.platform.before.birth)
      && typeof resume.platform?.after?.birth === 'string' && Boolean(resume.platform.after.birth)
      && (!(resume.platform.before.pid === resume.platform.after.pid) || resume.platform.before.birth !== resume.platform.after.birth)
      && resume.postgres?.project === handoff?.postgresProject && resume.postgres?.container === database?.container
      && resume.postgres?.volume === database?.volume && resume.postgres?.image === database?.image,
    '继续更新结果未绑定正式 01 安装、同一 PostgreSQL 或实际冷启动')
  }
  requireEvidence(report.state === 'pass' && report.release?.explicit === true && report.release.id === releaseId
    && report.release.archive === release.archive && report.arch === installBatch.arch
    && release.manifest.id === releaseId && release.snapshot.environment === environment && release.artifact.sha256 === archiveSha256
    && installationReport.release?.archive === release.archive && installedCheck('ZIP摘要同时匹配发布清单和随包sha256')?.detail?.sha256 === archiveSha256
    && digestPattern.test(archiveSha256) && Array.isArray(report.commands), '离线组件报告与正式发布 ZIP、环境或真实安装回执不符')
  requireEvidence([...repositoryKeys, 'workspace'].every(key => {
    const revision = installBatch.repositories[key]?.commit
    return commitPattern.test(revision) && revision === release.manifest.repositories?.[key]?.commit
      && revision === report.release.repositories?.[key]?.commit && installedCheck(`ZIP内 ${key} 与选定发布批次匹配`)
  }), '离线组件报告缺少与原发布一致的源码基线')
  const { installation, program, data, manager } = report.paths ?? {}
  const paths = repositoryPathsForLayout(release.snapshot.directoryLayoutVersion)
  requireEvidence(installation === (source ? installationReport.paths.installation : join(directory, 'home', 'hep-lab'))
    && program === join(installation, 'harness-engineering-platform')
    && data === join(installation, paths.data)
    && manager === join(installation, 'platform-manager-dsh-home') && report.install?.status === 'installed'
    && report.install.prefix === program && report.install.dataRoot === data && report.install.installationRoot === installation
    && report.install.prepare === 'ok' && installedCheck('正式外部安装器完整离线准备且未配置自启动')
    && installedCheck('Docker镜像事件连续采集完整结束') && installedCheck('完整连续采集期间未观察到包内镜像pull'), '缺少同次真实私有安装及离线核验')

  const commands: ExecutedCommand[] = report.commands
  const logHashes: Record<string, string> = {}
  const log = (command: ExecutedCommand) => {
    const expectedName = `commands/${String(commands.indexOf(command) + 1).padStart(3, '0')}-${command.label}.log`
    requireEvidence(command.log === expectedName, '原始命令证据路径与执行序号不符')
    const raw = readFileSync(checkpointEvidence(directory, expectedName))
    requireEvidence(raw.length > 0, '原始命令证据为空')
    logHashes[expectedName] = sha256(raw)
    return raw.toString('utf8')
  }
  const install = (installationReport.commands as ExecutedCommand[]).find(command => command.label === 'offline-install')
  requireEvidence(install?.code === 0 && install.executable === '/bin/bash' && install.args[0] === release.installer
    && install.args.includes('--archive') && install.args[install.args.indexOf('--archive') + 1] === release.archive
    && isDeepStrictEqual(installationReport.install, report.install), '缺少同一发布介质的安装器实际执行记录')
  if (source) {
    const originalLog = checkpointEvidence(dirname(source.installationEvidence), install!.log)
    const logBytes = readFileSync(originalLog)
    requireEvidence(resume.installCommandLog === originalLog && resume.installCommandLogSha256 === sha256(logBytes)
      && isDeepStrictEqual(parseCommandReceipt(logBytes.toString('utf8')), report.install), '正式 01 安装命令原始日志与继续更新不一致')
  } else {
    requireEvidence(isDeepStrictEqual(parseCommandReceipt(log(install!)), report.install), '缺少同一发布介质的安装器实际执行日志')
  }

  const roots = [program, manager, data, join(installation, paths.business_agents)]
  const sessionStages: RetentionStage[] = []
  const verifyComponent = (component: typeof componentNames[number]) => {
    const status = report.component_updates?.[component], stage = `${component}独立更新`, label = `component-${component}`
    const index = component === 'business-agents' ? 3 : 2
    const actions = commands.filter(command => command.label === label)
    requireEvidence(actions.length === 4 && actions.every(command => command.executable === join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
      && isDeepStrictEqual(command.args.slice(0, 4), ['update', '--component', component, '--json'])), `缺少 ${component} 实际更新命令`)
    const [rejected, preview, applied, rollback] = actions
    const bundle = applied.args[5]
    requireEvidence(rejected.code !== null && rejected.code !== 0 && log(rejected).trim() && checked(`${stage}拒绝损坏介质`)
      && isDeepStrictEqual(rejected.args.slice(4), ['--bundle', join(directory, `invalid-${component}.zip`)])
      && digestPattern.test(status?.bundle_sha256) && Boolean(bundle) && isDeepStrictEqual(preview.args.slice(4), ['--bundle', bundle, '--dry-run'])
      && isDeepStrictEqual(applied.args.slice(4), ['--bundle', bundle]) && isDeepStrictEqual(rollback.args.slice(4), ['--rollback']), `缺少 ${component} 损坏介质、预检、应用或回滚原始命令`)
    for (const [command, receipt, outcome] of [[preview, status.preview, 'planned'], [applied, status.applied, 'applied'], [rollback, status.rolledBack, 'rolled-back']] as const) {
      requireEvidence(command.code === 0 && receipt?.component === component && receipt.status === outcome && digestPattern.test(receipt.generation)
        && isDeepStrictEqual(parseCommandReceipt(log(command)), receipt), `${component} ${outcome} 与原始更新回执不符`)
    }
    requireEvidence(status.before !== status.after && status.preview.previous_commit === status.before && status.preview.applied_commit === status.after
      && status.preview.generation === status.applied.generation && status.applied.previous_commit === status.before
      && status.applied.applied_commit === status.after && status.rolledBack.previous_commit === status.after
      && status.rolledBack.applied_commit === status.before, `${component} 实际提交与预检、应用或回滚不一致`)
    for (const [position, key] of repositoryKeys.entries()) {
      const revision = installBatch.repositories[key].commit
      const observed = commands.filter(command => command.label === `${label}-git-${position}`)
      requireEvidence(observed.length === 4 && observed.every(command => command.code === 0 && command.executable === 'git'
        && isDeepStrictEqual(command.args, ['-C', roots[position], 'rev-parse', 'HEAD']))
        && isDeepStrictEqual(observed.map(command => log(command).trim()), [revision, revision, position === index ? status.after : revision, revision])
        && (position !== index || status.before === revision && commitPattern.test(status.after)), `${component} 更新或回滚改变了非目标仓或基线提交`)
    }
    const start = commands.indexOf(rejected), end = commands.indexOf(rollback)
    const before = commands.slice(0, start).findLast(command => command.label === 'platform-status')
    const observed = [...commands.slice(commands.indexOf(applied), end).filter(command => command.label === 'platform-status'),
      commands.slice(end + 1).find(command => command.label === 'platform-status')]
    const stages = component === 'business-agents' ? ['在线', '冷启动', '回滚冷启动'] : ['在线', '冷启动', '扩展激活后', '回滚冷启动']
    requireEvidence(before?.code === 0 && observed.length === stages.length && checked(`${stage}保留原核心启动绑定`), `缺少 ${component} 平台进程或启动绑定证据`)
    const startup = parseCommandReceipt(log(before!))
    const states = observed.map((command, position) => {
      const observation = stage + stages[position]
      requireEvidence(command?.code === 0 && command.executable === join(program, 'packages/tooling/hep-deploy/platform-support/hep')
        && isDeepStrictEqual(command.args, ['platform', 'status', '--json']), `缺少 ${observation} 实际状态命令`)
      const live = parseCommandReceipt(log(command!))
      const probe = commands[commands.indexOf(command!) + 1]
      const recorded = checked(`${observation}状态属于本次安装且就绪`)?.detail
      const sessionCheck = checked(`${observation}原生标题事件及已有事件保持`)
      requireEvidence(live.status === 'running' && live.programRoot === program && live.dataRoot === data
        && Number.isSafeInteger(live.pid) && live.pid > 0 && typeof live.birth === 'string' && live.birth && recorded?.pid === live.pid
        && probe?.code === 0 && /^deployment-verify-\d+$/.test(probe.label) && probe.executable === join(program, 'packages/tooling/hep-deploy/platform-support/hep')
        && isDeepStrictEqual(probe.args, ['deploy', 'verify', '--prefix', program, '--data-root', data, '--url', live.publicUrl || live.url, '--json'])
        && parseCommandReceipt(log(probe)).onlineVerified === true && checked(`${observation}私有安装密码认证`)
        && checked(`${observation}真实清单RPC绑定私有数据根`) && sessionCheck, `缺少 ${observation} 实际启动、登录、核心 RPC 或会话保留证据`)
      sessionStages.push({ name: observation, verification: probe.label, eventCount: sessionCheck.detail?.events })
      return { pid: live.pid, birth: live.birth, ...(live.dataExtensionGeneration ? { dataExtensionGeneration: live.dataExtensionGeneration } : {}) }
    })
    requireEvidence(startup.pid === states[0].pid && startup.birth === states[0].birth
      && states.slice(1).every((live, position) => live.pid !== states[position].pid || live.birth !== states[position].birth)
      && states[1].dataExtensionGeneration === startup.dataExtensionGeneration
      && states.at(-1)?.dataExtensionGeneration === startup.dataExtensionGeneration
      && (component === 'business-agents' || states[2].dataExtensionGeneration === status.applied.generation), `${component} 在线保留、真实冷启动或扩展代次与预期不符`)
    return { component, before: status.before, after: status.after, bundleSha256: status.bundle_sha256, states }
  }
  const components = componentNames.map(verifyComponent)
  if (source) {
    const first = components[0].states[0], final = components.at(-1)!.states.at(-1)!
    requireEvidence(first.pid === resume.platform.before.pid && first.birth === resume.platform.before.birth
      && final.pid === resume.platform.after.pid && final.birth === resume.platform.after.birth,
    '继续组件更新所记录的前后实际进程与命令回执不一致')
  }
  requireEvidence(report.session_id === installationReport.session_id && report.session_title === installationReport.session_title,
    '组件更新的原生会话身份与安装证据不一致')
  const sessionRetention = readComponentSessionRetention(directory, source ? dirname(source.installationEvidence) : undefined,
    { id: report.session_id, title: report.session_title }, sessionStages)
  let assets
  if (report.component_asset_plan) {
    requireEvidence(Boolean(source), '实际组件标记验收须接续正式 01 私有安装')
    const planPath = report.component_asset_plan.path
    requireEvidence(typeof planPath === 'string' && resolve(planPath) === planPath
      && sha256(readFileSync(checkpointEvidence(dirname(planPath), basename(planPath)))) === report.component_asset_plan.sha256,
    '组件标记计划与已记录的实际执行输入不同')
    const plan = readComponentAssetPlan(root, planPath, source!)
    requireEvidence(components[0].after === plan.business.commit && components[0].bundleSha256 === plan.business.sha256
      && components[1].after === plan.data.commit && components[1].bundleSha256 === plan.data.sha256
      && components[1].states[2].dataExtensionGeneration === plan.data.generation, '组件标记证据与实际更新介质、提交或扩展激活代次不一致')
    const stageStatus = [resume.platform.before, components[0].states[1], components[0].states[2],
      components[1].states[1], components[1].states[2], components[1].states[3]]
    const observationHashes: Record<string, string> = {}
    const readAsset = (file: string) => {
      const raw = readFileSync(checkpointEvidence(directory, file))
      observationHashes[file] = sha256(raw)
      return JSON.parse(raw.toString('utf8'))
    }
    const initial = readAsset('component-asset-before.json')
    const { original } = plan
    let mounted
    for (const [index, stage] of componentAssetStages.entries()) {
      const proof = index === 0 ? initial : readAsset(`component-asset-${stage}.json`)
      const live = stageStatus[index]
      requireEvidence(proof.stage === stage && proof.releaseId === releaseId && proof.workspaceId === workspaceId && proof.sourceReportSha256 === source!.sha256
        && proof.platform?.pid === live.pid && proof.platform?.birth === live.birth && proof.platform?.base === resume.platform.before.base
        && proof.businessCommit === (stage === 'business-cold' ? plan.business.commit : components[0].before)
        && proof.dataCommit === (stage === 'data-before-activation' || stage === 'data-activated' ? plan.data.commit : components[1].before)
        && isDeepStrictEqual(proof.original, initial.original) && proof.original?.name === original.name && proof.original?.source === original.source
        && proof.original?.runtimeId === original.containerId && proof.original?.homeIdentity === original.homeIdentity
        && proof.original?.sessionId === original.sessionId && proof.original?.requestId === original.requestId
        && proof.original?.traceSha256 === original.traceSha256 && proof.original?.eventCount === plan.events.length,
      `${stage} 组件观测与本次原生会话、实际进程或仓库状态不一致`)
      if (stage === 'data-activated') {
        requireEvidence(proof.extension?.generation === plan.data.generation && proof.extension.markerSha256 === plan.data.markerSha256
          && proof.extension.plugin === componentExtensionPlugin(data, plan.data.generation),
        '数据扩展制品未绑定实际激活目录和标记字节')
      } else {
        requireEvidence(proof.extension?.markerSha256 === null && isDeepStrictEqual(proof.extension, initial.extension), '回滚或激活前的运行扩展与原安装不一致')
      }
      if (stage === 'business-cold') {
        const intent = readAsset('component-business-create-intent.json')
        const cleanup = readAsset('component-business-cleanup.json')
        mounted = proof.mounted
        requireEvidence(mounted?.source === `business:security-operations-expert@${plan.business.commit}` && mounted?.image === original.image
          && digestPattern.test(mounted.runtimeId) && digestPattern.test(mounted.loadedDigest?.replace(/^sha256:/, ''))
          && mounted.mount === '/work/harness/workspace' && mounted.path === '/work/harness/workspace/HEP-J11-OFFLINE-ACCEPTANCE.md'
          && mounted.sha256 === plan.business.markerSha256 && intent.workspaceId === workspaceId && intent.source === mounted.source
          && intent.image === mounted.image && intent.operation === 'create' && intent.operation_id === mounted.creation?.operation_id
          && /^zz-test-11-component-[a-f0-9]{8}$/.test(intent.name) && intent.name === mounted.creation?.name
          && cleanup.operation === 'delete' && cleanup.name === intent.name && cleanup.source === mounted.source && cleanup.removed === true,
        '业务组件未在实际容器只读挂载中回读，或同次试验实例未清理')
      }
    }
    assets = { original: initial.original, mounted, extensionGeneration: plan.data.generation, observationSha256: observationHashes }
  }
  return { archiveSha256, releaseId, environment, reportPath: path, reportSha256: sha256(bytes), components, commandLogSha256: logHashes, sessionRetention,
    ...(assets ? { assets } : {}),
    ...(source ? { installationReportSha256: source.sha256, installationSha256: resume.installationSha256,
      installCommandLogSha256: resume.installCommandLogSha256, workspaceId } : {}) }
}

export function componentUpdateReceipt(observation?: ReturnType<typeof readComponentUpdateEvidence>, reason?: string): CheckpointReceipt {
  const passed = Boolean(observation?.assets) && !reason
  return { id: componentUpdateCheckpoint, state: passed ? 'pass' : 'blocked',
    ...(!passed ? { reason: reason ?? (observation ? componentUpdateBlockedReason : '未提供同批两仓离线更新及实际装载证据') } : {}),
    ...(observation ? { evidence: [componentUpdateObservationFile] } : {}) }
}

type Business = NonNullable<OperationsHandoff['hostedBusiness']>
type NativeEvent = { type: string, seq: number, time: number, data?: any }
type TraceObservation = { requestId: string; beginSequence: number; endSequence: number; startedAt: number; completedAt: number;
  callId: string; inheritedHeaderSequence?: number; modelCalls?: 0; modelReceiptSha256?: string; workflowReceiptSha256?: string }

function mockReceipt(value: unknown): boolean {
  if (typeof value === 'string') {
    try { return mockReceipt(JSON.parse(value)) } catch { return false }
  }
  if (!value || typeof value !== 'object') return false
  const object = value as Record<string, unknown>
  const data = object.data as { assetId?: unknown; hostname?: unknown } | undefined
  return (object.code === 200 && object.simulated === true && object.sideEffect === false
    && data?.assetId === 9106 && data?.hostname === 'mock-app') || Object.values(object).some(mockReceipt)
}

function inspectCodeOnlyOperationsTurn(body: NativeEvent[], sessionId: string, events: NativeEvent[]) {
  try {
    const { tool, modelReceiptSha256, workflowReceiptSha256 } = confirmCodeOnlyAssetTurn(body, sessionId, events)
    const reply = body.findLast(event => event.type === 'assistant/message' && event.seq > tool.resultSequence)
    const content = reply?.data?.message?.content ?? reply?.data?.content
    if (!Array.isArray(content) || reply?.data?.interrupted) return
    const text = content.filter(part => part?.type === 'text').map(part => part.text).join('\n')
    if (codeOnlyAssetReplyMatches(text, tool)) return { callId: tool.callId, modelCalls: 0 as const, modelReceiptSha256, workflowReceiptSha256 }
  } catch { /* 未取得完整的本地图、模型用量及真实工具回执。 */ }
}

/** 回查固定只读任务的原生轮次，要求交付后有独立的成功请求。 */
export function observeOperationsTrace(events: NativeEvent[], business: Business, options: { feedbackReadback?: true } = {}) {
  if (!Array.isArray(events) || !events.length || events.some((event, index) => !event || typeof event.type !== 'string'
    || !Number.isSafeInteger(event.seq) || !Number.isFinite(event.time) || index > 0 && event.seq <= events[index - 1].seq)) {
    throw new Error('旅程 11 原生 Trace 缺失或事件顺序异常')
  }
  const codeOnly = isCodeOnlyModelRoute({ provider: business.model.provider, model: business.model.name })
  const requested = (event: NativeEvent) => event.type === 'user/message' && typeof event.data?.source?.rpcId === 'string'
  const modelMatches = (config: { provider?: string, model?: string } | undefined) =>
    config?.provider === business.model.provider && config?.model === business.model.name
  const inspect = (begin: NativeEvent, reference?: { reasoningEffort?: string }): TraceObservation | undefined => {
    const end = events.find(event => event.seq > begin.seq && event.type === 'turn/end')
    if (end?.data?.reason?.kind !== 'completed' || end.time < begin.time) return undefined
    const body = events.filter(event => event.seq > begin.seq && event.seq < end.seq)
    if (body.some(requested)) return undefined
    const span = { requestId: begin.data.source.rpcId as string, beginSequence: begin.seq, endSequence: end.seq,
      startedAt: begin.time, completedAt: end.time }
    if (codeOnly) {
      const local = inspectCodeOnlyOperationsTurn(body, business.sessionId, events)
      return local && { ...span, ...local }
    }
    const headers = body.filter(event => event.type === 'request/header')
    // DSH 只在首次调用、请求配置变化或新请求序列时追加请求头。同一会话的其余请求沿用最新快照。
    const inherited = reference && !headers.length
      ? events.findLast(event => event.seq < begin.seq && event.type === 'request/header') : undefined
    const modelHeaders = inherited ? [inherited] : headers
    if (!modelHeaders.length || modelHeaders.some(event => {
      const config = event.data?.header?.config
      return !modelMatches(config) || reference && config?.reasoningEffort !== reference.reasoningEffort
    })) return undefined
    const context = inherited && events.findLast(event => event.seq < begin.seq && event.type === 'request/context')
    if (context && !modelMatches(context.data)
      || body.some(event => event.type === 'request/context' && !modelMatches(event.data))) return undefined
    const calls = body.filter(event => event.type === 'tool/call')
    const results = body.filter(event => event.type === 'tool/result')
    if (calls.length !== results.length || new Set(calls.map(event => event.data?.callId)).size !== calls.length) return undefined
    const assets = calls.filter(event => event.data?.name === mockName)
    if (assets.length !== 1 || !options.feedbackReadback && calls.length !== 1) return undefined
    const callArguments = (event: NativeEvent) => {
      const value = event.data?.arguments
      try { return typeof value === 'string' ? JSON.parse(value) : value } catch { return undefined }
    }
    const lookupResult = (event: NativeEvent) => {
      if (typeof event.data?.callId !== 'string' || !event.data.callId) return undefined
      const matches = results.filter(result => result.seq > event.seq && result.data?.message?.toolCallId === event.data.callId && !result.data.message.isError)
      return matches.length === 1 ? matches[0] : undefined
    }
    for (const item of calls) {
      if (item === assets[0]) continue
      const args = callArguments(item)
      const name = item.data?.name
      if (!lookupResult(item) || !(name === 'skill' && /^zz-test-j04-[a-f0-9]{12}$/.test(args?.name ?? '')
        && isDeepStrictEqual(args, { name: args.name })
        || ['list_mcp_resources', 'list_mcp_resource_templates'].includes(name)
          && isDeepStrictEqual(args, { server: 'journey-test-soc-readonly' }))) return undefined
    }
    const call = assets[0].data
    const result = lookupResult(assets[0])
    const message = result?.data?.message
    const args = callArguments(assets[0])
    if (!result || !isDeepStrictEqual(args, { assetId: 9106 }) || message?.toolCallId !== call.callId || !mockReceipt(message)) return undefined
    const reply = body.filter(event => event.type === 'assistant/message' && event.seq > result.seq)
      .flatMap(event => event.data?.message?.content ?? event.data?.content ?? [])
      .filter(item => item.type === 'text').map(item => item.text).join('\n')
    if (!reply.includes('9106') || !reply.includes('mock-app') || !/模拟|mock/i.test(reply.replace(/mock-app/g, ''))) return undefined
    return { ...span, callId: call.callId as string,
      ...(inherited ? { inheritedHeaderSequence: inherited.seq } : {}) }
  }
  const anchor = events.filter(event => requested(event) && event.data.source.rpcId === business.requestId)
  const delivered = anchor.length === 1 ? inspect(anchor[0]) : undefined
  if (!delivered || delivered.completedAt > business.deliveredAt) throw new Error('原生 Trace 与旅程 10 交付请求或已核对的只读 Mock 结果不一致')
  const verifiedHeader = events.findLast(event => event.type === 'request/header' && event.seq > delivered.beginSequence && event.seq < delivered.endSequence)
  const current = events.filter(event => requested(event) && event.time > business.deliveredAt && event.seq > delivered.endSequence)
    .map(begin => inspect(begin, verifiedHeader?.data.header.config)).find(turn => turn && turn.requestId !== delivered.requestId && turn.callId !== delivered.callId)
  if (codeOnly) return { delivered, current, events }
  const priorContext = current?.inheritedHeaderSequence === undefined ? undefined
    : events.findLast(event => event.seq < current.beginSequence && event.type === 'request/context')
  const involved = events.filter(event => event.seq >= delivered.beginSequence && event.seq <= delivered.endSequence
    || current && (event.seq >= current.beginSequence && event.seq <= current.endSequence
      || event.seq === current.inheritedHeaderSequence || event === priorContext))
  return { delivered, current, events: involved }
}

export function operationsEntry(value: string, source: Pick<OperationsHandoff, 'hostedBusiness' | 'delivery' | 'platform'>) {
  if (!URL.canParse(value)) return undefined
  const entry = new URL(value)
  const { hostname } = new URL(source.platform.base)
  if (source.hostedBusiness && entry.protocol === 'http:' && (entry.hostname === '127.0.0.1' || entry.hostname === hostname)
    && Number(entry.port) >= 1024 && entry.port !== '18120' && !entry.username && !entry.password && !entry.search && !entry.hash
    && entry.pathname === `/agents/${source.hostedBusiness.agentId}/instances/${source.delivery.hosted.instanceId}/`) return entry
}

type FeedbackBinding = { sourceDigest: string, runtimeGeneration: string }
type FeedbackScope = Pick<OperationsHandoff, 'hostedBusiness' | 'delivery' | 'selection'>

export function matchingOperationsFeedback(saved: any, binding: FeedbackBinding, source: FeedbackScope,
  current: TraceObservation, events: NativeEvent[]) {
  const reply = events.find(event => event.type === 'assistant/message' && event.seq > current.beginSequence
    && event.seq < current.endSequence && typeof saved?.message_id === 'string' && event.data?.message?.id === saved.message_id)
  if (!reply || !source.hostedBusiness || typeof saved.id !== 'string' || !/^feedback-[0-9a-f-]{36}$/.test(saved.id)
    || saved.agent_id !== source.hostedBusiness.agentId || saved.instance_id !== source.delivery.hosted.instanceId
    || saved.source_id !== source.selection.version.sourceId || saved.session_id !== source.hostedBusiness.sessionId
    || !/^sha256:[a-f0-9]{64}$/.test(binding.sourceDigest) || saved.source_digest !== binding.sourceDigest
    || !/^[a-f0-9]{32}$/.test(binding.runtimeGeneration) || saved.runtime_generation !== binding.runtimeGeneration
    || typeof saved.native_version !== 'string' || !saved.native_version || !['positive', 'negative'].includes(saved.rating)
    || saved.evidence_available !== true || !Array.isArray(saved.selected_turn_ids) || !saved.selected_turn_ids.length) return undefined
  return reply
}

/** 联合同一运行代次的 PostgreSQL 反馈、用户授权的选轮快照与原生回复。 */
export function operationsFeedbackInput(saved: any, archive: any, binding: FeedbackBinding, source: FeedbackScope,
  current: TraceObservation, events: NativeEvent[], traceSha256: string) {
  const reply = matchingOperationsFeedback(saved, binding, source, current, events)
  const trace = archive?.trace
  const selected = Array.isArray(trace?.turns) ? trace.turns : []
  const last = selected.at(-1)?.events
  const anchor = Array.isArray(last) ? last.at(-1) : undefined
  if (!reply || archive?.status !== 'archived' || archive.feedback_id !== saved.id || trace?.schema_version !== 1
    || !isDeepStrictEqual(selected.map((turn: any) => turn?.id), saved.selected_turn_ids)
    || anchor?.type !== 'assistant/message' || anchor.id !== saved.message_id || anchor.seq !== reply.seq
    || archive.trace_sha256 !== `sha256:${sha256(Buffer.from(JSON.stringify(trace)))}` || !digestPattern.test(traceSha256)) return undefined
  const native = Object.fromEntries(['id', 'agent_id', 'instance_id', 'source_id', 'source_digest', 'runtime_generation', 'session_id',
    'message_id', 'native_version', 'rating', 'evidence_available', 'selected_turn_ids'].map(key => [key, saved[key]]))
  return { id: saved.id as string, category: 'coverage-or-feedback', feedbackId: saved.id as string,
    sourceId: saved.source_id as string, runtimeId: source.delivery.hosted.runtimeId, sessionId: saved.session_id as string,
    requestId: current.requestId, traceSha256, traceEvidence: `operations/${operationsTraceFile}`,
    archiveEvidence: `operations/${operationsFeedbackArchiveFile}`, native, binding }
}

export function operationsJourneyCheckpoints(directory: string, expected: OperationsHandoff, state: ResultState) {
  const result = scopedDriverCheckpoints(directory, expected, state, '11', 'operations')
  const component = result.checkpoints.find(check => check.id === componentUpdateCheckpoint)
  const passed = result.checkpoints.filter(check => check.state === 'pass')
  if (!passed.length && !component?.evidence?.length) return result
  const driver = JSON.parse(readFileSync(checkpointEvidence(directory, 'operations/result.json'), 'utf8'))
  if (driver.mode !== 'journey' || driver.sourceReportSha256 !== expected.sha256
    || !isDeepStrictEqual(driver.delivery, expected.delivery)) throw new Error('旅程 11 回执与正式交付身份不一致')
  if (component?.evidence?.length) {
    const name = `operations/${componentUpdateObservationFile}`
    const bytes = readFileSync(checkpointEvidence(directory, name))
    const observation = JSON.parse(bytes.toString('utf8'))
    if (!isDeepStrictEqual(component.evidence, [name]) || sha256(bytes) !== driver.evidenceSha256?.[name]
      || observation.releaseId !== expected.releaseId || observation.archiveSha256 !== expected.archiveSha256
      || observation.environment !== expected.environment || !digestPattern.test(observation.reportSha256)) {
      throw new Error('两仓独立更新观察证据与同次报告或正式发布身份不一致')
    }
    if (component.state === 'pass') {
      if (typeof observation.reportPath !== 'string' || resolve(observation.reportPath) !== observation.reportPath
        || !observation.assets || !isDeepStrictEqual(readComponentUpdateEvidence(directory, observation.reportPath, expected), observation)) {
        throw new Error('两仓独立更新通过回执缺少同次可独立读取的实际标记与更新日志')
      }
    }
  }
  if (driver.continuation) {
    const observed = readOperationsContinuation(driver.continuation.path, expected)
    if (!isDeepStrictEqual(driver.continuation, observed.index)) throw new Error('运维原始证据索引已变化')
    const evidence = {
      ...Object.fromEntries(Object.entries(operationsContinuationProofs(expected, observed)).map(([id, value]) => [`${id}.json`, value])),
      [operationsTraceFile]: observed.business.trace,
      'feedback-business-native-trace.json': observed.feedback.trace,
      [operationsFeedbackArchiveFile]: observed.feedback.archive,
      [operationsFeedbackInputFile]: observed.feedback.proof,
    }
    const files = new Set(passed.filter(check => check.id !== componentUpdateCheckpoint).flatMap(check => check.evidence ?? []))
    if (files.size !== Object.keys(evidence).length) throw new Error('正式运维回执缺少同次恢复、配置或反馈文件')
    for (const [file, value] of Object.entries(evidence)) {
      const name = `operations/${file}`
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (!files.has(name) || sha256(bytes) !== driver.evidenceSha256?.[name] || !isDeepStrictEqual(JSON.parse(bytes.toString('utf8')), value)) {
        throw new Error(`运维验收未保存与原始回执一致的 ${file}`)
      }
    }
    return result
  }
  for (const check of passed) {
    if (check.id === componentUpdateCheckpoint) continue
    if (check.id !== 'business-and-observation' && check.id !== 'operations-feedback') {
      throw new Error(`旅程 11 检查 ${check.id} 缺少能独立核对的实际执行回执`)
    }
    const read = (file: string) => {
      const name = `operations/${file}`
      if (!check.evidence?.includes(name)) throw new Error(`旅程 11 缺少检查 ${check.id} 的实际证据 ${name}`)
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (sha256(bytes) !== driver.evidenceSha256?.[name]) throw new Error(`旅程 11 实际证据 ${name} 的 SHA-256 摘要不符`)
      return JSON.parse(bytes.toString('utf8'))
    }
    const proof = read(`${check.id}.json`)
    if (proof.checkpoint !== check.id || proof.state !== 'pass'
      || proof.sourceReportSha256 !== expected.sha256 || !isDeepStrictEqual(proof.delivery, expected.delivery)) {
      throw new Error(`旅程 11 检查 ${check.id} 的证据与本次交付不一致`)
    }
    if (check.id === 'business-and-observation') {
      const observation = read(operationsObservationFile)
      const trace = read(operationsTraceFile)
      const { hostedBusiness } = expected
      const { hosted, standalone } = expected.delivery
      if (!hostedBusiness || !operationsEntry(trace.entry, expected) || trace.sessionId !== hostedBusiness.sessionId
        || observation?.sourceReportSha256 !== expected.sha256 || !isDeepStrictEqual(observation.delivery, expected.delivery)
        || observation.workspaceId !== expected.workspaceId || observation.hosted?.workspace !== expected.workspaceId
        || observation.hosted.id !== hosted.runtimeId || observation.hosted.image !== hosted.image
        || observation.standalone?.id !== standalone.runtimeId || observation.standalone.image !== standalone.image
        || observation.standalone.standalone !== true || observation.standalone.harnessSha256 !== standalone.harnessSha256
        || observation.observedSource !== expected.selection.version.sourceId || observation.observedHarness !== hosted.loadedDigest
        || trace.runtimeId !== hosted.runtimeId) {
        throw new Error('旅程 11 业务 Trace 与正式交付的运行代次或观测身份不一致')
      }
      const observed = observeOperationsTrace(trace.events, hostedBusiness)
      if (!observed.current || observed.delivered.startedAt < Date.parse(observation.hosted.startedAt)
        || !Number.isFinite(Date.parse(observation.hosted.startedAt)) || !isDeepStrictEqual(proof.current, observed.current)) {
        throw new Error('旅程 11 原生 Trace 缺少与实际运行代次对应的交付后独立任务')
      }
    }
    if (check.id === 'operations-feedback') {
      const trace = read(operationsTraceFile)
      const input = read(operationsFeedbackInputFile)
      const archive = read(operationsFeedbackArchiveFile)
      if (!expected.hostedBusiness || !passed.some(item => item.id === 'business-and-observation')) throw new Error('运维反馈缺少已复核的同次业务和原生 Trace')
      const { current } = observeOperationsTrace(trace.events, expected.hostedBusiness)
      const traceSha256 = driver.evidenceSha256[`operations/${operationsTraceFile}`]
      const checked = current && operationsFeedbackInput(input.native, archive, input.binding, expected, current, trace.events, traceSha256)
      if (!checked || !isDeepStrictEqual(input, checked) || !isDeepStrictEqual(proof.evolutionInputs, [`operations/${operationsFeedbackInputFile}`])) {
        throw new Error('运维反馈与实际运行代次、独立任务原生回复或所选轮次原始快照不一致')
      }
    }
  }
  return result
}
