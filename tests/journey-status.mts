import { setTimeout as delay } from 'node:timers/promises'

export function transient(error: unknown) {
  const e = error as any
  const status = e?.httpStatus ?? Number(/HTTP (\d{3})\b/.exec(e?.message)?.[1])
  if (status >= 400) return [408, 429, 502, 503, 504].includes(status)
  if (e?.rpcCode) return ['observation_unknown', 'cleanup_failed', 'run_read_failed', 'unavailable'].includes(e.rpcCode)
  return ['TimeoutError'].includes(e?.name) || /fetch failed|network|socket|ECONN|ETIMEDOUT|EPIPE|断开|断线|连接中断/i.test(
    [e?.message, e?.code, e?.cause?.code].join(' '))
}

/** 仅重试读取。写请求失去回执时由调用者用预存的操作编号接续。 */
export async function readStatus<T>(read: () => Promise<T>, signal?: AbortSignal, backoffMs = 500) {
  for (let retry = 0; ; retry++) {
    signal?.throwIfAborted()
    try { return await read() }
    catch (error) {
      if (!transient(error) || retry >= 3) throw error
      await delay(backoffMs * 2 ** retry, undefined, { signal })
    }
  }
}

export const idleLimit = 300_000

/** 只跟踪业务状态、完成计数和输出长度。心跳、时间戳和轮询次数不会延长等待。 */
export function idleWatch(timeout = idleLimit, clock = Date.now) {
  let last = '', changedAt = clock()
  return (observation: unknown) => {
    const current = JSON.stringify(observation)
    if (current === last) return clock() - changedAt >= timeout ? 'stalled' : 'waiting'
    last = current
    changedAt = clock()
    return 'changed'
  }
}
