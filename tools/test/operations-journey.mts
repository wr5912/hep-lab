import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { harnessDigest } from '../../harness-engineering-platform/packages/tooling/hep-deploy/agent/layout.mts'
import { managedState, ownsPort } from '../../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { readGatewayProjection } from '../../harness-engineering-platform/packages/host/hep-instances/contracts/route-projection.ts'
import { publicOutput } from '../package.mts'
import { openPrivatePlatform } from './configuration.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { readNativeEvents } from './operations-journey-native.mts'
import { operationsContinuationProofs, readOperationsContinuation } from './operations-journey-evidence.mts'
import type { CheckpointReceipt } from './journey-checks.mts'
import { componentUpdateObservationFile, componentUpdateReceipt, matchingOperationsFeedback, observeOperationsTrace, operationsEntry,
  operationsFeedbackArchiveFile, operationsFeedbackFile, operationsFeedbackInput, operationsFeedbackInputFile, operationsObservationFile,
  operationsPendingCheckpoints, operationsTraceFile, readComponentUpdateEvidence, readOperationsHandoff } from './operations-journey-handoff.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const run = promisify(execFile)
const containerFields = '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"startedAt":{{json .State.StartedAt}},"workspace":{{json (index .Config.Labels "io.hep.workspace")}},"standalone":{{json (index .Config.Labels "io.hep.standalone")}},"mounts":{{json .Mounts}}}'

async function observe(target: { runtimeId: string; image: string; harnessSha256?: string }) {
  const { stdout } = await run('docker', ['container', 'inspect', '--format', containerFields, target.runtimeId], { timeout: 15_000 })
  const value = JSON.parse(stdout)
  assert.ok(value.id === target.runtimeId && value.image === target.image && value.running === true,
    '实际容器或镜像与旅程 10 运维交接不一致')
  const observation = { id: value.id, image: value.image, startedAt: value.startedAt,
    workspace: value.workspace, standalone: Boolean(value.standalone) }
  if (!target.harnessSha256) return observation
  const mount = value.mounts.find((entry: { Destination: string }) => entry.Destination === '/opt/standalone/harness')
  assert.ok(mount?.Type === 'bind' && mount.RW === false && isAbsolute(mount.Source), '独立容器缺少只读 Harness 挂载')
  const harnessSha256 = harnessDigest(mount.Source)
  assert.equal(harnessSha256, target.harnessSha256, '独立容器挂载的 Harness 字节与交付介质不同')
  return { ...observation, harnessSha256 }
}

export { readNativeEvents } from './operations-journey-native.mts'

async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, output: { type: 'string' }, 'component-update-evidence': { type: 'string' },
    'operations-evidence': { type: 'string' } } })
  assert.ok(values.handoff && values.output, '11 需要 --handoff 与 --output')
  const handoff = readOperationsHandoff(root, values.handoff)
  const { runId, releaseId, archiveSha256, workspaceId, sha256, delivery, selection, hostedBusiness } = handoff
  const { data, program, base: platformUrl } = handoff.platform
  const base = new URL(platformUrl)
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const evidenceSha256: Record<string, string> = {}
  const save = (file: string, payload: unknown) => {
    const bytes = JSON.stringify(payload, null, 2) + '\n'
    writeFileSync(join(output, file), bytes, { mode: 0o600, flag: 'wx' })
    if (file !== 'result.json') evidenceSha256[`operations/${file}`] = createHash('sha256').update(bytes).digest('hex')
  }
  let componentCheck = componentUpdateReceipt()
  if (values['component-update-evidence']) {
    console.error('阶段：offline-component-updates')
    try {
      const observation = readComponentUpdateEvidence(root, values['component-update-evidence'], handoff)
      save(componentUpdateObservationFile, observation)
      componentCheck = componentUpdateReceipt(observation)
    } catch (error) {
      componentCheck = componentUpdateReceipt(undefined, `无法核对正式批次的两仓更新证据：${publicOutput((error as Error).message).split('\n', 1)[0]}`)
    }
  }
  const checkpoints = new Map(operationsPendingCheckpoints().map(check => [check.id, check]))
  checkpoints.set(componentCheck.id, componentCheck)
  const blocked = (message: string, evidence: string[] = []) => {
    if (checkpoints.get('business-and-observation')?.state === 'blocked') {
      checkpoints.set('business-and-observation', { id: 'business-and-observation', state: 'blocked', reason: message, evidence })
    }
    const results = [...checkpoints.values()]
    const failure = results.find(check => check.state === 'fail')
    save('result.json', { mode: 'journey', journey: '11', state: failure ? 'fail' : 'blocked',
      handoff: { runId, releaseId, archiveSha256, workspaceId }, sourceReportSha256: sha256, delivery, evidenceSha256,
      checkpoints: results, failure: { message: failure?.reason ?? message } })
    process.exitCode = failure ? 1 : 2
  }

  console.error('阶段：business-and-observation')
  const live = managedState(data, program)
  if (base.protocol !== 'http:' || (base.hostname !== '127.0.0.1' && base.hostname !== dockerBridgeAddress()) || Number(base.port) < 1024
    || base.port === '18120' || base.pathname !== '/hep/' || base.username || base.password || base.search || base.hash
    || live?.phase !== 'running' || live.host !== base.hostname || live.port !== Number(base.port)
    || new URL(live.publicUrl ?? live.url).href !== base.href || !ownsPort(live.pid, live.host, live.port)) {
    blocked('须在旅程 10 交接的本机隔离平台回查正式运行实例')
    return
  }
  const { platform } = await openPrivatePlatform(base, data, workspaceId)
  if (values['operations-evidence']) {
    console.error('阶段：核对同批业务、实例操作、恢复及运维反馈原件')
    try {
      const observed = readOperationsContinuation(resolve(root, values['operations-evidence']), handoff)
      const finalHosted = observed.lifecycle.hosted.recreated
      const finalStandalone = observed.lifecycle.standalone
      const [detail, hosted, standalone] = await Promise.all([
        platform('instances/detail', { name: delivery.hosted.instanceId }),
        observe({ ...delivery.hosted, runtimeId: finalHosted.container.id }),
        observe({ ...delivery.standalone, runtimeId: finalStandalone.runtimeId }),
      ])
      assert.ok(hosted.workspace === workspaceId && standalone.standalone && !standalone.workspace && detail.instance.state === 'running'
        && detail.instance.source_id === selection.version.sourceId && detail.instance.asset_status?.loaded?.container_id === hosted.id
        && detail.instance.asset_status.loaded.digest === finalHosted.assets.loadedDigest, '交接时实际运行实例与运维恢复后代次不一致')
      save(operationsTraceFile, observed.business.trace)
      save('feedback-business-native-trace.json', observed.feedback.trace)
      save(operationsFeedbackArchiveFile, observed.feedback.archive)
      save(operationsFeedbackInputFile, observed.feedback.proof)
      for (const [id, proof] of Object.entries(operationsContinuationProofs(handoff, observed))) {
        const file = `${id}.json`
        save(file, proof)
        const evidence = id === 'business-and-observation' ? [file, operationsTraceFile] : id === 'operations-feedback'
          ? [file, operationsFeedbackArchiveFile, operationsFeedbackInputFile, 'feedback-business-native-trace.json'] : [file]
        checkpoints.set(id, { id, state: 'pass', evidence })
      }
      const failure = [...checkpoints.values()].find(check => check.state !== 'pass')
      const state = failure ? failure.state === 'fail' ? 'fail' : 'blocked' : 'pass'
      save('result.json', { mode: 'journey', journey: '11', state, continuation: observed.index, handoff: { runId, releaseId, archiveSha256, workspaceId },
        sourceReportSha256: sha256, delivery, evidenceSha256, checkpoints: [...checkpoints.values()],
        ...(failure ? { failure: { message: failure.reason } } : {}) })
      process.exitCode = state === 'pass' ? 0 : state === 'fail' ? 1 : 2
    } catch (error) {
      const reason = publicOutput((error as Error).message).split('\n', 1)[0]
      checkpoints.set('business-and-observation', { id: 'business-and-observation', state: 'fail', reason })
      blocked(reason)
    }
    return
  }
  const [detail, hosted, standalone] = await Promise.all([
    platform('instances/detail', { name: delivery.hosted.instanceId }), observe(delivery.hosted), observe(delivery.standalone),
  ])
  const instance = detail.instance
  const status = instance.asset_status
  const loaded = status?.loaded
  assert.ok(hosted.workspace === workspaceId && standalone.standalone && !standalone.workspace,
    '实际容器的工作区或运行方式与交接不同')
  assert.ok(instance.name === delivery.hosted.instanceId && instance.state === 'running' && instance.image_id === hosted.image
    && instance.source_id === selection.version.sourceId && status?.status === 'current' && loaded?.verification === 'runtime-observer'
    && loaded.source_id === selection.version.sourceId
    && loaded.container_id === hosted.id && loaded.started_at === hosted.startedAt && loaded.digest === status.current_digest
    && loaded.digest === delivery.hosted.loadedDigest,
  '托管实例的实际装载与运维交接不一致')
  save(operationsObservationFile, { workspaceId, sourceReportSha256: sha256, delivery, hosted, standalone,
    observedSource: loaded.source_id, observedHarness: loaded.digest })
  if (!hostedBusiness || instance.access_mode !== 'anonymous' || instance.business_gateway !== true) {
    blocked('已回查交接容器，正式交付未提供可在本机只读回查的固定 Mock 业务会话', [operationsObservationFile])
    return
  }
  const { url } = await platform('instances/url', { name: delivery.hosted.instanceId })
  const entry = typeof url === 'string' ? operationsEntry(url, handoff) : undefined
  if (!entry) {
    blocked('正式托管实例没有可只读回查的本机业务网关地址', [operationsObservationFile])
    return
  }
  const rows = await readNativeEvents(entry, hostedBusiness.sessionId)
  if (!rows) {
    blocked('正式托管实例未授权读取原生会话 Trace', [operationsObservationFile])
    return
  }
  const { events, current } = observeOperationsTrace(rows, hostedBusiness)
  save(operationsTraceFile, { entry: entry.href, sessionId: hostedBusiness.sessionId, runtimeId: hosted.id, events })
  if (!current) {
    blocked('已回查正式交付的原生 Trace，尚未观察到交付后的独立只读业务任务', [operationsObservationFile, operationsTraceFile])
    return
  }
  const checkpoint = 'business-and-observation'
  const proofFile = `${checkpoint}.json`
  save(proofFile, { checkpoint, state: 'pass', sourceReportSha256: sha256, delivery, current })
  checkpoints.set(checkpoint, { id: checkpoint, state: 'pass', evidence: [proofFile, operationsObservationFile, operationsTraceFile] })

  console.error('阶段：operations-feedback')
  const feedbackCheck: CheckpointReceipt = { id: 'operations-feedback', state: 'blocked' }
  const route = readGatewayProjection(data).find(item => item.name === delivery.hosted.instanceId && item.workspace_id === workspaceId
    && item.source_id === selection.version.sourceId && item.agent_id === hostedBusiness.agentId)
  const control = route?.business_control as { source_digest?: string, runtime_generation?: string, feedback_mode?: boolean } | undefined
  if (control?.feedback_mode === true && control.source_digest && control.runtime_generation) {
    const binding = { sourceDigest: control.source_digest, runtimeGeneration: control.runtime_generation }
    try {
      const { items } = await platform('agents/feedback/list', { agent_id: hostedBusiness.agentId, instance_id: delivery.hosted.instanceId, limit: 100 })
      assert.ok(Array.isArray(items), '运维反馈列表未返回实际回执')
      for (const item of items) {
        if (!matchingOperationsFeedback(item, binding, handoff, current, events)) continue
        const archive = await platform('agents/feedback/selected-trace', { feedback_id: item.id })
        const input = operationsFeedbackInput(item, archive, binding, handoff, current, events, evidenceSha256[`operations/${operationsTraceFile}`])
        if (!input) {
          assert.notEqual(archive?.status, 'archived', '正式运维反馈的归档选轮与当前原生回复不一致')
          continue
        }
        assert.equal((await observe(delivery.hosted)).startedAt, hosted.startedAt, '读取运维反馈期间托管容器运行代次变化')
        save(operationsFeedbackArchiveFile, archive)
        save(operationsFeedbackInputFile, input)
        save(operationsFeedbackFile, { checkpoint: 'operations-feedback', state: 'pass', sourceReportSha256: sha256, delivery,
          evolutionInputs: [`operations/${operationsFeedbackInputFile}`] })
        feedbackCheck.state = 'pass'
        feedbackCheck.evidence = [operationsFeedbackFile, operationsFeedbackInputFile, operationsFeedbackArchiveFile, operationsTraceFile]
        break
      }
      if (feedbackCheck.state !== 'pass') feedbackCheck.reason = '尚未观察到该独立运维任务同一回复的已归档原生评分与所选轮次'
    } catch (error) {
      const issue = error as Error & { rpcCode?: string, httpStatus?: number }
      if (issue.rpcCode !== 'feedback_store_unavailable' && issue.httpStatus !== 401 && issue.httpStatus !== 403) feedbackCheck.state = 'fail'
      feedbackCheck.reason = `无法回查正式版本的原生反馈：${publicOutput(issue.message).split('\n', 1)[0]}`
    }
  } else {
    feedbackCheck.reason = '正式运行代次未启用反馈模式或缺少实际网关反馈绑定'
  }
  checkpoints.set(feedbackCheck.id, feedbackCheck)
  blocked('已核对交付后的独立只读业务与运行 Trace，仍缺实例生命周期、配置隔离和同批故障恢复的执行证据')
}

if (import.meta.main) {
  main().catch(error => {
    console.error(publicOutput(String(error.message).split('\n', 1)[0]))
    process.exitCode = 1
  })
}
