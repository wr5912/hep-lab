import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { openPrivatePlatform } from './configuration.mts'
import { webHarnessLayout } from './harness-journey-assets.mts'
import { checkpointEvidence, readBaselineHandoff } from './journey-checks.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const agent = journeyAgentId
const assetId = 9106
const host = 'mock-app'
const toolName = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

const { values } = parseArgs({ options: { harness: { type: 'string' }, baseline: { type: 'string' }, trial: { type: 'string' }, report: { type: 'string' } } })
assert.ok(values.harness && values.baseline && values.trial && values.report, '诊断需要 04、05 已有报告及 06 试用目录和本次输出路径')
const fourth = readBaselineHandoff(root, values.harness)
const { workspaceId, development } = fourth
const candidate = development.candidate
assert.equal(fourth.source.instance.agentId, agent)
const base = new URL(fourth.source.instance.base)
assert.ok(base.protocol === 'http:' && base.hostname === dockerBridgeAddress() && Number(base.port) >= 1024
  && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash,
'07 诊断只访问本机已登记的隔离安装')

const baselineFile = checkpointEvidence(root, values.baseline)
const baseline = read(baselineFile)
assert.equal(baseline.journeyScope, '05')
assert.equal(baseline.baselineHandoff.runId, fourth.runId)
assert.equal(baseline.baselineHandoff.workspaceId, workspaceId)
assert.equal(baseline.baselineHandoff.sha256, sha256(readFileSync(checkpointEvidence(root, values.harness))))
assert.match(baseline.runId, /^[a-f0-9-]{36}$/)
const baselineDirectory = `${baselineFile.replace(/\.json$/i, '')}.logs/${baseline.runId}`
assert.equal(resolve(root, baseline.evidence), baselineDirectory)
const directory = checkpointEvidence(baselineDirectory, 'baseline/evidence-and-review.json')
const bytes = readFileSync(directory)
assert.equal(sha256(bytes), baseline.evidenceSha256['baseline/evidence-and-review.json'])
const review = JSON.parse(bytes.toString('utf8'))
assert.match(review.runId, /^run-[a-f0-9-]{36}$/)
assert.deepEqual(review.cases.map((item: any) => [item.caseId, item.platformVerdict, item.independentVerdict]), [['U-ASSET-001', 'passed', 'passed']])

const trial = resolve(root, values.trial)
const observation = read(checkpointEvidence(trial, 'browser/result.json'))
const { proposal } = read(checkpointEvidence(trial, 'feedback-for-review.json'))
assert.equal(observation.state, 'pass')
assert.equal(observation.workspaceId, workspaceId)
assert.equal(observation.sourceId, candidate.sourceId)
assert.match(observation.instance, /^zz-test-06-[a-z0-9-]+$/)
assert.deepEqual(observation.feedback.map((item: any) => [item.rating, item.selectedTurnIds.length]), [['positive', 1], ['negative', 2]])
const [positive, negative] = observation.feedback
assert.equal(proposal.feedbackId, negative.id)
assert.equal(proposal.caseId, 'U-ASSET-002')
assert.equal(proposal.written, false)

console.error('07 诊断正在回读原 Run 与选轮反馈')
const { platform } = await openPrivatePlatform(base, fourth.source.instance.data, workspaceId)
const [run, archive, fixed, feedback, evaluation] = await Promise.all([
  platform('agents/runs/show', { run_id: review.runId }),
  platform('agents/runs/files', { run_id: review.runId }),
  platform('agents/business/detail', { source: candidate.sourceId }),
  platform('agents/feedback/list', { agent_id: agent, instance_id: observation.instance }),
  platform('agents/cases/read', { experiment_id: `business:${agent}`, case_id: 'U-ASSET-001' }),
])
assert.equal(run.run_id, review.runId)
assert.equal(run.manifest?.status, 'completed')
assert.equal(run.manifest?.source_id, candidate.sourceId)
assert.equal(run.source?.source_ref, `git:${candidate.commit}`)
assert.equal(`sha256:${run.source?.candidate_sha256}`, candidate.platformDigest)
assert.equal(archive.sealed, true)
assert.equal(archive.status, 'completed')
assert.equal(fixed.commit, candidate.commit)
assert.equal(fixed.digest, candidate.platformDigest)
assert.equal(evaluation.sha256, proposal.documentSha256)
assert.deepEqual(feedback.items.map((item: any) => item.id).toSorted(), [positive.id, negative.id].toSorted())

const selected = await Promise.all(observation.feedback.map(async (item: any) => {
  const row = feedback.items.find((saved: any) => saved.id === item.id)
  assert.ok(row.source_id === candidate.sourceId && row.source_digest === observation.sourceDigest
    && row.runtime_generation === observation.runtimeGeneration && row.message_id === item.messageId
    && row.session_id === observation.sessionId && row.native_version === item.nativeVersion && row.rating === item.rating)
  const reply = await platform('agents/feedback/selected-trace', { feedback_id: item.id })
  assert.equal(reply.status, 'archived')
  assert.equal(reply.trace_sha256, item.traceSha256)
  assert.deepEqual(reply.trace.turns.map((turn: any) => turn.id), item.selectedTurnIds)
  assert.equal(reply.trace.turns.at(-1).events.at(-1).id, item.messageId)
  return reply.trace.turns
}))
const [first, second] = selected[1]
const firstEvents = first.events
const toolCalls = firstEvents.filter((event: any) => event.type === 'tool/call')
assert.equal(toolCalls.length, 1)
assert.equal(toolCalls[0].name, toolName)
const argumentsValue = JSON.parse(toolCalls[0].text)
assert.deepEqual(typeof argumentsValue === 'string' ? JSON.parse(argumentsValue) : argumentsValue, { assetId })
const toolResult = firstEvents.find((event: any) => event.type === 'tool/result' && event.id === toolCalls[0].id)
assert.ok(toolResult && !toolResult.failed && /\b9106\b/.test(toolResult.text) && /\bmock-app\b/i.test(toolResult.text))
assert.equal(first.id, selected[0][0].id)
assert.ok(!second.events.some((event: any) => event.type === 'tool/call'))
assert.ok(/\b9106\b/.test(second.events.at(-1).text) && /\bmock-app\b/i.test(second.events.at(-1).text))

console.error('07 诊断正在核对草稿预览及并发冲突保护')
const workingTree = { experiment_id: `business:${agent}` }
const probePath = `${webHarnessLayout(fixed.harness).references}/journey-07-asset-observation.md`
const readProbe = () => platform('agents/edit/read', { ...workingTree, path: probePath })
assert.equal((await readProbe()).exists, false)
const content = '# 本地 Mock 资产观察\n\n在隔离会话中查询示例资产 9106，主机名 mock-app。\n'
const preview = (expected: string | null, experimentId = workingTree.experiment_id) => platform('agents/edit/preview', {
  experiment_id: experimentId, edits: [{ path: probePath, expected_sha256: expected, content }],
})
const draft = await preview(null)
assert.equal(draft.dry_run, true)
assert.deepEqual(draft.written, [{ path: `agents/${agent}/${probePath}`, sha256: sha256(content) }])
await Promise.all([
  assert.rejects(preview('a'.repeat(64)), (error: any) => error.rpcCode === 'conflict'),
  assert.rejects(preview(null, candidate.sourceId), (error: any) => error.rpcCode === 'read_only'),
])
assert.equal((await readProbe()).exists, false)
assert.equal((await platform('agents/business/detail', { source: candidate.sourceId })).digest, candidate.platformDigest)

const output = resolve(root, values.report)
const receipt = { journey: '07', mode: 'read-only-probe', state: 'observed', workspaceId, candidate,
  baseline: { id: review.runId, state: run.manifest.status, sealed: true, artifactCount: archive.files.length,
    caseId: 'U-ASSET-001', independentVerdict: 'passed',
    completeResourceEvidence: Number.isSafeInteger(review.resources?.calls) && Number.isSafeInteger(review.resources?.tokens?.total) },
  feedback: { instance: observation.instance, records: [positive, negative].map(item => ({ id: item.id, rating: item.rating, traceSha256: item.traceSha256 })),
    proposalCaseId: proposal.caseId, proposalWritten: false, firstTurnToolCalls: 1, secondTurnToolCalls: 0,
    localMock: { assetId, host }, behavior: 'consistent-with-proposed-expectation' },
  edit: { path: probePath, dryRun: true, staleShaRejected: true, pinnedSourceRejected: true, existsAfter: false },
  sources: { harness: values.harness, baseline: values.baseline, trial: relative(root, trial) } }
mkdirSync(dirname(output), { recursive: true, mode: 0o700 })
writeFileSync(output, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
console.log(JSON.stringify(receipt))
