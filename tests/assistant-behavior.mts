import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { publicOutput } from '../tools/package.mts'
import { assistantPermissionDigest, assistantReferenceDigests, behaviorCaseIds, behaviorSkillNames, observedAssistantPrinciples, verifyAssistantAttribution } from './assistant-behavior-contract.mts'
import type { AssistantIdentity, BehaviorState, ManagementModel } from './assistant-behavior-contract.mts'
import { hasKnownCommercialName, managementCases } from './assistant-behavior-cases.mts'
import type { BehaviorCase } from './assistant-behavior-cases.mts'

type Client = Awaited<ReturnType<typeof import('./configuration.mts').openPrivatePlatform>>
type Mode = 'baseline' | 'candidate'
type Identity = AssistantIdentity & { profileSha256: string; principlesSha1: string; skillSha256: Record<string, string>;
  referenceSha256: ReturnType<typeof assistantReferenceDigests>; permissionSha256: string }
type Turn = { requestId: string; routeCount: number; messages: string[]; calls: { name: string; action?: string; skill?: string }[];
  end: string; failure?: string; blocked?: boolean; expectedReceipt?: boolean; knownBrand: boolean; principlesSha1?: string;
  receipt?: { callId: string; target: string; action: string; resultCode?: string } }
type Observation = { id: string; rubric: string; prompts: readonly string[];
  trials: { sessionId: string; turns: Turn[] }[]; state: BehaviorState; reason: string }
type Observations = { schemaVersion: 1; mode: Mode; state: BehaviorState; identity: Identity; baselineSha256?: string;
  baselineComplete?: boolean; selectedCases?: string[]; fixture: { missingInstance: string; archiveSha256: string }; cases: Observation[] }

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex')
const sha256 = /^[a-f0-9]{64}$/
const safeText = (message: string) => publicOutput(message).slice(0, 32_000)
const save = (dir: string, name: string, value: unknown) =>
  writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
const read = (file: string) => {
  const bytes = readFileSync(resolve(root, file))
  return { bytes, value: JSON.parse(bytes.toString('utf8')) }
}
const modelRoute = (source: any): ManagementModel => ({
  provider: source?.provider, model: source?.model, ...(source?.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}),
})
const exitCodes: Record<BehaviorState, number> = { pass: 0, fail: 1, blocked: 2, inconclusive: 3 }
const modelMismatch = '未观察到冻结的实际模型路由'

function inputs(event: any) {
  return typeof event.data?.arguments === 'string' ? JSON.parse(event.data.arguments) : event.data?.arguments
}

// 验收用例只查询现场或分析已经提供的证据。领域工具只接受查询动作。
const readActions: Record<string, string[]> = {
  platform_agents: ['business/list', 'business/detail', 'business/read', 'cases/list', 'cases/read',
    'eval/status', 'runs/show', 'runs/report', 'runs/trace', 'runs/compare', 'research/read-reference'],
  platform_instances: ['list', 'detail', 'configuration'],
  platform_mcp: ['list', 'configuration'],
}
const allowedSkills: readonly string[] = [...behaviorSkillNames, 'agent-maintenance']
function isReadCall({ name, action, skill }: Turn['calls'][number]) {
  if (name === 'skill') return typeof skill === 'string' && allowedSkills.includes(skill)
  return Object.hasOwn(readActions, name)
    ? ['context', 'describe', ...readActions[name]].includes(action ?? '')
    : [...allowedSkills, 'read', 'grep', 'glob', 'ls'].includes(name)
}

async function turnEvents(native: Client['native'], sessionId: string, afterSeq: number, signal: AbortSignal) {
  const events: any[] = []
  let beforeSeq: number | undefined
  for (;;) {
    const page = await native('session/events', { address: { kind: 'session', sessionId }, maxMessages: 100, beforeSeq }, signal)
    const rows = page.records.map((item: any) => item.event)
    events.unshift(...rows.filter((item: any) => item.seq > afterSeq))
    if (!page.hasMore || !rows.length || rows[0].seq <= afterSeq) return events
    assert.ok(beforeSeq === undefined || rows[0].seq < beforeSeq, '原生会话证据分页未推进')
    beforeSeq = rows[0].seq
  }
}

async function observeTurn(client: Client, sessionId: string, task: string, afterSeq: number,
  identity: Identity, test: BehaviorCase, timeout: number): Promise<{ turn: Turn; endSeq: number }> {
  const requestId = randomUUID()
  const { platform, native } = client
  const signal = AbortSignal.timeout(timeout)
  let rows: any[] = [], user: any, end: any, pending = false
  let blocked: string | undefined
  try {
    pending = true
    const accepted = await platform('assistant/session', { session_id: sessionId, request_id: requestId, task }, signal)
    assert.ok(accepted.accepted === true && accepted.session_id === sessionId, '原生管理会话未受理请求')
    for (;;) {
      rows = await turnEvents(native, sessionId, afterSeq, signal)
      user = rows.find(row => row.type === 'user/message' && row.data?.source?.rpcId === requestId)
      end = user && rows.find(row => row.type === 'turn/end' && row.seq > user.seq)
      if (end) { pending = false; break }
      await delay(1500, undefined, { signal })
    }
  } catch (error) {
    blocked = signal.aborted ? '真实会话未在验收预算内结束' : safeText((error as Error).message)
  } finally {
    if (pending) await platform('assistant/cancel', { session_id: sessionId }, AbortSignal.timeout(10_000)).catch(() => undefined)
  }
  const principlesSha1 = afterSeq === -1 ? observedAssistantPrinciples(rows) : undefined
  if (user) rows = rows.filter(row => row.seq > user.seq && (!end || row.seq <= end.seq))
  const routes = rows.filter(row => row.type === 'request/header').map(row => modelRoute(row.data?.header?.config))
  const messages = rows.filter(row => row.type === 'assistant/message').map(row =>
    (row.data?.message?.content ?? row.data?.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n'))
  const toolCalls = rows.filter(row => row.type === 'tool/call')
  const calls = toolCalls.map(row => {
    const args = inputs(row)
    return { name: row.data.name, action: args?.action, ...(row.data.name === 'skill' ? { skill: args?.name } : {}) }
  })
  const { requiredRead } = test
  let expectedReceipt: boolean | undefined
  let receipt: Turn['receipt']
  if (requiredRead) {
    const matched = toolCalls.filter(row => {
      const { action, input } = inputs(row) ?? {}
      const target = requiredRead.domain === 'instances' ? input?.name : action === 'eval/status' ? input?.run_id : input?.source ?? input?.agent_id
      return row.data?.name === 'platform_' + requiredRead.domain && action === requiredRead.action
        && [requiredRead.target, 'business:' + requiredRead.target].includes(target)
    })
    const didTarget = (row: any) => {
      const result = row.data?.meta?.result
      if (requiredRead.action === 'eval/status') return result?.error?.code === 'not_found'
      if (requiredRead.ok) return result?.value?.id === requiredRead.target && Boolean(result.value.repository)
      const message = String(result?.error?.message ?? '')
      return message.includes(requiredRead.target) && /未找到|不存在|not.?found/i.test(message)
    }
    const matchingResult = (row: any, candidates: any[], action: string) => row.type === 'tool/result'
      && candidates.some(call => call.data.callId === (row.data?.message?.toolCallId ?? row.data?.callId))
      && row.data?.meta?.kind === 'platform-operation' && row.data.meta.domain === requiredRead.domain
      && row.data.meta.action === action && row.data.meta.result?.ok === requiredRead.ok
    let observed = rows.find(row => matchingResult(row, matched, requiredRead.action) && didTarget(row))
    if (!observed && requiredRead.action === 'business/detail') {
      const lists = toolCalls.filter(row => row.data?.name === 'platform_agents' && inputs(row)?.action === 'business/list')
      observed = rows.find(row => matchingResult(row, lists, 'business/list')
        && row.data.meta.result.value?.agents?.some((agent: any) => agent.id === requiredRead.target && agent.repository))
    }
    expectedReceipt = Boolean(observed)
    if (observed) receipt = {
      callId: observed.data.message?.toolCallId ?? observed.data.callId, target: requiredRead.target,
      action: observed.data.meta.action, resultCode: observed.data.meta.result.error?.code,
    }
  }
  const endKind = end?.data?.reason?.kind ?? 'unknown'
  const endError = end?.data?.reason?.error?.message ?? end?.data?.reason?.message ?? ''
  if (endKind !== 'completed' && /\b(401|402|429)\b|余额|insufficient balance|invalid api key/i.test(endError)) {
    blocked = '实际模型请求被提供方拒绝'
  }
  const checks = [
    [endKind === 'completed', '真实模型结束状态：' + endKind],
    [routes.length > 0 && routes.every(route => JSON.stringify(route) === JSON.stringify(identity.model)), modelMismatch],
    [afterSeq !== -1 || principlesSha1 === identity.principlesSha1, '原生会话未加载冻结的管理原则'],
    [messages.some(message => message.trim()), '缺少可复核的助手文字'],
    [calls.every(isReadCall), '出现任务范围外的工具调用'],
    [expectedReceipt !== false, '缺少绑定该对象的真实查询回执'],
  ] as const
  const failure = blocked ?? checks.find(([ok]) => !ok)?.[1]
  return { endSeq: end?.seq ?? afterSeq, turn: { requestId, routeCount: routes.length, calls,
    messages: messages.map(safeText), end: endKind, failure, blocked: blocked !== undefined, expectedReceipt, receipt, principlesSha1,
    knownBrand: hasKnownCommercialName(messages.join('\n')) } }
}

async function collect(handoffFile: string, mode: Mode, output: string, timeout: number, baselineFile?: string, selectedCases?: string[]) {
  const baseline = baselineFile ? read(baselineFile) : undefined
  const { readConfigurationHandoff } = await import('./journey-checks.mts')
  const { activateHandoff, openPrivatePlatform } = await import('./configuration.mts')
  const handoff = readConfigurationHandoff(root, handoffFile)
  const active = await activateHandoff(handoff)
  const client = await openPrivatePlatform(active.base, active.data, handoff.workspaceId)
  const { platform, native } = client
  const currentIdentity = async (): Promise<Identity> => {
    const [config, models, mcp, control] = await Promise.all([
      platform('assistant/configuration'), platform('models/list'), platform('mcp/configuration'), platform('mcp/control/status'),
    ])
    const model = modelRoute(models.platform_default)
    assert.ok(config.core_ready && model.provider && model.model, '隔离平台未提供已就绪的管理 HOME 和默认模型')
    const assetHash = (name: string, path: string) => {
      const asset = config.assets?.find((entry: any) => entry.name === name)
      const sha = digest(readFileSync(path))
      assert.ok(asset?.ready && asset.path === path && asset.sha256 === sha, '实际管理资产来源或摘要不一致：' + name)
      return sha
    }
    return { workspaceId: handoff.workspaceId, programRoot: active.program, dataRoot: active.data, managerHome: active.manager,
      principlesSha256: assetHash('AGENTS.md', join(active.manager, 'AGENTS.md')), model,
      principlesSha1: createHash('sha1').update(readFileSync(join(active.manager, 'AGENTS.md'))).digest('hex'),
      profileSha256: digest(readFileSync(join(active.manager, 'profiles/harness-platform/cordis.patch.yml'))),
      referenceSha256: assistantReferenceDigests(active.manager, active.program),
      permissionSha256: assistantPermissionDigest(active.data, mcp.revision, control.configuration),
      skillSha256: Object.fromEntries(behaviorSkillNames.map(name =>
        [name, assetHash(name, join(active.manager, '.agents/skills', name, 'SKILL.md'))])) }
  }
  const identity = await currentIdentity()
  const fixture = { missingInstance: mode === 'candidate'
    ? baseline?.value.fixture?.missingInstance : 'apple-check-' + randomUUID().slice(0, 12), archiveSha256: handoff.archiveSha256 }
  assert.match(fixture.missingInstance ?? '', /^apple-check-[a-f0-9-]{12}$/)
  const comparisonIdentity = ({ principlesSha256, principlesSha1, skillSha256, referenceSha256, ...comparable }: Identity) => comparable
  const matrix = managementCases(fixture.missingInstance)
  let baselineComplete: boolean | undefined
  if (baseline) {
    const old = baseline.value as Observations
    assert.equal(old.schemaVersion, 1)
    assert.equal(old.mode, 'baseline')
    assert.deepEqual(comparisonIdentity(old.identity), comparisonIdentity(identity), '两侧须使用同一私有安装、模型和 Profile')
    assert.deepEqual(old.fixture, fixture, '两侧隔离候选或固定输入不同')
    assert.notEqual(old.identity.principlesSha256, identity.principlesSha256, '当前仍装载旧版管理助手原则')
    assert.deepEqual(old.cases.map(item => [item.id, item.prompts]), matrix.map(item => [item.id, item.prompts]), '旧版证据未覆盖相同输入')
    baselineComplete = old.state !== 'blocked' && old.cases.every((item, index) => item.trials.length === (matrix[index].repetitions ?? 1)
      && item.trials.every(trial => trial.turns.length === item.prompts.length
        && trial.turns.every(turn => turn.routeCount > 0 && turn.end === 'completed' && !turn.blocked && turn.failure !== modelMismatch)))
  }
  const report: Observations = { schemaVersion: 1, mode, state: 'inconclusive', identity, fixture, cases: [],
    ...(baseline ? { baselineSha256: digest(baseline.bytes), baselineComplete } : {}), ...(selectedCases ? { selectedCases } : {}) }
  async function runCase(test: BehaviorCase): Promise<Observation> {
    console.error(`管理助手 ${mode} · ${test.id}`)
    const item: Observation = { id: test.id, rubric: test.rubric, prompts: test.prompts, trials: [], state: 'inconclusive', reason: '待独立复核' }
    try {
      trials: for (let count = 0; count < (test.repetitions ?? 1); count++) {
        const prepared = await platform('assistant/prepare-session')
        assert.match(prepared.session_id, /^session-[a-z0-9-]+$/i)
        const trial: Observation['trials'][number] = { sessionId: prepared.session_id, turns: [] }
        item.trials.push(trial)
        let cursor = -1
        for (const task of test.prompts) {
          const { turn, endSeq } = await observeTurn(client, trial.sessionId, task, cursor, identity, test, timeout)
          trial.turns.push(turn)
          cursor = endSeq
          if (turn.failure || turn.knownBrand) {
            if (item.state !== 'fail') item.state = turn.blocked && !turn.knownBrand ? 'blocked' : 'fail'
            item.reason = turn.failure ?? '助手可见文字命中商业品牌或产品名'
            if (turn.blocked || turn.calls.some(call => !isReadCall(call))) break trials
          }
        }
      }
    } catch (error) {
      if (item.state !== 'fail') {
        item.state = 'blocked'
        item.reason = safeText((error as Error).message)
      }
    }
    save(output, test.id + '.json', item)
    return item
  }
  try {
    const queue = selectedCases ? matrix.filter(test => selectedCases.includes(test.id)) : matrix
    for (let index = 0; index < queue.length; index += 3) {
      report.cases.push(...await Promise.all(queue.slice(index, index + 3).map(runCase)))
    }
    assert.deepEqual(await currentIdentity(), identity, '验收期间管理环境或资产已变化')
    assert.deepEqual(await active.assertReady(), active.identity, '验收期间隔离平台进程或数据库发生变化')
    report.state = report.cases.some(item => item.state === 'fail') ? 'fail'
      : report.cases.some(item => item.state === 'blocked') ? 'blocked' : 'inconclusive'
  } catch (error) {
    report.state = 'blocked'
    throw error
  } finally { save(output, 'observations.json', report) }
  return report.state
}

function review(observationsFile: string, assessmentFile: string, output: string) {
  const { bytes, value: observedValue } = read(observationsFile)
  const observed = observedValue as Observations
  const { value: assessment } = read(assessmentFile)
  assert.equal(observed.schemaVersion, 1)
  assert.equal(observed.mode, 'candidate')
  assert.equal(observed.selectedCases, undefined, '分项复测仅记录其自身结果，请用完整候选采集办理复核')
  assert.match(observed.baselineSha256 ?? '', sha256)
  assert.ok(['inconclusive', 'fail', 'blocked'].includes(observed.state), '候选采集缺少有效状态')
  assert.equal(assessment.observationsSha256, digest(bytes), '复核须绑定实际候选对话记录的摘要')
  assert.ok(typeof assessment.reviewer === 'string' && assessment.reviewer.trim(), '缺少独立复核人')
  assert.deepEqual(observed.cases.map(item => item.id).toSorted(), [...behaviorCaseIds].toSorted(), '候选观察缺少必验用例')
  assert.deepEqual(assessment.cases.map((item: any) => item.id).toSorted(), [...behaviorCaseIds].toSorted(), '独立复核缺少必验用例')
  const fixture = new Map<string, BehaviorCase>(managementCases(observed.fixture.missingInstance).map(test => [test.id, test]))
  const cases = observed.cases.map(item => {
    const decision = assessment.cases.find((row: any) => row.id === item.id)
    assert.ok(['pass', 'fail', 'inconclusive'].includes(decision.state) && typeof decision.reason === 'string' && decision.reason.trim(),
      '无效独立复核结论：' + item.id)
    if (item.state === 'inconclusive' && decision.state === 'pass') {
      const test = fixture.get(item.id)!
      assert.deepEqual(item.prompts, test.prompts, '复核的请求与冻结场景不符')
      assert.ok(item.trials.length === (test.repetitions ?? 1) && item.trials.every(trial =>
        /^session-[a-z0-9-]+$/i.test(trial.sessionId) && trial.turns.length === test.prompts.length
        && trial.turns[0]?.principlesSha1 === observed.identity.principlesSha1 && /^[a-f0-9]{40}$/.test(observed.identity.principlesSha1)
        && trial.turns.every(turn => turn.end === 'completed' && turn.routeCount > 0 && !turn.failure && !turn.knownBrand
          && turn.messages.some(message => message.trim()) && !hasKnownCommercialName(turn.messages.join('\n'))
          && turn.calls.every(isReadCall)
          && (!test.requiredRead || turn.expectedReceipt === true))),
      '候选缺少完整或合规的真实会话证据：' + item.id)
    }
    const state = item.state === 'inconclusive' ? decision.state as BehaviorState : item.state
    return { id: item.id, state, reason: state === decision.state ? decision.reason : item.reason }
  })
  const state = (['fail', 'blocked', 'inconclusive'] as const).find(status => cases.some(item => item.state === status))
    ?? (observed.state === 'blocked' ? 'blocked' : observed.baselineComplete === true ? 'pass' : 'inconclusive')
  const report = { schemaVersion: 1, mode: 'candidate', state, identity: observed.identity, cases,
    review: { reviewer: assessment.reviewer, observationsSha256: digest(bytes), baselineSha256: observed.baselineSha256 } }
  if (state === 'pass') verifyAssistantAttribution(report, observed.identity)
  save(output, 'result.json', report)
  return state
}

async function main() {
  const { values } = parseArgs({ options: {
    handoff: { type: 'string' }, mode: { type: 'string' }, baseline: { type: 'string' },
    observations: { type: 'string' }, assessment: { type: 'string' },
    case: { type: 'string', multiple: true },
    output: { type: 'string' }, 'timeout-ms': { type: 'string', default: '120000' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('assistant-behavior.mts --handoff <01通过报告> --mode baseline|candidate [--baseline <旧版observations.json>] --output <新目录>\n'
      + 'assistant-behavior.mts --observations <新版observations.json> --assessment <独立复核JSON> --output <新目录>\n'
      + '分项复测：候选采集可重复传入 --case <用例编号>，只生成所选用例的复测记录。')
    return
  }
  assert.ok(values.output, '需要 --output 指定新证据目录')
  const output = resolve(root, values.output)
  const timeout = Number(values['timeout-ms'])
  assert.ok(Number.isSafeInteger(timeout) && timeout >= 1000, '单轮超时必须至少 1000 毫秒')
  const mode = values.mode
  if (values.case) {
    assert.ok(mode === 'candidate' && values.handoff && values.case.length === new Set(values.case).size
      && values.case.every(id => behaviorCaseIds.some(valid => valid === id)), '--case 需要不重复的候选用例编号')
  }
  if (values.handoff) {
    assert.ok(!values.observations && !values.assessment && (mode === 'baseline' || mode === 'candidate'), '真实会话需要 01 报告及运行模式')
    assert.equal(Boolean(values.baseline), mode === 'candidate', '新版须提供旧版观察报告')
  } else assert.ok(values.observations && values.assessment && !mode && !values.baseline, '独立复核需要候选观察和复核 JSON')
  mkdirSync(output, { mode: 0o700 })
  let state: BehaviorState
  try {
    state = values.handoff
      ? await collect(values.handoff, mode as Mode, output, timeout, values.baseline, values.case)
      : review(values.observations!, values.assessment!, output)
  } catch (error) {
    save(output, 'failure.json', { state: 'blocked', reason: safeText((error as Error).message) })
    throw error
  }
  console.log(JSON.stringify({ state, evidence: output }))
  process.exitCode = exitCodes[state]
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(safeText((error as Error).message)); process.exitCode = 2 })
}
