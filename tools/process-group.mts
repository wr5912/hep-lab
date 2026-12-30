import type { ChildProcess } from 'node:child_process'

/** 同一命令的 SIGINT、SIGTERM 和超时均终止它的进程组。 */
export function superviseProcess(child: ChildProcess, terminationGraceMs = 2000) {
  const group = process.platform !== 'win32' && child.pid ? -child.pid : undefined
  let interrupted: NodeJS.Signals | undefined
  let escalation: ReturnType<typeof setTimeout> | undefined
  const signalGroup = (signal: NodeJS.Signals) => {
    try { group ? process.kill(group, signal) : child.kill(signal) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  const stop = () => {
    if (escalation) return
    signalGroup('SIGTERM')
    escalation = setTimeout(() => signalGroup('SIGKILL'), terminationGraceMs)
  }
  const interrupt = (signal: NodeJS.Signals) => {
    interrupted ??= signal
    stop()
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  return {
    stop,
    get interrupted() { return interrupted },
    close() {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
      if (!escalation || !group) return clearTimeout(escalation)
      // 父进程可能先关闭 pipe，仍需终止同组尚未退出的子进程。
      try { process.kill(group, 0) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') clearTimeout(escalation) }
    },
  }
}
