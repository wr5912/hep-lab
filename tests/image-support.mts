import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** 选择回执须绑定 Docker 实际身份；来源标记或架构差异不等于拒绝选择。 */
export function selectedImageMatchesInspection(result: any, inspected: { Id: string; Architecture: string }): boolean {
  return Boolean(inspected?.Id && inspected?.Architecture && result?.selected?.id === inspected.Id && result?.selected?.arch === inspected.Architecture)
}

/** 与产品公开回执一致；配置快照只留在实例自己的恢复文件。 */
export function publicImageSwitchReceipt(value: any) {
  if (!value || typeof value !== 'object') return value
  const { previous_manifest, home_snapshot, ...receipt } = value
  return receipt
}

/** 等产品写出本次切换回执后中断真实命令组；不改写实例或切换状态。 */
export async function interruptImageSwitch(options: {
  executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv
  receiptFile: string; imageId: string; timeoutMs: number
}) {
  const read = () => {
    try { return JSON.parse(readFileSync(options.receiptFile, 'utf8')) } catch { return undefined }
  }
  const previous = read(), started = Date.now()
  const child = spawn(options.executable, options.args, { cwd: options.cwd, env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  let stdout = '', stderr = '', closed = false, error: Error | undefined
  child.stdout.on('data', bytes => { stdout += bytes })
  child.stderr.on('data', bytes => { stderr += bytes })
  child.once('error', value => { error = value })
  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
    child.once('close', (code, signal) => { closed = true; done({ code, signal }) })
  })
  const kill = () => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
      else child.kill('SIGKILL')
    } catch (value) { if ((value as NodeJS.ErrnoException).code !== 'ESRCH') throw value }
  }
  let observed: any, interruptedAt: string | undefined, timedOut = false
  try {
    while (!closed && Date.now() - started < options.timeoutMs) {
      const current = read()
      if (current?.status === 'switching' && current.image?.image_id === options.imageId
        && typeof current.started_at === 'string' && current.started_at !== previous?.started_at) {
        observed = publicImageSwitchReceipt(current)
        interruptedAt = new Date().toISOString()
        kill()
        break
      }
      await new Promise(done => setTimeout(done, 5))
    }
    if (!closed && !observed) { timedOut = true; kill() }
    const result = await completion
    return { ...result, pid: child.pid, observed, interrupted_at: interruptedAt,
      timed_out: timedOut, elapsed_ms: Date.now() - started, stdout: stdout.trim(), stderr: stderr.trim(),
      ...(error ? { error: error.message } : {}) }
  } finally {
    // 驱动被异常打断时也只终止自己刚创建的命令组。
    if (!closed) { kill(); await completion }
  }
}
