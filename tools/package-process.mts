import { spawn } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { closeSync, openSync, writeSync } from 'node:fs'
import { join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { superviseProcess } from './process-group.mts'
import type { beginOperation } from './operation-registry.mts'

type ProcessRegistry = Pick<ReturnType<typeof beginOperation>, 'assertActive' | 'registerChild'>
const packageRegistry = new AsyncLocalStorage<ProcessRegistry>()
export function withPackageProcessRegistry<T>(registry: ProcessRegistry, run: () => T) {
  return packageRegistry.run(registry, run)
}

export const publicOutput = (value: string) => value
  .replace(/((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:Basic|Bearer)\s+)[^\s"'\\,&}]+/gi, '$1[REDACTED]')
  .replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[REDACTED]@')
  .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, '[REDACTED]')
  .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
  .replace(/Bearer\s+[^\s"'&\\]+/gi, 'Bearer [REDACTED]')
  .replace(/((?:api[_-]?key|password|passwd|secret|authorization|cookie|(?:access[_-]?|refresh[_-]?)?token)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,"'&}]+)/gi, '$1"[REDACTED]"')

/** stdout 可保留机器可读结果；所有过程输出同时进入终端与私有日志。 */
export async function runPackageCommand(root: string, args: string[], options: { log?: string; capture?: boolean; heartbeatMs?: number } = {}) {
  return runPackageProcess(root, join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/dsh-deploy'), args, options)
}

export async function runPackageProcess(root: string, executable: string, args: string[],
  options: { log?: string; capture?: boolean; heartbeatMs?: number; terminationGraceMs?: number } = {}) {
  const fd = options.log ? openSync(options.log, 'wx', 0o600) : undefined
  try {
    return await new Promise<string>((done, fail) => {
      const registry = packageRegistry.getStore()
      registry?.assertActive()
      const child = spawn(executable, args, { cwd: root, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
      const started = performance.now()
      const captured = new StringDecoder('utf8')
      let lastOutput = started, stdout = '', failure: Error | undefined
      const processGroup = superviseProcess(child, options.terminationGraceMs)
      let closedRegistration: (() => void) | undefined
      try {
        if (child.pid) closedRegistration = registry?.registerChild(child.pid, 'package-command')
      } catch (error) {
        failure = error as Error
        processGroup.stop()
      }
      const publish = (value: string) => {
        const text = publicOutput(value)
        process.stderr.write(text)
        if (fd !== undefined) writeSync(fd, text)
        lastOutput = performance.now()
      }
      const stream = () => {
        const decoder = new StringDecoder('utf8')
        let pending = ''
        const append = (value: string) => {
          pending += value
          const lines = pending.split(/([\r\n]+)/)
          pending = lines.pop() || ''
          for (let i = 0; i < lines.length; i += 2) publish(lines[i] + lines[i + 1])
        }
        return { write: (chunk: Buffer) => append(decoder.write(chunk)), end: () => { append(decoder.end()); if (pending) publish(pending + '\n') } }
      }
      const output = stream(), errors = stream()
      child.stdout.on('data', (chunk: Buffer) => {
        if (!options.capture) output.write(chunk)
        else {
          stdout += captured.write(chunk)
          if (Buffer.byteLength(stdout) > 4 * 1024 * 1024 && !failure) { failure = new Error('打包计划输出超过 4 MiB'); processGroup.stop() }
        }
      })
      child.stderr.on('data', (chunk: Buffer) => errors.write(chunk))
      const heartbeatMs = options.heartbeatMs ?? 15_000
      const timer = setInterval(() => {
        const now = performance.now()
        if (now - lastOutput >= heartbeatMs) publish(`hep-lab: ${args[0]} 仍在执行，已用时 ${Math.floor((now - started) / 1000)} 秒，等待子命令输出${options.log ? `，日志 ${relative(root, options.log)}` : ''}\n`)
      }, heartbeatMs)
      child.once('error', error => { failure = error })
      child.once('close', (code, signal) => {
        clearInterval(timer)
        processGroup.close()
        try { closedRegistration?.() }
        catch (error) { failure ??= error as Error }
        const interrupted = processGroup.interrupted
        output.end(); errors.end()
        stdout += captured.end()
        if (interrupted) fail(new Error(`打包已中断（${interrupted}）`, { cause: { code: 'ABORT_ERR', signal: interrupted } }))
        else if (failure) fail(failure)
        else if (code === 0) done(stdout)
        else fail(Error(`平台打包失败：${args[0]}（${code ?? signal}）${options.log ? `，详见 ${options.log}` : '，请查看上方原始输出'}`))
      })
    })
  } finally { if (fd !== undefined) closeSync(fd) }
}
