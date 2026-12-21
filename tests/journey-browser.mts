import { readJourneyAccount } from './journey-account.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { publicOutput } from '../tools/package.mts'
import { journeyAgentId } from './journey-contract.mts'
import { hasJourneyHarness, mockAssetFollowup } from './mock-asset-followup.mts'

type HostBrowser = { executable: string; module: string }
type LockedBrowser = { image: string; fingerprint: string }
const execute = promisify(execFile)
const resultFile = (directory: string) => join(directory, 'result.json')
const result = (directory: string) => JSON.parse(readFileSync(resultFile(directory), 'utf8'))
const browserContract = fileURLToPath(new URL('./journey-contract.mts', import.meta.url))

export async function lockedBrowser(program: string, arch: string): Promise<LockedBrowser> {
  const { stdout } = await execute(process.execPath, [join(program, 'packages/runtime/hep-business-runtime/adapter/browser-tools.mts'),
    'inspect-tools', '--arch', arch, '--json'], { timeout: 15_000 })
  const image = JSON.parse(stdout)
  assert.match(image.id ?? '', /^sha256:[a-f0-9]{64}$/, '当前批次缺少锁定浏览器工具镜像')
  return { image: image.id, fingerprint: image.fingerprint }
}

export async function launchJourneyBrowser(driver: string, evidence: string, config: object, runtime: LockedBrowser | HostBrowser, timeoutMs = 480_000) {
  const command = 'image' in runtime ? 'docker' : process.execPath
  const browserRoot = '/opt/dsh/apps/web'
  const entry = `${browserRoot}/hep-journey-browser.mjs`
  const args = 'image' in runtime ? ['run', '--rm', '--pull', 'never', '-i', '--network', 'host', '--shm-size', '256m',
    '--workdir', browserRoot, '--user', `${process.getuid!()}:${process.getgid!()}`, '--env', 'HOME=/tmp',
    '--mount', `type=bind,src=${driver},dst=${entry},readonly`,
    '--mount', `type=bind,src=${browserContract},dst=${browserRoot}/journey-contract.mts,readonly`,
    '--mount', `type=bind,src=${evidence},dst=/evidence`,
    '--entrypoint', 'node', runtime.image, entry] : [driver]
  await new Promise<void>((done, fail) => {
    const child = execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
      if (!error) { done(); return }
      let message: string | undefined
      try { message = result(evidence).error } catch { /* 启动失败时可能没有页面回执。 */ }
      const lines = stderr.trim().split(/\r?\n/u).map(line => line.trim())
      const cause = lines.find(line => /^(?:[A-Z][\w.]*Error|Error)\b/u.test(line))
      fail(new Error(publicOutput(message || cause || lines.at(-1) || error.message)))
    })
    child.stderr?.pipe(process.stderr, { end: false })
    child.stdin?.on('error', fail)
    child.stdin?.end(JSON.stringify({ ...config, ...('executable' in runtime ? { hostBrowser: { ...runtime, evidence } } : {}) }))
  })
  const receipt = result(evidence)
  assert.equal(receipt.state, 'pass')
  return receipt
}

/** 02 尽早检查评测页面能选用例。正式 05 仍须经过提交及恢复。 */
export async function checkEvaluationCaseBrowser(target: { base: URL; program: string; arch: string; data: string }, evidence: string, installation: string) {
  try {
    if (!hasJourneyHarness(installation)) {
      return { state: 'attention' as const, message: `同批私有安装缺少评测页面预查所需的业务智能体 ${journeyAgentId}` }
    }
    mkdirSync(evidence, { mode: 0o700 })
    const runtime = await lockedBrowser(target.program, target.arch)
    const account = readJourneyAccount(target.data)
    const driver = fileURLToPath(new URL('./evaluation-case-browser-preflight.mjs', import.meta.url))
    const receipt = await launchJourneyBrowser(driver, evidence, { base: target.base.href, account,
      agentId: journeyAgentId, caseId: mockAssetFollowup.id }, runtime, 60_000)
    return { state: 'ready' as const, elapsedMs: receipt.elapsedMs }
  } catch (error) {
    return { state: 'attention' as const, message: publicOutput((error as Error).message.split('\n', 1)[0]) }
  }
}
