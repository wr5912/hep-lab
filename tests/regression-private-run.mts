import { journeyModel } from './configuration-settings.mts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { measureRunModelUsage } from '../harness-engineering-platform/packages/host/hep-evaluation/src/model-usage.ts'
import { publicOutput } from '../tools/package.mts'
import { baselineReviewEvidenceNames, type reviewBaseline } from './baseline-journey-review.mts'
import { publishedAssetTool } from './baseline-journey-run.mts'
import { regressionExecutionDigest } from './regression-journey-handoff.mts'

const adapter = 'packages/runtime/hep-business-runtime/adapter'
const hex = /^[a-f0-9]{64}$/
const imageDigest = /^sha256:[a-f0-9]{64}$/
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
type ReviewInput = Parameters<typeof reviewBaseline>[0]
type Program = { root: string; commit: string; implementation: Record<string, string> }
type PrivateRunInput = {
  data: string; workspaceId: string; originWorkspaceId: string; node: string; environment: NodeJS.ProcessEnv; modelPolicyPath: string
  program: Program; source: string; sourceRef: string; candidateSha256: string; asset: { manifestSha256: string; evaluationSha256: string }
  caseIds: readonly string[]; model: ReviewInput['frozen']['model']; reviewer: NonNullable<ReviewInput['frozen']['reviewer']>
  reviewPolicySha256?: string
  imageId: string; imageFingerprint: string; sourceDiagnosis: 'always' | 'on-failure'; requiredMcpTools?: readonly string[]
}
type ExecuteOptions = { onProgress?: (message: string) => void; signal?: AbortSignal; timeoutMs?: number }

function runPrivateCli(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  { label, timeoutMs, signal, onProgress }: ExecuteOptions & { label: string; timeoutMs: number }) {
  signal?.throwIfAborted()
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderrSha256: string; stderrBytes: number; stopped?: string }>((done, fail) => {
    const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const output: Buffer[] = []
    const stderr = createHash('sha256')
    let outputBytes = 0, stderrBytes = 0, stopped: string | undefined, hardStop: NodeJS.Timeout | undefined
    const start = Date.now()
    const interrupt = (reason: string) => {
      if (stopped) return
      stopped = reason
      child.kill('SIGTERM')
      hardStop = setTimeout(() => child.kill('SIGKILL'), 120_000)
    }
    const abort = () => interrupt('cancelled')
    const deadline = setTimeout(() => interrupt('deadline'), timeoutMs)
    const heartbeat = onProgress && setInterval(() => onProgress(`${label}已等待 ${Math.round((Date.now() - start) / 1000)} 秒`), 20_000)
    signal?.addEventListener('abort', abort, { once: true })
    const clear = () => {
      clearTimeout(deadline)
      clearTimeout(hardStop)
      clearInterval(heartbeat || undefined)
      signal?.removeEventListener('abort', abort)
    }
    child.stdout.on('data', (bytes: Buffer) => {
      outputBytes += bytes.length
      if (outputBytes <= 32 * 1024 * 1024) output.push(bytes)
      else interrupt('output-limit')
    })
    child.stderr.on('data', (bytes: Buffer) => { stderrBytes += bytes.length; stderr.update(bytes) })
    child.once('error', () => { clear(); fail(new Error(`${label}无法启动本地评测程序`)) })
    child.once('close', (code, exitSignal) => {
      clear()
      done({ code, signal: exitSignal, stdout: Buffer.concat(output).toString('utf8'), stderrSha256: stderr.digest('hex'), stderrBytes, stopped })
    })
    if (signal?.aborted) abort()
  })
}

function readJson(value: string, label: string): any {
  try { return JSON.parse(value) } catch { throw new Error(`${label}未返回可核对的 JSON`) }
}

function verifyProgram(program: Program) {
  const { root, commit, implementation } = program
  assert.ok(isAbsolute(root) && realpathSync(root) === root && lstatSync(root).isDirectory() && /^[a-f0-9]{40}$/.test(commit),
    '留出评测程序须为固定提交的本机目录')
  const git = (flag: string) => execFileSync('git', ['-C', root, 'rev-parse', flag], {
    encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  assert.ok(git('--show-toplevel') === root && git('HEAD') === commit, '留出评测程序提交与 07 冻结身份不同')
  assert.ok(['dsh-eval.mts', 'dsh-eval-api.mjs', 'run-record.mts'].every(name => hex.test(implementation[name] ?? '')),
    '留出评测缺少 07 冻结执行文件摘要')
  for (const [name, sha] of Object.entries(implementation)) {
    assert.ok(/^(?:[\w.-]+\/)*[\w.-]+$/.test(name) && name.split('/').every(part => part !== '.' && part !== '..') && hex.test(sha),
      '留出评测的执行文件摘要声明无效')
    const file = join(root, /^(packages|platform|runtime)\//.test(name) ? name : `${adapter}/${name}`)
    assert.ok(lstatSync(file).isFile() && realpathSync(file) === file && hash(readFileSync(file)) === sha,
      '留出评测执行文件与 07 冻结摘要不同')
  }
}

function readRunFiles(runDirectory: string, base: string) {
  const files = new Map<string, number>()
  const visit = (location: string) => {
    assert.ok(realpathSync(location) === location && lstatSync(location).isDirectory(), '私有 Run 目录不允许跳转到其他路径')
    for (const name of readdirSync(location).sort()) {
      const file = join(location, name)
      const stat = lstatSync(file)
      if (stat.isDirectory()) visit(file)
      else {
        assert.ok(stat.isFile() && stat.nlink === 1, '私有 Run 只允许保存独立的普通证据文件')
        files.set(relative(runDirectory, file), stat.size)
      }
    }
  }
  visit(runDirectory)
  const cache = new Map<string, { text: string; path: string; sha256: string; bytes: number; complete: true }>()
  const read = (name: string) => {
    const stored = cache.get(name)
    if (stored) return stored
    const size = files.get(name)
    assert.ok(size !== undefined && size <= 64 * 1024 * 1024, '私有 Run 缺少所需证据文件或文件超过读取上限')
    const path = join(runDirectory, name)
    assert.ok(lstatSync(path).isFile() && realpathSync(path) === path, '私有 Run 回读路径发生变化')
    const bytes = readFileSync(path)
    const text = bytes.toString('utf8')
    assert.ok(bytes.length === size && Buffer.from(text).equals(bytes), '私有 Run 证据字节发生变化或不是 UTF-8')
    const value = { text, path: `${base}/${name}`, sha256: hash(bytes), bytes: size, complete: true as const }
    cache.set(name, value)
    return value
  }
  const json = (name: string) => readJson(read(name).text, '私有 Run 证据')
  return { files, read, json }
}

function matchedCases(actual: string[], expected: readonly string[]) {
  return Array.isArray(actual) && actual.length === expected.length && new Set(actual).size === expected.length
    && actual.every(id => expected.includes(id))
}

/** 只保留冻结预览，原文与执行环境由私有工作区和子进程持有。 */
export async function preparePrivateRegressionRun(input: PrivateRunInput, options: Pick<ExecuteOptions, 'signal' | 'onProgress'> = {}) {
  const { data, workspaceId, originWorkspaceId, node, modelPolicyPath, source, sourceRef, candidateSha256, imageId, imageFingerprint,
    sourceDiagnosis, reviewPolicySha256 } = input
  const { program, caseIds, asset, model, reviewer, requiredMcpTools } = structuredClone({ program: input.program, caseIds: input.caseIds,
    asset: input.asset, model: input.model, reviewer: input.reviewer, requiredMcpTools: input.requiredMcpTools })
  const directory = lstatSync(data)
  assert.ok(isAbsolute(data) && realpathSync(data) === data && directory.isDirectory()
    && directory.uid === process.getuid?.() && !(directory.mode & 0o077), '留出评测必须使用当前评测者的私有数据目录')
  assert.ok(/^workspace-[A-Za-z0-9-]+$/.test(workspaceId) && /^workspace-[A-Za-z0-9-]+$/.test(originWorkspaceId)
    && workspaceId !== originWorkspaceId, '留出工作区须独立于开发工作区')
  assert.match(source, /^business:security-operations-expert@[a-f0-9]{40}$/)
  assert.equal(sourceRef, `git:${source.split('@')[1]}`)
  for (const sha of [asset.manifestSha256, asset.evaluationSha256, candidateSha256]) assert.match(sha, hex)
  if (reviewPolicySha256 !== undefined) assert.match(reviewPolicySha256, hex)
  assert.ok(imageDigest.test(imageId) && imageDigest.test(imageFingerprint), '留出评测须固定镜像内容身份和构建指纹')
  assert.ok(caseIds.length > 0 && new Set(caseIds).size === caseIds.length && caseIds.every(id => /^U-[A-Z0-9-]+$/.test(id)),
    '留出评测须逐一指定冻结用例编号')
  assert.ok(sourceDiagnosis === 'always' || sourceDiagnosis === 'on-failure')
  assert.ok(model.provider === journeyModel.provider && model.model === journeyModel.model
    && typeof reviewer.provider === 'string' && typeof reviewer.model === 'string', '留出评测缺少已固定的实际模型身份')
  if (requiredMcpTools) assert.deepEqual(requiredMcpTools, [publishedAssetTool])
  assert.ok(input.environment.HEP_ENV_ACTIVE === '1' && isAbsolute(node), '留出评测须使用工作区环境入口和明确 Node.js 程序')
  const policyHash = () => {
    const file = lstatSync(modelPolicyPath)
    assert.ok(isAbsolute(modelPolicyPath) && realpathSync(modelPolicyPath) === modelPolicyPath && file.isFile() && file.nlink === 1,
      '留出评测须使用独立的模型策略普通文件')
    return hash(readFileSync(modelPolicyPath))
  }
  const modelPolicySha256 = policyHash()
  verifyProgram(program)
  const environment = { ...input.environment, HEP_ROOT: program.root, HARNESS_PROGRAM_ROOT: program.root,
    HEP_PROGRAM_ROOT: program.root, HEP_DATA_ROOT: data, HEP_ASSET_ROOT: data, HARNESS_ASSET_ROOT: data,
    HEP_EVALUATION_PG_ENABLED: 'false', HARNESS_EVAL_RUN_ID: undefined, HARNESS_EVAL_REQUEST_SHA256: undefined,
    HARNESS_EVAL_DEADLINE_AT: undefined }
  const runId = `run-${randomUUID()}`
  const base = `evolution/runs/${runId}`
  const runDirectory = join(data, base)
  const args = [join(program.root, adapter, 'dsh-eval.mts'), '--repo', data, '--source', source, '--source-ref', sourceRef, '--run-id', runId,
    '--independent-evaluation', asset.manifestSha256, '--executor', 'api', '--mode', 'full', '--review', 'ai',
    '--model', model.model, '--model-policy', modelPolicyPath, '--source-diagnosis', sourceDiagnosis,
    ...caseIds.flatMap(id => ['--case', id]), ...(requiredMcpTools ?? []).flatMap(name => ['--required-mcp-tool', name])]
  const checkUnstarted = () => assert.ok(!existsSync(runDirectory), '留出 Run 已存在，须回查原 Run')
  checkUnstarted()
  const dry = await runPrivateCli(node, [...args, '--dry-run'], data, environment,
    { label: '私有评测预览', timeoutMs: 240_000, ...options })
  assert.ok(dry.code === 0 && !dry.signal && !dry.stopped,
    `私有评测预览失败（退出码 ${dry.code ?? '无'}，诊断摘要 ${dry.stderrSha256}）`)
  checkUnstarted()
  verifyProgram(program)
  assert.equal(policyHash(), modelPolicySha256, '私有评测模型策略在预览时发生变化')
  const planned = readJson(dry.stdout, '私有评测预览')
  const binding = planned.independent_evaluation
  assert.ok(binding?.manifest_sha256 === asset.manifestSha256 && binding.evaluation_sha256 === asset.evaluationSha256
    && binding.origin_workspace_id === originWorkspaceId && hex.test(binding.authorization_sha256 ?? ''), '预览未绑定独立评测资产')
  const agentId = source.slice('business:'.length).split('@')[0]
  assert.ok(planned.source_id === source && planned.source_ref === sourceRef && planned.experiment_id === agentId
    && planned.preflight_scope === 'source-cases-and-model-policy'
    && planned.executor === 'api' && planned.requested_mode === 'full' && planned.selection_mode === 'explicit' && planned.review_mode === 'ai'
    && planned.source_diagnosis === sourceDiagnosis && planned.image_build_fingerprint === imageFingerprint
    && matchedCases(planned.case_ids, caseIds) && hex.test(planned.inputs_sha256), '私有评测预览改变了冻结输入')
  assert.deepEqual(planned.case_schedule, { concurrency: 1, parallel_cases: [] })
  assert.deepEqual(planned.required_mcp_tools, requiredMcpTools)
  assert.ok(Array.isArray(planned.missing_env_names) && planned.missing_env_names.length === 0, '私有评测缺少模型运行环境')
  const executionSha256 = regressionExecutionDigest(sourceDiagnosis, program)
  const inputsSha256 = planned.inputs_sha256 as string
  const preview = { runId, runCreated: false as const, workspaceId, originWorkspaceId, source, sourceRef, caseIds: [...caseIds],
    asset, inputsSha256, imageId, imageFingerprint, sourceDiagnosis, executionProgram: program, executionSha256, model, reviewer, modelPolicySha256,
    ...(reviewPolicySha256 ? { reviewPolicySha256 } : {}),
    ...(requiredMcpTools ? { requiredMcpTools } : {}) }
  const requestSha256 = hash(JSON.stringify(preview))
  let dispatched = false

  const execute = async (execution: ExecuteOptions = {}) => {
    execution.signal?.throwIfAborted()
    checkUnstarted()
    assert.ok(!dispatched, '同一私有评测预览只能启动一次，须回查原 Run')
    verifyProgram(program)
    assert.equal(policyHash(), modelPolicySha256, '私有评测模型策略与冻结预览不同')
    const timeoutMs = execution.timeoutMs ?? (sourceDiagnosis === 'always' ? 1_500_000 : 780_000)
    assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_400_000, '私有评测等待上限无效')
    const deadlineAt = new Date(Date.now() + timeoutMs).toISOString()
    dispatched = true
    execution.onProgress?.(`执行私有 Run ${runId}`)
    const actual = await runPrivateCli(node, [...args, '--expected-inputs-sha256', inputsSha256], data, {
      ...environment, HARNESS_EVAL_REQUEST_SHA256: requestSha256, HARNESS_EVAL_DEADLINE_AT: deadlineAt,
    }, { ...execution, label: `私有 Run ${runId} `, timeoutMs: timeoutMs + 120_000 })
    const processReceipt = { exitCode: actual.code, signal: actual.signal, stopped: actual.stopped ?? null,
      stdoutSha256: hash(actual.stdout), stderrSha256: actual.stderrSha256, stderrBytes: actual.stderrBytes }
    const stopped = (message: string) => Object.assign(new Error(`${message} ${runId}`), { state: 'inconclusive' as const, processReceipt })
    if (!actual.signal && !actual.stopped && actual.code === 2 && existsSync(runDirectory)) {
      let failed
      try { failed = readRunFiles(runDirectory, base).json('execution.json') } catch {
        throw stopped('私有评测返回的 Run 归档不完整，请回查原记录')
      }
      if (failed.run_id === runId && failed.workspace_id === workspaceId && failed.request_sha256 === requestSha256
        && failed.status === 'failed' && failed.cleanup_complete === true && typeof failed.failure_reason === 'string'
        && failed.failure_reason.startsWith('启动 DSH 评测实例')) {
        const reason = publicOutput(failed.failure_reason).split('\n', 1)[0].slice(0, 360)
        throw Object.assign(new Error(reason), { state: 'fail' as const, processReceipt })
      }
    }
    if (actual.signal || actual.stopped || ![0, 1].includes(actual.code ?? -1) || !existsSync(runDirectory)) {
      throw stopped('私有评测执行状态待核对，请回查原 Run')
    }
    const raw = readRunFiles(runDirectory, base)
    const record = raw.json('execution.json')
    if (record.status !== 'completed' || record.cleanup_complete !== true) {
      throw stopped('私有评测未返回已完成且已清理的 Run，请回查原记录')
    }
    assert.ok(record.run_id === runId && record.workspace_id === workspaceId && record.asset_root === data
      && record.request_sha256 === requestSha256 && record.deadline_at === deadlineAt
      && record.instance_owned === true && record.instance_stopped === true, '私有评测执行记录与本次冻结请求不同')
    const cli = readJson(actual.stdout, '私有评测执行')
    assert.ok(cli.run_id === runId && cli.experiment_id === agentId && cli.executor === 'api'
      && cli.cleanup_complete === true && cli.instance_owned === true && cli.instance_stopped === true
      && cli.summary === `${base}/summary.json` && cli.report === `${base}/report.md`, '私有评测退出回执未对应本次已清理 Run')
    verifyProgram(program)
    assert.equal(policyHash(), modelPolicySha256, '私有评测模型策略在执行时发生变化')
    const shown = await runPrivateCli(node, [join(program.root, adapter, 'run-record.mts'), '--repo', data, 'show', '--run', runId],
      data, environment, { label: '私有 Run 回读', timeoutMs: 120_000 })
    assert.ok(shown.code === 0 && !shown.signal && !shown.stopped, '私有评测无法回读本地封存 Run')
    const view = readJson(shown.stdout, '私有 Run 回读')
    const manifest = view.manifest
    const locked = raw.json('inputs.lock.json')
    const summary = raw.json('summary.json')
    assert.ok(view.run_id === runId && view.run_path === base && manifest.run_id === runId && manifest.status === 'completed'
      && manifest.source_id === source && locked.run_id === runId && locked.source_id === source && locked.source_ref === sourceRef
      && locked.candidate_sha256 === candidateSha256 && locked.model === model.model && locked.executor === 'api' && locked.review_mode === 'ai'
      && (locked.source_diagnosis_mode ?? 'always') === sourceDiagnosis && locked.asset_origin?.workspace_id === workspaceId
      && matchedCases(locked.evaluation_cases?.map((row: { case_id: string }) => row.case_id), caseIds)
      && matchedCases(view.cases?.map((row: { case_id: string }) => row.case_id), caseIds) && hex.test(locked.evaluation_sha256),
    '私有 Run 的封存来源、用例或运行身份与预览不同')
    assert.deepEqual(locked.independent_evaluation, binding)
    assert.deepEqual(locked.required_mcp_tools, requiredMcpTools)
    assert.ok(locked.program_origin?.root === program.root && locked.program_origin?.commit === program.commit
      && Object.entries(program.implementation).every(([name, sha]) => locked.evaluation_implementation?.[name] === sha),
    '私有 Run 的实际执行文件与 07 冻结摘要不同')
    const reviewContract = locked.review_contract
    const route = reviewContract?.model_route
    assert.ok(route?.provider === reviewer.provider && route?.model === reviewer.model && route?.reasoningEffort === reviewer.reasoningEffort
      && hex.test(reviewContract?.model_policy_sha256 ?? '') && (!reviewPolicySha256 || reviewPolicySha256 === reviewContract.model_policy_sha256)
      && reviewContract.model_policy_snapshot?.path === 'evidence/analysis/model-policy.json'
      && raw.read('evidence/analysis/model-policy.json').sha256 === reviewContract.model_policy_snapshot.sha256,
    '私有 Run 的封存评审策略与已核对的模型路由不同')
    const seal = { results: 'results.jsonl', summary: 'summary.json', report: 'report.md', analysis: 'analysis.json' }
    const sealFiles = Object.fromEntries(Object.entries(seal).map(([key, file]) => {
      const sha256 = raw.read(file).sha256
      assert.ok(sha256 === manifest[`${key}_sha256`], '私有 Run 封存文件摘要不符')
      return [file, sha256]
    }))
    assert.ok(isDeepStrictEqual(view.summary, summary), '私有 Run 读取回执与封存复核文件不同')
    assert.ok(summary.run_id === runId && summary.review_status === 'completed' && summary.source_verification?.status === 'matched'
      && cli.review_status === 'completed' && cli.verdict === summary.effective_verdict
      && (actual.code === 0 ? cli.verdict === 'passed' : ['failed', 'inconclusive'].includes(cli.verdict)),
    '私有 Run 的退出状态与封存复核不一致')
    assert.ok(view.image?.local_image_id === imageId && view.image.image_build_fingerprint === imageFingerprint,
      '私有 Run 实际镜像与冻结交接不符')

    const unfinished = view.cases.find((item: any) =>
      item.trials?.filter((trial: any) => trial.execution_status === 'completed').length !== 1)
    if (unfinished) {
      const checks = raw.json('evidence/' + unfinished.case_id + '/checks.json')
      const known = typeof checks.error_code === 'string' && /^[a-z0-9-]{1,80}$/.test(checks.error_code)
      const reason = known ? '（' + checks.error_code + '）' : ''
      throw stopped('私有评测用例 ' + unfinished.case_id + ' 未执行完成' + reason)
    }
    const cases: ReviewInput['run']['cases'] = view.cases.map((item: any) => {
      const files: ReviewInput['run']['cases'][number]['files'] = {}, sources: ReviewInput['run']['cases'][number]['sources'] = {}
      for (const [kind, filename] of Object.entries(baselineReviewEvidenceNames) as [keyof typeof baselineReviewEvidenceNames, string][]) {
        const name = `evidence/${item.case_id}/${filename}`
        const { path, text, ...ref } = raw.read(name)
        assert.ok(item.raw_evidence?.[filename]?.present === true && item.raw_evidence[filename].path === path,
          '私有评测证据须来自同一次封存 Run')
        files[kind] = text
        sources[kind] = { path, ...ref }
      }
      assert.ok(item.trials?.filter((trial: any) => trial.execution_status === 'completed').length === 1
        && item.load_observation?.preset_matches === true, '私有评测缺少实际完成的测试及角色装载')
      return { caseId: item.case_id, runtime: item, trials: item.trials, routes: item.actual_routes, review: item.review, files, sources }
    })
    const traces = [...raw.files.keys()].filter(name => name.startsWith('evidence/') && ['trace.jsonl', 'judge-trace.jsonl'].includes(basename(name)))
      .map(name => ({ path: `${base}/${name}`, rows: raw.read(name).text.split('\n').filter(Boolean).map(line => readJson(line, '原始轨迹')) }))
    const usage = measureRunModelUsage(runDirectory, locked, traces)
    const traceFiles = cases.map(item => {
      const source = item.sources.trace!
      const checks = readJson(item.files.checks!, '原生会话检查')
      return { path: source.path, role: 'target', source_sha256: source.sha256,
        collection_status: checks.trace_available === true ? 'available' : 'unknown',
        root_identity: { session_id: checks.session_id, session_log: checks.root_session_log } }
    })
    const firstTrace = traceFiles[0]!
    const trace = { run_id: runId, files: traceFiles, source_sha256: firstTrace.source_sha256,
      events: traces.find(item => item.path === firstTrace.path)?.rows ?? [] }
    const status = { ...usage, run_id: runId, status: 'completed', process_finished: true, cleanup_complete: true,
      instance_owned: true, instance_stopped: true }
    const tokenUsage = usage.token_usage
    const resources = { calls: usage.actual_model_calls,
      tokens: tokenUsage ? { input: tokenUsage.input_tokens, output: tokenUsage.output_tokens, total: tokenUsage.total_tokens } : null }
    const sealed = { runId, state: 'completed' as const, sealed: true as const, cleanupComplete: true,
      workspaceId, originWorkspaceId, source, sourceRef, caseIds: [...caseIds], candidateSha256, inputsSha256, requestSha256,
      inputsPath: `${base}/inputs.lock.json`, inputsFileSha256: raw.read('inputs.lock.json').sha256, manifestSha256: raw.read('run.yaml').sha256,
      sealFiles, fileIndex: { count: raw.files.size, sha256: hash(JSON.stringify([...raw.files].sort(([a], [b]) => a.localeCompare(b)))) },
      evaluationDocumentSha256: asset.evaluationSha256, evaluationCasesSha256: locked.evaluation_sha256 as string, independentEvaluation: asset,
      image: imageId, imageFingerprint, programCommit: program.commit, executionProgram: program, executionSha256, sourceDiagnosis,
      ...(requiredMcpTools ? { requiredMcpTools } : {}), review: summary.review_status, verdict: summary.effective_verdict,
      reviewPolicySha256: reviewContract.model_policy_sha256 as string,
      trace: { sourceSha256: firstTrace.source_sha256!, observedEvents: trace.events.length },
      cases: cases.map(item => ({ caseId: item.caseId, sources: item.sources })),
      modelCallsComplete: usage.model_calls_complete === true, tokenUsageComplete: usage.token_usage_complete === true, resources }
    const result = { sealed, process: processReceipt }
    const reviewInput: ReviewInput = { run: { runId, status, view, trace, cases }, frozen: { caseIds, model, reviewer }, onlyPublishedAsset: true }
    execution.onProgress?.(`已封存并回读私有 Run ${runId}`)
    return Object.defineProperty(result, 'reviewInput', { value: reviewInput }) as typeof result & { readonly reviewInput: ReviewInput }
  }
  return { preview: structuredClone(preview), execute }
}
