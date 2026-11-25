import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

type ImprovementEvidence = {
  i0_input_sha256: string
  i1_input_sha256: string
  feedback_scope_sha256: string
  feedback_permission_sha256: string
  budget: { max_model_calls: number; max_tokens: number }
  holdout_case_ids: string[]
}
type VariantEvidence = {
  counterfactual_sha256: string
  resource_metrics_sha256: string
  release_receipts_sha256: string
}
type Plan = { agent: string; cases: string[]; commits: string[]; editPath?: string; improvement_evidence?: ImprovementEvidence; variant_evidence?: VariantEvidence }
type Target = {
  base: string, data: string, workspace: string, program: string,
  evaluation?: Plan, improvement?: Plan, variants?: Plan,
}
type State = 'pass' | 'fail' | 'blocked' | 'inconclusive'
const { values } = parseArgs({ options: { target: { type: 'string' }, output: { type: 'string' }, help: { type: 'boolean' } } })
if (values.help) {
  console.log('node tools/test/research-journeys.mts --target <隔离平台目标JSON> --output <报告目录>')
  process.exit(0)
}
if (!values.target || !values.output) throw new Error('需要指定隔离平台目标和新报告目录')
const target: Target = JSON.parse(readFileSync(values.target, 'utf8'))
const directory = resolve(values.output)
mkdirSync(directory, { mode: 0o700 })
const data = realpathSync(target.data), program = realpathSync(target.program)
const base = new URL(target.base)
const bridge = networkInterfaces().docker0?.find(item => item.family === 'IPv4' && !item.internal)?.address
assert.ok(base.port && base.origin === `http://${base.hostname}:${base.port}` && ['127.0.0.1', bridge].includes(base.hostname), '评测旅程使用本机隔离平台')
const report = { state: 'blocked' as State, workspace: target.workspace, data, program, base: base.href,
  startedAt: new Date().toISOString(), finishedAt: '', journeys: {} as Record<string, { state: State; details?: unknown; reason?: string }> }
const save = (name: string, value: unknown) => writeFileSync(join(directory, `${name}.json`), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
const blocked = (message: string) => Object.assign(new Error(message), { state: 'blocked' })
const inconclusive = (message: string) => Object.assign(new Error(message), { state: 'inconclusive' })
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const digest = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw blocked(`${label} 必须是 64 位 SHA-256 摘要`)
  return value
}
function improvementEvidence(plan: Plan): ImprovementEvidence {
  const value = plan.improvement_evidence
  if (!value) throw blocked('缺少 T20 I0/I1 同起点、反馈权限、预算和独立封存集证据')
  const budget = value.budget
  if (!budget || !Number.isSafeInteger(budget.max_model_calls) || budget.max_model_calls < 1
    || !Number.isSafeInteger(budget.max_tokens) || budget.max_tokens < 1) throw blocked('T20 预算证据必须包含正整数 max_model_calls 和 max_tokens')
  if (!Array.isArray(value.holdout_case_ids) || !value.holdout_case_ids.length
    || value.holdout_case_ids.some(caseId => typeof caseId !== 'string' || !/^U-[A-Z0-9-]+$/.test(caseId))) {
    throw blocked('T20 必须提供独立封存集 holdout_case_ids')
  }
  const evidence = {
    i0_input_sha256: digest(value.i0_input_sha256, 'T20 I0 输入'),
    i1_input_sha256: digest(value.i1_input_sha256, 'T20 I1 输入'),
    feedback_scope_sha256: digest(value.feedback_scope_sha256, 'T20 反馈范围'),
    feedback_permission_sha256: digest(value.feedback_permission_sha256, 'T20 反馈权限'),
    budget: { max_model_calls: budget.max_model_calls, max_tokens: budget.max_tokens },
    holdout_case_ids: [...new Set(value.holdout_case_ids)],
  }
  if (evidence.i0_input_sha256 !== evidence.i1_input_sha256) throw blocked('T20 I0/I1 必须从同一输入摘要开始')
  if (evidence.holdout_case_ids.some(caseId => plan.cases.includes(caseId))) throw blocked('T20 独立封存集不能复用配对 Run 的 Case')
  return evidence
}
function variantEvidence(plan: Plan): VariantEvidence {
  const value = plan.variant_evidence
  if (!value) throw blocked('缺少 T21 逐请求反事实、资源度量和独立发布回执证据')
  return {
    counterfactual_sha256: digest(value.counterfactual_sha256, 'T21 反事实选路'),
    resource_metrics_sha256: digest(value.resource_metrics_sha256, 'T21 资源度量'),
    release_receipts_sha256: digest(value.release_receipts_sha256, 'T21 发布回执'),
  }
}
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
const business = realpathSync(join(dirname(data), 'business-agents'))
const programCommit = git(program, 'rev-parse', 'HEAD')
const publicStatus = (status: any) => ({
  id: status.run_id, state: status.status, cleanup: status.cleanup_complete,
  processFinished: status.process_finished, failure: status.failure_reason,
  calls: status.actual_model_calls, callsByRole: status.model_calls_by_role, callsComplete: status.model_calls_complete, tokens: status.token_usage,
  usageComplete: status.token_usage_complete, summary: status.summary,
})

async function authenticate() {
  const account = JSON.parse(readFileSync(join(data, '.local/credentials/admin.json'), 'utf8'))
  const response = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual',
    headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: account.username, password: account.password }), signal: AbortSignal.timeout(20_000) })
  assert.equal(response.status, 303, '隔离平台登录失败')
  return response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
}

async function main() {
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
  const model = models.business_default
  if (!model || !['ready', 'runtime_check'].includes(models.provider_readiness?.[model.provider]?.state)
    || !models.business_allowed.some((entry: any) => entry.provider === model.provider && entry.model === model.model)) {
    throw blocked('当前隔离平台没有可用的业务模型路由')
  }

  async function run(label: string, plan: Plan, commit: string, useHarnessRoute = false) {
    assert.match(plan.agent, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    assert.match(commit, /^[a-f0-9]{40}$/)
    assert.equal(git(business, 'rev-parse', `${commit}^{commit}`), commit)
    assert.ok(plan.cases.length && plan.cases.every(id => /^U-[A-Z0-9-]+$/.test(id)))
    const sourceRef = `git:${commit}`
    const request = { source: `business:${plan.agent}@${commit}`, source_ref: sourceRef, cases: plan.cases,
      executor: 'api', mode: 'fast', review: 'ai', ...(useHarnessRoute ? {} : { model_selection: model }) }
    const preview = await rpc('agents/eval/preview', request)
    const id = preview.run_id
    assert.match(id, /^run-[a-f0-9-]{36}$/)
    assert.equal(preview.run_created, false)
    assert.equal(preview.result.source_ref, sourceRef)
    assert.match(preview.result.inputs_sha256, /^[a-f0-9]{64}$/, '预览需绑定解析后的输入')
    assert.deepEqual([...preview.result.case_ids].sort(), [...plan.cases].sort())
    save(`${label}-preview`, { run: id, source: request.source, inputsSha256: preview.result.inputs_sha256, cases: plan.cases, model: request.model_selection })
    if (preview.result.missing_env_names?.length) throw blocked('评测缺少环境输入：' + preview.result.missing_env_names.join('、'))
    try {
      const started = await rpc('agents/eval/start', { ...request, run_id: id })
      assert.equal(started.run_id, id)
      assert.equal(started.run_created, true)
      const duplicate = await rpc('agents/eval/start', { ...request, run_id: id })
      assert.equal(duplicate.run_id, id, '重复启动保持同一 Run')
      let status: any
      const deadline = Date.now() + 780_000
      do {
        status = await rpc('agents/eval/status', { run_id: id })
        if (['completed', 'failed', 'cancelled'].includes(status.status) && status.process_finished === true) break
        await delay(2000)
      } while (Date.now() < deadline)
      save(`${label}-status`, publicStatus(status))
      assert.ok(['completed', 'failed', 'cancelled'].includes(status.status) && status.process_finished === true, '实际执行必须结束')
      const completed = status.status === 'completed'
      assert.equal(status.cleanup_complete, true, '只清理本次评测实例，保留 Run')
      const view = await rpc('agents/runs/show', { run_id: id })
      assert.equal(view.source.source_ref, sourceRef)
      assert.equal(view.source.program_origin.commit, programCommit)
      assert.equal(view.manifest.status, status.status)
      if (completed) assert.match(view.image?.local_image_id, /^sha256:[a-f0-9]{64}$/)
      const files = await rpc('agents/runs/files', { run_id: id })
      assert.equal(files.sealed, true)
      const evidence = []
      for (const caseId of plan.cases) {
        const item = view.cases.find((row: any) => row.case_id === caseId)
        assert.ok(item, `${caseId} 缺少冻结 Case`)
        if (completed) {
          assert.ok(item.trials.some((row: any) => row.execution_status === 'completed'), `${caseId} 缺少实际执行结果`)
          assert.equal(item.load_observation?.preset_matches, true)
        }
        const readEvidence = async (filename: string) => {
          if (!item.raw_evidence?.[filename]?.present) return undefined
          const file = await rpc('agents/runs/evidence', { run_id: id, case_id: caseId, filename })
          assert.ok(file.content && !file.truncated, `${filename} 需要完整回读`)
          return sha256(file.content)
        }
        const responseSha256 = await readEvidence('response.json'), judgeSha256 = await readEvidence('judge.json')
        if (completed) assert.ok(responseSha256 && judgeSha256, '原始回答和评审证据可读')
        evidence.push({ case: caseId, trials: item.trials.map((trial: any) => ({ state: trial.execution_status, verdict: trial.verdict })),
          routes: item.actual_routes, review: item.review?.reviewed_verdict, responseSha256, judgeSha256 })
      }
      const trace = await rpc('agents/runs/trace', { run_id: id, limit: 50 })
      assert.equal(trace.run_id, id)
      if (completed) {
        assert.match(trace.source_sha256, /^[a-f0-9]{64}$/)
        assert.ok(trace.events.length, '原生轨迹可读')
      }
      const result = { ...publicStatus(status), caseSha256: view.source.evaluation_sha256,
        sourceSha256: view.source.candidate_sha256, image: view.image?.local_image_id, verdict: view.summary.effective_verdict,
        review: view.summary.review_status, traceEvents: trace.events.length, traceSha256: trace.source_sha256, evidence }
      save(`${label}-sealed`, result)
      return result
    } catch (error) {
      // 状态不明时只查询和取消预留的同一 Run。
      const status = await rpc('agents/eval/status', { run_id: id }).catch(() => undefined)
      if (['preparing', 'running'].includes(status?.status)) await rpc('agents/eval/cancel', { run_id: id }).catch(() => undefined)
      throw error
    }
  }

  async function assess(key: string, task: () => Promise<unknown>) {
    try { report.journeys[key] = { state: 'pass', details: await task() } }
    catch (error) {
      const failure = error as Error & { state?: State }
      report.journeys[key] = { state: failure.state ?? 'fail', reason: failure.message }
    }
    save('result', report)
  }
  const requireReview = (result: Awaited<ReturnType<typeof run>>) => {
    if (result.state !== 'completed' || result.review !== 'completed') {
      throw new Error(`Run ${result.id} ${result.state}${result.failure ? ` · ${result.failure}` : ''}`)
    }
  }
  const evaluation = target.evaluation ?? { agent: 'daily-inspection-assistant', cases: ['U-SUMMARY-001'], commits: [git(business, 'rev-parse', 'HEAD')] }
  await assess('E', async () => {
    const result = await run('E', evaluation, evaluation.commits[0])
    requireReview(result)
    assert.equal(result.verdict, 'passed', '冻结业务 Case 须通过独立结果复核')
    return result
  })
  async function paired(label: 'F' | 'G', plan: Plan | undefined) {
    if (!plan) throw blocked('缺少隔离业务仓中基于同一父版的两个固定来源与独立 Case')
    const [first, second] = plan.commits
    assert.equal(plan.commits.length, 2)
    assert.notEqual(first, second)
    assert.match(first, /^[a-f0-9]{40}$/)
    assert.match(second, /^[a-f0-9]{40}$/)
    const common = git(business, 'rev-parse', `${first}^`)
    assert.equal(git(business, 'rev-parse', `${second}^`), common, '两个版本从同一父提交派生')
    const attempts = []
    for (const [side, commit] of [['left', first], ['right', second]]) {
      try { attempts.push({ side, result: await run(`${label}-${side}`, plan, commit, label === 'G') }) }
      catch (error) { attempts.push({ side, error: error as Error & { state?: State } }) }
    }
    const failures = attempts.filter(attempt => attempt.error)
    if (failures.length) {
      const message = failures.map(attempt => `${attempt.side} ${attempt.error?.message}`).join('；')
      if (failures.every(attempt => attempt.error?.state === 'blocked')) throw blocked(message)
      throw new Error(message)
    }
    const [left, right] = attempts.map(attempt => attempt.result!)
    assert.equal(left.caseSha256, right.caseSha256)
    assert.notEqual(left.sourceSha256, right.sourceSha256)
    assert.equal(left.image, right.image)
    const comparison = await rpc('agents/runs/compare', { left: left.id, right: right.id })
    assert.equal(comparison.comparable, true)
    save(`${label}-compare`, comparison)
    requireReview(left)
    requireReview(right)
    return { common, left, right, comparison }
  }
  await assess('F', async () => {
    const plan = target.improvement
    if (!plan?.editPath || !/^zz-test-[a-z0-9-]+$/.test(plan.agent)) throw blocked('受控编辑和恢复使用 zz-test 临时 Harness 及其改动文件')
    const evidence = improvementEvidence(plan)
    const path = plan.editPath
    assert.match(path, /^dsh\/[a-zA-Z0-9_./-]+$/)
    assert.ok(path.split('/').every(part => part && part !== '..' && part !== '.'))
    const [first, second] = plan.commits
    for (const commit of [first, second]) assert.match(commit, /^[a-f0-9]{40}$/)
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
    save('F-edit', { path, applied, original: sha256(original), candidate: sha256(candidate), restored: (await read()).sha256 })
    const result = await paired('F', plan)
    if (!result.comparison.causal_comparable || result.left.verdict !== 'failed' || result.right.verdict !== 'passed') {
      throw inconclusive('配对结果尚不足以将冻结用例的改进归因到候选 Harness')
    }
    for (const [side, run] of [['I0', result.left], ['I1', result.right] as const]) {
      if (!run.callsComplete || !run.usageComplete) throw inconclusive(`T20 ${side} Run 缺少完整模型请求或资源计量`)
      if ((run.calls ?? 0) > evidence.budget.max_model_calls || (run.tokens ?? 0) > evidence.budget.max_tokens) {
        throw inconclusive(`T20 ${side} Run 超出冻结预算`)
      }
    }
    return { baselineRun: result.left.id, candidateRun: result.right.id, common: result.common, evidence }
  })
  await assess('G', async () => {
    const plan = target.variants
    if (!plan) throw blocked('缺少隔离业务仓中基于同一父版的两个固定变体')
    const evidence = variantEvidence(plan)
    const exports: { source: string; digest?: string; resourceReady?: boolean; issues?: unknown[]; error?: string }[] = []
    for (const commit of plan.commits) {
      assert.match(commit, /^[a-f0-9]{40}$/)
      const source = `business:${plan.agent}@${commit}`
      try {
        const preview = await rpc('agents/deployment/preview', { agent_id: plan.agent, experiment_id: source,
          arch: process.arch === 'arm64' ? 'arm64' : 'amd64', mode: 'offline' })
        assert.equal(preview.experimentId, source)
        assert.match(preview.candidateSha256, /^[a-f0-9]{64}$/)
        exports.push({ source, digest: preview.candidateSha256, resourceReady: preview.resourceReady, issues: preview.issues })
      } catch (error) { exports.push({ source, error: (error as Error).message }) }
    }
    save('G-export-previews', exports)
    const result = await paired('G', plan)
    if (result.left.verdict !== 'passed' || result.right.verdict !== 'passed' || !result.left.callsComplete || !result.right.callsComplete) {
      throw inconclusive('变体尚未同时达到质量底线并完成模型请求计量')
    }
    const used = (run: typeof result.left, provider: string) => run.evidence.every(item => Array.isArray(item.routes) && item.routes.length
      && item.routes.every((route: any) => route?.provider === provider))
    if (!used(result.left, 'harness-code-only') || !used(result.right, 'harness-workflow')
      || result.left.callsByRole?.target !== 0 || !(result.right.callsByRole?.target > 0)) {
      throw inconclusive('实际轨迹尚未同时证明纯代码零被测请求与混合图内模型请求')
    }
    if (!exports.some(preview => preview.resourceReady && !preview.issues?.length)) throw blocked('本次固定变体缺少可导出的离线预览')
    return { common: result.common, variants: [result.left, result.right], exports, evidence }
  })
}

try { await main() }
catch (error) {
  const failure = error as Error & { state?: State }
  for (const id of ['E', 'F', 'G']) report.journeys[id] ??= { state: failure.state ?? 'fail', reason: failure.message }
} finally {
  const states = Object.values(report.journeys).map(item => item.state)
  report.state = (['fail', 'blocked', 'inconclusive'].find(state => states.includes(state as State)) ?? 'pass') as State
  report.finishedAt = new Date().toISOString()
  save('result', report)
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = report.state === 'pass' ? 0 : report.state === 'fail' ? 1 : report.state === 'blocked' ? 2 : 3
}
