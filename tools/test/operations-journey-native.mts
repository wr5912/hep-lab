import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export async function readNativeEvents(entry: URL, sessionId: string, send = fetch) {
  const method = 'session/events'
  const endpoint = new URL(`api/${method}`, entry)
  const signal = AbortSignal.timeout(30_000)
  const pages = []
  let beforeSeq: number | undefined
  for (let index = 0; index < 100; index++) {
    const rpcId = randomUUID()
    const request = { address: { kind: 'session', sessionId }, maxMessages: 100,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}) }
    const response = await send(endpoint, {
      method: 'POST', redirect: 'error', signal,
      headers: { origin: entry.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }),
    })
    if (response.status === 401 || response.status === 403) return undefined
    assert.equal(response.status, 200, '正式实例的原生会话事件回查失败')
    const envelope = await response.json()
    const page = envelope.result?.value
    assert.ok(envelope.rpcId === rpcId && envelope.result?.ok === true && Array.isArray(page?.records)
      && typeof page.hasMore === 'boolean' && (!page.hasMore || page.records.length > 0),
    '正式实例的原生会话事件缺少同次分页回执')
    const events = page.records.map((record: any) => record?.event)
    assert.ok(events.every((event: any, position: number) => Number.isSafeInteger(event?.seq)
      && (beforeSeq === undefined || event.seq < beforeSeq) && (!position || event.seq > events[position - 1].seq)),
    '正式实例的原生会话事件分页顺序或游标异常')
    pages.push(events)
    if (!page.hasMore) return pages.reverse().flat()
    beforeSeq = events[0].seq
  }
  throw new Error('正式实例的原生会话事件分页未读全')
}
