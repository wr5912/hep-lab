import assert from 'node:assert/strict'
import { journeyAgentId } from './journey-contract.mts'
import { closeSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openConfigLock, tryConfigLock } from '../harness-engineering-platform/packages/host/hep-context/contracts/config-lock.ts'
import { workspaceLocalPath } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { businessIdentity, businessIdentityPath } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { atomicWrite } from '../harness-engineering-platform/packages/host/hep-assets/contracts/asset-files.ts'
import type { openPrivatePlatform } from './configuration.mts'
import { generationEvents, observeVariantGeneration, readRegisteredLowVariant } from './variant-journey-continuation.mts'
import type { readVariantHandoff } from './variant-journey-handoff.mts'

type Client = Pick<Awaited<ReturnType<typeof openPrivatePlatform>>, 'platform' | 'native'>
type Handoff = ReturnType<typeof readVariantHandoff>
type Save = (name: string, value: unknown) => void
const sessionPattern = /^session-[0-9a-f-]{36}$/
const representativeCases = new Set(['U-ASSET-001', 'U-ASSET-002', 'U-ASSET-003'])

function requestTurn(events: any[], requestId: string) {
  const start = events.findIndex(row => row.type === 'user/message' && row.data?.source?.rpcId === requestId)
  return { started: start >= 0, ended: start < 0 ? undefined : events.slice(start + 1).find(row => row.type === 'turn/end') }
}

export async function generateLowComputeVariant(client: Client, data: string, input: Handoff, save: Save) {
  const { platform, native } = client
  const { parent, sha256: parentReportSha256, workspaceId } = input
  const { sourceId: parentSourceId, sourceRef, candidateSha256 } = parent.version
  const identity = businessIdentity(parentSourceId)
  assert.ok(identity.id === journeyAgentId && !identity.variantId && /^[a-f0-9]{40}$/.test(identity.tag ?? '')
    && sourceRef === `git:${identity.tag}` && /^[a-f0-9]{64}$/.test(candidateSha256) && /^[a-f0-9]{64}$/.test(parentReportSha256),
  '09 自动生成仅使用同批固定的 Mock 主线父版')
  const signal = AbortSignal.timeout(300_000)
  const sourceRunIds = parent.repeatRunIds
  assert.ok(sourceRunIds.length > 0 && sourceRunIds.length <= 50, '09 缺少固定开发复验 Run')
  const development = await Promise.all(sourceRunIds.map(run_id => platform('agents/runs/show', { run_id }, signal)))
  const allowedCases = parent.caseIds.filter(id => representativeCases.has(id) && !parent.holdoutCaseIds.includes(id))
  const tuningCaseIds = [...new Set<string>(development.flatMap((run, index) => {
    assert.ok(run?.run_id === sourceRunIds[index] && run.manifest?.status === 'completed' && run.manifest.agent_id === identity.id
      && run.source?.source_id === parentSourceId && run.source.source_ref === sourceRef && run.source.candidate_sha256 === candidateSha256
      && Array.isArray(run.cases) && run.cases.length > 0 && run.cases.every((item: any) => allowedCases.includes(item.case_id)),
    '09 自动生成仅接收同一 Mock 父版的资产只读开发 Run')
    return run.cases.map((item: any) => item.case_id)
  }))].sort()
  const requestId = `journey09-${parentReportSha256}`
  const journal = workspaceLocalPath(data, 'artifacts', 'variant-generations', requestId + '.acceptance.json')
  const mutex = workspaceLocalPath(data, 'config-locks', requestId + '.lock')
  const scope = { requestId, parentReportSha256, workspaceId, parentSourceId, candidateSha256, sourceRunIds, tuningCaseIds }
  mkdirSync(dirname(journal), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(mutex), { recursive: true, mode: 0o700 })
  const lock = openConfigLock(mutex)
  try {
    assert.ok(tryConfigLock(lock), '09 同一父版的生成请求正在处理')
    let sessionId: string
    if (existsSync(journal)) {
      const { sessionId: recorded, ...recordedScope } = JSON.parse(readFileSync(journal, 'utf8'))
      assert.deepEqual(recordedScope, scope, '09 原生生成请求的固定范围已经变化')
      sessionId = recorded
    } else {
      const prepared = await platform('assistant/prepare-session', {}, signal)
      sessionId = prepared.session_id
      assert.match(sessionId, sessionPattern, '09 未取得独立原生管理会话')
      atomicWrite(data, journal, JSON.stringify({ ...scope, sessionId }) + '\n', 0o600)
    }
    assert.match(sessionId, sessionPattern, '09 原生管理会话身份无效')
    const generation = { sessionId, requestId, tuningCaseIds }
    save('generation-request.json', { ...scope, sessionId })
    let events = await generationEvents(native, sessionId, requestId, signal)
    try {
      if (!requestTurn(events, requestId).started) {
        const goal = '依据授权的本地 Mock 资产详情只读开发 Run，生成纯代码低算力变体。'
        const task = [goal, '使用 compute-variant-research，按原请求查询已分配的变体草稿。',
          '只转换固定资产详情的查询与同一会话回执复述。仅使用原有本地 Mock 查询工具与受信只读回执；其余输入明确中止。',
          '在变体的 harness.yaml 中将 model_bindings.main 设为 harness-code-only/workflow-v1，reasoningEffort 设为 off。于角色工具矩阵登记同一条本机路由。',
          '只修改已分配的草稿，以现有公开 Harness 工具在本地核对构建及摘要，再调用 compute-variants/finalize 固定登记。',
          '保持业务执行模型调用和 Token 为零。禁止训练、连接外部服务、扫描探测、写外部系统、创建实例、启动评测或读取独立留出。',
          '缺少证据或工具时报告阻塞并结束。'].join('\n')
        const context = { page: 'agents', tab: 'compute-variants', workflow: 'compute-variants', skill: 'compute-variant-research',
          generation_intent: 'implement', agent_id: identity.id, source_id: parentSourceId, source_commit: identity.tag,
          parent_ref: sourceRef, source_dirty: false, candidate_sha256: candidateSha256, source_run_ids: sourceRunIds,
          compute_tier: 'low', variant_type: 'low', execution_mode: 'code-only', variant_name: '旅程 09 本地资产低算力', goal,
          low: { uncovered_policy: 'stop_and_report', requirements: goal },
          acceptance: { equivalence: 'target_to_verify', independent_comparison_required: true, resource_savings: 'to_measure' } }
        try {
          const accepted = await platform('assistant/session', { session_id: sessionId, request_id: requestId, task, context }, signal)
          assert.ok(accepted.accepted === true && accepted.session_id === sessionId && accepted.request_id === requestId,
            '09 原生管理会话未确认当前生成请求')
        } catch (error) {
          // RPC 回执未知时只回查原始请求及其会话，避免重做已有生成。
          events = await generationEvents(native, sessionId, requestId, signal)
          if (!requestTurn(events, requestId).started) throw error
        }
      }
      for (;;) {
        events = await generationEvents(native, sessionId, requestId, signal)
        if (requestTurn(events, requestId).ended) break
        const waiting = await native('session/wait', { sessionId, timeoutMs: 15_000, afterSeq: events.at(-1)?.seq ?? -1, maxMessages: 100 }, signal)
        assert.notEqual(waiting.reason, 'input-required', '09 原生管理会话等待额外输入，已停止无人生成')
        if (waiting.reason === 'idle') await delay(250, undefined, { signal })
      }
    } catch (error) {
      await platform('assistant/cancel', { session_id: sessionId }, AbortSignal.timeout(10_000)).catch(() => undefined)
      throw error
    }
    assert.equal(requestTurn(events, requestId).ended?.data?.reason?.kind, 'completed', '09 原生管理会话未正常完成')
    const status = await platform('assistant/variant-generation/status', { agent_id: identity.id, request_id: requestId }, signal)
    assert.ok(status?.status === 'registered' && status.request_id === requestId && status.parent_source_id === parentSourceId
      && status.parent_sha256 === candidateSha256 && status.compute_tier === 'low' && typeof status.fixed_source_id === 'string',
    '09 原生管理会话未取得当前请求的固定登记')
    const sourceId: string = status.fixed_source_id
    const source = businessIdentity(sourceId)
    const sourcePath = businessIdentityPath(source)
    assert.ok(source.id === identity.id && source.variantId && /^[a-f0-9]{40}$/.test(source.tag ?? '') && status.source_path === sourcePath,
      '09 固定登记的目标来源与草稿路径不符')
    const fixed = await readRegisteredLowVariant(platform, source, sourceId, parentSourceId, signal)
    assert.equal(fixed.asset_sha256, status.built_sha256, '09 固定登记的构建与资产回读不符')
    const conversion = observeVariantGeneration(events, { sourceId, generation }, input, sourcePath, fixed.asset_sha256)
    assert.deepEqual(conversion.sourceRunIds, sourceRunIds, '09 生成回执的实际调优 Run 与原授权不同')
    const result = { parentReportSha256, sourceId, sourcePath, generation, conversion }
    save('generation-bootstrap.json', result)
    return result
  } finally { closeSync(lock) }
}
