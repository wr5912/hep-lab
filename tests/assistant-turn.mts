import assert from 'node:assert/strict'

type Native = (method: string, request: unknown, signal?: AbortSignal) => Promise<any>

// 提交记录、模型配置和本轮响应可能分属不同页。
export async function readAssistantHistory(native: Native, sessionId: string, signal?: AbortSignal) {
  const rows: any[] = []
  let beforeSeq: number | undefined
  for (let page = 0; page < 100; page++) {
    const result = await native('session/events', { address: { kind: 'session', sessionId }, maxMessages: 100, beforeSeq }, signal)
    const events = result.records.map((record: any) => record.event)
    assert.ok(beforeSeq === undefined || events.at(-1)?.seq < beforeSeq, '管理会话分页重叠或未推进')
    rows.unshift(...events)
    if (!result.hasMore) return rows
    assert.ok(Number.isInteger(events[0]?.seq), '管理会话缺少分页游标')
    beforeSeq = events[0].seq
  }
  throw new Error('管理助手验收会话历史超过 100 页，证据未完整读取')
}

/** assistant/session 的提交号用于平台幂等。DSH 使用该会话提交记录中的原生请求号。 */
export function assistantTurn(events: any[], sessionId: string, requestId: string) {
  const bindings = events.filter(row => row.type === 'plugin:harness-platform/assistant'
    && row.data?.kind === 'submission' && row.data.owner_session_id === sessionId && row.data.request_id === requestId
    && row.data.state === 'pending' && typeof row.data.native_request_id === 'string' && row.data.native_request_id)
  const binding = bindings[0]
  const nativeId = binding?.data.native_request_id
  assert.ok(bindings.every(row => row.data.native_request_id === nativeId), '同一提交关联多个原生请求')
  const users = binding ? events.filter(row => row.seq > binding.seq && row.type === 'user/message'
    && row.data?.source?.rpcId === nativeId) : []
  assert.ok(users.length <= 1, '同一原生请求对应多条用户输入')
  const user = users[0]
  const end = user && events.find(row => row.seq > user.seq && row.type === 'turn/end')
  const rows = user ? events.filter(row => row.seq > user.seq && (!end || row.seq <= end.seq)) : []
  assert.ok(!rows.some(row => row.type === 'turn/start' || (row.type === 'user/message' && row.data?.source?.rpcId)),
    '管理请求证据跨越另一轮输入')

  // DSH 复用未变更的请求头。只有本轮已出现模型输出或尝试时才沿用此前的配置。
  const headers = rows.filter(row => row.type === 'request/header')
  const firstResponse = rows.find(row => row.type === 'assistant/message' || row.type === 'assistant/attempt')
  if (firstResponse && (!headers.length || firstResponse.seq < headers[0].seq)) {
    const previous = events.findLast(row => row.seq < user.seq && row.type === 'request/header')
    assert.ok(previous, '管理会话缺少本轮响应生效的原生请求头')
    headers.unshift(previous)
  }
  return { user, end, rows, headers }
}
