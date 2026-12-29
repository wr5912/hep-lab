import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

/** 首次观测冻结实际运行身份；后续观测只能验证，不能覆盖基线。 */
export function freezeInstanceBaseline(report: Record<string, any>, record: Record<string, any>) {
  const current = { home: record.home_directory, port: record.port, image_id: record.image_id }
  assert.ok(typeof current.home === 'string' && current.home.length > 0, '实例缺少实际HOME')
  assert.ok(Number.isSafeInteger(current.port) && current.port > 0 && current.port <= 65535, '实例缺少实际端口')
  assert.ok(typeof current.image_id === 'string' && current.image_id.length > 0, '实例缺少实际镜像ID')
  for (const key of ['home', 'port', 'image_id'] as const) {
    if (report[key] != null) assert.equal(current[key], report[key], '实例重载或重启改变了首次观测的' + key)
  }
  report.home ??= current.home
  report.port ??= current.port
  report.image_id ??= current.image_id
}

/** 私有驱动的每个命令单独成组；取消后保留强杀定时器，直到该组停止才返回。 */
export async function runHarnessCommand(executable: string, args: string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; graceMs?: number
  onData: (kind: 'stdout' | 'stderr', bytes: Buffer) => void
}): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; aborted: boolean; error?: Error }> {
  options.signal?.throwIfAborted()
  const child = spawn(executable, args, { cwd: options.cwd, env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  let timedOut = false, aborted = false, error: Error | undefined
  let stopping: Promise<void> | undefined
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') error ??= failure as Error
    }
  }
  const terminate = () => {
    stopping ??= (async () => {
      signalGroup('SIGTERM')
      // CLI可能先退出；孙进程可关闭stdio并继续运行，因此不能在leader close时撤销强杀。
      await new Promise(done => setTimeout(done, options.graceMs ?? 3000))
      signalGroup('SIGKILL')
    })()
  }
  const cancel = () => { aborted = true; terminate() }
  const timer = setTimeout(() => { timedOut = true; terminate() }, options.timeoutMs)
  options.signal?.addEventListener('abort', cancel, { once: true })
  if (options.signal?.aborted) cancel()
  child.stdout.on('data', bytes => options.onData('stdout', bytes))
  child.stderr.on('data', bytes => options.onData('stderr', bytes))
  child.once('error', failure => { error = failure })
  const finished = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
    child.once('close', (code, signal) => done({ code, signal }))
  })
  clearTimeout(timer)
  options.signal?.removeEventListener('abort', cancel)
  await stopping
  return { ...finished, timedOut, aborted, ...(error ? { error } : {}) }
}
