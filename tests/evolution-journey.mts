import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { publicOutput } from '../tools/package.mts'
import { openPrivatePlatform } from './configuration.mts'
import { evolutionContinuationFile, readEvolutionContinuation } from './evolution-journey-evidence.mts'
import { evolutionCompletionCheckpoints, evolutionEvaluationPreflight, evolutionEvaluationPreflightFile, evolutionEvaluationReadbacksFile, evolutionPlan,
  evolutionPlanningCheckpoints, observeEvolutionCaseReadbacks, readEvolutionHandoff } from './evolution-journey-handoff.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function observeEvaluation(source: ReturnType<typeof readEvolutionHandoff>) {
  if (!source.inputs.some(input => input.category === 'coverage-or-feedback' && input.feedbackBinding)) return undefined
  console.error('阶段：iterate-assets-and-evals 原生反馈和用例回读')
  const missing = (unavailableReason: string) => ({ sourceReportSha256: source.sha256, observations: [], unavailableReason })
  const { data, program, base: address } = source.platform
  const base = new URL(address)
  const live = managedState(data, program)
  if (base.protocol !== 'http:' || (base.hostname !== '127.0.0.1' && base.hostname !== dockerBridgeAddress())
    || Number(base.port) < 1024 || base.port === '18120' || base.pathname !== '/hep/' || base.username || base.password || base.search || base.hash
    || live?.phase !== 'running' || live.host !== base.hostname || live.port !== Number(base.port)
    || new URL(live.publicUrl ?? live.url).href !== base.href || !ownsPort(live.pid, live.host, live.port)) {
    return missing('11 交接的本机私有平台未运行，暂不能回查已采纳反馈和正式用例')
  }
  try {
    const { platform } = await openPrivatePlatform(base, data, source.workspaceId)
    return await observeEvolutionCaseReadbacks(source, platform)
  } catch (error) {
    return missing(`原生反馈及正式用例无法回查：${publicOutput((error as Error).message).split('\n', 1)[0]}`)
  }
}

try {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, output: { type: 'string' }, 'iteration-evidence': { type: 'string' } } })
  assert.ok(values.handoff && values.output, '12 需要 --handoff 与 --output')
  console.error('阶段：classify-and-return')
  const source = readEvolutionHandoff(root, values.handoff)
  const plan = evolutionPlan(source)
  const readbacks = await observeEvaluation(source)
  const evaluation = evolutionEvaluationPreflight(plan, readbacks)
  let checkpoints = evolutionPlanningCheckpoints(plan, readbacks)
  let continuation: ReturnType<typeof readEvolutionContinuation> | undefined
  if (values['iteration-evidence']) {
    assert.ok(readbacks?.observations.length, '旅程 12 仍需回查实际采纳的正式用例')
    console.error('核对同一正式版本的全量复核、重新交付、回退和运维接续')
    continuation = readEvolutionContinuation(resolve(root, values['iteration-evidence']), source, readbacks)
    const { platform } = await openPrivatePlatform(new URL(source.platform.base), source.platform.data, source.workspaceId)
    const name = continuation.operations.instanceId
    const [current, address] = await Promise.all([platform('instances/detail', { name }), platform('instances/url', { name })])
    const loaded = current.instance.asset_status?.loaded
    assert.ok(current.instance.state === 'running' && current.instance.source_id === continuation.operations.source
      && loaded?.container_id === continuation.operations.runtimeId && loaded?.digest === continuation.operations.loadedDigest
      && address.url === continuation.operations.businessEntry, '正式验收时未查到正在运行的新版本及同一业务地址')
    checkpoints = evolutionCompletionCheckpoints(plan, readbacks, continuation)
  }
  const message = checkpoints[0].state === 'pass'
    ? checkpoints.find(check => check.id === 'iterate-assets-and-evals')?.reason
    : checkpoints[0].reason
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const save = (name: string, value: unknown) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  save('classify-and-return.json', plan)
  if (evaluation) save(evolutionEvaluationPreflightFile, evaluation)
  if (readbacks) save(evolutionEvaluationReadbacksFile, readbacks)
  if (continuation) save(evolutionContinuationFile, continuation)
  const { runId, releaseId, archiveSha256, workspaceId, sha256 } = source
  save('result.json', { mode: 'journey', journey: '12', state: continuation ? 'pass' : 'blocked', handoff: { runId, releaseId, archiveSha256, workspaceId },
    sourceReportSha256: sha256, checkpoints, ...(!continuation ? { failure: { message } } : {}) })
  process.exitCode = continuation ? 0 : 2
} catch (error) {
  console.error(publicOutput(String(error.message).split('\n', 1)[0]))
  process.exitCode = 1
}
