import assert from 'node:assert/strict'
import { feedbackSha256, sourceNote, finalMessage, requestHistory } from './journey-answer.mts'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { persist } from './journey-stage.mts'
import { readStatus, transient } from './journey-status.mts'
import { deepSeekFlash1017 as model } from './configuration-settings.mts'
import { journeyAgentId } from './journey-contract.mts'

type Platform = (method: string, args?: any) => Promise<any>
type Progress = (message: string) => void
type Request = { name: string; operation: 'create' | 'reload' | 'restart'; source: string; previous?: string; port?: number; feedback?: boolean;
  workspaceMode?: 'workspace-write' | 'read-only'; selection?: { provider: string; model: string; reasoningEffort?: string } }
export const saved = (path: string) => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined

/** 先记下唯一操作号。断线和超时只回查，明确失败时解除该断点。 */
export async function operate(platform: Platform, request: Request, imageId: string, path: string, progress: Progress) {
  const { name, operation, source, port, previous, feedback } = request
  assert.match(name, /^zz-test-[a-z0-9-]+$/)
  let intent = saved(path), record
  if (intent) {
    assert.deepEqual(intent.request, request, '实例操作断点已漂移')
    assert.equal(intent.imageId, imageId)
  } else {
    const args = operation === 'reload' ? { name } : { name, source, model_selection: request.selection ?? model,
      ...(operation === 'create' ? { identity_mode: 'development', access_mode: 'anonymous', business_control: true,
        workspace_mode: request.workspaceMode ?? 'workspace-write', feedback_mode: Boolean(feedback) } : { port, expected_source_id: previous }) }
    const preview = await platform('instances/preview', { ...args, operation })
    const plan = preview.plan
    assert.equal(plan.name, name)
    assert.equal(plan.source_id, source)
    assert.equal(plan.image_id, imageId)
    if (port) assert.equal(plan.port, port)
    if (operation !== 'reload') {
      assert.deepEqual(plan.missing_env_names, [])
      assert.deepEqual(preview.model_selection, request.selection ?? model)
    }
    if (feedback) assert.equal(plan.business_control.feedback_mode, true)
    const target = { name, operation, operation_id: randomUUID() }
    const payload = { ...args, ...target, expected_source_id: previous ?? source, expected_model_policy_hash: preview.model_policy_hash,
      expected_launch_digest: plan.launch_digest, ...(operation === 'reload' ? { expected_asset_digest: plan.current_asset_digest,
        expected_generation_digest: plan.generation_digest } : { port: plan.port, expected_source_digest: plan.business_control.source_digest,
        expected_provider_config_sha256: preview.provider_config_sha256 }) }
    intent = { target, request, imageId, port: plan.port }
    persist(path, intent)
    progress(`${operation} ${name} · ${target.operation_id}`)
    try { record = await platform('instances/start-operation', payload) }
    catch (error) {
      if (!transient(error)) {
        if ((error as any)?.rpcCode) rmSync(path)
        throw error
      }
    }
  }
  const { target } = intent
  let last = ''
  for (;;) {
    record ??= await readStatus(() => platform('instances/operation', target))
    assert.ok(record.operation_id === target.operation_id && record.name === name && record.operation === operation, '回执操作身份不一致')
    if (record.state === 'responded') {
      assert.ok(record.result?.name === name && record.result.operation === operation && typeof record.result.ok === 'boolean')
      if (!record.result.ok) {
        rmSync(path)
        throw Error(record.result.error?.message ?? '实例操作失败')
      }
      break
    }
    assert.ok(['running', 'queued'].includes(record.state), '操作结果未知，保留原操作号，禁止重复提交')
    if (last !== record.state) progress(`${name} · ${target.operation_id} · ${record.state}`)
    last = record.state
    await delay(1000)
    record = undefined
  }
  const { instance } = await platform('instances/detail', { name })
  const loaded = instance.asset_status?.loaded
  assert.ok(instance.state === 'running' && instance.name === name && instance.source_id === source
    && instance.image_id === imageId && instance.port === intent.port && loaded?.verification === 'runtime-observer'
    && loaded.source_id === source && loaded.digest === instance.asset_status.current_digest && loaded.container_id,
  '运行实例的版本、镜像、端口或装载回执与操作目标不符')
  return { name, operationId: target.operation_id, port: instance.port, source, imageId,
    containerId: loaded.container_id, digest: loaded.digest }
}

async function post(entry: string, path: string, body: object) {
  const response = await fetch(new URL(path, entry), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { origin: new URL(entry).origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw Object.assign(Error(`${path} HTTP ${response.status}`), { httpStatus: response.status })
  return response.json()
}

async function native(entry: string, method: string, request: object) {
  const rpcId = randomUUID()
  const response = await post(entry, 'api/' + method, { type: 'client-request', rpcId, method, payload: { args: { request } } })
  assert.equal(response.rpcId, rpcId, `原生 ${method} 回执不匹配`)
  const code = response.result?.error?.code
  assert.ok(response.result?.ok, `原生 ${method} 失败${typeof code === 'string' && /^[a-z0-9_-]+$/i.test(code) ? '（' + code + '）' : ''}`)
  return response.result.value
}

export async function originalSession(platform: Platform, hosted: any, read = native) {
  const { url } = await platform('instances/url', { name: hosted.name })
  const { sessionId, requestId, gatewayUrl } = hosted.turn
  assert.equal(url, gatewayUrl)
  const { begin, end, turn } = await requestHistory(sessionId, requestId, request => read(url, 'session/events', request))
  assert.ok(begin && end && begin.seq === hosted.turn.requestSequence && end.seq === hosted.turn.completionSequence
    && end.data?.reason?.kind === 'completed', '原生会话缺少原请求或完整轮末')
  const { messageId, replySha256 } = finalMessage(turn)
  assert.ok(messageId === hosted.turn.messageId && replySha256 === hosted.turn.replySha256, '原始答复与保存的消息或摘要不一致')
  return { messageId, sessionId, requestId, replySha256 }
}

export async function feedback(platform: Platform, hosted: any) {
  const original = await originalSession(platform, hosted)
  const { sessionId, messageId } = original
  const entry = hosted.turn.gatewayUrl
  const address = { session_id: sessionId, message_id: messageId, turn_count: 1 }
  const endpoint = 'api/business-control/evaluation-feedback'
  const selection = await post(entry, endpoint, address)
  assert.match(selection.selection_sha256, /^sha256:[a-f0-9]{64}$/)
  const note = sourceNote
  const lookup = async () => {
    const list = await native(entry, 'messageFeedback/list', { sessionId })
    assert.ok(list.ok)
    return list.value.items.find((item: any) => item.messageId === messageId)
  }
  if (!await lookup()) {
    const submitted = await native(entry, 'messageFeedback/put', { sessionId, messageId, rating: 'negative', note, ifVersion: null })
    assert.ok(submitted.ok)
  }
  const item = await lookup()
  assert.ok(item?.version && item.rating === 'negative' && item.note === note)
  const find = async () => {
    const result = await platform('agents/feedback/list', { agent_id: journeyAgentId, instance_id: hosted.name })
    return result.items.filter((row: any) => row.session_id === sessionId && row.message_id === messageId && row.native_version === item.version)
  }
  if (!(await find()).length) {
    const captured = await post(entry, endpoint, { ...address, native_version: item.version, expected_selection_sha256: selection.selection_sha256 })
    assert.ok(captured.status === 'received' && captured.native_version === item.version)
  }
  const rows = await find()
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.source_id, hosted.source)
  const query = { feedback_id: row.id }
  if (row.state !== 'pending-review') await platform('agents/feedback/mark-pending-review', query)
  const preview = await platform('agents/feedback/candidate-preview', query)
  assert.ok(preview.candidate.message_id === messageId && preview.candidate.native_version === item.version)
  return { ...original, feedbackId: row.id, feedbackSha256, nativeVersion: item.version, preview: true }
}
