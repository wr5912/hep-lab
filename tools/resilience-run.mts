import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { resilienceCancellationGraceMs } from '../harness-engineering-platform/tests/support/resilience-program.mts'
import { publicOutput, runPackageProcess } from './package-process.mts'
import { captureResilienceSources, readResilienceFile, resilienceReportIssue, resilienceSourcePath, type ResilienceSources } from './resilience-evidence.mts'
import { readWorkspaceLock } from './workspace-lock.mts'

export async function recordWorkspaceResilience(root: string, file: string, image: string, run: () => Promise<unknown>, expected?: ResilienceSources) {
  const sources = captureResilienceSources(root, expected)
  const receiptPath = resilienceSourcePath(file)
  assert.equal(realpathSync(dirname(file)), dirname(file), '韧性报告须写入实体目录')
  assert.ok(!lstatSync(receiptPath, { throwIfNoEntry: false }), '韧性验收请使用新的报告路径')
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  const reportPath = relative(root, file)
  if (reportPath !== '..' && !reportPath.startsWith('..' + sep) && !isAbsolute(reportPath)) {
    const reserved = lstatSync(file)
    try { assert.deepEqual(captureResilienceSources(root, expected), sources, '韧性验收准备期间七仓来源发生变化') }
    catch (error) {
      const current = lstatSync(file, { throwIfNoEntry: false })
      if (current?.ino === reserved.ino && current.dev === reserved.dev) unlinkSync(file)
      throw error
    }
  }
  await run()
  assert.deepEqual(captureResilienceSources(root, expected), sources, '八项验收期间七仓来源发生变化')
  const report = readResilienceFile(file)
  const issue = resilienceReportIssue(JSON.parse(report.toString('utf8')), sources.platform.commit, image)
  assert.equal(issue, undefined, issue)
  writeFileSync(receiptPath, JSON.stringify({ schemaVersion: 1, sources, runtimeImage: image,
    reportSha256: createHash('sha256').update(report).digest('hex') }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  return report
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const options = parseArgs({ options: {
    report: { type: 'string' }, 'runtime-image': { type: 'string' }, 'release-evidence': { type: 'boolean' },
    level: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } }).values
  if (options.help) {
    console.log('用法：hep-lab platform test resilience --release-evidence --report <新报告路径> [--json]')
    return
  }
  assert.ok(options.report && (options.level === undefined || options.level === 'integration'), '七仓韧性验收需要新报告路径和完整八项场景')
  const { verifyPackageWorkspaceEnvironment } = await import('./package-preflight.mts')
  verifyPackageWorkspaceEnvironment(root)
  const lock = readWorkspaceLock(root), image = lock?.image?.id
  assert.ok(typeof image === 'string' && /^sha256:[a-f0-9]{64}$/u.test(image)
    && (options['runtime-image'] === undefined || options['runtime-image'] === image), '七仓韧性验收须使用锁定的 Runtime Image ID')
  const file = resolve(options.report)
  const sources = captureResilienceSources(root)
  const expected = { ...lock.repositories, workspace: sources.workspace }
  const args = ['test', 'resilience', '--runtime-image', image, '--report', file, ...(options.json ? ['--json'] : [])]
  const report = await recordWorkspaceResilience(root, file, image, () =>
    runPackageProcess(root, join(root, 'harness-engineering-platform/apps/cli/hep'), args,
      { capture: options.json, terminationGraceMs: resilienceCancellationGraceMs }), expected)
  if (options.json) process.stdout.write(report)
}

if (import.meta.main) {
  try { await main() }
  catch (cause) {
    const error = cause as Error & { cause?: { code?: string; signal?: string } }
    console.error('hep-lab resilience: ' + publicOutput(error.message))
    process.exitCode = error.cause?.code === 'ABORT_ERR' ? error.cause.signal === 'SIGINT' ? 130 : 143 : 1
  }
}
