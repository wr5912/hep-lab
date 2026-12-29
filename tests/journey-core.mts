import assert from 'node:assert/strict'
import { declaresMockSource } from './journey-answer.mts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { publicOutput } from '../tools/package.mts'
import { platformRuntimeArchive } from '../harness-engineering-platform/packages/tooling/hep-deploy/runtime-image-archive.mts'
import { checkpointEvidence, readConfigurationHandoff, readPassedJourneyReport } from './journey-checks.mts'
import { groupedAssetTool, journeyAgentId as agent, journeyContract, journeyContractVersion as version, type JourneyId } from './journey-contract.mts'
import { activateHandoff, openPrivatePlatform, prepareJourneyDatabase, probeFeedbackReadiness } from './configuration.mts'
import { configureBusinessDefault, configureImageAndAssistant, journeyModel as model } from './configuration-settings.mts'
import { prepareMockConnectivity, probeInstanceSession, verifyRuntimeProjection } from './instance-journey-native.mts'
import { isolateOptionalNotifications } from './instance-journey.mts'
import { assertJourneyLayout, inspectJourneyLayout, verifyJourneyMounts } from './journey-layout.mts'
import { journeyBusinessPluginMedia, observeHostedJourneyPlugins } from './journey-plugin-runtime.mts'
import { inspectWebDirectoryRuntime } from './journey-web-directory.mts'
import { hashMcpConfiguration } from './journey-mcp-addresses.mts'
import { authorJourneyEvaluation } from './harness-journey-cases.mts'
import { inspectStandaloneMedia, verifyStandaloneExportSource, verifyStandaloneProgram } from './delivery-journey-artifact.mts'
import { runStandaloneDelivery } from './delivery-journey-standalone.mts'
import { candidate, codeOnlyModel, editInstructions, evaluate, registerVariant } from './journey-sample.mts'
import { feedback, operate, originalSession, saved } from './journey-operations.mts'
import { persist, proofPath } from './journey-stage.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const progress = (message: string) => {
  if (!/已用时|已运行/.test(message)) console.error('进展：' + message)
}

async function run(id: JourneyId, directory: string, timeoutMs: number) {
  const stages = dirname(dirname(directory)), chain = dirname(stages), runId = basename(chain)
  assert.ok(journeyContract.some(row => row.id === id && id !== '01') && basename(stages) === 'stages')
  assert.ok(realpathSync(directory) === directory && directory === join(stages, id + '.logs', basename(directory)))
  assert.equal(saved(join(dirname(chain), 'chain-progress.json')).runId, runId)
  const operations = join(chain, 'operations')
  mkdirSync(operations, { mode: 0o700, recursive: true })
  assert.equal(realpathSync(operations), operations)
  const path = (name: string) => join(operations, id + '-' + name + '.json')
  const proof = (stage: JourneyId) => {
    const prior = readPassedJourneyReport(root, join(stages, stage + '.json'), stage, version)
    const name = proofPath(stage)
    const bytes = readFileSync(checkpointEvidence(prior.directory, name))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), prior.report.evidenceSha256[name])
    return JSON.parse(bytes.toString())
  }
  const installed = join(stages, '01.json')
  const handoff = readConfigurationHandoff(root, installed, version)
  const { workspaceId } = handoff
  const { release } = readPassedJourneyReport(root, installed, '01', version).report.batch
  let target = await activateHandoff(handoff)
  const database = id === '02' ? await prepareJourneyDatabase(target, join(operations, '02-database-cutover')) : undefined
  if (database?.changed) target = await activateHandoff(handoff)
  const { program, data, imageId, arch } = target
  const installation = dirname(program), repository = join(installation, 'manager-workspace/business-agents')
  assert.equal(imageId, release.image.id)
  const client = await openPrivatePlatform(target.base, data, workspaceId)
  const { platform } = client
  const source = release.standalone.sourceId, working = 'business:' + agent
  const installationHandoff = handoff.installation.journey01Details['installation-handoff']
  const { businessOrigin } = installationHandoff
  const pluginMedia = journeyBusinessPluginMedia(installationHandoff.pluginRelease)
  const mountsFor = ({ containerId, imageId }: { containerId: string; imageId: string }) => {
    assert.match(containerId, /^[a-f0-9]{64}$/)
    const actual = JSON.parse(execFileSync('docker', ['container', 'inspect', '--format',
      '{"id":{{json .Id}},"image":{{json .Image}},"mounts":{{json .Mounts}}}', containerId],
      { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }))
    assert.ok(actual.id === containerId && actual.image === imageId, '实际托管容器使用了不同的标准 Runtime 镜像')
    return actual.mounts
  }
  const name = (part: string) => 'zz-test-' + part + '-' + runId.slice(0, 10)
  const turn = async (instance: { name: string; source: string }, codeOnly = false) => {
    const pending = path('native')
    return probeInstanceSession({ platform, target: { ...target, workspaceId, businessOrigin }, modelSelection: codeOnly ? codeOnlyModel : model,
      instance: { name: instance.name, source_id: instance.source }, progress, resumable: true, checkpoint: saved(pending),
      codeOnly, assetTool: groupedAssetTool,
      ...(id === '12' ? { verifyReply(reply: string) { assert.ok(declaresMockSource(reply), '候选最终答复缺少肯定的模拟来源声明') } } : {}),
      save(file, data: any) {
        if (file === 'native-request.json') persist(pending, data)
        if (file === 'native-turn.json' && data.turnEnd !== 'completed') rmSync(pending, { force: true })
      } })
  }
  if (id !== '02') {
    const mcp = await platform('mcp/configuration')
    assert.equal(hashMcpConfiguration(mcp.value), proof('02').businessMock.mockSha256, 'MCP 配置偏离本轮 Mock')
    verifyRuntimeProjection(data, mcp)
  }
  const perform = async () => {
    switch (id) {
      case '02': {
        assert.equal((await probeFeedbackReadiness(platform)).state, 'ready', '反馈数据库尚未就绪')
        progress('核对标准镜像和模型配置')
        const setting = await configureImageAndAssistant({ platform, ...target })
        assert.equal(setting.image.fingerprint, release.image.fingerprint)
        const business = await configureBusinessDefault({ platform, testedSelection: setting.selection })
        isolateOptionalNotifications(data)
        progress('保存全部 MCP 地址并切换本机只读 Mock')
        const { evidence: businessMock } = await prepareMockConnectivity({ platform, target: { ...target, workspaceId }, installation, grouped: true })
        return { ...setting, business: business.after, businessMock, database: { domains: database!.domains, feedbackReady: true } }
      }
      case '03': {
        const hosted = await operate(platform, { operation: 'create', name: name('host'), source, feedback: true }, imageId, path('create'), progress)
        const task = await turn(hosted)
        const readonly = await operate(platform, { operation: 'create', name: name('host-readonly'), source,
          workspaceMode: 'read-only' }, imageId, path('create-readonly'), progress)
        const directoryLayout = await inspectJourneyLayout(program, installation, 'workspace')
        persist(path('installed-directory-layout'), directoryLayout)
        assertJourneyLayout(directoryLayout, installation, 'workspace')
        const inspectWeb = async (instance: typeof hosted, workspaceWritable: boolean) => {
          const mounts = mountsFor(instance)
          const root = join(data, '.hep/state/instances', instance.name)
          const home = join(root, 'dsh-home'), projectWorkspace = join(root, 'project-workspace')
          const directoryMounts = verifyJourneyMounts(mounts, home, projectWorkspace, { workspaceWritable })
          const directoryRuntime = inspectWebDirectoryRuntime({ root: installation, layout: 'workspace', containerId: instance.containerId,
            home, projectWorkspace, mounts, workspaceWritable })
          const actual = pluginMedia && (await platform('instances/detail', { name: instance.name })).instance
          const pluginRuntime = actual && observeHostedJourneyPlugins(data, { ...instance, agentId: agent, mounts }, actual.asset_status, pluginMedia)
          return { ...instance, directoryMounts, directoryRuntime, pluginRuntime }
        }
        return { ...await inspectWeb(hosted, true), turn: task, directoryLayout, readonlyWeb: await inspectWeb(readonly, false) }
      }
      case '04': {
        const request = { name: name('edit'), source: working }
        const initial = saved(path('initial')) ?? await operate(platform, { ...request, operation: 'create' }, imageId, path('create'), progress)
        persist(path('initial'), initial)
        const edited = await editInstructions(platform, '查询资产详情时，按工具回执给出编号和主机名。')
        const reloaded = await operate(platform, { ...request, operation: 'reload', port: initial.port }, imageId, path('reload'), progress)
        assert.notEqual(initial.digest, reloaded.digest)
        const { evaluation } = await authorJourneyEvaluation({ platform, sourceId: working, onProgress: progress })
        return { edited, before: initial.digest, reloaded, evaluation }
      }
      case '05':
      case '08': {
        const evaluation = proof('04').evaluation
        const result = await evaluate(client, { data, release, requireDisclosure: id === '08', source: id === '05' ? source : proof('07').sourceId,
          evaluation, timeoutMs, progress, path: path('run') })
        if (id === '05') return result
        const baseline = proof('05')
        assert.notEqual(result.runId, baseline.runId)
        assert.equal(result.caseId, baseline.caseId)
        assert.equal(result.casesSha256, baseline.casesSha256)
        assert.deepEqual(result.actual.mock, baseline.actual.mock)
        return { ...result, baselineRunId: baseline.runId, disclosureChange: baseline.actual.disclosed ? '保持' : '改善' }
      }
      case '06': return feedback(platform, proof('03'))
      case '07': {
        const frozen = await candidate(platform, repository, directory, proof('04').evaluation, proof('06'))
        assert.equal(frozen.parent, release.repositories.business_agents.commit)
        assert.notEqual(frozen.platformDigest, 'sha256:' + proof('05').candidateSha256)
        return frozen
      }
      case '09': {
        progress('在隔离业务仓登记低算力变体')
        const variant = await registerVariant(platform, repository, data, proof('07'), runId, path('variant'))
        const hosted = await operate(platform, { operation: 'create', name: name('low'), source: variant.source, selection: codeOnlyModel }, imageId, path('create'), progress)
        const result = await turn(hosted, true)
        variant.restore()
        return { ...hosted, variantId: variant.variantId, parent: variant.parent, turn: result }
      }
      case '10': {
        const hosted = proof('03')
        const { instance } = await platform('instances/detail', { name: hosted.name })
        assert.ok(instance.source_id === source && instance.state === 'running' && instance.image_id === imageId
          && instance.asset_status.loaded.container_id === hosted.containerId && instance.asset_status.loaded.digest === hosted.digest)
        const hostedPluginRuntime = pluginMedia && observeHostedJourneyPlugins(data,
          { ...hosted, agentId: agent, mounts: mountsFor(hosted) }, instance.asset_status, pluginMedia)
        assert.deepEqual(hostedPluginRuntime, hosted.pluginRuntime, '交付时的托管运行插件与旅程 03 的装载证据不同')
        progress('核对已备独立包、标准镜像原件与托管版本')
        const shared = platformRuntimeArchive(data, { id: imageId, fingerprint: release.image.fingerprint, arch })
        assert.equal(shared.sha256, release.standalone.runtimeSha256)
        const preview = JSON.parse(execFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), ['agent-preview', '--program-root', program,
          '--data-root', data, '--agent-id', agent, '--source', source, '--arch', arch, '--mode', 'offline'],
        { cwd: program, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }))
        const sourceCommit = release.repositories.business_agents.commit
        const { exportSha256 } = await verifyStandaloneExportSource({ programRoot: program, assetRoot: data, agentId: agent,
          experimentId: source, arch, mode: 'offline' }, { sourceCommit, candidateSha256: proof('05').candidateSha256 }, preview)
        const medium = await inspectStandaloneMedia(release.standalone.archive, { agentId: agent, sourceId: source, sourceCommit,
          candidateSha256: exportSha256, arch, image: { id: shared.id, fingerprint: shared.fingerprint, archiveSha256: shared.sha256 } }, preview)
        assert.equal(medium.archiveSha256, release.standalone.sha256)
        assert.equal(medium.installerSha256, release.standalone.installerSha256)
        await verifyStandaloneProgram(program, medium)
        const result = await runStandaloneDelivery({ program, data, sourceId: source, arch }, medium, exportSha256,
          (file, data) => persist(join(directory, file), data), progress, { directory, idle: timeoutMs, pluginMedia })
        assert.deepEqual(result.runtime.pluginRuntime?.packages, hostedPluginRuntime?.packages, '托管与独立实际安装文件或插件摘要不同')
        return { source, hosted: hosted.containerId, hostedPluginRuntime, image: medium.image, arch, installerSha256: medium.installerSha256, ...result }
      }
      case '11':
      case '12': {
        const hosted = proof('03'), before = id === '11' ? hosted : proof('11')
        const next = id === '11' ? source : proof('07').sourceId
        const current = await operate(platform, { operation: 'restart', name: hosted.name, source: next, previous: before.source,
          port: hosted.port }, imageId, path('restart'), progress)
        assert.notEqual(current.containerId, before.containerId)
        if (id === '11') return { ...current, session: await originalSession(platform, hosted) }
        assert.notEqual(current.source, before.source)
        return { ...current, previous: before.source, turn: await turn(current) }
      }
    }
  }
  const body = await perform()
  assert.ok(body)
  await target.assertReady()
  persist(join(directory, proofPath(id)), { ...body, state: 'pass', workspaceId, agentId: agent, id })
}

const [, , stage, directory, timeout] = process.argv
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run(stage as JourneyId, directory, Number(timeout)).catch(error => {
    const state = error.blocked ? 'blocked' : error.inconclusive ? 'inconclusive' : 'fail'
    const message = publicOutput(error.message).slice(0, 2000)
    persist(join(directory, proofPath(stage as JourneyId)), { state, failure: { message } })
    console.error(message)
    process.exitCode = state === 'blocked' ? 2 : state === 'inconclusive' ? 3 : 1
  })
}
