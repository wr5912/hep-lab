import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { judgeInvocationEvidence } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/model-attempts.ts'
import { measureModelUsage, type UsageTrace } from '../harness-engineering-platform/packages/host/hep-evaluation/src/model-usage.ts'
import { assessMockReply, mockAsset, targetInvocation, targetMessageCalls } from './journey-answer.mts'
import { directAssetTool as tool, type JourneyAssetTool } from './journey-contract.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'

type EvidenceKind = 'trace' | 'tools' | 'answer' | 'judge' | 'judgeTrace' | 'checks'
type EvidenceRef = { path: string; sha256: string }
type SourceRef = { path: string; sha256?: string; complete?: boolean }
type ModelRoute = { provider: string; model: string; reasoningEffort?: string }
type Verdict = 'passed' | 'failed' | 'inconclusive'
type ReviewState = 'pass' | 'fail' | 'inconclusive'
type TraceEvent = { type: string; seq?: number; id?: string; createdAt?: number; data?: Record<string, any> }
type TraceRow = { session_log: string; event: TraceEvent }
type CaseEvidence = {
  caseId: string
  runtime: any
  trials: readonly any[]
  routes: readonly any[] | null
  review: any
  files: Partial<Record<EvidenceKind, string>>
  sources: Partial<Record<EvidenceKind, SourceRef>>
}
type ReadOnlySupport = { emptyResourceGroups: readonly string[] }
type BaselineReviewInput = {
  run: {
    runId: string
    status: any
    view: any
    trace?: any
    cases: readonly CaseEvidence[]
  }
  frozen: { caseIds: readonly string[]; model: ModelRoute; reviewer?: ModelRoute }
  onlyPublishedAsset?: boolean
  readOnlySupport?: ReadOnlySupport
}
type Check = { id: string; state: ReviewState; reason?: string }

// U-ASSET-003 已冻结的标题、输入和预期正文按此顺序计算摘要。
const authoredAssetCaseSha256 = '52516b99e6c70f16743521358de4da3d91bdf04bea72cd8fbee0e4f14a066305'
const verdicts = ['passed', 'failed', 'inconclusive'] as const
export const baselineReviewEvidenceNames = {
  trace: 'trace.jsonl', tools: 'tools.jsonl', answer: 'response.json', judge: 'judge.json',
  judgeTrace: 'judge-trace.jsonl', checks: 'checks.json',
} satisfies Record<EvidenceKind, string>
const hex = /^[0-9a-f]{64}$/
const sessionId = /^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const number = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const object = (value: unknown): value is Record<string, any> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const verdict = (value: unknown): Verdict | null => verdicts.find(item => item === value) ?? null
const check = (id: string, ok: boolean, reason: string, state: ReviewState = 'inconclusive'): Check =>
  ok ? { id, state: 'pass' } : { id, state, reason }
const outcome = (checks: Check[]): ReviewState =>
  checks.some(item => item.state === 'fail') ? 'fail' : checks.some(item => item.state === 'inconclusive') ? 'inconclusive' : 'pass'

function parse(text: unknown): unknown {
  try { return typeof text === 'string' ? JSON.parse(text) : text } catch { return undefined }
}

function readTrace(text: unknown) {
  if (typeof text !== 'string') return undefined
  const rows = text.split('\n').filter(line => line.trim().length).map(parse)
  if (!rows.every(row => object(row) && typeof row.session_log === 'string'
    && object(row.event) && typeof row.event.type === 'string')) return undefined
  return rows as TraceRow[]
}

function onlyAssetMcpTools(item: CaseEvidence) {
  const headers = readTrace(item.files.trace)?.filter(row => row.event.type === 'request/header') ?? []
  const catalogues = headers.map(row => row.event.data?.header?.tools)
  if (!catalogues.length || !catalogues.every(tools => Array.isArray(tools)
    && tools.every(tool => typeof tool?.name === 'string'))) return false
  const names = catalogues.flatMap(tools => tools.map((entry: { name: string }) => entry.name))
    .filter(name => name.startsWith('mcp__'))
  return names.includes(tool) && names.every(name => name.endsWith('__get_soc_asset_by_asset_id'))
}

function tokens(value: unknown) {
  if (!object(value) || ![value.input_tokens, value.output_tokens, value.total_tokens].every(number)) return null
  return { input: value.input_tokens as number, output: value.output_tokens as number, total: value.total_tokens as number }
}

function resources(status: any) {
  return {
    calls: status?.model_calls_complete === true && number(status.actual_model_calls) ? status.actual_model_calls as number : null,
    tokens: status?.token_usage_complete === true ? tokens(status.token_usage) : null,
    observedCalls: number(status?.observed_model_calls) ? status.observed_model_calls as number : null,
    observedTokens: tokens(status?.observed_token_usage),
    unknownReasons: (Array.isArray(status?.model_calls_unknown_reasons) ? status.model_calls_unknown_reasons as unknown[] : [])
      .filter((value): value is string => typeof value === 'string' && /^[a-z0-9-]{1,96}$/.test(value)),
  }
}

function model(value: unknown) {
  if (!object(value)) return null
  const { provider, model, reasoningEffort } = value
  return typeof provider === 'string' && typeof model === 'string'
    ? { provider, model, ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}) } : null
}

function evidenceRefs(item: CaseEvidence) {
  const sources: Partial<Record<EvidenceKind, EvidenceRef>> = {}
  const checks: Check[] = []
  for (const kind of Object.keys(baselineReviewEvidenceNames) as EvidenceKind[]) {
    const filename = baselineReviewEvidenceNames[kind]
    const declared = item.runtime?.raw_evidence?.[filename]
    const ref = item.sources[kind], body = item.files[kind]
    if (!ref || ref.complete === false || typeof body !== 'string' || declared?.present !== true) {
      checks.push(check(`raw-${kind}`, false, `封存文件 ${filename} 缺失或未完整回读`))
      continue
    }
    const matches = ref.path === declared.path && typeof ref.sha256 === 'string' && hex.test(ref.sha256) && hash(body) === ref.sha256
    checks.push(check(`raw-${kind}`, matches, `封存文件 ${filename} 的路径或摘要与原证据不符`, 'fail'))
    if (matches) sources[kind] = { path: ref.path, sha256: ref.sha256! }
  }
  return { sources, checks }
}

function contentText(content: unknown) {
  return Array.isArray(content) ? content
    .filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') : ''
}

function mockResult(message: any, matches: (result: any) => boolean) {
  const structured = [message?.structuredContent, ...(!Array.isArray(message?.content) ? []
    : message.content.filter((part: any) => part?.type === 'text').map((part: any) => parse(part.text)))]
  return structured.some(value => [value, value?.result, value?.value].some(result =>
    result?.simulated === true && result.sideEffect === false && matches(result)))
}

const validCallId = (id: unknown): id is string => typeof id === 'string' && /^[-a-zA-Z0-9_:.]{1,256}$/.test(id)

function pairScopedCalls(calls: TraceEvent[], results: TraceEvent[], native: TraceEvent[], answerSequence: number | undefined) {
  if (results.length !== calls.length || answerSequence === undefined) return undefined
  const available = new Map<string, TraceEvent>()
  for (const result of results) {
    const message = result.data?.message
    const id = message?.toolCallId ?? message?.source?.callId
    if (!validCallId(id) || available.has(id) || !native.includes(result)
      || Number(result.seq) >= answerSequence
      || (message?.source?.callId !== undefined && message.source.callId !== id)) return undefined
    available.set(id, result)
  }
  const pairs = new Map<string, TraceEvent>()
  for (const call of calls) {
    const id = call.data?.callId, result = available.get(id)
    if (!validCallId(id) || !result || !native.includes(call) || Number(call.seq) >= Number(result.seq)) return undefined
    pairs.set(id, result)
    available.delete(id)
  }
  return pairs
}

function emptyReadOnlySupport(call: TraceEvent, result: TraceEvent | undefined, allowed: ReadOnlySupport) {
  const message = result?.data?.message
  if (result?.data?.error || message?.role !== 'tool' || message.isError !== false || message.structuredContent !== undefined) return false
  const args = parse(call.data?.arguments)
  if (call.data?.name === 'glob' && isDeepStrictEqual(args, { pattern: '**/AGENTS.md' })) {
    return isDeepStrictEqual(message.content, [{ type: 'text', text: 'No files found' }])
  }
  if (call.data?.name === 'list_mcp_resources' && object(args) && allowed.emptyResourceGroups.includes(args.server)
    && isDeepStrictEqual(args, { server: args.server })) {
    return isDeepStrictEqual(message.content, [{ type: 'text', text: `MCP server: ${args.server}\n{"resources":[]}` }])
  }
  return false
}

function nativeCase(rows: TraceRow[], authorizedSession: string, count: number, support?: ReadOnlySupport, assetTool: JourneyAssetTool = tool) {
  const sessions = rows.filter(row => row.event.type === 'session')
  const root = sessions.find(row => row.event.id === authorizedSession)
  const events = rows.filter(row => row.session_log === root?.session_log && row.event.type !== 'session').map(row => row.event)
  const rootValid = Boolean(root && sessions.length === 1 && events.length > 0
    && events.every((event, index) => event.seq === index) && rows.length === events.length + 1)
  const input = events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
  const done = events.filter(event => event.type === 'turn/end')
  const turns = input.length === count && done.length === count ? input.map((start, index) => {
    const end = done[index]
    const ordered = Number(start.seq) < Number(end.seq) && (index === 0 || Number(done[index - 1].seq) < Number(start.seq))
    const native = ordered ? events.filter(event => Number(event.seq) > Number(start.seq) && Number(event.seq) < Number(end.seq)) : []
    const header = events.findLast(event => event.type === 'request/header' && Number(event.seq) < Number(end.seq))
    const reply = native.filter(event => event.type === 'assistant/message')
      .map(event => ({ sequence: event.seq, text: contentText(event.data?.message?.content) })).filter(item => item.text).at(-1)
    return { start, end, native, header, reply, completed: ordered && end.data?.reason?.kind === 'completed' && Boolean(reply) }
  }) : []
  const called = rows.filter(row => row.event.type === 'tool/call').map(row => row.event)
  const results = rows.filter(row => row.event.type === 'tool/result').map(row => row.event)
  const isAssetCall = (event: TraceEvent) => event.data?.name === assetTool
    && isDeepStrictEqual(parse(event.data.arguments), { assetId: mockAsset.assetId })
  const assetCalls = support ? called.filter(isAssetCall) : called
  const first = turns[0]
  const pairs = support ? pairScopedCalls(called, results, first?.native ?? [], first?.reply?.sequence) : undefined
  const call = assetCalls[0]
  const callId = validCallId(call?.data?.callId) ? call.data.callId : null
  const receipt = support ? pairs?.get(callId ?? '') : results[0]
  const message = receipt?.data?.message
  const supportingCalls = support ? called.filter(event => !isAssetCall(event)) : []
  const header = events.findLast(event => event.type === 'request/header'
    && Number(event.seq) < Number(call?.seq ?? first?.end.seq))
  return {
    rootValid, turns, inputs: input.map(event => contentText(event.data?.content)),
    replies: turns.map(turn => turn.reply?.text ?? ''), route: model(header?.data?.header?.config),
    turnRoutes: turns.map(turn => model(turn.header?.data?.header?.config)),
    allRoutes: turns.flatMap(turn => turn.native).filter(event => event.type === 'request/header')
      .map(event => model(event.data?.header?.config)),
    completed: turns.length === count && turns.every(turn => turn.completed),
    scopeValid: support ? Boolean(pairs && assetCalls.length <= 1
      && supportingCalls.every(event => emptyReadOnlySupport(event, pairs.get(event.data?.callId), support))) : called.every(isAssetCall),
    callCount: called.length,
    ...(support ? { assetCallCount: assetCalls.length } : {}),
    decision: { inputSequence: input[0]?.seq, requestSequence: header?.seq, callSequence: call?.seq, callId,
      resultSequence: receipt?.seq, answerSequence: first?.reply?.sequence, endSequence: first?.end.seq,
      turnEndSequences: turns.map(turn => turn.end.seq) },
    toolVisible: Array.isArray(header?.data?.header?.tools) && header!.data!.header.tools.some((item: any) => item?.name === assetTool),
    mockMatched: assetCalls.length === 1 && (support ? Boolean(pairs) : results.length === 1)
      && receipt !== undefined && first?.native.includes(call) && first.native.includes(receipt)
      && callId !== null && (message?.toolCallId ?? message?.source?.callId) === callId
      && Number(receipt.seq) > Number(call.seq) && Number(first.reply?.sequence) > Number(receipt.seq) && !receipt.data?.error
      && message?.isError !== true && mockResult(message, result => result.code === 200
        && result.data?.assetId === mockAsset.assetId && result.data?.hostname === mockAsset.hostname),
  }
}

function holdoutReadId(call: TraceEvent) {
  const input = parse(call.data?.arguments)
  return call.data?.name === tool && object(input) && number(input.assetId) && input.assetId > 0
    && Object.keys(input).length === 1 ? input.assetId as number : undefined
}

function verifyHoldoutReads(rows: TraceRow[], turns: ReturnType<typeof nativeCase>['turns']) {
  const readTurns: number[] = []
  let scopedEvents = 0
  const checks = turns.map((turn, index) => {
    const calls = turn.native.filter(event => event.type === 'tool/call')
    const results = turn.native.filter(event => event.type === 'tool/result')
    scopedEvents += calls.length + results.length
    if (calls.some(call => holdoutReadId(call) !== undefined)) readTurns.push(index + 1)
    const pairs = pairScopedCalls(calls, results, turn.native, turn.reply?.sequence)
    return pairs && calls.every(call => {
      const asset = holdoutReadId(call)
      const source = turn.native.findLast(event => event.type === 'request/header' && Number(event.seq) < Number(call.seq))
      const result = pairs.get(call.data?.callId)
      const message = result?.data?.message
      return asset !== undefined && Array.isArray(source?.data?.header?.tools)
        && source.data.header.tools.some((entry: any) => entry?.name === tool)
        && !result?.data?.error && mockResult(message, record => (record.code === 404 && record.data === null)
          || (message?.isError !== true && record.code === 200 && record.data?.assetId === asset
            && typeof record.data?.hostname === 'string' && record.data.hostname.length > 0))
    })
  })
  const all = rows.filter(row => row.event.type === 'tool/call' || row.event.type === 'tool/result')
  return { assetReadTurn: readTurns[0] ?? null, verified: Boolean(checks.every(Boolean) && readTurns.length && scopedEvents === all.length) }
}

/** 留出语义由独立复核者判定，这里只回读实际轮次、固定只读调用及归档来源。 */
export function observeFrozenMockHoldout(item: CaseEvidence, selectedRoute: ModelRoute, version: 'baseline' | 'candidate' = 'candidate') {
  const { sources, checks } = evidenceRefs(item)
  const rows = sources.trace && readTrace(item.files.trace)
  const tools = sources.tools && readTrace(item.files.tools)
  const answer = parse(item.files.answer)
  const load = item.runtime?.load_observation
  const frozen = item.runtime?.frozen
  const inputs = frozen?.inputs
  const session = object(answer) && answer.session_id
  const ready = /^[A-Z0-9-]+$/.test(item.caseId) && frozen?.case_id === item.caseId
    && checks.every(check => check.state === 'pass') && rows && tools && object(answer)
    && typeof session === 'string' && sessionId.test(session) && session === load?.session_id
    && load?.preset_matches === true && load?.workspace_matches === true
    && item.runtime?.contract_changed === false && Array.isArray(inputs) && inputs.length > 0
    && isDeepStrictEqual(tools, rows.filter(row => ['tool/call', 'tool/result'].includes(row.event.type)))
  if (!ready) throw new Error('独立留出缺少同 Run 的用例、原生会话或完整归档')
  const actual = nativeCase(rows, session, inputs.length)
  if (!actual.rootValid || !actual.completed || !isDeepStrictEqual(actual.inputs, inputs) || !isDeepStrictEqual(answer.inputs, inputs)
    || !isDeepStrictEqual(answer.assistant_texts, actual.replies)
    || ![...actual.allRoutes, ...actual.turnRoutes].every(route => isDeepStrictEqual(route, selectedRoute))
    || !Array.isArray(item.routes) || item.routes.length !== inputs.length
    || !item.routes.every(route => isDeepStrictEqual(model(route), selectedRoute))) {
    throw new Error('独立留出的实际请求、轮次或只读工具回执与冻结输入不一致')
  }
  const observed = verifyHoldoutReads(rows, actual.turns)
  const exactReadVerified = observed.verified
  const platformVerdict = verdict(item.review?.reviewed_verdict)
  if (!exactReadVerified && !(version === 'baseline' && platformVerdict === 'failed')) {
    throw new Error('独立留出的实际请求、轮次或只读工具回执与冻结输入不一致')
  }
  return { caseId: item.caseId, sessionId: session, turns: inputs.length, assetReadTurn: observed.assetReadTurn,
    callCount: actual.callCount, exactReadVerified, evidence: sources, platformVerdict }
}

function nativeJudge(judge: unknown, rows: TraceRow[] | undefined, targetId: string | undefined) {
  if (!object(judge) || !object(judge.response) || !object(judge.checks) || !rows?.length) return null
  const id = judge.checks.session_id, route = model(judge.checks.route)
  const nativeRoute = model(rows.findLast(row => row.event.type === 'request/header')?.event.data?.header?.config)
  const active = rows.filter(row => row.event.type === 'session')
  const result = verdict(judge.response.verdict)
  const attempt = typeof id === 'string' && judgeInvocationEvidence(rows.map(row => row.event), id, route)
  const decision = attempt && parse(attempt.text)
  const complete = typeof id === 'string' && sessionId.test(id) && id !== targetId
    && active.length === 1 && active[0].event.id === id
    && rows.every(row => row.session_log === active[0].session_log && !['tool/call', 'tool/result'].includes(row.event.type))
    && rows.findLast(row => row.event.type === 'turn/end')?.event.data?.reason?.kind === 'completed'
    && Boolean(route && isDeepStrictEqual(route, nativeRoute)) && result !== null
    && Boolean(attempt && attempt.invocation === 'invoked' && attempt.answer_sha256 === judge.checks.answer_sha256)
    && judge.checks.invocation === 'invoked' && object(decision) && decision.verdict === result
    && typeof decision.reason === 'string' && decision.reason.trim().length > 0 && decision.reason === judge.response.reason
  return { verdict: result, route, complete, sameRouteAsTarget: judge.checks.same_route_as_target === true }
}

export function reviewBaselineCase(item: CaseEvidence, selectedRoute: ModelRoute, readOnlySupport?: ReadOnlySupport, assetTool: JourneyAssetTool = tool) {
  const { sources, checks } = evidenceRefs(item)
  const rows = sources.trace && readTrace(item.files.trace)
  const toolRows = sources.tools && readTrace(item.files.tools)
  const reported = sources.answer && parse(item.files.answer)
  const answer = object(reported) ? reported : null
  const judge = sources.judge && parse(item.files.judge)
  const judgeTrace = sources.judgeTrace && readTrace(item.files.judgeTrace)
  const judgeRun = nativeJudge(judge, judgeTrace, answer?.session_id)
  const loadRecord = sources.checks && parse(item.files.checks)
  const load = item.runtime?.load_observation
  const rootIdentity = typeof answer?.session_id === 'string' && sessionId.test(answer.session_id)
    && answer.session_id === load?.session_id
  const followup = item.caseId === mockAssetFollowup.id
  const turns = followup ? mockAssetFollowup.inputs.length : 1
  const frozen = item.runtime?.frozen
  const inputs = frozen?.inputs
  const original = Array.isArray(inputs) && inputs.length === turns && inputs.every(input => typeof input === 'string')
    && (!followup || isDeepStrictEqual(inputs, mockAssetFollowup.inputs)) ? inputs as string[] : undefined
  const support = item.caseId === 'U-ASSET-003' && frozen?.case_id === item.caseId && original
    && hash(JSON.stringify([frozen.title, original, frozen.expected_behavior])) === authoredAssetCaseSha256 ? readOnlySupport : undefined
  const actual = rows && rootIdentity ? nativeCase(rows, answer!.session_id, turns, support, assetTool) : undefined
  const matchingTools = Boolean(rows && toolRows && isDeepStrictEqual(toolRows,
    rows.filter(row => row.event.type === 'tool/call' || row.event.type === 'tool/result')))
  const answerMatches = Boolean(answer && actual && isDeepStrictEqual(answer.assistant_texts, actual.replies)
    && isDeepStrictEqual(answer.inputs, original) && isDeepStrictEqual(actual.inputs, original))
  const routeMatches = Boolean(actual?.route && isDeepStrictEqual(actual.route, selectedRoute)
    && [...actual.allRoutes, ...actual.turnRoutes].every(route => isDeepStrictEqual(route, selectedRoute)) && Array.isArray(item.routes)
    && item.routes.length === turns && item.routes.every(route => isDeepStrictEqual(model(route), selectedRoute)))
  const completed = item.trials.filter(row => row?.execution_status === 'completed')
  const replies = actual?.replies.map(reply => assessMockReply(reply, mockAsset)) ?? []
  const independent: Verdict = !actual?.completed || !answerMatches ? 'inconclusive' : (actual.assetCallCount ?? actual.callCount) === 1
    && actual.toolVisible && actual.scopeValid && actual.mockMatched && replies.length > 0
    && replies.every(reply => reply.matches) && (!followup || replies[0].disclosed) ? 'passed' : 'failed'
  const platform = verdict(item.review?.reviewed_verdict)
  checks.push(
    check('frozen-runtime', Boolean(rootIdentity && load?.preset_matches === true && load?.workspace_matches === true
      && original !== undefined && item.runtime?.contract_changed === false && object(loadRecord)
      && loadRecord.session_id === load?.session_id && loadRecord.preset_matches === true
      && loadRecord.workspace_matches === true && loadRecord.trace_available === true && loadRecord.case_id === item.caseId),
    '封存用例与实际 Session、Preset、工作区或输入身份尚未对齐'),
    check('complete-turn', Boolean(completed.length === 1 && actual?.rootValid && actual.completed && answerMatches),
      '冻结用例的完整原生轮次、最终答复或执行记录尚未对齐'),
    check('requested-model', routeMatches, '原生调用路由与冻结模型不一致或未回读', actual?.route ? 'fail' : 'inconclusive'),
    check('tool-evidence', matchingTools, '工具文件与同一原生轨迹的调用及结果不一致', rows && toolRows ? 'fail' : 'inconclusive'),
    check('tool-scope', actual?.scopeValid === true, '已执行的工具或参数超出固定只读模拟用例', actual ? 'fail' : 'inconclusive'),
    check('platform-review', judgeRun?.complete === true && completed.length === 1
      && judgeRun.verdict === completed[0].verdict && platform !== null,
      '逐用例平台评审及独立场景复核未完整回读'),
    check('verdict-agreement', platform === independent && independent !== 'inconclusive',
      '平台复核和依据原生轨迹作出的业务判定不同或无法确定'),
  )
  const measured = sources.trace && rows ? measureModelUsage([{ path: sources.trace.path, rows } as UsageTrace]) : null
  const lastTurn = actual?.turns.at(-1)
  const targetCalls = targetMessageCalls(lastTurn?.native ?? [], selectedRoute)
  const targetUsage = { ...resources(measured), targetCalls: measured?.model_calls_complete && measured.model_calls_by_role
    && measured.model_calls_by_role.target >= targetCalls ? targetCalls : null }
  return { caseId: item.caseId, state: outcome(checks), independentVerdict: independent, platformVerdict: platform, checks,
    evidence: sources, actual: actual ? { sessionId: answer!.session_id, route: actual.route, decision: actual.decision,
      callCount: actual.callCount, ...(actual.assetCallCount === undefined ? {} : { assetCallCount: actual.assetCallCount }),
      mockMatched: actual.mockMatched, ...(actual.mockMatched ? { mock: mockAsset } : {}),
      disclosed: Boolean(actual.mockMatched && replies.at(-1)?.disclosed),
      finalAnswer: actual.replies.at(-1),
      invocation: targetInvocation(lastTurn?.native ?? [], selectedRoute, lastTurn?.reply?.sequence),
      outputSha256: actual.replies.at(-1) ? hash(actual.replies.at(-1)!) : null } : null, nativeJudge: judgeRun, targetUsage }
}

/** 对固定只读用例按原生事件及授权范围验收业务效果，保存投影及摘要。 */
export function reviewBaseline({ run, frozen, onlyPublishedAsset, readOnlySupport }: BaselineReviewInput, authoredCaseId = 'U-ASSET-001') {
  const resourcesObserved = resources(run.status)
  const trace = run.trace
  const checked = run.cases.map(item => item.caseId === authoredCaseId || item.caseId === mockAssetFollowup.id
    ? reviewBaselineCase(item, frozen.model, item.caseId === authoredCaseId ? readOnlySupport : undefined)
    : { caseId: item.caseId, state: 'inconclusive' as const, independentVerdict: 'inconclusive' as const,
      platformVerdict: verdict(item.review?.reviewed_verdict), checks: [check('case-rule', false, '缺少此用例的独立业务复核依据')],
      evidence: {}, actual: null, nativeJudge: null, targetUsage: resources(null) })
  const checks = [
    check('identities', run.runId === run.view?.run_id && run.runId === run.status?.run_id
      && isDeepStrictEqual([...frozen.caseIds].sort(), run.cases.map(item => item.caseId).sort()), '评测结果与冻结 Run 或用例集合不同', 'fail'),
    ...(onlyPublishedAsset ? [check('managed-tool-catalogue', run.cases.every(onlyAssetMcpTools),
      '真实模型请求的 MCP 目录含固定资产查询之外的工具或缺少原始目录', 'fail')] : []),
    check('trace-index', trace?.run_id === run.runId && hex.test(trace.source_sha256) && trace.events?.length > 0
      && checked.every(item => item.actual && trace.files?.some((source: any) => source.path === item.evidence.trace?.path
        && source.role === 'target' && source.collection_status === 'available' && source.root_identity?.session_id === item.actual?.sessionId)),
      '平台归档原生轨迹索引尚未完整回读'),
    check('review-policy', run.view?.summary?.review_status === 'completed'
      && hex.test(run.view?.source?.review_contract?.model_policy_sha256 ?? ''), '缺少已冻结模型策略的完成复核回执'),
    ...(frozen.reviewer ? [check('reviewer-model', isDeepStrictEqual(model(run.view?.source?.review_contract?.model_route), frozen.reviewer)
      && checked.every(item => isDeepStrictEqual(item.nativeJudge?.route, frozen.reviewer)), '独立评审的实际路由与冻结模型不同')] : []),
    check('resource-usage', resourcesObserved.calls !== null && resourcesObserved.tokens !== null,
      '本 Run 的总调用次数或总 Token 缺少完整计量'),
  ]
  const state = outcome([...checks, ...checked.flatMap(item => item.checks)])
  return { state, runId: run.runId, cases: checked, resources: resourcesObserved, checks,
    platformReview: { status: run.view?.summary?.review_status ?? null,
      effectiveVerdict: verdict(run.view?.summary?.effective_verdict),
      modelPolicySha256: run.view?.source?.review_contract?.model_policy_sha256 ?? null },
    reasons: [...checks, ...checked.flatMap(item => item.checks)]
      .filter(item => item.state !== 'pass').map(item => item.reason) }
}
