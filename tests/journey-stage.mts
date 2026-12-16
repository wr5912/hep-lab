import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { workspaceScratchDirectory } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { journeyAgentId, journeyContract, journeyContractVersion, type JourneyId } from './journey-contract.mts'
import { checkpointEvidence, journeyHandoffFields, readConfigurationHandoff, readPassedJourneyReport, type ResultState } from './journey-checks.mts'
import { idleLimit } from './journey-status.mts'
import { publicOutput } from '../tools/package.mts'

export function persist(path: string, data: unknown) {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true })
  const staging = mkdtempSync(join(workspaceScratchDirectory(resolve(import.meta.dirname, '..'), 'work'), 'operation-journey-receipt-'))
  try {
    const temporary = join(staging, 'receipt.json')
    writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

export function proofPath(id: JourneyId) {
  return id === '01' ? 'offline-install/result.json' : id === '02' ? 'configuration/models-and-mcp.json' : 'result.json'
}

type StageStep = { name: string; state: ResultState; reason?: string; log?: string }
type StageInput = { root: string; release: any; candidate: string; id: JourneyId; file: string; handoff?: string; timeoutMs?: number; scratchRoot?: string }

export async function executeStage(input: StageInput, run: (name: string, args: string[], output: string, idle: number) => Promise<StageStep>) {
  const { root, release, candidate, id, file, handoff, scratchRoot } = input
  const spec = journeyContract[Number(id) - 1]
  const startedAt = new Date().toISOString(), runId = randomUUID()
  const directory = join(dirname(file), id + '.logs', runId)
  const idle = input.timeoutMs ?? idleLimit
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const parent = handoff && readPassedJourneyReport(root, handoff, journeyContract[Number(id) - 2].id, journeyContractVersion)
  const installation = parent && readConfigurationHandoff(root, join(dirname(file), '01.json'), journeyContractVersion)
  const step = id === '01'
    ? await run('offline-zip-install-e2e', ['tests/deploy.mts', '--output', join(directory, 'offline-install'), '--release', candidate,
      '--match-environment', release.environment, '--journey-install', '--basic', '--timeout-ms', String(idle),
      ...(scratchRoot ? ['--scratch-root', scratchRoot] : [])], directory, idle)
    : await run('journey-' + id, ['tests/journey-core.mts', id, directory, String(idle)], directory, idle)
  const path = proofPath(id)
  const evidenceSha256: Record<string, string> = {}
  let reason = step.reason
  if (existsSync(join(directory, path))) {
    const bytes = readFileSync(checkpointEvidence(directory, path))
    const body = JSON.parse(bytes.toString())
    if (body.state !== step.state || (step.state === 'pass' && id !== '01' &&
        (body.id !== id || !installation || body.workspaceId !== installation.workspaceId || body.agentId !== journeyAgentId))) {
      step.state = 'fail'
      reason ??= '阶段回执状态或工作区身份不符'
    }
    if (body.failure?.message) reason = publicOutput(body.failure.message)
    evidenceSha256[path] = createHash('sha256').update(bytes).digest('hex')
  } else if (step.state === 'pass') {
    step.state = 'fail'
    reason = '驱动退出但缺少本次业务回执'
  }
  const state = step.state
  const check = { ...spec.checkpoints[0], state, evidence: Object.keys(evidenceSha256), ...(reason ? { reason } : {}) }
  const row = { ...spec, required: true as const, supportingState: state, state, checkpoints: [check],
    missingEvidence: state === 'pass' ? [] : [check.description], ...(reason ? { reason } : {}) }
  const suite = id === '01' ? 'deploy' as const : 'journeys' as const
  const report = { schemaVersion: 3, journeyContractVersion, suite: 'journeys', journeyScope: id, state, runId,
    startedAt, finishedAt: new Date().toISOString(), environment: { root }, evidence: relative(root, directory),
    batch: { release }, options: { environment: release.environment, agent: journeyAgentId, ...(id === '01' ? { scratchRoot } : {}) },
    ...(id !== '01' && parent && installation ? { [journeyHandoffFields[id]]: { report: relative(root, parent.path), sha256: parent.sha256,
      runId: parent.runId, workspaceId: installation.workspaceId, archiveSha256: release.archiveSha256, releaseId: release.id } } : {}),
    results: [{ suite, state, steps: [step] }], journeys: [row], evidenceSha256 }
  persist(join(directory, 'report.json'), report)
  persist(file, report)
  return report
}
