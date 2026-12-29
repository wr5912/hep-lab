import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { baselineReviewEvidenceNames } from './baseline-journey-review.mts'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { groupedAssetTool, journeyContract as core, journeyContractVersion as currentVersion } from './journey-contract.mts'
import { journeyAgentId, journeyContract, journeyContractVersion, type JourneyId } from './journey-deep.mts'
import { firstRequestHasTool } from './read-only-support.mts'
import { initialAdministratorCheck, initialAdministrators } from './journey-account.mts'

export const platformArchiveCheck = '平台 ZIP 包含目标架构的完整平台和离线镜像'
// 旧批次用显示名称标识同一检查，读取原件时保持其身份。
export function verifiedPlatformArchive(check: { name?: string; ok?: boolean }) {
  return check.ok === true && (check.name === platformArchiveCheck || check.name === 'ZIP内是完整本架构五仓平台与离线镜像')
}

export const resultStates = ['pass', 'fail', 'blocked', 'inconclusive'] as const
export type ResultState = typeof resultStates[number]
export type CheckpointReceipt = { id: string, state: ResultState, evidence?: string[], reason?: string }

export function verifyBaselineToolSource(role: string, preview: { fixtureSha256?: string }, coverage: any, mock: any) {
  if (role === 'managed' && preview.fixtureSha256 === undefined && coverage.mcpProjection === undefined) return
  const projection = coverage.mcpProjection
  if (role !== 'standalone' || !sha256Pattern.test(preview.fixtureSha256 ?? '') || projection?.fixtureSha256 !== preview.fixtureSha256
    || !sha256Pattern.test(projection.patchSha256) || !sha256Pattern.test(projection.specSha256) || projection.specSha256 !== mock?.specSha256
    || publishedAssetTool !== `mcp__${projection.activeSource}__${projection.activeTool}` || mock.sourceId !== projection.activeSource
    || mock.toolName !== projection.activeTool || !Array.isArray(projection.connections)
    || !isDeepStrictEqual(projection.connections.filter((item: any) => item.enabled).map((item: any) => [item.serverId, item.field]),
      [[projection.activeSource, 'specUrl']])) throw new Error('首轮工具缺少对应 Runtime 的同批只读发布或独立投影')
}

export function firstRequiredToolsProof(run: { runId: string; cases: {
  caseId: string; runtime: { load_observation?: { session_id?: string } }; files: { trace?: string };
  sources: { trace?: { sha256?: string; complete?: boolean } };
}[] }, requiredMcpTools: readonly string[]) {
  const [tool] = requiredMcpTools
  if (requiredMcpTools.length !== 1 || tool !== publishedAssetTool && tool !== groupedAssetTool) {
    throw new Error('首轮只核对本机固定只读工具')
  }
  const cases = run.cases.map(({ caseId, runtime, files, sources }) => {
    const sessionId = runtime.load_observation?.session_id
    const traceSha256 = sources.trace?.sha256
    if (!sessionId || !files.trace || sources.trace?.complete !== true || digest(Buffer.from(files.trace)) !== traceSha256
      || !firstRequestHasTool(files.trace, sessionId, tool)) {
      throw new Error(`用例 ${caseId} 的实际首轮请求缺少固定只读工具或完整原生轨迹`)
    }
    return { caseId, sessionId, traceSha256 }
  })
  return { runId: run.runId, requiredMcpTools, cases }
}

export function checkpointEvidence(directory: string, path: string) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\\')
    || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('验收证据路径须位于同次运行目录内')
  }
  const base = realpathSync(directory)
  const file = join(base, path)
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error(`验收证据不是常规文件：${path}`)
  return file
}

export function validateCheckpointReceipts(value: unknown, ids: readonly string[], directory: string, evidenceRoot = directory) {
  if (!Array.isArray(value)) throw new Error('缺少逐项验收检查回执')
  const seen = new Set<string>()
  return value.map((check: CheckpointReceipt) => {
    if (!check || !ids.includes(check.id) || seen.has(check.id)
      || !resultStates.includes(check.state) || (check.reason !== undefined && typeof check.reason !== 'string')) {
      throw new Error('验收检查编号重复、未知或状态无效')
    }
    seen.add(check.id)
    const paths = check.evidence ?? []
    if (!Array.isArray(paths) || (check.state === 'pass' && paths.length === 0)) throw new Error(`验收检查 ${check.id} 缺少可回查证据`)
    const evidence = paths.map(path => {
      const local = relative(realpathSync(evidenceRoot), checkpointEvidence(directory, path)).split(sep).join('/')
      checkpointEvidence(evidenceRoot, local)
      return local
    })
    return { id: check.id, state: check.state, ...(evidence.length ? { evidence } : {}), ...(check.reason ? { reason: check.reason } : {}) }
  })
}

type CheckReport = {
  state?: string
  checks?: Array<{ name: string, ok: boolean, detail?: { sha256?: string; workspaceId?: string; accounts?: unknown } }>
}
type InstallationReport = CheckReport & {
  arch?: string
  release?: { id?: string }
  journey01?: CheckpointReceipt[]
  journey01Details?: { database?: { workspaceId?: string } }
}
type InstallationBatch = { id: string; archiveSha256: string; arch: string }

function verifiedInitialAdministrators(report: InstallationReport, workspaceId: unknown) {
  const proof = report.checks?.find(check => check.name === initialAdministratorCheck && check.ok)?.detail
  return typeof workspaceId === 'string' && workspaceId.length > 0 && proof?.workspaceId === workspaceId
    && isDeepStrictEqual(proof.accounts, initialAdministrators)
}

export function installationCheckpoints(directory: string, batch: InstallationBatch) {
  const path = 'offline-install/result.json'
  if (!existsSync(join(directory, path))) return []
  const file = checkpointEvidence(directory, path)
  const report: InstallationReport = JSON.parse(readFileSync(file, 'utf8'))
  return installationProofs(report, batch, directory, path)
}

function installationProofs(report: InstallationReport, batch: InstallationBatch, directory: string, path: string) {
  if (!report.release && report.state !== 'pass') return []
  if (report.release?.id !== batch.id || report.arch !== batch.arch) throw new Error('安装回执的批次或架构与验收目标不符')
  const checks = report.checks ?? []
  const checksum = checks.find(check => check.name === 'ZIP摘要同时匹配发布清单和随包sha256')
  if (!checksum && report.state !== 'pass') return []
  if (!checksum?.ok || checksum.detail?.sha256 !== batch.archiveSha256) throw new Error('安装回执的 ZIP 摘要与验收批次不符')
  const database = report.journey01Details?.database
  if (report.state === 'pass' && database && !verifiedInitialAdministrators(report, database.workspaceId)) {
    throw new Error('旅程 01 缺少当前私有工作区的两位管理员初始化与登录证据')
  }
  const recorded = (...names: string[]) => names.every(name => checks.some(check => check.name === name && check.ok))
  const passed = (id: string): CheckpointReceipt => ({ id, state: 'pass', evidence: [path] })
  const verified: CheckpointReceipt[] = []
  if (checks.some(verifiedPlatformArchive) && recorded('正式外部安装器完整离线准备且未配置自启动',
    'Docker镜像事件连续采集完整结束', '完整连续采集期间未观察到包内镜像pull')) verified.push(passed('artifact-install'))
  if (recorded('首次启动状态属于本次安装且就绪', '首次启动私有安装密码认证', '首次启动真实清单RPC绑定私有数据根',
    '首次启动安装后正式verify取得真实在线身份', '首次启动真实进程使用本次HOME和随包解释器', '首次启动进程路径不依赖旧开发目录',
    '首次启动保留专用原生会话与管理工作区', '首次启动原生标题事件及已有事件保持')) verified.push(passed('startup-and-access'))
  if (report.journey01) {
    verified.push(...validateCheckpointReceipts(report.journey01,
      ['process-recovery', 'database-recovery', 'installation-handoff'], dirname(join(directory, path)), directory))
  }
  return verified
}

type HandoffIdentity = { runId: string; releaseId: string; archiveSha256: string; workspaceId: string }
export const journeyHandoffFields = {
  '02': 'configurationHandoff', '03': 'instanceHandoff', '04': 'harnessHandoff', '05': 'baselineHandoff',
  '06': 'feedbackHandoff', '07': 'optimizationHandoff', '08': 'regressionHandoff', '09': 'variantHandoff',
  '10': 'deliveryHandoff', '11': 'operationsHandoff', '12': 'evolutionHandoff',
} as const

export function verifyJourneyChainHandoff(root: string, id: keyof typeof journeyHandoffFields, report: Record<string, any>,
  previous: { path: string; runId: string; sha256: string }, installation: HandoffIdentity) {
  const source = report[journeyHandoffFields[id]]
  if (typeof source?.report !== 'string' || resolve(root, source.report) !== previous.path || source.runId !== previous.runId
    || source.sha256 !== previous.sha256 || source.workspaceId !== installation.workspaceId
    || source.releaseId !== installation.releaseId || source.archiveSha256 !== installation.archiveSha256) {
    throw new Error(`旅程 ${id} 未接续本次同批工作区与前序报告`)
  }
}

const sha256Pattern = /^[a-f0-9]{64}$/
const runIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const digest = (content: Buffer) => createHash('sha256').update(content).digest('hex')

export function regressionResumeOrigin(root: string, logs: string, report: Record<string, any>) {
  // 早期报告把原证据目录记录在驱动命令中。只解析该参数的 JSON 字符串。
  const step = report.results?.flatMap((result: any) => result.steps ?? [])
    .find((item: any) => item.name === 'regression-journey-e2e')
  const argument = typeof step?.command === 'string' && /"--resume-regression"\s+("(?:[^"\\]|\\.)*")/.exec(step.command)
  const recorded = report.options?.resumeRegression ?? (argument ? JSON.parse(argument[1]) : undefined)
  if (typeof recorded !== 'string') return
  const directory = resolve(root, recorded)
  const origin = dirname(directory)
  if (basename(directory) !== 'regression' || dirname(origin) !== logs
    || !runIdPattern.test(basename(origin)) || basename(origin) === report.runId) {
    throw new Error('旅程 08 的续跑来源须为同一链路的早期 Run')
  }
  return directory
}

export function readPassedJourneyReport(root: string, file: string, phaseId: JourneyId, version = journeyContractVersion) {
  const path = resolve(root, file)
  if (!/\.json$/i.test(path) || !lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path) {
    throw new Error(`交接需要普通文件保存的旅程 ${phaseId} JSON 通过报告`)
  }
  const content = readFileSync(path)
  const report = JSON.parse(content.toString('utf8'))
  const runId = report.runId
  const phase = report.journeys?.[0]
  const required = (version === currentVersion ? core : journeyContract)[Number(phaseId) - 1].checkpoints.map(check => check.id)
  if (report.schemaVersion !== 3 || report.journeyContractVersion !== version || report.suite !== 'journeys'
    || report.journeyScope !== phaseId || report.state !== 'pass' || phase?.id !== phaseId || phase.state !== 'pass'
    || !Array.isArray(report.journeys) || report.journeys.length !== 1 || !Array.isArray(phase.checkpoints)
    || phase.checkpoints.length !== required.length
    || !required.every(id => phase.checkpoints.some((item: CheckpointReceipt) => item?.id === id && item.state === 'pass'))
    || typeof runId !== 'string' || !runIdPattern.test(runId)) {
    const scoped = Number(phaseId) >= 5 && report.schemaVersion === 3 && report.journeyContractVersion === journeyContractVersion
      && report.suite === 'journeys' && report.journeyScope === phaseId && phase?.id === phaseId ? phase.checkpoints : undefined
    const probe = phaseId === '06' && report.journey === '06' && report.mode === 'probe' ? report.checkpoints : undefined
    const checkpointStatus = scoped ?? probe
    const missing = Array.isArray(checkpointStatus)
      ? required.filter(id => !checkpointStatus.some((item: CheckpointReceipt) => item?.id === id && item.state === 'pass')) : []
    throw new Error(`交接报告必须是当前合同的旅程 ${phaseId} 单项通过报告${missing.length ? `，尚未通过 ${missing.join('、')}` : ''}`)
  }
  const directory = `${path.slice(0, -5)}.logs/${runId}`
  const reportRoot = report.environment?.root ?? root
  if (typeof reportRoot !== 'string' || !isAbsolute(reportRoot) || realpathSync(reportRoot) !== reportRoot
    || typeof report.evidence !== 'string' || resolve(reportRoot, report.evidence) !== directory || realpathSync(directory) !== directory
    || !content.equals(readFileSync(checkpointEvidence(directory, 'report.json')))) {
    throw new Error(`旅程 ${phaseId} 报告与同次原始报告不一致`)
  }
  return { path, runId: runId as string, report, phase, required, directory, reportRoot, sha256: digest(content) }
}

/** 旅程 02 接续 01 的同次私有安装。 */
export function readConfigurationHandoff(root: string, file: string, version = journeyContractVersion) {
  const { path, runId, report, phase, required, directory, sha256 } = readPassedJourneyReport(root, file, '01', version)
  const release = report.batch?.release
  if (typeof release?.id !== 'string' || !release.id || !['amd64', 'arm64'].includes(release.arch)
    || typeof release.environment !== 'string' || !release.environment || !sha256Pattern.test(release.archiveSha256)) {
    throw new Error('旅程 01 通过报告缺少同批发布身份')
  }
  const evidenceName = 'offline-install/result.json'
  const handoff = phase.checkpoints.find((check: CheckpointReceipt) => check.id === 'installation-handoff')
  if (!handoff?.evidence?.includes(evidenceName)) throw new Error('旅程 01 缺少安装交接证据')
  const installationEvidence = checkpointEvidence(directory, evidenceName)
  const installationBytes = readFileSync(installationEvidence)
  if (digest(installationBytes) !== report.evidenceSha256?.[evidenceName]) {
    throw new Error('旅程 01 安装交接证据的 SHA-256 摘要不一致')
  }
  const details = JSON.parse(installationBytes.toString('utf8'))
  const target = details.journey01Details?.['installation-handoff']
  const verified = installationProofs(details, release, directory, evidenceName)
  if (version === currentVersion && (!verified.some(item => item.id === 'artifact-install')
    || !['首次启动状态属于本次安装且就绪', '首次启动私有安装密码认证', '首次启动真实清单RPC绑定私有数据根',
      '首次启动安装后正式verify取得真实在线身份', '首次启动真实进程使用本次HOME和随包解释器', '首次启动进程路径不依赖旧开发目录']
      .every(name => details.checks.some((check: any) => check.name === name && check.ok))
    || !verifiedInitialAdministrators(details, target?.workspaceId)
    || details.journey01Details?.database?.workspaceId !== target?.workspaceId)) throw Error('旅程 01 缺少离线安装、登录或实际运行身份')
  if (details.state !== 'pass' || !required.every(id => verified.some(item => item.id === id && item.state === 'pass'))
    || target?.releaseId !== release.id || target.archiveSha256 !== release.archiveSha256
    || typeof target.workspaceId !== 'string' || !target.workspaceId) {
    throw new Error('旅程 01 安装交接回执与源报告的批次或工作区信息不符')
  }
  return {
    path, runId, releaseId: release.id as string, archiveSha256: release.archiveSha256 as string, workspaceId: target.workspaceId as string,
    sha256, installationEvidence, installation: details, environment: release.environment as string,
  }
}

export function configurationCheckpoints(directory: string, expected: HandoffIdentity, state: ResultState) {
  return scopedDriverCheckpoints(directory, expected, state, '02', 'configuration')
}

export function instanceJourneyCheckpoints(directory: string, expected: HandoffIdentity, state: ResultState) {
  return scopedDriverCheckpoints(directory, expected, state, '03', 'instance')
}

export function harnessJourneyCheckpoints(directory: string, expected: HandoffIdentity, state: ResultState) {
  return scopedDriverCheckpoints(directory, expected, state, '04', 'harness')
}

export function baselineJourneyCheckpoints(directory: string, expected: HandoffIdentity, state: ResultState) {
  return scopedDriverCheckpoints(directory, expected, state, '05', 'baseline')
}

export function feedbackJourneyCheckpoints(directory: string, expected: HandoffIdentity, state: ResultState) {
  return scopedDriverCheckpoints(directory, expected, state, '06', 'feedback')
}

export function optimizationJourneyCheckpoints(directory: string, expected: HandoffIdentity, state: ResultState) {
  return scopedDriverCheckpoints(directory, expected, state, '07', 'optimization')
}

export function scopedDriverCheckpoints(directory: string, expected: HandoffIdentity, state: ResultState, journey: Exclude<JourneyId, '01'>, output: string) {
  const file = checkpointEvidence(directory, `${output}/result.json`)
  const receipt = JSON.parse(readFileSync(file, 'utf8'))
  if (receipt.journey !== journey || receipt.state !== state || state === 'pass' && receipt.failure) throw new Error(`旅程 ${journey} 子回执与驱动退出状态不符`)
  const { runId, releaseId, archiveSha256, workspaceId } = expected
  if (receipt.handoff?.runId !== runId || receipt.handoff?.releaseId !== releaseId
    || receipt.handoff?.archiveSha256 !== archiveSha256 || receipt.handoff?.workspaceId !== workspaceId) {
    throw new Error(`旅程 ${journey} 子回执与前序旅程的同批工作区交接不符`)
  }
  const required = journeyContract[Number(journey) - 1].checkpoints.map(check => check.id)
  const checkpoints = validateCheckpointReceipts(receipt.checkpoints, required, dirname(file), directory)
  if (state === 'pass' && (checkpoints.length !== required.length || checkpoints.some(check => check.state !== 'pass'))) {
    throw new Error(`旅程 ${journey} 缺少全部必验检查的通过回执`)
  }
  for (const check of checkpoints) for (const evidence of check.evidence ?? []) {
    if (!evidence.endsWith('.json')) throw new Error(`旅程 ${journey} 检查证据须为同次 JSON 文件`)
    JSON.parse(readFileSync(checkpointEvidence(directory, evidence), 'utf8'))
  }
  return { checkpoints, ...(typeof receipt.failure?.message === 'string' ? { reason: receipt.failure.message } : {}) }
}

/** 旅程 03 复核 02 同次结论和实际配置，再沿报告引用向上核对 01。 */
export function readInstanceHandoff(root: string, file: string) {
  const { path, runId, report, phase, directory, reportRoot, sha256 } = readPassedJourneyReport(root, file, '02')
  const parent = report.configurationHandoff
  if (typeof parent?.report !== 'string' || !parent.report || resolve(reportRoot, parent.report) === path) {
    throw new Error('旅程 02 报告缺少原 01 安装交接')
  }
  const source = readConfigurationHandoff(reportRoot, parent.report)
  const { releaseId, archiveSha256, workspaceId, environment } = source
  if (parent.sha256 !== source.sha256 || parent.runId !== source.runId || parent.releaseId !== releaseId
    || parent.archiveSha256 !== archiveSha256 || parent.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 02 报告引用的原 01 安装或同批工作区身份发生变化')
  }
  const { checkpoints } = configurationCheckpoints(directory, source, 'pass')
  const proofBytes = new Map<string, Buffer>()
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((entry: CheckpointReceipt) => entry.id === check.id)
    if (!isDeepStrictEqual(recorded?.evidence, check.evidence)) throw new Error(`旅程 02 检查 ${check.id} 的证据与同次回执不一致`)
    for (const name of check.evidence ?? []) {
      if (proofBytes.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (digest(bytes) !== report.evidenceSha256?.[name]) throw new Error(`旅程 02 配置证据的 SHA-256 摘要不一致：${name}`)
      proofBytes.set(name, bytes)
    }
  }
  if (proofBytes.size !== Object.keys(report.evidenceSha256 ?? {}).length) throw new Error('旅程 02 配置摘要集合与实际检查证据不一致')
  const proofName = (check: CheckpointReceipt) => {
    const name = `configuration/${check.id}.json`
    if (!proofBytes.has(name) || !check.evidence?.includes(name)) throw new Error(`旅程 02 缺少已验证的配置证据 ${name}`)
    return name
  }
  const names = new Map(checkpoints.map(check => [check.id, proofName(check)]))
  const readProof = (id: string) => {
    return JSON.parse(proofBytes.get(names.get(id)!)!.toString('utf8'))
  }
  const versions = Object.fromEntries([...names].filter(([id]) => id !== 'configuration-handoff').map(([id, name]) => [id, digest(proofBytes.get(name)!)]))
  const configuration = readProof('configuration-handoff')
  const installed = source.installation.journey01Details['installation-handoff']
  const { image, selection } = readProof('image-and-assistant')
  const { group, businessMock } = readProof('models-and-mcp')
  const access = readProof('access-and-runtime')
  const { paths } = source.installation
  const mcpRevision = businessMock?.afterRevision ?? group?.revision
  const controlDigest = configuration.effectiveControlSha256
  if (configuration.runId !== source.runId || configuration.releaseId !== releaseId || configuration.archiveSha256 !== archiveSha256
    || configuration.workspaceId !== workspaceId || configuration.base !== installed.base || configuration.program !== installed.program
    || configuration.data !== installed.data || configuration.manager !== paths?.manager || configuration.postgresProject !== installed.postgresProject
    || !Number.isSafeInteger(configuration.pid) || configuration.pid <= 1 || typeof configuration.birth !== 'string' || !configuration.birth
    || !/^sha256:[a-f0-9]{64}$/.test(configuration.imageId) || configuration.imageId !== source.installation.install?.image?.id
    || configuration.imageId !== image?.id || !/^sha256:[a-f0-9]{64}$/.test(configuration.imageFingerprint)
    || configuration.imageFingerprint !== image?.fingerprint || !selection?.provider || !selection?.model
    || !isDeepStrictEqual(configuration.selection, selection) || !configuration.mcpGroupId || configuration.mcpGroupId !== group?.groupId
    || !sha256Pattern.test(configuration.mcpRevision) || configuration.mcpRevision !== mcpRevision
    || businessMock !== undefined && (!businessMock || !sha256Pattern.test(group?.revision)
      || businessMock.beforeRevision !== group.revision || !sha256Pattern.test(businessMock.afterRevision)
      || !sha256Pattern.test(businessMock.runtimeProjectionRevision))
    || !sha256Pattern.test(configuration.controlRevision) || configuration.controlRevision !== access?.revision
    || controlDigest !== access?.effectiveControlSha256 || controlDigest !== undefined && !sha256Pattern.test(controlDigest)
    || !isDeepStrictEqual(configuration.versions, versions)) {
    throw new Error('旅程 02 配置交接与 01 安装或已验配置的身份和修订不一致')
  }
  return { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment, configuration, source }
}

/** 旅程 04 沿同批报告复核实际创建、原生业务会话和运行装载。 */
export function readHarnessHandoff(root: string, file: string) {
  const { path, runId, report, phase, directory, reportRoot, sha256 } = readPassedJourneyReport(root, file, '03')
  const parent = report.instanceHandoff
  if (typeof parent?.report !== 'string' || !parent.report || resolve(reportRoot, parent.report) === path) {
    throw new Error('旅程 03 报告缺少原 02 基础配置交接')
  }
  const source = readInstanceHandoff(reportRoot, parent.report)
  const { releaseId, archiveSha256, workspaceId, environment, configuration } = source
  if (parent.sha256 !== source.sha256 || parent.runId !== source.runId || parent.releaseId !== releaseId
    || parent.archiveSha256 !== archiveSha256 || parent.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 03 引用的原 02 配置或同批工作区身份发生变化')
  }
  const { checkpoints } = instanceJourneyCheckpoints(directory, source, 'pass')
  const evidence = new Map<string, Buffer>()
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((entry: CheckpointReceipt) => entry.id === check.id)
    const main = `instance/${check.id}.json`
    if (!recorded?.evidence?.includes(main) || !isDeepStrictEqual(recorded.evidence, check.evidence)) {
      throw new Error(`旅程 03 检查 ${check.id} 缺少同次实例证据`)
    }
    for (const name of recorded.evidence) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (digest(bytes) !== report.evidenceSha256?.[name]) throw new Error(`旅程 03 实例证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
  }
  if (evidence.size !== Object.keys(report.evidenceSha256 ?? {}).length) throw new Error('旅程 03 实例摘要集合与实际检查证据不一致')
  const read = (id: string) => JSON.parse(evidence.get(`instance/${id}.json`)!.toString('utf8'))
  const handoff = read('instance-handoff')
  const { instance } = handoff
  const task = read('native-business-session')
  const lifecycle = read('instance-lifecycle')
  const installed = source.source.installation.journey01Details['installation-handoff']
  if (handoff.runId !== source.runId || handoff.parentReportSha256 !== source.sha256 || handoff.releaseId !== releaseId
    || handoff.archiveSha256 !== archiveSha256 || handoff.workspaceId !== workspaceId || handoff.base !== configuration.base
    || handoff.program !== configuration.program || handoff.data !== configuration.data
    || !Number.isSafeInteger(handoff.pid) || handoff.pid <= 1 || typeof handoff.birth !== 'string' || !handoff.birth
    || !sha256Pattern.test(handoff.postgresContainer) || !sha256Pattern.test(handoff.mcpRevision)
    || !sha256Pattern.test(handoff.controlRevision) || handoff.initialControlRevision !== configuration.controlRevision
    || handoff.agentId !== journeyAgentId || handoff.agentId !== report.options?.agent
    || !/^zz-test-03-[a-z0-9-]+$/.test(instance?.name) || instance.agent_id !== handoff.agentId
    || instance.source_id !== `business:${handoff.agentId}` || !isDeepStrictEqual(instance, lifecycle.instance)
    || instance.image_id !== configuration.imageId || instance.state !== 'running'
    || instance.identity_mode !== 'development' || instance.workspace_mode !== 'workspace-write' || instance.profile !== 'web'
    || instance.asset_status?.status !== 'current' || instance.asset_status.loaded?.verification !== 'runtime-observer'
    || instance.asset_status.loaded.digest !== task.harnessDigest || task.replyVerified !== true
    || task.instance !== instance.name || task.harnessContainerId !== instance.asset_status.loaded.container_id
    || task.sessionId !== handoff.sessionId || !/^session-[a-f0-9-]+$/.test(handoff.sessionId)
    || task.requestId !== handoff.requestId || !runIdPattern.test(handoff.requestId)
    || typeof installed.businessOrigin !== 'string'
    || handoff.entry !== `${installed.businessOrigin}/agents/${handoff.agentId}/instances/${instance.name}/`) {
    throw new Error('旅程 03 交接实例、装载回执或真实原生业务会话与验证证据不一致')
  }
  return { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment, instance: handoff, source }
}

/** 旅程 05 只接续 04 已验收、冻结并回读的同批候选及其完整用例目录。 */
export function readBaselineHandoff(root: string, file: string) {
  const { path, runId, report, phase, directory, reportRoot, sha256 } = readPassedJourneyReport(root, file, '04')
  const parent = report.harnessHandoff
  if (typeof parent?.report !== 'string' || !parent.report || resolve(reportRoot, parent.report) === path) {
    throw new Error('旅程 04 报告缺少原 03 开发实例交接')
  }
  const source = readHarnessHandoff(reportRoot, parent.report)
  const { releaseId, archiveSha256, workspaceId, environment } = source
  if (parent.sha256 !== source.sha256 || parent.runId !== source.runId || parent.releaseId !== releaseId
    || parent.archiveSha256 !== archiveSha256 || parent.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 04 引用的原 03 实例或同批工作区身份发生变化')
  }
  const { checkpoints } = harnessJourneyCheckpoints(directory, source, 'pass')
  const evidence = new Map<string, Buffer>()
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((entry: CheckpointReceipt) => entry.id === check.id)
    const main = `harness/${check.id}.json`
    if (!recorded?.evidence?.includes(main) || !isDeepStrictEqual(recorded.evidence, check.evidence)) {
      throw new Error(`旅程 04 检查 ${check.id} 缺少同次开发证据`)
    }
    for (const name of recorded.evidence) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (digest(bytes) !== report.evidenceSha256?.[name]) throw new Error(`旅程 04 开发证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
  }
  if (evidence.size !== Object.keys(report.evidenceSha256 ?? {}).length) throw new Error('旅程 04 开发摘要集合与实际检查证据不一致')
  const read = (id: string) => JSON.parse(evidence.get(`harness/${id}.json`)!.toString('utf8'))
  const handoff = read('candidate-and-evaluation')
  const { candidate, evaluation, instance, coverage } = handoff
  const { instance: previous } = source
  const debug = read('debug-and-recover')
  const build = read('build-and-reload')
  const expectedSource = `business:${previous.agentId}`
  const catalogIds = evaluation?.caseIds
  const classification = Array.isArray(coverage?.applicableCaseIds) && Array.isArray(coverage?.pendingAssessmentCaseIds)
    ? [...coverage.applicableCaseIds, ...coverage.pendingAssessmentCaseIds] : []
  const fastCaseIds = evaluation?.fastCaseIds
  const selectionMatches = Array.isArray(coverage?.applicableCaseIds) && (evaluation?.selection === 'fast'
    ? Array.isArray(catalogIds) && Array.isArray(fastCaseIds) && fastCaseIds.length > 0
      && new Set(fastCaseIds).size === fastCaseIds.length && fastCaseIds.every(id => catalogIds.includes(id))
      && evaluation.referenceCase?.id === fastCaseIds[0] && evaluation.referenceCase.tier === 'fast'
      && coverage.applicableCaseIds.every((id: string) => fastCaseIds.includes(id))
    : evaluation?.selection === undefined && coverage.applicableCaseIds.includes(evaluation?.authoredCase?.id))
  if (handoff.runId !== source.runId || handoff.parentReportSha256 !== source.sha256 || handoff.releaseId !== releaseId
    || handoff.archiveSha256 !== archiveSha256 || handoff.workspaceId !== workspaceId
    || instance?.name !== previous.instance.name || instance.sourceId !== expectedSource || instance.entry !== previous.entry
    || instance.imageId !== previous.instance.image_id || instance.originalSessionId !== previous.sessionId
    || instance.loaded?.verification !== 'runtime-observer' || instance.loaded.digest !== debug.current?.loaded?.digest
    || instance.loaded.digest !== build.runtime?.candidateDigest || debug.workflow?.replyVerified !== true
    || handoff.environment?.base !== previous.base || handoff.environment.mcpRevision !== previous.mcpRevision
    || !isDeepStrictEqual(handoff.environment.model, source.source.configuration.selection)
    || !sha256Pattern.test(handoff.environment.effectiveControlSha256) || !/^[a-f0-9]{40}$/.test(candidate?.commit)
    || !/^[a-f0-9]{40}$/.test(candidate.tree) || candidate.sourceId !== `${expectedSource}@${candidate.commit}`
    || !/^refs\/hep\/acceptance\/j04\/[a-f0-9-]+$/.test(candidate.ref)
    || !/^sha256:[a-f0-9]{64}$/.test(candidate.platformDigest)
    || !sha256Pattern.test(candidate.assetContractSha256) || candidate.assetContractSha256 !== build.build?.assetContractSha256
    || !sha256Pattern.test(evaluation?.sha256) || candidate.evaluationSha256 !== evaluation.sha256
    || evaluation.sourceId !== expectedSource || evaluation.path !== `agents/${previous.agentId}/evaluation.md`
    || !Array.isArray(catalogIds) || !catalogIds.length || catalogIds.some(id => typeof id !== 'string' || !id)
    || new Set(catalogIds).size !== catalogIds.length || !isDeepStrictEqual(classification.toSorted(), catalogIds.toSorted())
    || !selectionMatches) {
    throw new Error('旅程 04 固定候选、用例目录或实际开发验证与交接证据不一致')
  }
  return { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment, development: handoff, source }
}

const evaluationRunIdPattern = /^run-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

/** 旅程 06 必须接续 05 已完成独立复核和完整计量的同批基线。 */
export function readFeedbackHandoff(root: string, file: string) {
  const { path, runId, report, phase, directory, reportRoot, sha256 } = readPassedJourneyReport(root, file, '05')
  const parent = report.baselineHandoff
  if (typeof parent?.report !== 'string' || !parent.report || resolve(reportRoot, parent.report) === path) {
    throw new Error('旅程 05 报告缺少原 04 固定候选交接')
  }
  const source = readBaselineHandoff(reportRoot, parent.report)
  const { releaseId, archiveSha256, workspaceId, environment, development } = source
  if (parent.sha256 !== source.sha256 || parent.runId !== source.runId || parent.releaseId !== releaseId
    || parent.archiveSha256 !== archiveSha256 || parent.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 05 引用的原 04 候选或同批工作区身份发生变化')
  }
  const { checkpoints } = baselineJourneyCheckpoints(directory, source, 'pass')
  const evidence = new Map<string, Buffer>()
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((entry: CheckpointReceipt) => entry.id === check.id)
    if (!recorded?.evidence?.includes(`baseline/${check.id}.json`) || !isDeepStrictEqual(recorded.evidence, check.evidence)) {
      throw new Error(`旅程 05 检查 ${check.id} 缺少同次基线证据`)
    }
    for (const name of recorded.evidence) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (digest(bytes) !== report.evidenceSha256?.[name]) throw new Error(`旅程 05 基线证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
  }
  if (evidence.size !== Object.keys(report.evidenceSha256 ?? {}).length) throw new Error('旅程 05 基线摘要集合与实际检查证据不一致')
  const read = (id: string) => {
    const bytes = evidence.get(`baseline/${id}.json`)
    if (!bytes) throw new Error(`旅程 05 缺少已验证的基线证据 ${id}`)
    return JSON.parse(bytes.toString('utf8'))
  }
  const baseline = read('baseline-handoff')
  const frozen = read('coverage-and-freeze')
  const sealed = read('baseline-sealed')
  const { mockObservations: _mockObservations, ...executed } = read('full-baseline')
  const review = read('evidence-and-review')
  const status = read('baseline-status')
  const repeat = read('repeated-submit')
  if (baseline.developmentRunId !== source.runId || baseline.parentReportSha256 !== source.sha256 || baseline.releaseId !== releaseId
    || baseline.archiveSha256 !== archiveSha256 || baseline.workspaceId !== workspaceId
    || !isDeepStrictEqual(baseline.candidate, development.candidate) || !isDeepStrictEqual(frozen.candidate, development.candidate)
    || !isDeepStrictEqual(baseline.evaluation, development.evaluation) || !isDeepStrictEqual(baseline.instance, development.instance)
    || !isDeepStrictEqual(baseline.coverage, frozen.coverage) || !isDeepStrictEqual(baseline.environment, frozen.environment)
    || !isDeepStrictEqual(baseline.mock, frozen.localMock)
    || frozen.environment?.mcpRevision !== development.environment.mcpRevision
    || frozen.environment?.effectiveControlSha256 !== development.environment.effectiveControlSha256
    || !isDeepStrictEqual(frozen.environment?.model, development.environment.model)) {
    throw new Error('旅程 05 的候选、用例、实例或运行条件与前序冻结证据不一致')
  }
  const cases = frozen.coverage?.applicableCaseIds
  const sameCases = (ids: unknown) => Array.isArray(cases) && Array.isArray(ids)
    && isDeepStrictEqual(ids.toSorted(), cases.toSorted())
  const run = baseline.runId
  const preview = read('baseline-preview')
  const submission = repeat.first?.receipt
  if (!evaluationRunIdPattern.test(run) || !isDeepStrictEqual(baseline.run, sealed) || !isDeepStrictEqual(executed, sealed) || sealed.runId !== run
    || sealed.state !== 'completed' || sealed.sealed !== true || sealed.cleanupComplete !== true
    || sealed.source !== development.candidate.sourceId || sealed.sourceRef !== `git:${development.candidate.commit}`
    || sealed.candidateSha256 !== development.candidate.platformDigest.slice('sha256:'.length)
    || sealed.evaluationDocumentSha256 !== development.evaluation.sha256 || sealed.image !== development.instance.imageId
    || sealed.imageFingerprint !== source.source.source.configuration.imageFingerprint
    || frozen.coverage?.complete !== true || !Array.isArray(cases) || !cases.length || new Set(cases).size !== cases.length
    || cases.some(id => !development.evaluation.caseIds.includes(id)) || !sameCases(sealed.caseIds)
    || !isDeepStrictEqual(frozen.preview, preview) || preview.runId !== run || preview.runCreated !== false
    || !sha256Pattern.test(sealed.inputsSha256) || preview.inputsSha256 !== sealed.inputsSha256
    || !sameCases(preview.caseIds) || repeat.verified !== true || repeat.inputsSha256 !== sealed.inputsSha256
    || repeat.duplicate?.via !== 'submission' || !isDeepStrictEqual(repeat, read('baseline-submit'))
    || submission?.runId !== run || !isDeepStrictEqual(submission, repeat.duplicate?.receipt) || !sha256Pattern.test(submission.requestSha256)
    || submission.source !== sealed.source || submission.sourceRef !== sealed.sourceRef || !sameCases(submission.caseIds)
    || submission.candidateSha256 !== sealed.candidateSha256 || submission.evaluationCasesSha256 !== sealed.evaluationCasesSha256
    || submission.fixtureSha256 !== preview.fixtureSha256) {
    throw new Error('旅程 05 的预览、重复提交与封存 Run 身份或适用用例范围不一致')
  }
  if (sealed.executionProgram || preview.executionProgram) {
    if (!isDeepStrictEqual(preview.executionProgram, sealed.executionProgram) || preview.sourceDiagnosis !== sealed.sourceDiagnosis
      || !sha256Pattern.test(sealed.inputsFileSha256)) throw new Error('旅程 05 的执行程序、诊断策略或输入锁文件摘要与预览不一致')
  }
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  const resources = baseline.resources
  if (status.runId !== run || status.status !== 'completed' || status.processFinished !== true || status.cleanupComplete !== true
    || review.runId !== run || review.state !== 'pass' || !isDeepStrictEqual(baseline.outcomes, review.cases)
    || !sameCases(review.cases?.map((item: { caseId: string }) => item.caseId))
    || !isDeepStrictEqual(resources, review.resources) || status.modelCallsComplete !== true || status.tokenUsageComplete !== true
    || !count(resources?.calls) || resources.calls !== status.modelCalls
    || !count(resources.tokens?.input) || resources.tokens.input !== status.tokenUsage?.input_tokens
    || !count(resources.tokens?.output) || resources.tokens.output !== status.tokenUsage?.output_tokens
    || !count(resources.tokens?.total) || resources.tokens.total !== status.tokenUsage?.total_tokens) {
    throw new Error('旅程 05 的逐用例复核或完整资源计量与封存 Run 不一致')
  }
  const toolsFile = 'baseline/required-tools-first-request.json'
  if (preview.requiredMcpTools !== undefined || sealed.requiredMcpTools !== undefined || evidence.has(toolsFile)) {
    const firstRequests = read('required-tools-first-request')
    const actual = firstRequests.cases
    const publication = frozen.publishedMock
    const boundToPublication = publication === undefined ? frozen.imageRole === 'managed'
      : sha256Pattern.test(publication?.mcpRevision) && publication.mcpRevision === frozen.environment?.mcpRevision
        && sha256Pattern.test(publication.runtimeProjectionRevision)
        && publication.runtimeProjectionRevision === frozen.coverage?.environment?.runtimeProjectionRevision
    if (!boundToPublication || preview.fixtureSha256 !== undefined || !isDeepStrictEqual(preview.requiredMcpTools, [publishedAssetTool])
      || !isDeepStrictEqual(sealed.requiredMcpTools, preview.requiredMcpTools)
      || firstRequests.runId !== run || !isDeepStrictEqual(firstRequests.requiredMcpTools, preview.requiredMcpTools)
      || !phase.checkpoints.find((check: CheckpointReceipt) => check.id === 'full-baseline')?.evidence?.includes(toolsFile)
      || !Array.isArray(actual) || !sameCases(actual.map(item => item?.caseId)) || !Array.isArray(sealed.cases)
      || !actual.every(item => typeof item.sessionId === 'string' && item.sessionId
        && item.sessionId === review.cases.find((row: any) => row.caseId === item.caseId)?.actual?.sessionId
        && sha256Pattern.test(item.traceSha256) && sealed.cases.some((row: any) => row.caseId === item.caseId
          && row.sources?.trace?.complete === true && row.sources.trace.sha256 === item.traceSha256))) {
      throw new Error('旅程 05 首轮固定工具的预览、封存和逐用例原生证据不一致')
    }
  }
  return { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment, baseline, source }
}

const feedbackProofPaths = {
  'native-feedback': ['trial.json', 'browser/result.json', 'browser-runtime.json'],
  'confirm-and-persist': ['confirm-and-persist.json'],
  'coverage-and-split': ['coverage-and-split.json'],
  'baseline-replay': ['baseline-replay.json'],
  'feedback-handoff': ['feedback-handoff.json'],
} as const

const feedbackIdPattern = /^feedback-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const prefixedDigest = /^sha256:[a-f0-9]{64}$/
const validCaseIds = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0
  && new Set(value).size === value.length && value.every(id => typeof id === 'string' && /^U-[A-Z0-9-]+$/.test(id))
const textValue = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const sameIds = (left: unknown, right: string[]) => validCaseIds(left) && isDeepStrictEqual(left.toSorted(), right.toSorted())

export function baselineBusinessIssues(outcomes: { caseId: string; independentVerdict: string }[]) {
  return outcomes.filter(outcome => outcome.independentVerdict !== 'passed').map(({ caseId, independentVerdict }) => ({
    caseId,
    summary: independentVerdict === 'failed' ? '原基线未达到业务预期' : '原基线业务结果待确认',
  }))
}

export function hasSealedBusinessReview(outcome: any, caseId: string, run: {
  runId: string; verdict: string; cases?: { caseId: string; sources: Record<string, { path: string; sha256?: string; complete?: boolean }> }[]
  requiredMcpTools?: readonly string[]; requiredToolsFirstRequest?: ReturnType<typeof firstRequiredToolsProof>
}, requiredMcpTools?: readonly string[]) {
  const sources = Array.isArray(run.cases) ? run.cases.find(row => row?.caseId === caseId)?.sources : undefined
  if (!isDeepStrictEqual(run.requiredMcpTools, requiredMcpTools)) return false
  const proof = run.requiredToolsFirstRequest
  if (requiredMcpTools === undefined && proof !== undefined) return false
  if (requiredMcpTools !== undefined && (!isDeepStrictEqual(requiredMcpTools, [publishedAssetTool])
    || proof?.runId !== run.runId || !isDeepStrictEqual(proof.requiredMcpTools, requiredMcpTools)
    || !Array.isArray(proof.cases) || proof.cases.length !== run.cases?.length || !outcome?.actual?.sessionId
    || !proof.cases.some(row => row.caseId === caseId && row.sessionId === outcome.actual.sessionId
      && row.traceSha256 === sources?.trace?.sha256))) return false
  return outcome?.caseId === caseId && outcome.state === 'pass'
    && ['passed', 'failed'].includes(outcome.independentVerdict)
    && outcome.independentVerdict === outcome.platformVerdict && outcome.platformVerdict === run.verdict
    && Object.entries(baselineReviewEvidenceNames).every(([kind, filename]) => {
      const ref = outcome.evidence?.[kind]
      const sealed = sources?.[kind]
      return sealed?.complete === true && ref?.path === `evolution/runs/${run.runId}/evidence/${caseId}/${filename}`
        && ref.path === sealed.path && ref.sha256 === sealed.sha256 && sha256Pattern.test(ref.sha256)
    })
}

function readOptimizationProofs(input: ReturnType<typeof readPassedJourneyReport>, source: ReturnType<typeof readFeedbackHandoff>) {
  const { directory, report, phase } = input
  const { checkpoints } = feedbackJourneyCheckpoints(directory, source, 'pass')
  const evidence = new Map<string, Buffer>()
  for (const check of checkpoints) {
    const recorded = phase.checkpoints.find((entry: CheckpointReceipt) => entry.id === check.id)
    const required = feedbackProofPaths[check.id as keyof typeof feedbackProofPaths]
    if (!isDeepStrictEqual(recorded?.evidence, check.evidence) || !required.every(name => recorded?.evidence?.includes(`feedback/${name}`))) {
      throw new Error(`旅程 06 检查 ${check.id} 缺少同次试用证据`)
    }
    for (const name of recorded?.evidence ?? []) {
      if (evidence.has(name)) continue
      const bytes = readFileSync(checkpointEvidence(directory, name))
      if (digest(bytes) !== report.evidenceSha256?.[name]) throw new Error(`旅程 06 试用证据的 SHA-256 摘要不一致：${name}`)
      evidence.set(name, bytes)
    }
  }
  if (evidence.size !== Object.keys(report.evidenceSha256 ?? {}).length) throw new Error('旅程 06 摘要集合与实际试用证据不一致')
  return (name: (typeof feedbackProofPaths)[keyof typeof feedbackProofPaths][number]) => {
    const bytes = evidence.get(`feedback/${name}`)
    if (!bytes) throw new Error(`旅程 06 缺少已验证的试用证据 ${name}`)
    return JSON.parse(bytes.toString('utf8'))
  }
}

/** 旅程 07 只接续已经完成业务确认、隔离分集和原版复跑的同批试用。 */
export function readOptimizationHandoff(root: string, file: string) {
  const input = readPassedJourneyReport(root, file, '06')
  const { path, runId, report, directory, reportRoot, sha256 } = input
  const parent = report.feedbackHandoff
  if (typeof parent?.report !== 'string' || !parent.report || resolve(reportRoot, parent.report) === path) {
    throw new Error('旅程 06 报告缺少原 05 基线交接')
  }
  const source = readFeedbackHandoff(reportRoot, parent.report)
  const { releaseId, archiveSha256, workspaceId, environment, baseline } = source
  if (parent.sha256 !== source.sha256 || parent.runId !== source.runId || parent.releaseId !== releaseId
    || parent.archiveSha256 !== archiveSha256 || parent.workspaceId !== workspaceId || report.options?.environment !== environment) {
    throw new Error('旅程 06 引用的原 05 基线或同批工作区身份发生变化')
  }
  const driver = JSON.parse(readFileSync(checkpointEvidence(directory, 'feedback/result.json'), 'utf8'))
  if (driver.mode !== 'journey') throw new Error('旅程 07 需要 06 同批正式试用证据')
  const read = readOptimizationProofs(input, source)
  const feedback = read('feedback-handoff.json')
  const confirmed = read('confirm-and-persist.json')
  const split = read('coverage-and-split.json')
  const replay = read('baseline-replay.json')
  const trial = read('trial.json')
  const browser = read('browser/result.json')
  const browserRuntime = read('browser-runtime.json')
  const { candidate, evaluation, instance } = source.source.development
  const agentId = source.source.source.instance.agentId
  if (feedback.parentReportSha256 !== source.sha256 || feedback.baselineRunId !== baseline.runId
    || feedback.releaseId !== releaseId || feedback.archiveSha256 !== archiveSha256 || feedback.workspaceId !== workspaceId
    || !isDeepStrictEqual(feedback.candidate, candidate) || !isDeepStrictEqual(feedback.environment, baseline.environment)) {
    throw new Error('旅程 06 的交接候选、运行条件及基线身份不一致')
  }
  const feedbackRows = browser.feedback
  if (browser.state !== 'pass' || browser.stage !== 'complete' || !prefixedDigest.test(browserRuntime.image)
    || trial.workspaceId !== workspaceId || browser.workspaceId !== workspaceId || trial.agentId !== agentId
    || trial.imageId !== instance.imageId || trial.source_id !== candidate.sourceId || browser.sourceId !== candidate.sourceId
    || !/^zz-test-06-[a-z0-9-]+$/.test(trial.name) || browser.instance !== trial.name || !prefixedDigest.test(trial.sourceDigest)
    || !prefixedDigest.test(trial.loadedDigest) || browser.sourceDigest !== trial.sourceDigest || browser.loadedDigest !== trial.loadedDigest
    || !textValue(trial.runtimeGeneration) || browser.runtimeGeneration !== trial.runtimeGeneration
    || !Array.isArray(feedbackRows) || new Set(feedbackRows.map(row => row?.id)).size !== feedbackRows.length
    || !feedbackRows.every(row => feedbackIdPattern.test(row?.id) && row.runtimeGeneration === trial.runtimeGeneration
      && textValue(row.sessionId) && textValue(row.messageId) && textValue(row.nativeVersion) && prefixedDigest.test(row.traceSha256)
      && prefixedDigest.test(row.selectionSha256) && Array.isArray(row.selectedTurnIds) && row.selectedTurnIds.length > 0
      && row.nativeWrites === 1 && row.platformWrites === 1)
    || !feedbackRows.some(row => row.rating === 'positive') || !feedbackRows.some(row => row.rating === 'negative')
    || new Set(feedbackRows.map(row => row.selectedTurnIds.length)).size < 2) {
    throw new Error('旅程 06 的反馈源、实际装载、原生提交或所选轨迹与同批试用不一致')
  }
  const document = confirmed.readback
  const cases = confirmed.cases
  const linked = confirmed.action === 'evidence'
  const documentChanged = document?.sha256 !== confirmed.beforeSha256
  if (confirmed.beforeSha256 !== evaluation.sha256 || (linked ? confirmed.written !== false || documentChanged
    : confirmed.action !== 'create' || confirmed.written !== true || !documentChanged)
    || document?.path !== `agents/${agentId}/evaluation.md`
    || !sha256Pattern.test(document.sha256) || !validCaseIds(document.caseIds)
    || !Array.isArray(cases) || !validCaseIds(cases.map(row => row?.caseId))
    || !cases.every(row => document.caseIds.includes(row.caseId) && row.state === 'accepted' && textValue(row.confirmedBy)
      && (!linked || row.caseLinkKind === 'evidence' && baseline.run.caseIds.includes(row.caseId))
      && textValue(row.conditions) && textValue(row.expectedBehavior) && feedbackRows.some(original => original.id === row.feedbackId
        && original.traceSha256 === row.traceSha256))) {
    throw new Error('旅程 06 缺少与原生反馈一致的业务确认、用例写入或文档回读')
  }
  const { developmentCaseIds, holdoutCaseIds, changedDevelopmentCaseIds } = split
  if (split.evaluationSha256 !== document.sha256 || !validCaseIds(developmentCaseIds) || !validCaseIds(holdoutCaseIds)
    || !sha256Pattern.test(split.holdoutEvaluationSha256)
    || split.holdoutManifestSha256 !== undefined && !sha256Pattern.test(split.holdoutManifestSha256)
    || (linked ? !isDeepStrictEqual(changedDevelopmentCaseIds, []) : !validCaseIds(changedDevelopmentCaseIds))
    || !developmentCaseIds.every(id => document.caseIds.includes(id))
    || holdoutCaseIds.some(id => document.caseIds.includes(id) || baseline.run.caseIds.includes(id))
    || !changedDevelopmentCaseIds.every(id => developmentCaseIds.includes(id))
    || !cases.every(row => (linked ? developmentCaseIds : changedDevelopmentCaseIds).includes(row.caseId))) {
    throw new Error('旅程 06 的开发集、独立留出集或正式用例范围不一致')
  }
  const runs = replay.runs
  const reused = replay.reusedBaseline
  const supplementaryOutcomes = linked ? [] : replay.outcomes
  const originalOutcome = baseline.outcomes.find((outcome: { caseId: string }) => outcome.caseId === reused?.caseId)
  const replayScopeMatches = linked
    ? runs?.length === 0 && cases.length === 1 && reused?.caseId === cases[0]?.caseId
      && reused.baselineRunId === baseline.runId && reused.evaluationSha256 === document.sha256
      && originalOutcome?.state === 'pass' && isDeepStrictEqual(reused.outcome, originalOutcome)
    : Array.isArray(runs) && sameIds(runs.flatMap(run => run?.caseIds ?? []), changedDevelopmentCaseIds)
      && Array.isArray(supplementaryOutcomes)
      && sameIds(supplementaryOutcomes.map(outcome => outcome?.caseId), changedDevelopmentCaseIds)
      && supplementaryOutcomes.every(outcome => runs.some(run => Array.isArray(run?.caseIds)
        && run.caseIds.includes(outcome.caseId) && hasSealedBusinessReview(outcome, outcome.caseId, run, baseline.run.requiredMcpTools)))
  if (replay.evaluationSha256 !== document.sha256 || !Array.isArray(runs) || new Set(runs.map(run => run?.runId)).size !== runs.length
    || !runs.every(run => evaluationRunIdPattern.test(run?.runId) && run.runId !== baseline.runId && run.state === 'completed'
      && run.sealed === true && run.cleanupComplete === true && run.source === candidate.sourceId && run.sourceRef === baseline.run.sourceRef
      && run.candidateSha256 === baseline.run.candidateSha256 && run.evaluationSource === 'current'
      && run.evaluationDocumentSha256 === document.sha256 && run.image === instance.imageId
      && sha256Pattern.test(run.inputsSha256) && sha256Pattern.test(run.evaluationCasesSha256) && validCaseIds(run.caseIds))
    || !replayScopeMatches) {
    throw new Error('旅程 06 缺少用原版本对全部新增或修改开发用例完成的补充基线')
  }
  if (feedback.evaluationSha256 !== document.sha256 || !sameIds(feedback.developmentCaseIds, developmentCaseIds)
    || !sameIds(feedback.holdoutCaseIds, holdoutCaseIds) || feedback.holdoutEvaluationSha256 !== split.holdoutEvaluationSha256
    || (linked ? !isDeepStrictEqual(feedback.changedDevelopmentCaseIds, []) : !sameIds(feedback.changedDevelopmentCaseIds, changedDevelopmentCaseIds))
    || !Array.isArray(feedback.issues) || !feedback.issues.every((issue: { caseId: string; summary: string; feedbackId?: string }) => issue
      && developmentCaseIds.includes(issue.caseId) && textValue(issue.summary)
      && (issue.feedbackId === undefined || cases.some(row => row.caseId === issue.caseId && row.feedbackId === issue.feedbackId)))
    || !baselineBusinessIssues([...baseline.outcomes, ...supplementaryOutcomes]).every(expected => feedback.issues.some(
      (issue: { caseId: string }) => issue.caseId === expected.caseId))) {
    throw new Error('旅程 06 交接中的待解决问题或用例分集与已核对的证据不一致')
  }
  const issues = feedback.issues.map(({ caseId, summary, feedbackId }: { caseId: string; summary: string; feedbackId?: string }) =>
    ({ caseId, summary, ...(feedbackId ? { feedbackId } : {}) }))
  const development = { evaluationSha256: document.sha256 as string, developmentCaseIds, holdoutCaseIds,
    holdoutEvaluationSha256: split.holdoutEvaluationSha256 as string,
    ...(split.holdoutManifestSha256 === undefined ? {} : { holdoutManifestSha256: split.holdoutManifestSha256 as string }),
    changedDevelopmentCaseIds, issues }
  const supplementaryRuns = runs.map(({ runId, caseIds, source, sourceRef, candidateSha256, evaluationCasesSha256 }: {
    runId: string; caseIds: string[]; source: string; sourceRef: string;
    candidateSha256: string; evaluationCasesSha256: string
  }) => ({ runId, caseIds, source, sourceRef, candidateSha256, evaluationCasesSha256 }))
  return { path, runId, releaseId, archiveSha256, workspaceId, sha256, environment, feedback: development, supplementaryRuns, source }
}

export function instanceLifecycleCheckpoint(directory: string): CheckpointReceipt[] {
  const path = 'instance-gui/result.json'
  if (!existsSync(join(directory, path))) return []
  const report: CheckReport = JSON.parse(readFileSync(checkpointEvidence(directory, path), 'utf8'))
  if (report.state !== 'pass') return []
  const passes = new Set(report.checks?.filter(check => check.ok).map(check => check.name))
  const required = [
    '丢失受理响应并刷新页面后恢复原创建结果',
    '创建使用当前业务来源和持久运行身份',
    '停止回执可独立查询',
    '启动保持来源、端口、HOME、镜像与模型配置',
    '重启保持来源、端口、HOME、镜像与模型配置',
    '生命周期后实际加载保持当前状态',
  ]
  return required.every(name => passes.has(name)) ? [{ id: 'instance-lifecycle', state: 'pass', evidence: [path] }] : []
}

export function harnessReloadCheckpoint(directory: string, imageId: string): CheckpointReceipt[] {
  const path = 'harness-reload/result.json'
  if (!existsSync(join(directory, path))) return []
  const report: CheckReport & { selected_image?: { id?: string } } = JSON.parse(readFileSync(checkpointEvidence(directory, path), 'utf8'))
  if (report.state !== 'pass') return []
  if (report.selected_image?.id !== imageId) throw new Error('Harness 重载回执的 Runtime 与冻结批次不符')
  const passed = report.checks?.filter(check => check.ok).map(check => check.name) ?? []
  const required = [
    '公开编辑应用后回读与实际文件一致',
    '未提交业务修改只提示并标记待重载',
    '重载返回实际装载current回执',
    '重载后保留HOME、端口、镜像及原生会话日志前缀',
    '重启后保留HOME、端口、镜像及原生会话日志前缀',
  ]
  return required.every(name => passed.includes(name)) && passed.filter(name => name === '实际原生插件返回V2').length >= 2
    ? [{ id: 'build-and-reload', state: 'pass', evidence: [path] }] : []
}
