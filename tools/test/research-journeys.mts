import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { journeyAgentId, journeyContract } from './journey-contract.mts'

type Budget = { max_model_calls: number; max_tokens: number }
type SourcePlan = { agent: string; commits: string[] }
type CasePlan = SourcePlan & { cases: string[] }
type ImprovementPlan = CasePlan & { editPath: string; improvement_evidence?: { budget: Budget } }
type RegressionPlan = { agent: string; holdout_case_ids: string[] }
type FeedbackPlan = { agent: string; id?: string; commit: string; instance?: string; browser?: 'host'; mock_port?: number }
type EvaluationOptions = { useHarnessRoute?: boolean; captureFullEvidence?: boolean }
type Target = {
  base: string, data: string, workspace: string, program: string,
  model?: { provider: string; model: string; reasoningEffort?: string },
  evaluation?: SourcePlan, feedback?: FeedbackPlan, improvement?: ImprovementPlan, regression?: RegressionPlan, variants?: CasePlan,
}
type State = 'pass' | 'fail' | 'blocked' | 'inconclusive'
type ResearchCheckpoint = { id: string; state: State; evidence?: string[]; reason?: string }
type ResearchResult = { state: State; checkpoints: ResearchCheckpoint[]; reason?: string }
const stateOf = (items: readonly { state: State }[]): State => {
  for (const state of ['fail', 'blocked', 'inconclusive'] as const) if (items.some(item => item.state === state)) return state
  return 'pass'
}
const { values } = parseArgs({ options: { target: { type: 'string' }, output: { type: 'string' }, 'run-id': { type: 'string' },
  'input-sha256': { type: 'string' }, 'target-sha256': { type: 'string' }, journey: { type: 'string' },
  'preview-variant-pair': { type: 'boolean' }, help: { type: 'boolean' } } })
if (values.help) {
  console.log('node tools/test/research-journeys.mts --target <隔离平台目标JSON> --output <报告目录> [--journey 05|06|07]\n固定变体仅预览：--journey 09 --preview-variant-pair\n正式 08/09 使用 tools/hep-lab workspace test journeys --journey 08|09 --handoff <正式交接报告>')
  process.exit(0)
}
if (!values.target || !values.output) throw new Error('需要指定隔离平台目标和新报告目录')
const requestedJourney = values.journey
if (values['preview-variant-pair'] && requestedJourney !== '09') throw new Error('--preview-variant-pair 仅用于 --journey 09')
const journeyIds = ['05', '06', '07', '08', '09']
if (requestedJourney && !journeyIds.includes(requestedJourney)) throw new Error('--journey 需为 05、06、07、08 或 09')
const checkedJourneys = requestedJourney ? [requestedJourney] : journeyIds
const rawTarget = readFileSync(values.target, 'utf8')
const targetSha256 = createHash('sha256').update(rawTarget).digest('hex')
const runId = values['run-id'] ?? randomUUID(), inputSha256 = values['input-sha256'] ?? targetSha256
if (values['target-sha256'] && values['target-sha256'] !== targetSha256) throw new Error('隔离目标已变化，请重新执行验收')
const target: Target = JSON.parse(rawTarget)
const directory = resolve(values.output)
mkdirSync(directory, { mode: 0o700 })
const data = realpathSync(target.data), program = realpathSync(target.program)
const base = new URL(target.base)
function localBridgeAddress() {
  const assigned = networkInterfaces().docker0?.find(item => item.family === 'IPv4' && !item.internal)?.address
  if (assigned) return assigned
  // Compose 的自定义网桥仍可访问 docker0 上已分配的主机地址，即使 docker0 本身没有载波。
  try {
    const interfaces: Array<{ ifname: string; addr_info?: Array<{ family: string; local: string }> }> = JSON.parse(
      execFileSync('ip', ['-j', '-4', 'address', 'show', 'dev', 'docker0'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }))
    return interfaces.find(item => item.ifname === 'docker0')?.addr_info?.find(item => item.family === 'inet')?.local
  } catch { return undefined }
}
const bridge = localBridgeAddress()
assert.ok(base.port && base.origin === `http://${base.hostname}:${base.port}` && ['127.0.0.1', bridge].includes(base.hostname), '评测旅程使用本机隔离平台')
const report = { state: 'blocked' as State, runId, inputSha256, workspace: target.workspace, data, program, base: base.href,
  startedAt: new Date().toISOString(), finishedAt: '', journeys: {} as Record<string, ResearchResult> }
function save(name: string, value: unknown) {
  const file = join(directory, `${name}.json`), temporary = `${file}.tmp`
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(temporary, file)
}
const blocked = (message: string) => Object.assign(new Error(message), { state: 'blocked' })
const inconclusive = (message: string) => Object.assign(new Error(message), { state: 'inconclusive' })
const problem = (error: unknown): { state: State; reason: string } => ({
  state: (error as { state?: State })?.state ?? 'fail',
  reason: error instanceof Error ? error.message : String(error),
})
function completeJourney(id: string, assessed: Map<string, ResearchCheckpoint>, failure?: ReturnType<typeof problem>): ResearchResult {
  const definition = journeyContract.find(journey => journey.id === id)
  assert.ok(definition)
  const checkpoints = definition.checkpoints.map(({ id, description }): ResearchCheckpoint =>
    assessed.get(id) ?? { id, ...(failure ?? { state: 'inconclusive', reason: description }) })
  const state = stateOf(checkpoints)
  return { state, checkpoints, ...(state !== 'pass' ? { reason: checkpoints.find(item => item.state === state)?.reason } : {}) }
}
const hexDigest = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
function improvementBudget(plan: ImprovementPlan): Budget {
  const budget = plan.improvement_evidence?.budget
  if (!budget || !Number.isSafeInteger(budget.max_model_calls) || budget.max_model_calls < 1
    || !Number.isSafeInteger(budget.max_tokens) || budget.max_tokens < 1) throw blocked('07 预算须提供正整数 max_model_calls 和 max_tokens')
  return { max_model_calls: budget.max_model_calls, max_tokens: budget.max_tokens }
}
const sorted = (items: readonly string[]) => [...items].sort()
const validCaseIds = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0
  && new Set(value).size === value.length && value.every(id => typeof id === 'string' && /^U-[A-Z0-9-]+$/.test(id))
const gitOutput = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 15_000 })
const git = (root: string, ...args: string[]) => gitOutput(root, ...args).trim()
const mockAgent = journeyAgentId
const mockCommit = '8ff56346da971d0716a04866b27eeed221a5f891'
const publicStatus = (status: any) => ({
  id: status.run_id, state: status.status, cleanup: status.cleanup_complete,
  processFinished: status.process_finished, failure: status.failure_reason,
  calls: status.actual_model_calls, callsByRole: status.model_calls_by_role, callsByModelRole: status.model_calls_by_model_role,
  callsComplete: status.model_calls_complete, tokens: status.token_usage,
  observedCalls: status.observed_model_calls, observedTokens: status.observed_token_usage,
  callsUnknownReasons: status.model_calls_unknown_reasons, usageComplete: status.token_usage_complete, summary: status.summary,
})
const startEvidence = (receipt: any) => ({
  id: receipt.run_id, created: receipt.run_created, frozenInputs: receipt.frozen_inputs_available,
  source: receipt.source, sourceRef: receipt.source_ref, candidateSha256: receipt.candidate_sha256,
  evaluationSha256: receipt.evaluation_sha256, evaluationSource: receipt.evaluation_source, cases: receipt.cases,
})
const reviewedVerdicts = new Set(['passed', 'failed', 'inconclusive'])

async function authenticate() {
  const account = JSON.parse(readFileSync(join(data, '.hep/state/credentials/admin.json'), 'utf8'))
  const response = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual',
    headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: account.username, password: account.password }), signal: AbortSignal.timeout(20_000) })
  assert.equal(response.status, 303, '隔离平台登录失败')
  return response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
}

async function main() {
  if (checkedJourneys.includes('08')) {
    const reason = '08 需要同批正式交接，请使用 tools/hep-lab workspace test journeys --journey 08 --handoff <同批 07 正式报告>'
    report.journeys['08'] = completeJourney('08', new Map(), { state: 'blocked', reason })
    if (requestedJourney === '08') {
      console.error(`hep-lab test 旅程 08 受阻 · ${reason}`)
      return
    }
  }
  if (checkedJourneys.includes('09') && !values['preview-variant-pair']) {
    const reason = '09 需要同批正式 08 交接，请使用 tools/hep-lab workspace test journeys --journey 09 --handoff <08 通过报告>'
    report.journeys['09'] = completeJourney('09', new Map(), { state: 'blocked', reason })
    if (requestedJourney === '09') {
      console.error(`hep-lab test 旅程 09 受阻 · ${reason}`)
      return
    }
  }
  const business = realpathSync(join(dirname(data), 'business-agents'))
  const programCommit = git(program, 'rev-parse', 'HEAD')
  const cookie = await authenticate()
  async function rpc(method: string, payload: unknown = {}) {
    const rpcId = randomUUID()
    const response = await fetch(new URL(`harness-platform/${method}`, base), { method: 'POST',
      headers: { origin: base.origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload }), signal: AbortSignal.timeout(120_000) })
    assert.equal(response.status, 200, method)
    const result: any = await response.json()
    assert.equal(result.rpcId, rpcId, method)
    if (!result.result?.ok) {
      const failure = result.result?.error
      throw new Error(`${method}：${failure?.code ?? '缺少回执'} ${failure?.message ?? ''}${failure?.details?.reason ? `（${failure.details.reason}）` : ''}`)
    }
    return result.result.value
  }
  const inventory = await rpc('inventory')
  assert.equal(inventory.root, data, '实际运行的数据根')
  assert.equal(inventory.workspace?.id, target.workspace, '隔离工作区必须与预期一致')
  const models = await rpc('models/list')
  const model = target.model ?? models.business_default
  if (!model || !['ready', 'runtime_check'].includes(models.provider_readiness?.[model.provider]?.state)
    || !models.business_allowed.some((entry: any) => entry.provider === model.provider && entry.model === model.model)) {
    throw blocked('当前隔离平台没有可用的业务模型路由')
  }

  async function prepareRun(label: string, plan: { agent: string; cases?: string[] }, commit: string,
    options: EvaluationOptions = {}) {
    const startedAt = performance.now()
    assert.match(plan.agent, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    assert.match(commit, /^[a-f0-9]{40}$/)
    assert.equal(git(business, 'rev-parse', `${commit}^{commit}`), commit)
    if (plan.cases !== undefined) assert.ok(validCaseIds(plan.cases), '须提供有效且不重复的 Case ID')
    const sourceRef = `git:${commit}`
    const request = { source: `business:${plan.agent}@${commit}`, source_ref: sourceRef, evaluation_source: 'source',
      ...(plan.cases ? { cases: plan.cases } : {}),
      executor: 'api', mode: 'full', review: 'ai', ...(options.useHarnessRoute ? {} : { model_selection: model }) }
    const preview = await rpc('agents/eval/preview', request)
    const id = preview.run_id
    assert.match(id, /^run-[a-f0-9-]{36}$/)
    assert.equal(preview.run_created, false)
    assert.equal(preview.result.source_ref, sourceRef)
    assert.match(preview.result.inputs_sha256, /^[a-f0-9]{64}$/, '预览需绑定解析后的输入')
    const caseIds = preview.result.case_ids
    assert.ok(validCaseIds(caseIds), '预览须返回有效且不重复的实际 Case ID')
    assert.equal(preview.result.selection_mode, plan.cases ? 'explicit' : 'full')
    if (plan.cases) assert.deepEqual(sorted(caseIds), sorted(plan.cases))
    save(`${label}-preview`, { run: id, source: request.source, inputsSha256: preview.result.inputs_sha256, cases: caseIds, model: request.model_selection })
    if (preview.result.missing_env_names?.length) throw blocked('评测缺少环境输入：' + preview.result.missing_env_names.join('、'))
    return { label, request, preview: preview.result, id, caseIds, options, prepareMs: performance.now() - startedAt }
  }

  async function dispatchRun(prepared: Awaited<ReturnType<typeof prepareRun>>, expectedEvaluationSha256?: string) {
    const { label, request, preview, id, caseIds, options, prepareMs } = prepared
    const sourceRef = request.source_ref
    const startedAt = performance.now()
    try {
      const started = await rpc('agents/eval/start', { ...request, run_id: id })
      assert.equal(started.run_id, id)
      assert.equal(started.run_created, true)
      const duplicate = await rpc('agents/eval/start', { ...request, run_id: id })
      assert.equal(duplicate.run_id, id, '重复启动保持同一 Run')
      const firstStart = startEvidence(started), reissuedStart = startEvidence(duplicate)
      assert.deepEqual(reissuedStart, firstStart, '重提不得改变已读取的评测输入身份')
      save(`${label}-start`, { previewInputsSha256: preview.inputs_sha256, first: firstStart, repeated: reissuedStart })
      let status: any
      const pollingStarted = Date.now()
      const deadline = pollingStarted + 780_000
      let nextProgress = pollingStarted + 20_000
      console.error(`hep-lab test 等待评测 Run ${id}（${caseIds.length} 个用例）`)
      do {
        status = await rpc('agents/eval/status', { run_id: id })
        if (['completed', 'failed', 'cancelled'].includes(status.status) && status.process_finished === true) break
        if (Date.now() >= nextProgress) {
          console.error(`hep-lab test 评测 Run ${id} 已等待 ${Math.floor((Date.now() - pollingStarted) / 1000)} 秒`)
          nextProgress = Date.now() + 20_000
        }
        await delay(2000)
      } while (Date.now() < deadline)
      save(`${label}-status`, publicStatus(status))
      assert.ok(['completed', 'failed', 'cancelled'].includes(status.status) && status.process_finished === true, '实际执行必须结束')
      const completed = status.status === 'completed'
      if (status.cleanup_complete !== true) {
        throw new Error(`Run ${id} 未确认评测实例已清理${status.failure_reason ? `。${status.failure_reason}` : ''}`)
      }
      const view = await rpc('agents/runs/show', { run_id: id })
      assert.equal(view.source.source_ref, sourceRef)
      assert.equal(view.source.program_origin.commit, programCommit)
      assert.equal(view.manifest.status, status.status)
      assert.deepEqual(sorted(view.cases.map((item: { case_id: string }) => item.case_id)), sorted(caseIds),
        '封存的实际用例须与执行预览一致')
      if (!request.cases) assert.deepEqual(view.uncovered_case_ids, [], '全量 Run 须覆盖固定用例目录')
      if (completed) {
        assert.match(view.source.evaluation_sha256, /^[a-f0-9]{64}$/, '封存 Run 须有冻结用例摘要')
        if (expectedEvaluationSha256) assert.equal(view.source.evaluation_sha256, expectedEvaluationSha256, '封存用例与派发前核对的业务合同不同')
        assert.match(view.image?.local_image_id, /^sha256:[a-f0-9]{64}$/)
      }
      const frozenStart = firstStart.frozenInputs === true && firstStart.source === request.source && firstStart.sourceRef === sourceRef
        && firstStart.evaluationSource === request.evaluation_source && hexDigest(firstStart.candidateSha256)
        && hexDigest(firstStart.evaluationSha256) && validCaseIds(firstStart.cases)
      if (frozenStart) {
        assert.equal(firstStart.candidateSha256, view.source.candidate_sha256)
        assert.equal(firstStart.evaluationSha256, view.source.evaluation_sha256)
        assert.deepEqual(sorted(firstStart.cases), sorted(caseIds))
      }
      const files = await rpc('agents/runs/files', { run_id: id })
      assert.equal(files.sealed, true)
      const evidence = []
      for (const caseId of caseIds) {
        const item = view.cases.find((row: any) => row.case_id === caseId)
        assert.ok(item, `${caseId} 缺少冻结 Case`)
        if (completed) {
          assert.ok(item.trials.some((row: any) => row.execution_status === 'completed'), `${caseId} 缺少实际执行结果`)
          assert.equal(item.load_observation?.preset_matches, true)
        }
        const readEvidence = async (filename: string) => {
          if (!item.raw_evidence?.[filename]?.present) return undefined
          const file = await rpc('agents/runs/evidence', { run_id: id, case_id: caseId, filename })
          if (!file.truncated) return file.content as string
          const url = new URL('api/harness-platform/runs/download', base)
          url.search = new URLSearchParams({ kind: 'file', run_id: id, path: file.path }).toString()
          const response = await fetch(url, { headers: { cookie }, signal: AbortSignal.timeout(120_000) })
          assert.equal(response.status, 200, `${filename} 需要完整回读`)
          return response.text()
        }
        const response = await readEvidence('response.json'), judge = await readEvidence('judge.json')
        const rawTrace = completed && (options.useHarnessRoute || options.captureFullEvidence) ? await readEvidence('trace.jsonl') : undefined
        const tools = completed && options.captureFullEvidence ? await readEvidence('tools.jsonl') : undefined
        const graphReceipts = options.useHarnessRoute ? rawTrace?.trimEnd().split('\n').map(line => JSON.parse(line).event)
          .filter(event => event?.type === 'tool/result' && Array.isArray(event.data?.meta?.graph_execution?.model_attempts))
          .map(event => {
            const graph = event.data.meta.graph_execution
            return { mode: graph.execution_mode, status: graph.status, digest: graph.build_digest,
              attempts: graph.model_attempts.map(({ attempt_id, model_role, provider, model, status }: any) =>
                ({ attempt_id, model_role, provider, model, status })) }
          }) : undefined
        const responseSha256 = response && sha256(response), judgeSha256 = judge && sha256(judge)
        if (completed) assert.ok(responseSha256 && judgeSha256, '原始回答和评审证据可读')
        evidence.push({ case: caseId, trials: item.trials.map((trial: any) => ({ state: trial.execution_status, verdict: trial.verdict })),
          routes: item.actual_routes, review: item.review?.reviewed_verdict, responseSha256, judgeSha256,
          rawTraceSha256: rawTrace && sha256(rawTrace), toolsSha256: tools !== undefined ? sha256(tools) : undefined,
          toolCalls: item.tool_calls, graphReceipts })
      }
      const trace = await rpc('agents/runs/trace', { run_id: id, limit: 50 })
      assert.equal(trace.run_id, id)
      if (completed) {
        assert.match(trace.source_sha256, /^[a-f0-9]{64}$/)
        assert.ok(trace.events.length, '原生轨迹可读')
      }
      const result = { ...publicStatus(status), caseSha256: view.source.evaluation_sha256,
        sourceSha256: view.source.candidate_sha256, image: view.image?.local_image_id, verdict: view.summary.effective_verdict,
        review: view.summary.review_status, traceEvents: trace.events.length, traceSha256: trace.source_sha256,
        reviewPolicySha256: view.source.review_contract?.model_policy_sha256, frozenStart,
        caseIds, elapsedMs: Math.round(prepareMs + performance.now() - startedAt), evidence }
      save(`${label}-sealed`, result)
      if (completed && process.env.HEP_JOURNEY_RUNTIME_IMAGE) {
        assert.equal(result.image, process.env.HEP_JOURNEY_RUNTIME_IMAGE, '实际 Run 使用本批冻结的 Runtime 镜像')
      }
      return result
    } catch (error) {
      // 状态不明时只查询和取消预留的同一 Run。
      const status = await rpc('agents/eval/status', { run_id: id }).catch(() => undefined)
      if (['preparing', 'running'].includes(status?.status)) await rpc('agents/eval/cancel', { run_id: id }).catch(() => undefined)
      throw error
    }
  }

  async function run(label: string, plan: { agent: string; cases?: string[] }, commit: string, options: EvaluationOptions = {}) {
    return dispatchRun(await prepareRun(label, plan, commit, options))
  }

  async function assess(key: string, task: (record: (checkpoint: ResearchCheckpoint) => void) => Promise<void>) {
    if (!checkedJourneys.includes(key) || report.journeys[key]) return
    const assessed = new Map<string, ResearchCheckpoint>()
    const definition = journeyContract.find(journey => journey.id === key)
    assert.ok(definition)
    console.error(`hep-lab test 开始旅程 ${definition.id} ${definition.title}`)
    const record = (checkpoint: ResearchCheckpoint) => {
      assert.ok(definition.checkpoints.some(item => item.id === checkpoint.id), '未知研究验收验点')
      assert.ok(!assessed.has(checkpoint.id), '不重复写入同一研究验点')
      assessed.set(checkpoint.id, checkpoint)
    }
    let failure: ReturnType<typeof problem> | undefined
    try { await task(record) } catch (error) { failure = problem(error) }
    report.journeys[key] = completeJourney(key, assessed, failure)
    save('result', report)
  }
  const requireReview = (result: Awaited<ReturnType<typeof run>>) => {
    if (result.state !== 'completed') throw new Error(`Run ${result.id} ${result.state}${result.failure ? ` · ${result.failure}` : ''}`)
    if (result.review !== 'completed') throw inconclusive(`Run ${result.id} 缺少完成的复核结果`)
  }
  await assess('05', async record => {
    const plan = target.evaluation
    if (!plan || plan.commits?.length !== 1) throw blocked('缺少 evaluation.agent 及唯一的固定基线提交')
    const result = await run('05-baseline', { agent: plan.agent }, plan.commits[0], { captureFullEvidence: true })
    if (result.state !== 'completed') throw new Error(`基线 Run ${result.id} 未完成`)
    const baseline = ['05-baseline-preview.json', '05-baseline-sealed.json']
    const frozen = ['05-baseline-start.json', ...baseline]
    if (result.frozenStart) {
      record({ id: 'full-baseline', state: 'pass', evidence: frozen })
      record({ id: 'repeated-submit', state: 'pass', evidence: frozen })
    } else {
      record({ id: 'full-baseline', state: 'inconclusive', evidence: baseline, reason: '全量用例已执行，尚不能用启动回执关联预览和封存冻结输入' })
      record({ id: 'repeated-submit', state: 'inconclusive', evidence: frozen, reason: '已重提并得到同一 Run，启动回执缺冻结输入身份' })
    }
    const completeEvidence = result.review === 'completed' && hexDigest(result.reviewPolicySha256) && result.callsComplete === true
      && result.usageComplete === true && Number.isSafeInteger(result.calls) && Number.isSafeInteger(result.tokens?.total_tokens)
      && result.calls >= 0 && result.tokens.total_tokens >= 0
      && result.evidence.every(item => item.rawTraceSha256 && item.responseSha256 && item.judgeSha256 && reviewedVerdicts.has(item.review)
        && (item.toolsSha256 || Array.isArray(item.toolCalls) && item.toolCalls.length === 0))
    if (completeEvidence) record({ id: 'evidence-and-review', state: 'pass', evidence: ['05-baseline-sealed.json', '05-baseline-status.json'] })
    else record({ id: 'evidence-and-review', state: 'inconclusive', reason: '逐用例原始轨迹、工具回查、冻结独立复核或实际资源计量尚不完整' })
    record({ id: 'coverage-and-freeze', state: 'inconclusive', reason: '尚无阶段 04 同一候选的业务能力、验收标准及逐能力用例覆盖回执' })
    record({ id: 'baseline-handoff', state: 'inconclusive', reason: '全量结果已封存，缺逐能力覆盖缺口和已知问题的试用交接' })
  })
  await assess('06', async record => {
    const plan = target.feedback
    if (!plan) throw blocked('缺少 06 的专用试用实例及固定来源')
    assert.match(plan.agent, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    assert.match(plan.commit, /^[a-f0-9]{40}$/)
    const evaluationPath = `agents/${plan.agent}/evaluation.md`
    let id = plan.id
    let commit = plan.commit
    let browserEvidence: { feedbackId: string; caseId: string; documentSha256: string; sessionId: string; messageId: string;
      nativeVersion: string; instance: string; turnCount: number; traceSha256: string } | undefined
    if (plan.instance) {
      const evidence = await submitFeedbackFixture(plan)
      id = evidence.feedbackId
      browserEvidence = evidence
    }
    if (!id) throw blocked('缺少本次反馈实例，或供单独复测的历史反馈 ID')
    assert.match(id, /^feedback-[0-9a-f-]{36}$/)
    const candidate = await rpc('agents/feedback/candidate-preview', { feedback_id: id })
    assert.equal(candidate.feedback_state, 'accepted', '反馈须经人工确认纳入正式用例')
    assert.equal(candidate.candidate.source, 'native-feedback')
    assert.equal(candidate.candidate.agent_id, plan.agent)
    assert.ok(candidate.candidate.turn_evidence?.length, '原生轮次证据可回读')
    const context = await rpc('agents/cases/create-context', {
      experiment_id: `business:${plan.agent}`, source_feedback_id: id,
    })
    const caseId = context.linked_case?.id
    assert.ok(caseId, '正式用例须能从反馈回读')
    if (browserEvidence) {
      assert.equal(candidate.candidate.instance_id, browserEvidence.instance)
      assert.equal(candidate.candidate.selected_turn_ids?.length, browserEvidence.turnCount)
      const stored = await rpc('agents/feedback/list', { agent_id: plan.agent, instance_id: browserEvidence.instance, feedback_id: id })
      const found = stored.items?.filter((item: any) => item.id === id) ?? []
      assert.equal(found.length, 1, '本次原生提交只对应一条平台反馈')
      assert.equal(found[0].session_id, browserEvidence.sessionId)
      assert.equal(found[0].message_id, browserEvidence.messageId)
      assert.equal(found[0].native_version, browserEvidence.nativeVersion)
      assert.equal(caseId, browserEvidence.caseId)
      assert.equal(context.sha256, browserEvidence.documentSha256)
      const archived = await rpc('agents/feedback/selected-trace', { feedback_id: id })
      assert.equal(archived.trace_sha256, browserEvidence.traceSha256, '本次页面与接口回查同一封存轨迹')
      assert.deepEqual(archived.trace?.turns.map((turn: any) => turn.id), candidate.candidate.selected_turn_ids)
      commit = freezeFeedbackCase(plan.commit, evaluationPath, context.sha256)
    }
    const fixedDocument = execFileSync('git', ['-C', business, 'show', `${commit}:${evaluationPath}`], { encoding: 'utf8' })
    assert.equal(context.sha256, sha256(fixedDocument), '固定提交须包含已确认写入的用例文档')
    if (browserEvidence) {
      save('06-confirmed', { id, caseId, trialVersion: plan.commit, evaluationVersion: commit, documentSha256: context.sha256, browserEvidence })
      record({ id: 'confirm-and-persist', state: 'pass', evidence: ['06-browser/result.json', '06-confirmed.json'] })
    } else record({ id: 'confirm-and-persist', state: 'inconclusive', reason: '已回读历史用例，但未执行本轮业务确认和写入' })

    const replay = await run('06-feedback-baseline', { agent: plan.agent, cases: [caseId] }, commit)
    if (replay.verdict === 'inconclusive') throw inconclusive('反馈用例的固定版本复测尚未得到可判定的结果')
    requireReview(replay)
    const result = { id, caseId, commit, documentSha256: context.sha256, browserEvidence, replay }
    save('06-replay', result)
    if (browserEvidence && git(business, 'rev-parse', `${commit}^`) === plan.commit
      && git(business, 'diff', '--name-only', plan.commit, commit) === evaluationPath) {
      record({ id: 'baseline-replay', state: 'pass', evidence: ['06-confirmed.json', '06-feedback-baseline-sealed.json', '06-replay.json'] })
    } else record({ id: 'baseline-replay', state: 'inconclusive', reason: '还未证明本轮新增用例以原试用 Harness 版本完成补充基线' })
    record({ id: 'native-feedback', state: 'inconclusive', ...(browserEvidence ? { evidence: ['06-browser/result.json', '06-confirmed.json'] } : {}),
      reason: '仍需同一 05 已评测智能体的原生点赞、点踩及改变所选轮次的完整试用回执' })
    record({ id: 'coverage-and-split', state: 'inconclusive', reason: '还需难例与安全权限等主动补齐、以及互斥开发集和独立留出集的冻结回执' })
    record({ id: 'feedback-handoff', state: 'inconclusive', reason: '还需将已确认用例、业务标准和待解决问题关联到下一阶段输入' })
  })

  async function submitFeedbackFixture(plan: FeedbackPlan) {
    assert.match(plan.agent, /^zz-test-[0-9a-f]{16}$/, '写入反馈用例仅使用符合保留合同的隔离测试智能体')
    assert.match(plan.instance ?? '', /^zz-test-[a-z0-9-]+$/, '写入反馈用例仅使用专用测试实例')
    if (plan.mock_port !== undefined) assert.ok(Number.isInteger(plan.mock_port) && plan.mock_port >= 1024 && plan.mock_port < 65536,
      'Mock 端口须为本机 bridge 上的有效测试服务端口')
    const primary = realpathSync(new URL('../../manager-workspace/business-agents', import.meta.url))
    assert.ok(business !== primary && lstatSync(join(business, '.git')).isDirectory(), '反馈验收需要独立业务 Git 克隆')
    const assetDir = `agents/${plan.agent}`, original = `agents/${mockAgent}`
    const paths = git(business, 'ls-tree', '-r', '--name-only', mockCommit, original).split('\n')
    const fixturePaths = paths.map(path => path.replaceAll(mockAgent, plan.agent)).sort()
    assert.deepEqual(git(business, 'ls-tree', '-r', '--name-only', plan.commit, assetDir).split('\n').sort(), fixturePaths,
      '隔离反馈用例使用已验证的只读 Mock 资产集')
    for (const path of paths) {
      const fixturePath = path.replaceAll(mockAgent, plan.agent)
      const originalContent = gitOutput(business, 'show', `${mockCommit}:${path}`).replaceAll(mockAgent, plan.agent)
      const expected = path.endsWith('/harness.yaml') ? originalContent.replace('  asset_status: active\n', '  asset_status: active\n  retention: ephemeral\n')
        : plan.mock_port !== undefined && path.endsWith('/mock-asset-inventory.mjs')
          ? originalContent.replace('http://host.docker.internal:18087/', `http://host.docker.internal:${plan.mock_port}/`) : originalContent
      const committed = gitOutput(business, 'show', `${plan.commit}:${fixturePath}`)
      assert.equal(committed, expected, '隔离 Mock 只调整测试智能体身份和已确认的本地服务端口')
      const local = join(business, fixturePath)
      assert.equal(realpathSync(local), local, '隔离 Mock 采用工作区内实际文件')
      assert.equal(readFileSync(local, 'utf8'), committed, '当前待写入资源仍属于同一固定 Mock 版本')
    }
    const { instance } = await rpc('instances/detail', { name: plan.instance })
    const source = `business:${plan.agent}@${plan.commit}`
    assert.equal(instance?.source_id, source, '实例使用已验证的固定 Mock 来源')
    assert.equal(instance?.identity_mode, 'development')
    assert.equal(instance?.state, 'running')
    assert.equal(instance?.access_mode, 'anonymous')
    const { url } = await rpc('instances/url', { name: plan.instance })
    const entry = new URL(url)
    assert.equal(entry.protocol, 'http:')
    assert.equal(entry.hostname, base.hostname)
    assert.equal(entry.pathname, `/agents/${plan.agent}/instances/${plan.instance}/`)
    assert.ok(!entry.username && !entry.password && !entry.search && !entry.hash)
    const readyUntil = Date.now() + 50_000
    let gatewayStatus: number | undefined
    do {
      const response = await fetch(entry, { redirect: 'manual', signal: AbortSignal.timeout(8000) }).catch(() => undefined)
      gatewayStatus = response?.status
      await response?.body?.cancel()
      if (gatewayStatus === 200) break
      await delay(1000)
    } while (Date.now() < readyUntil)
    assert.equal(gatewayStatus, 200, '等待统一网关返回已启动实例的匿名入口')
    const caseId = 'U-MOCKASSET-004'
    const evidenceDir = join(directory, '06-browser')
    const journey = { runId, caseId, instance: plan.instance, entry: entry.href }
    save('06-browser-input', journey)
    if (plan.browser === 'host') {
      if (requestedJourney !== '06' || values['run-id']) throw blocked('宿主浏览器仅用于 06 单独复验，同批验收使用锁定浏览器工具镜像')
      const executable = ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path))
      if (!executable || !process.env.HARNESS_DSH_ENTRY) throw blocked('缺少本机 Chrome 或已锁定 DSH Playwright')
      const dshRoot = join(dirname(realpathSync(process.env.HARNESS_DSH_ENTRY)), '../../..')
      const module = createRequire(join(dshRoot, 'apps/web/package.json')).resolve('playwright')
      mkdirSync(evidenceDir, { mode: 0o700 })
      save('06-browser-runtime', { executable, version: execFileSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim(),
        module, mode: 'standalone-06' })
      execFileSync(process.execPath, [new URL('./evaluation-feedback-driver.mjs', import.meta.url).pathname], {
        input: JSON.stringify({ agent: plan.agent, base: base.href, journey,
          account: JSON.parse(readFileSync(join(data, '.hep/state/credentials/admin.json'), 'utf8')),
          hostBrowser: { module, executable, evidence: evidenceDir } }),
        stdio: ['pipe', 'inherit', 'inherit'], timeout: 360_000,
      })
    } else {
      execFileSync(process.execPath, [new URL('./gui.mts', import.meta.url).pathname, plan.agent, '--evaluation-feedback',
        '--feedback-journey', join(directory, '06-browser-input.json')], {
        env: { ...process.env, HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: data },
        stdio: ['ignore', 'inherit', 'inherit'], timeout: 360_000,
      })
    }
    const receipt = JSON.parse(readFileSync(join(evidenceDir, 'result.json'), 'utf8'))
    assert.equal(receipt.state, 'pass')
    assert.equal(receipt.agent, plan.agent)
    assert.equal(receipt.journey?.runId, runId)
    assert.equal(receipt.journey?.instance, plan.instance)
    assert.equal(receipt.journey?.caseId, caseId)
    return receipt.journey
  }

  function freezeFeedbackCase(parent: string, path: string, expectedSha256: string) {
    const file = join(business, path)
    assert.equal(realpathSync(file), file)
    assert.equal(sha256(readFileSync(file, 'utf8')), expectedSha256, '实际文件与确认后的回读摘要一致')
    const env = { ...process.env, GIT_INDEX_FILE: join(directory, '06-feedback.index') }
    const freeze = (...args: string[]) => execFileSync('git', ['-C', business, '-c', 'user.name=HEP Acceptance',
      '-c', 'user.email=hep-acceptance@localhost', ...args], { env, encoding: 'utf8', timeout: 15_000 }).trim()
    freeze('read-tree', parent)
    freeze('add', '--sparse', '-f', '--', path)
    const tree = freeze('write-tree')
    const commit = freeze('commit-tree', tree, '-p', parent, '-m', '冻结本次反馈验收用例')
    const fixed = execFileSync('git', ['-C', business, 'show', `${commit}:${path}`], { encoding: 'utf8' })
    assert.equal(sha256(fixed), expectedSha256)
    freeze('update-ref', `refs/heads/zz-test-feedback-${runId}`, commit, '0'.repeat(40))
    return commit
  }

  function fixedEvaluationDigest(agent: string, commit: string, caseIds: string[]) {
    // 预览总摘要还包含 Harness 和模型策略。用正式解析器核对所选结构化 Case。
    const script = [
      'import sys, tempfile',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'from evaluation_contract import evaluation_digest',
      'with tempfile.NamedTemporaryFile() as file:',
      '    file.write(sys.stdin.buffer.read())',
      '    file.flush()',
      '    print(evaluation_digest(Path(file.name), sys.argv[2:]))',
    ].join('\n')
    const document = gitOutput(business, 'show', `${commit}:agents/${agent}/evaluation.md`)
    const result = execFileSync(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10',
      ['-c', script, join(program, 'runtime/research'), ...caseIds], { input: document, encoding: 'utf8', timeout: 15_000 }).trim()
    assert.match(result, /^[a-f0-9]{64}$/)
    return result
  }

  async function preparePair(label: string, plan: SourcePlan & { cases?: string[] },
    options: { parentAndCandidate?: boolean; requireHarnessChange?: boolean; useHarnessRoute?: boolean } = {}) {
    const [first, second] = plan.commits
    assert.equal(plan.commits.length, 2)
    if (!options.parentAndCandidate || options.requireHarnessChange) assert.notEqual(first, second)
    assert.match(first, /^[a-f0-9]{40}$/)
    assert.match(second, /^[a-f0-9]{40}$/)
    const common = git(business, 'merge-base', first, second)
    if (options.parentAndCandidate) assert.equal(common, first, '回归候选须从固定基线派生')
    else {
      assert.equal(git(business, 'rev-parse', `${first}^`), common, '左版从同一父提交派生')
      assert.equal(git(business, 'rev-parse', `${second}^`), common, '右版从同一父提交派生')
    }
    const [leftPlan, rightPlan] = await Promise.all([
      prepareRun(`${label}-left`, plan, first, options),
      prepareRun(`${label}-right`, plan, second, options),
    ])
    assert.notEqual(leftPlan.id, rightPlan.id, '配对两侧须预留不同 Run')
    assert.deepEqual(leftPlan.caseIds, rightPlan.caseIds, '配对两侧预览的实际 Case 及执行顺序须相同')
    for (const { request, preview } of [leftPlan, rightPlan]) {
      assert.equal(preview.source_id, request.source)
      assert.equal(preview.evaluation_source, request.evaluation_source)
      assert.equal(preview.executor, request.executor)
      assert.equal(preview.requested_mode, request.mode)
      assert.equal(preview.review_mode, request.review)
      assert.equal(preview.source_diagnosis ?? 'always', 'always')
      assert.deepEqual(preview.case_schedule, { concurrency: 1, parallel_cases: [] })
      assert.ok(Array.isArray(preview.missing_env_names) && preview.missing_env_names.length === 0, '配对预览须提供完整的环境核验')
      assert.ok(typeof preview.image === 'string' && preview.image, '配对预览须提供镜像标识')
      assert.match(preview.image_build_fingerprint, /^sha256:[a-f0-9]{64}$/, '配对预览须提供镜像指纹')
    }
    assert.equal(leftPlan.preview.image, rightPlan.preview.image, '配对两侧须使用同一镜像')
    assert.equal(leftPlan.preview.image_build_fingerprint, rightPlan.preview.image_build_fingerprint, '配对镜像指纹不一致')
    const selectedCases = leftPlan.caseIds
    const evaluationSha256 = fixedEvaluationDigest(plan.agent, first, selectedCases)
    assert.equal(fixedEvaluationDigest(plan.agent, second, selectedCases), evaluationSha256, '配对固定版本的结构化用例合同不同')
    for (const { preview } of [leftPlan, rightPlan]) {
      if (preview.evaluation_sha256 !== undefined) {
        assert.equal(preview.evaluation_sha256, evaluationSha256, '预览的用例摘要与固定版本不同')
      }
    }
    save(`${label}-preflight`, { evaluationSha256, caseIds: selectedCases,
      imageFingerprint: leftPlan.preview.image_build_fingerprint, schedule: leftPlan.preview.case_schedule,
      runs: [leftPlan, rightPlan].map(({ id, preview }) => ({ id, inputsSha256: preview.inputs_sha256 })) })
    return { first, second, common, leftPlan, rightPlan, evaluationSha256 }
  }

  async function paired(label: string, plan: SourcePlan & { cases?: string[] },
    options: { parentAndCandidate?: boolean; requireHarnessChange?: boolean; useHarnessRoute?: boolean } = {}) {
    const { first, second, common, leftPlan, rightPlan, evaluationSha256 } = await preparePair(label, plan, options)
    const attempts = []
    for (const [side, prepared] of [['left', leftPlan], ['right', rightPlan]] as const) {
      try { attempts.push({ side, result: await dispatchRun(prepared, evaluationSha256) }) }
      catch (error) { attempts.push({ side, error: error as Error & { state?: State } }) }
    }
    const failures = attempts.filter(attempt => attempt.error)
    if (failures.length) {
      const message = failures.map(attempt => `${attempt.side} ${attempt.error?.message}`).join('；')
      if (failures.every(attempt => attempt.error?.state === 'blocked')) throw blocked(message)
      throw new Error(message)
    }
    const [left, right] = attempts.map(attempt => attempt.result!)
    requireReview(left)
    requireReview(right)
    assert.notEqual(left.id, right.id, '配对两侧须分别启动并封存独立 Run')
    assert.equal(left.caseSha256, right.caseSha256)
    assert.deepEqual(sorted(left.caseIds), sorted(right.caseIds))
    if (first === second) assert.equal(left.sourceSha256, right.sourceSha256)
    else if (!options.parentAndCandidate || options.requireHarnessChange) assert.notEqual(left.sourceSha256, right.sourceSha256)
    assert.equal(left.image, right.image)
    const comparison = await rpc('agents/runs/compare', { left: left.id, right: right.id })
    assert.equal(comparison.comparable, true)
    save(`${label}-compare`, comparison)
    return { common, sameVersion: first === second, left, right, comparison }
  }
  await assess('07', async record => {
    const plan = target.improvement
    if (!plan?.editPath || plan.commits?.length !== 2 || !/^zz-test-[a-z0-9-]+$/.test(plan.agent) || !validCaseIds(plan.cases)) {
      throw blocked('受控优化须提供 zz-test 临时 Harness、改动文件和开发评测用例')
    }
    const primary = realpathSync(new URL('../../manager-workspace/business-agents', import.meta.url))
    if (business === primary || !lstatSync(join(business, '.git')).isDirectory()) throw blocked('受控优化使用独立业务 Git 克隆')
    const budget = improvementBudget(plan)
    const regression = target.regression
    if (!(regression?.agent === plan.agent && validCaseIds(regression.holdout_case_ids))) {
      throw blocked('07 受控优化需要同一智能体的有效独立留出集')
    }
    if (regression.holdout_case_ids.some(caseId => plan.cases.includes(caseId))) {
      throw blocked('07 开发用例与 08 独立留出集重合')
    }
    const path = plan.editPath
    assert.match(path, /^dsh\/[a-zA-Z0-9_./-]+$/)
    assert.ok(path.split('/').every(part => part && part !== '..' && part !== '.'))
    const [first, second] = plan.commits
    for (const commit of [first, second]) assert.match(commit, /^[a-f0-9]{40}$/)
    assert.notEqual(first, second, '受控优化的候选须区别于父版本')
    assert.equal(git(business, 'merge-base', first, second), first, '候选须基于固定父版本')
    const fileAt = (commit: string) => execFileSync('git', ['-C', business, 'show', `${commit}:agents/${plan.agent}/${path}`], { encoding: 'utf8' })
    const original = fileAt(first), candidate = fileAt(second)
    assert.notEqual(original, candidate)
    const source = { experiment_id: `business:${plan.agent}` }
    const read = () => rpc('agents/edit/read', { ...source, path })
    const edit = async (expected: string, content: string) => {
      assert.equal((await read()).sha256, expected, '当前资产摘要仍属于本次变更')
      const change = { ...source, edits: [{ path, content, expected_sha256: expected }] }
      await rpc('agents/edit/preview', change)
      await rpc('agents/edit/apply', change)
      assert.equal((await read()).sha256, sha256(content), '写入后重新读取实际字节')
    }
    let applied = false
    try {
      await edit(sha256(original), candidate)
      applied = true
    } finally {
      const current = (await read()).sha256
      if (current === sha256(candidate)) await edit(current, original)
      else assert.equal(current, sha256(original), '工作区出现不同摘要，保留当前文件')
    }
    save('07-edit', { path, applied, original: sha256(original), candidate: sha256(candidate), restored: (await read()).sha256 })
    const result = await paired('07-development', plan, { parentAndCandidate: true, requireHarnessChange: true })
    const withinBudget = (item: typeof result.left) => item.callsComplete && item.usageComplete
      && typeof item.calls === 'number' && item.calls <= budget.max_model_calls
      && typeof item.tokens?.total_tokens === 'number' && item.tokens.total_tokens <= budget.max_tokens
    const checks = {
      improvement: result.comparison.causal_comparable && result.left.verdict === 'failed' && result.right.verdict === 'passed',
      resourceBudget: [result.left, result.right].every(withinBudget),
    }
    save('07-comparison', { parent: result.common, budget, development: result, checks })
    const developmentEvidence = ['07-comparison.json', '07-development-compare.json']
    if (checks.improvement && checks.resourceBudget) {
      record({ id: 'development-regression', state: 'pass', evidence: developmentEvidence })
    } else record({ id: 'development-regression', state: 'inconclusive', evidence: developmentEvidence,
      reason: '开发集与留出集隔离、可比改进或资源预算计量尚未得到完整验证' })
    record({ id: 'reproduction-and-scope', state: 'inconclusive', evidence: developmentEvidence,
      reason: '配对已有父版结果，缺阶段 05 基线、06 业务反馈及批准范围的复现链' })
    record({ id: 'candidate-generation', state: 'inconclusive', evidence: ['07-edit.json'],
      reason: '回放了预制候选的受控编辑，尚未验证按获准方案实际生成候选' })
    record({ id: 'recover-and-freeze', state: 'inconclusive', evidence: ['07-edit.json', '07-comparison.json'],
      reason: '已恢复原摘要，尚缺失败场景恢复和通过的同一候选冻结交接' })
  })
  await assess('09', async record => {
    if (!values['preview-variant-pair']) return
    const plan = target.variants
    if (!plan || plan.commits?.length !== 2 || !validCaseIds(plan.cases)) {
      throw blocked('缺少供预览对照的固定变体及评测用例')
    }
    await preparePair('09-variants', plan, { useHarnessRoute: true })
    record({ id: 'full-paired-equivalence', state: 'inconclusive', evidence: ['09-variants-preflight.json'],
      reason: '固定变体预览已核对两侧用例和执行条件，尚无实际等效评测' })
    throw inconclusive('固定变体仅预览，正式生成与配对须接续 08')
  })
}

try { await main() }
catch (error) {
  for (const id of checkedJourneys) report.journeys[id] ??= completeJourney(id, new Map(), problem(error))
} finally {
  report.state = stateOf(Object.values(report.journeys))
  report.finishedAt = new Date().toISOString()
  save('result', report)
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = report.state === 'pass' ? 0 : report.state === 'fail' ? 1 : report.state === 'blocked' ? 2 : 3
}
