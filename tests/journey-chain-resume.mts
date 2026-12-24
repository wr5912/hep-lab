import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { journeyContract, journeyContractVersion, type JourneyId } from './journey-contract.mts'
import { checkpointEvidence } from './journey-checks.mts'

export type ChainPhase = { id: JourneyId; runId: string; report: string; sha256: string }

function passedPrefix(report: Record<string, any>): ChainPhase[] {
  const ids = journeyContract.map(row => row.id)
  const { journeys, journeyChain } = report
  if (!Array.isArray(journeys) || journeys.length !== ids.length || !Array.isArray(journeyChain)
    || !ids.every((id, index) => journeys[index]?.id === id)) throw new Error('同批阶段编号或回执顺序无效')
  const count = journeys.findIndex(row => row.state !== 'pass')
  if (count < 1 || journeys.slice(count).some(row => row.state === 'pass')
    || journeyChain.length < count || journeyChain.length > count + 1) throw new Error('续跑需要已通过的连续前序阶段')
  return journeyChain.slice(0, count).map((phase, index) => {
    if (phase?.id !== ids[index] || phase.report !== `stages/${phase.id}.json`
      || typeof phase.runId !== 'string' || !/^[a-f0-9]{64}$/.test(phase.sha256)) throw new Error('前序单项报告身份无效')
    return phase as ChainPhase
  })
}

export function readChainContinuation(root: string, file: string) {
  if (!/\.json$/i.test(file) || !lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file) {
    throw new Error('续跑需要原整批验收的 JSON 报告')
  }
  const bytes = readFileSync(file)
  const report = JSON.parse(bytes.toString('utf8'))
  const { runId, startedAt, finishedAt } = report
  const start = Date.parse(startedAt), finish = Date.parse(finishedAt)
  if (report.schemaVersion !== 3 || report.journeyContractVersion !== journeyContractVersion || report.suite !== 'journeys'
    || !['blocked', 'fail', 'inconclusive'].includes(report.state) || !report.batch?.release
    || typeof runId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(runId)
    || !(start <= finish && finish <= Date.now())) throw new Error('续跑需要当前合同下中断的整批验收')
  const directory = join(file.replace(/\.json$/i, '') + '.logs', runId)
  if (typeof report.evidence !== 'string' || resolve(root, report.evidence) !== directory || realpathSync(directory) !== directory) {
    throw new Error('原整批报告与运行证据目录不一致')
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const previous = `chain-attempts/${sha256}.json`
  const archived = readFileSync(checkpointEvidence(directory, 'report.json'))
  // 续跑曾在新摘要和主报告写入之间中止时，仍能按已保全的原摘要恢复。
  if (!bytes.equals(archived) && !bytes.equals(readFileSync(checkpointEvidence(directory, previous)))) {
    throw new Error('原整批报告与归档回执不一致')
  }
  return { runId, startedAt, finishedAt, directory, previous, bytes, sha256, release: report.batch.release, passed: passedPrefix(report) }
}

export function preserveChainAttempt(continuation: ReturnType<typeof readChainContinuation>, release: unknown,
  write: (destination: string, bytes: Buffer) => void) {
  if (!release || !isDeepStrictEqual(continuation.release, JSON.parse(JSON.stringify(release)))) {
    throw new Error('续跑须使用原仓库集合、环境和介质摘要对应的候选批次')
  }
  const directory = join(continuation.directory, 'chain-attempts')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (realpathSync(directory) !== directory) throw new Error('整批历史回执目录不可使用链接')
  const destination = join(continuation.directory, continuation.previous)
  if (!existsSync(destination)) write(destination, continuation.bytes)
  if (!continuation.bytes.equals(readFileSync(checkpointEvidence(continuation.directory, continuation.previous)))) {
    throw new Error('整批历史回执已变化')
  }
}
