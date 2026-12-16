import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { publicOutput } from '../tools/package.mts'
import { workspaceScratchDirectory } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { activateHandoff, openPrivatePlatform, verifyConfigurationForInstance } from './configuration.mts'
import { runInstanceLifecycle } from './instance-journey-lifecycle.mts'
import { prepareMockConnectivity, probeInstanceSession } from './instance-journey-native.mts'
import { readInstanceHandoff } from './journey-checks.mts'
import { journeyAgentId, journeyContract } from './journey-deep.mts'
import { persist } from './journey-stage.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { hasJourneyHarness } from './mock-asset-followup.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const checks = journeyContract[2].checkpoints
const progress = (message: string) => console.error(`旅程 03 ${message}`)
const yaml = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')

function businessGateway(data: string, expected: string | undefined) {
  const gateway = JSON.parse(readFileSync(join(data, 'config/business-access.json'), 'utf8')).gateway
  const bridge = dockerBridgeAddress()
  const port = gateway?.port
  if (!bridge || !Number.isInteger(port) || port <= 1024 || port > 65535 || gateway.host !== bridge
    || gateway.publicOrigin !== `http://${bridge}:${port}` || gateway.publicOriginMode !== 'explicit' || gateway.publicOrigin !== expected) {
    throw Object.assign(new Error('01 私有安装缺少 Docker 可达的独立业务网关，无法预览或创建容器实例'), { blocked: true })
  }
  return gateway.publicOrigin as string
}

export function isolateOptionalNotifications(data: string) {
  // 03 使用资产查询。通知订阅须留在开发容器内部，禁止访问 Harness 内的历史上游。
  const path = join(data, 'config/deployment.yaml'), key = 'SECURITY_NOTIFICATIONS_NATS_URL', endpoint = 'nats://127.0.0.1:14222'
  const configuration = yaml.load(readFileSync(path, 'utf8'))
  assert.equal(configuration.schemaVersion, 1, '私有部署配置版本无效')
  configuration.runtimeEnvironment ??= {}
  if (configuration.runtimeEnvironment[key] !== endpoint) {
    configuration.runtimeEnvironment[key] = endpoint
    const staging = mkdtempSync(join(workspaceScratchDirectory(data, 'work'), 'operation-journey-03-'))
    try {
      const temporary = join(staging, 'deployment.yaml')
      writeFileSync(temporary, yaml.dump(configuration, { lineWidth: -1, noRefs: true }), { flag: 'wx', mode: 0o600 })
      renameSync(temporary, path)
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  return { optionalNotifications: { endpoint, exercised: false } }
}

export async function inspectInstalledDirectory(program: string) {
  const path = pathToFileURL(join(program, 'packages/host/hep-context/contracts/directory-layout.ts'))
  const { inspectLayout } = await import(path.href)
  return inspectLayout(dirname(program)) as ReturnType<typeof import('../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts').inspectLayout>
}

async function main() {
  const { values } = parseArgs({ options: {
    handoff: { type: 'string' }, output: { type: 'string' }, agent: { type: 'string', default: journeyAgentId },
  } })
  assert.ok(values.handoff && values.output, '03 需要 --handoff 和 --output')
  const source = readInstanceHandoff(root, values.handoff)
  const { runId, releaseId, archiveSha256, workspaceId, configuration } = source
  const handoff = { runId, releaseId, archiveSha256, workspaceId }
  const output = resolve(values.output)
  mkdirSync(output, { mode: 0o700 })
  type Checkpoint = { id: string; state: 'pass' | 'fail' | 'blocked'; evidence: string[]; reason?: string }
  const report: {
    journey: '03'; state: 'running' | Checkpoint['state']; handoff: typeof handoff; checkpoints: Checkpoint[]; failure?: { message: string; detail?: string }
  } = { journey: '03', state: 'running', handoff, checkpoints: [] }
  const save = (name: string, evidence: unknown) => persist(join(output, name), evidence)
  let current = checks[0].id
  const phase = (id: string) => { current = id; console.error(`阶段：${id}`) }
  const record = (id: string, evidence: unknown, extra: string[] = []) => {
    const file = `${id}.json`
    save(file, evidence)
    report.checkpoints.push({ id, state: 'pass', evidence: [file, ...extra] })
    current = checks[report.checkpoints.length]?.id ?? id
    save('result.json', report)
  }

  try {
    assert.equal(values.agent, journeyAgentId, `03 的工具验收固定使用 ${journeyAgentId}`)
    phase('selection-and-preview')
    const installation = source.source.installation.paths.installation
    if (!hasJourneyHarness(installation)) {
      throw Object.assign(new Error(`同批私有安装缺少旅程 03 所需的业务智能体 ${journeyAgentId}`), { blocked: true })
    }
    progress('核对 02 的私有安装、配置修订和同批标准镜像')
    const gatewayOrigin = businessGateway(configuration.data, source.source.installation.journey01Details['installation-handoff'].businessOrigin)
    const target = { ...await activateHandoff(source.source), workspaceId, gatewayOrigin }
    const { platform } = await openPrivatePlatform(target.base, target.data, workspaceId)
    const [images, models, mcp, control] = await Promise.all([
      platform('instances/runtime-images/list', { environment: target.environment, arch: target.arch }),
      platform('models/list'), platform('mcp/configuration'), platform('mcp/control/status'),
    ])
    assert.ok(images.selected?.id === configuration.imageId && images.selected?.fingerprint === configuration.imageFingerprint,
      '当前标准镜像与 02 配置交接不符')
    assert.deepEqual(models.platform_default, configuration.selection, '当前管理助手模型与 02 配置交接不符')
    assert.ok(models.business_allowed?.some((route: any) => route.provider === configuration.selection.provider
      && route.model === configuration.selection.model), '02 已验证的模型未获准用于当前业务实例')
    verifyConfigurationForInstance(configuration, mcp, control)

    const name = `zz-test-03-${randomUUID().slice(0, 12)}`
    save('instance-intent.json', { name, agentId: values.agent, workspaceId, gateway: target.gatewayOrigin })
    progress('将私有安装的 Mock 资产查询隔离至本机')
    const connectivity = await prepareMockConnectivity({ platform, target, installation })
    save('mock-connectivity.json', { ...connectivity.evidence, ...isolateOptionalNotifications(target.data) })
    const operations: unknown[] = []
    const lifecycle = await runInstanceLifecycle({ platform, target: { ...target, businessOrigin: target.gatewayOrigin },
      agentId: values.agent, name, modelSelection: configuration.selection,
      async onPreview(evidence) {
        record('selection-and-preview', evidence, ['instance-intent.json', 'mock-connectivity.json'])
        phase('instance-lifecycle')
      },
      async onOperation(operation) {
        operations.push(operation)
        save('instance-operations.json', operations)
      },
      onProgress: progress,
    })
    const { instance, entry, sessionId, observations, preview } = lifecycle
    const directoryLayout = await inspectInstalledDirectory(target.program)
    save('installed-directory-layout.json', directoryLayout)
    assert.ok(directoryLayout.ok, directoryLayout.issues.map(issue => `${issue.path} ${issue.message}`).join('\n'))
    record('instance-lifecycle', { instance, sessionId, observations, operations: lifecycle.lifecycle }, ['instance-operations.json', 'installed-directory-layout.json'])

    phase('native-business-session')
    const task = await probeInstanceSession({ platform, target, instance, modelSelection: configuration.selection, progress, save })
    record('native-business-session', task, ['native-source-discovery.json', 'native-readiness.json', 'native-request.json', 'native-turn.json'])

    phase('instance-handoff')
    const [identity, latest, mock, currentControl] = await Promise.all([
      target.assertReady(), platform('instances/detail', { name }), connectivity.verify(), platform('mcp/control/status'),
    ])
    assert.deepEqual(identity, target.identity, '实例验收期间私有平台进程或数据库发生变化')
    // 注册实例允许更新访问文件的写入版本。此处核对实际权限配置，单独记录最新写入版本供下一阶段使用。
    assert.ok(isDeepStrictEqual(currentControl.configuration, control.configuration), '实例验收期间运行权限配置发生变化')
    assert.equal(latest.instance.state, 'running')
    assert.equal(latest.instance.name, name)
    assert.equal(latest.instance.source_id, instance.source_id)
    assert.equal(latest.instance.image_id, configuration.imageId)
    const loaded = instance.asset_status?.loaded
    assert.ok(loaded && latest.instance.asset_status.status === 'current', '交接时缺少实际装载回执')
    const latestLoaded = Object.fromEntries(Object.keys(loaded).map(key => [key, latest.instance.asset_status.loaded?.[key]]))
    assert.deepEqual(latestLoaded, loaded, '原生业务请求后实际装载版本发生变化')
    record('instance-handoff', {
      ...handoff, parentReportSha256: source.sha256, ...identity, base: target.base.href, entry: entry.href,
      program: target.program, data: target.data, agentId: values.agent, instance, preview,
      sessionId: task.sessionId, requestId: task.requestId, mcpRevision: mock.afterRevision,
      initialControlRevision: configuration.controlRevision, controlRevision: currentControl.revision,
    })
    report.state = 'pass'
  } catch (error) {
    report.state = (error as { blocked?: boolean }).blocked ? 'blocked' : 'fail'
    const diagnostic = publicOutput((error as Error).message).trim()
    const [summary, ...details] = diagnostic.split('\n')
    report.failure = { message: summary, ...(details.length ? { detail: details.join('\n').slice(-4096) } : {}) }
    save('failure.json', report.failure)
    const nativeEvidence = current === 'native-business-session'
      ? ['native-source-discovery.json', 'native-readiness.json', 'native-request.json', 'native-turn.json', 'native-http-failure.json', 'native-cancel.json']
        .filter(file => existsSync(join(output, file)))
      : []
    report.checkpoints.push({ id: current, state: report.state, reason: report.failure.message, evidence: ['failure.json', ...nativeEvidence] })
  } finally { save('result.json', report) }
  console.log(JSON.stringify({ state: report.state, evidence: output, failure: report.failure }))
  process.exitCode = report.state === 'pass' ? 0 : report.state === 'blocked' ? 2 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(publicOutput((error as Error).message)); process.exitCode = 1 })
