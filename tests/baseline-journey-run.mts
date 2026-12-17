import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { idleWatch, readStatus, transient } from './journey-status.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { verifyMcpAssetPublication } from './baseline-journey-coverage.mts'

type PlatformCall = (method: string, payload?: unknown, signal?: AbortSignal) => Promise<any>
type Save = (filename: string, value: unknown) => void
type Model = { provider: string; model: string; reasoningEffort?: string }
type Fixture = { schema_version: 1; mode: 'mock'; connections: Array<{
  server_id: string; original_url: string; url: string; enabled?: boolean
}> }
type BaselineSource = {
  source: string; sourceRef: string; evaluationSha256: string; imageId: string; cases: readonly string[]; model: Model
  candidateDigest?: string; programCommit?: string; programRoot?: string; imageFingerprint?: string
  mcpFixture?: Fixture; mockEndpoint?: string
  requiredMcpTools?: readonly string[]
  evaluationSource?: 'source' | 'current'
  sourceDiagnosis?: 'always' | 'on-failure'
}
type ExecutionOptions = {
  onProgress?: (message: string) => void
  signal?: AbortSignal
  downloadEvidence?: (runId: string, path: string) => Promise<string>
  verifyEnvironment?: () => Promise<unknown>
  submitInBrowser?: (frozen: Frozen) => Promise<void>
  publishedMock?: { data: string; mcpRevision: string; runtimeProjectionRevision: string }
  timeoutMs?: number
  submission?: 'once' | 'resume'
}

const runPattern = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const commitPattern = /^[0-9a-f]{40}$/
const digestPattern = /^[0-9a-f]{64}$/
const imagePattern = /^sha256:[0-9a-f]{64}$/
const states = new Set(['completed', 'failed', 'cancelled'])
const uncertainRpcCodes = new Set(['observation_unknown', 'cleanup_failed', 'run_read_failed', 'unavailable'])
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const adapter = 'packages/runtime/hep-business-runtime/adapter'
const evaluationPackage = 'packages/host/hep-evaluation'
const evaluationContractFiles = ['evaluation_asset.py', 'packages/host/hep-compute-variants/tools/evaluation_contract.mts',
  `${evaluationPackage}/src/contract.ts`, `${evaluationPackage}/lib/contract.js`] as const
export const publishedAssetTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const implementationFiles = [
  'dsh-eval', 'dsh-eval-api.mjs', 'dsh-eval-common.mjs', 'evaluation-wait.mts', 'mcp-fixture.mts',
  'run_record.py', 'scenario_analysis.py', 'harness-runtime.mts', 'workspace_paths.py', 'business.ts',
  'packages/host/hep-compute-variants/tools/evaluation_contract.py', 'packages/tooling/hep-deploy/platform-support/plugin/lib/dsh-eval-common.mjs', 'packages/tooling/hep-deploy/platform-support/plugin/lib/evaluation-wait.mjs',
] as const
const startupFiles = [
  'dsh-dev.mts', 'instance-execution.mts', 'instance-compose.mts', 'instance.compose.json', 'instance-workspace.mts',
  'verification.compose.yaml', 'managed-compose.mts', 'standalone-instance.mts', 'standalone-compose.mts', 'sdk-input.mts',
  'install-location.mts',
] as const

function evaluationContractArtifacts(root: string) {
  const path = join(root, evaluationPackage, 'package.json')
  if (!existsSync(path)) return []
  const entry = JSON.parse(readFileSync(path, 'utf8')).exports?.['./contract']
  if (entry === undefined) return []
  assert.equal(entry, './lib/contract.js', '评测用例合同须使用 H06 的固定公开制品')
  return evaluationContractFiles
}

export function executionProgram(root: string, commit: string) {
  assert.ok(isAbsolute(root) && realpathSync(root) === root && lstatSync(root).isDirectory(), '评测程序根须为已核对的本机真实目录')
  assert.match(commit, commitPattern, '指定执行程序根时必须冻结其 Git 提交')
  const git = (...args: string[]) => execFileSync('git', ['-C', root, 'rev-parse', ...args], { encoding: 'utf8', timeout: 8000 }).trim()
  assert.equal(git('--show-toplevel'), root, '评测程序根不属于其独立 Git 工作树')
  assert.equal(git('HEAD'), commit, '本机执行程序提交与已冻结候选不同')
  const lifecycle = existsSync(join(root, adapter, 'dsh-dev.mts')) ? startupFiles : []
  const startupBudget = existsSync(join(root, adapter, 'instance_startup.py')) ? ['instance_startup.py'] : []
  const entries = existsSync(join(root, adapter, 'dsh-eval.mts')) ? targetImplementationFiles(root)
    : [...implementationFiles, ...evaluationContractArtifacts(root), ...lifecycle, ...startupBudget].map(name =>
      [name, join(root, /^(packages|platform|runtime)\//.test(name) ? name : `${adapter}/${name}`)] as const)
  const implementation = Object.fromEntries(entries.map(([name, file]) => {
    const path = relative(root, file)
    assert.ok(path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
      && lstatSync(file).isFile() && realpathSync(file) === file, `评测执行文件不属于已冻结程序：${name}`)
    return [name, hash(readFileSync(file))]
  }))
  return { root, commit, implementation }
}

function targetImplementationFiles(root: string): Array<[string, string]> {
  const entry = join(root, adapter, 'evaluation-implementation.mts')
  assert.ok(lstatSync(entry).isFile() && realpathSync(entry) === entry, '评测实现清单不属于已冻结程序')
  const output = execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { pathToFileURL } from 'node:url'; const [path, root] = process.argv.slice(1); const target = await import(pathToFileURL(path).href); process.stdout.write(JSON.stringify(target.evaluationImplementationFiles(root)))",
    entry, root], { cwd: root, encoding: 'utf8', timeout: 8000 })
  const files: Array<[string, string]> = JSON.parse(output)
  assert.ok(Array.isArray(files) && files.length && files.every(item => Array.isArray(item) && item.length === 2
    && typeof item[0] === 'string' && !!item[0] && typeof item[1] === 'string' && isAbsolute(item[1]))
    && new Set(files.map(([name]) => name)).size === files.length, '目标程序返回了无效的评测实现清单')
  const listed = new Map(files)
  const startup = existsSync(join(root, adapter, 'managed-instance-up.mts'))
    ? ['managed-instance-up.mts', 'managed-instance-reload.mts'] : []
  for (const name of ['dsh-eval.mts', ...startup]) {
    assert.equal(listed.get(name), join(root, adapter, name), `目标程序清单未登记实际入口：${name}`)
  }
  return files
}

export function checkProgramOrigin(expected: ReturnType<typeof executionProgram>, source: any) {
  assert.equal(source?.program_origin?.root, expected.root, 'Run 实际执行程序根与冻结候选不同')
  assert.equal(source.program_origin.commit, expected.commit, 'Run 实际执行程序提交与冻结候选不同')
  for (const [name, sha256] of Object.entries(expected.implementation)) {
    assert.equal(source.evaluation_implementation?.[name], sha256, `Run 实际评测执行文件摘要与冻结候选不同：${name}`)
  }
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  const fields = value as Record<string, unknown>
  return Object.fromEntries(Object.keys(fields).sort().map(key => [key, canonical(fields[key])]))
}
const requestDigest = (request: unknown) => hash(JSON.stringify(canonical(request)))
const inconclusive = (message: string) => Object.assign(new Error(message), { state: 'inconclusive' as const })
const blocked = (message: string) => Object.assign(new Error(message), { state: 'blocked' as const })

function assertCaseSet(actual: unknown, expected: readonly string[], message: string) {
  assert.ok(Array.isArray(actual) && actual.every(value => typeof value === 'string'), message)
  assert.deepEqual(actual.toSorted(), expected.toSorted(), message)
}

function checkFixture(input: BaselineSource) {
  if (!input.mcpFixture) return
  assert.equal(input.mcpFixture.schema_version, 1)
  assert.equal(input.mcpFixture.mode, 'mock')
  assert.ok(input.mcpFixture.connections.length && input.mockEndpoint, 'Mock 评测映射须固定本机目标')
  const endpoint = new URL(input.mockEndpoint)
  assert.ok(endpoint.protocol === 'http:' && endpoint.hostname === dockerBridgeAddress()
    && Number(endpoint.port) >= 1024 && endpoint.pathname === '/openapi.json' && !endpoint.search && !endpoint.hash
    && !endpoint.username && !endpoint.password, 'Mock 评测仅使用本机 Docker 网桥上的只读资产目录')
  const ids = input.mcpFixture.connections.map(row => row.server_id)
  assert.equal(new Set(ids).size, ids.length, 'Mock 映射的来源身份必须去重')
  const disabled = new URL('/disabled', endpoint).href
  assert.ok(ids.includes('ai-soc-master') && input.mcpFixture.connections.every(row => {
    const enabled = row.server_id === 'ai-soc-master'
    return row.enabled === enabled && row.url === (enabled ? endpoint.href : disabled)
  }), '评测映射只允许开启固定资产目录，其他来源须指向同一隔离服务的禁用入口')
}

/** 只为已核对的固定来源和适用用例保留预览，不创建 Run。 */
export async function freezeBaselineRun(platform: PlatformCall, input: BaselineSource, save: Save) {
  assert.match(input.source, /^business:security-operations-expert@[0-9a-f]{40}$/)
  assert.equal(input.sourceRef, 'git:' + input.source.split('@')[1], '评测提交须与来源一致')
  assert.match(input.evaluationSha256, digestPattern)
  assert.match(input.imageId, imagePattern)
  assert.ok(input.cases.length > 0 && new Set(input.cases).size === input.cases.length
    && input.cases.every(id => /^U-[A-Z0-9-]+$/.test(id)), '05 必须明确提供完整且去重的适用用例')
  assert.equal(input.model.provider, 'deepseek-official', '05 仅使用 04 验证的模型提供方')
  assert.ok(input.model.model && (!input.programCommit || commitPattern.test(input.programCommit)))
  checkFixture(input)
  const requiredMcpTools = input.requiredMcpTools
  if (requiredMcpTools !== undefined) {
    assert.deepEqual(requiredMcpTools, [publishedAssetTool], '首轮工具就绪只接受已确认的固定资产查询工具')
  }
  const program = input.programRoot === undefined ? undefined : executionProgram(input.programRoot, input.programCommit ?? '')
  const request = { source: input.source, source_ref: input.sourceRef, evaluation_source: input.evaluationSource ?? 'source',
    cases: [...input.cases], executor: 'api', mode: 'full', review: 'ai', concurrency: 1, model_selection: { ...input.model },
    ...(program ? { program_root: program.root } : {}),
    ...(requiredMcpTools ? { required_mcp_tools: [...requiredMcpTools] } : {}),
    ...(input.sourceDiagnosis ? { source_diagnosis: input.sourceDiagnosis } : {}),
    ...(input.mcpFixture ? { mcp_fixture: structuredClone(input.mcpFixture) } : {}) }
  const response = await platform('agents/eval/preview', request)
  const result = response.result
  assert.match(response.run_id, runPattern)
  assert.equal(response.run_created, false, '预览不得创建 Run')
  if (program) {
    const runner = program.implementation['dsh-eval.mts'] ? 'dsh-eval.mts' : 'dsh-eval'
    assert.equal(response.command?.[1], join(program.root, adapter, runner), '评测预览未使用已冻结程序入口')
    assert.deepEqual(executionProgram(program.root, program.commit), program, '预览期间本机执行程序已变化')
  }
  assert.equal(result.source_id, request.source)
  assert.equal(result.source_ref, request.source_ref)
  assert.equal(result.evaluation_source, request.evaluation_source)
  assert.equal(result.executor, request.executor)
  assert.equal(result.requested_mode, request.mode)
  assert.equal(result.review_mode, request.review)
  if (input.sourceDiagnosis) assert.equal(result.source_diagnosis, input.sourceDiagnosis, '评测预览未绑定本次源码诊断策略')
  if (request.required_mcp_tools) assert.deepEqual(result.required_mcp_tools, request.required_mcp_tools, '评测预览未绑定本次首轮必需工具')
  assert.equal(result.selection_mode, 'explicit')
  assertCaseSet(result.case_ids, request.cases, '预览用例与已核对的完整适用集不一致')
  assert.deepEqual(result.case_schedule, { concurrency: request.concurrency, parallel_cases: [] })
  assert.match(result.inputs_sha256, digestPattern, '预览须提供可与启动绑定的输入摘要')
  assert.match(result.image_build_fingerprint, imagePattern)
  if (input.imageFingerprint) assert.equal(result.image_build_fingerprint, input.imageFingerprint, '预览镜像与 04 交接不同')
  if (request.mcp_fixture) {
    assert.equal(result.mcp_fixture?.mode, 'mock')
    assert.match(result.mcp_fixture?.sha256 ?? '', digestPattern)
    assert.deepEqual(result.mcp_fixture.connections.map(({ field: _field, ...row }: any) => row), request.mcp_fixture.connections)
  }
  assert.ok(Array.isArray(result.missing_env_names) && result.missing_env_names.every((name: unknown) =>
    typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)), '预览运行目录缺少有效的环境核验')
  const preview = { runId: response.run_id as string, runCreated: false as const, source: input.source, sourceRef: input.sourceRef,
    inputsSha256: result.inputs_sha256 as string, caseIds: result.case_ids as string[], model: request.model_selection,
    selectionMode: result.selection_mode, evaluationDocumentSha256: input.evaluationSha256,
    imageFingerprint: result.image_build_fingerprint as string, imageId: input.imageId,
    ...(program ? { executionProgram: program } : {}),
    ...(request.required_mcp_tools ? { requiredMcpTools: request.required_mcp_tools } : {}),
    ...(input.sourceDiagnosis ? { sourceDiagnosis: input.sourceDiagnosis } : {}),
    fixtureSha256: result.mcp_fixture?.sha256 as string | undefined, missingEnvironment: result.missing_env_names as string[] }
  save('baseline-preview.json', preview)
  if (preview.missingEnvironment.length) throw blocked('评测预览缺少运行环境输入：' + preview.missingEnvironment.join('、'))
  return { request, preview, previewResult: result, caseIds: preview.caseIds, model: request.model_selection,
    requestSha256: requestDigest(request), candidateDigest: input.candidateDigest, programCommit: input.programCommit }
}

type Frozen = Awaited<ReturnType<typeof freezeBaselineRun>>

function checkedReceipt(receipt: any, frozen: Frozen) {
  assert.equal(receipt.run_id, frozen.preview.runId, '提交回执必须属于本次预留的 Run')
  assert.equal(receipt.run_created, true, '提交后应能持续回查同一 Run')
  assert.equal(receipt.frozen_inputs_available, true, '提交回执缺冻结 Run 输入')
  assert.equal(receipt.source, frozen.request.source)
  assert.equal(receipt.source_ref, frozen.request.source_ref)
  assert.equal(receipt.evaluation_source, frozen.request.evaluation_source)
  assertCaseSet(receipt.cases, frozen.caseIds, '提交回执用例与冻结输入不同')
  assert.match(receipt.candidate_sha256, digestPattern)
  assert.match(receipt.evaluation_sha256, digestPattern)
  assert.equal(receipt.request_sha256, frozen.requestSha256, '提交回执须绑定平台实际持久化的相同请求摘要')
  if (frozen.preview.executionProgram) checkProgramOrigin(frozen.preview.executionProgram, receipt)
  if (frozen.candidateDigest) assert.equal(receipt.candidate_sha256, frozen.candidateDigest.replace(/^sha256:/, ''),
    'Run 冻结的候选内容与 04 固定版本不同')
  if (frozen.preview.fixtureSha256) assert.equal(receipt.mcp_fixture?.sha256, frozen.preview.fixtureSha256, 'Run 冻结的 Mock 映射与预览不同')
  return { runId: receipt.run_id as string, source: receipt.source as string, sourceRef: receipt.source_ref as string,
    caseIds: receipt.cases as string[], candidateSha256: receipt.candidate_sha256 as string,
    evaluationCasesSha256: receipt.evaluation_sha256 as string, requestSha256: receipt.request_sha256 as string,
    fixtureSha256: receipt.mcp_fixture?.sha256 as string | undefined }
}

async function readRunStatus(platform: PlatformCall, runId: string, deadline: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()))
  const result = await platform('agents/eval/status', { run_id: runId }, signal ? AbortSignal.any([signal, timeout]) : timeout)
    .catch(() => undefined)
  signal?.throwIfAborted()
  return result
}

async function recoverFromStatus(platform: PlatformCall, frozen: Frozen, submissionError: unknown, signal?: AbortSignal) {
  const deadline = Date.now() + 25_000
  do {
    signal?.throwIfAborted()
    const observed = await readStatus(() => platform('agents/eval/status', { run_id: frozen.preview.runId }), signal)
    if (observed?.run_created) return checkedReceipt(observed, frozen)
    const remaining = deadline - Date.now()
    if (remaining > 0) await delay(Math.min(1500, remaining), undefined, { signal })
  } while (Date.now() < deadline)
  const message = submissionError instanceof Error ? submissionError.message.split('\n', 1)[0] : String(submissionError)
  throw Object.assign(inconclusive(`Run ${frozen.preview.runId} 的提交状态待核对，应查询原 Run（${message}）`), { cause: submissionError })
}

async function submit(platform: PlatformCall, frozen: Frozen, signal?: AbortSignal) {
  signal?.throwIfAborted()
  let response: any
  try {
    response = await platform('agents/eval/start', { ...frozen.request, run_id: frozen.preview.runId })
  } catch (error) {
    const code = (error as { rpcCode?: string } | null)?.rpcCode
    if ((error as any)?.httpStatus && !transient(error) || code && !uncertainRpcCodes.has(code)) throw error
    return { receipt: await recoverFromStatus(platform, frozen, error, signal), via: 'status' as const }
  }
  return { receipt: checkedReceipt(response, frozen), via: 'submission' as const }
}

function logReference(value: unknown) {
  if (typeof value !== 'string') return { available: false }
  return { available: true, bytes: Buffer.byteLength(value), previewSha256: hash(value) }
}

async function waitForSeal(platform: PlatformCall, runId: string, options: ExecutionOptions) {
  const watch = idleWatch(options.timeoutMs)
  for (;;) {
    const status = await readStatus(() => platform('agents/eval/status', { run_id: runId }), options.signal)
    assert.equal(status?.run_id, runId, '轮询回执不能切换 Run')
    if (states.has(status.status) && status.process_finished === true) return status
    const observation = [status.status, status.process_finished, status.completed_cases, status.actual_model_calls,
      status.observed_model_calls, status.stdout?.length, status.stderr?.length, status.token_usage?.total_tokens]
    const progress = watch(observation)
    if (progress === 'stalled') throw inconclusive(`Run ${runId} 无进展，续跑时查询原 Run`)
    if (progress === 'changed') options.onProgress?.(`Run ${runId} ${JSON.stringify(observation)}`)
    await delay(2000, undefined, { signal: options.signal })
  }
}

type EvidenceKind = 'trace' | 'tools' | 'answer' | 'judge' | 'judgeTrace' | 'checks'
type FileReference = { path: string; sha256?: string; bytes?: number; complete: boolean }
const evidenceNames = { trace: 'trace.jsonl', tools: 'tools.jsonl', answer: 'response.json',
  judge: 'judge.json', judgeTrace: 'judge-trace.jsonl', checks: 'checks.json' } as const

function checkFilePath(runId: string, path: unknown) {
  const prefix = `evolution/runs/${runId}/`
  assert.ok(typeof path === 'string' && path.startsWith(prefix) && !/\\|[\u0000-\u001f]/.test(path)
    && path.slice(prefix.length).split('/').every(part => part && part !== '.' && part !== '..'), '证据路径须属于本次封存的 Run')
}

async function readBaselineInputLock(platform: PlatformCall, frozen: Frozen, source: any,
  download?: ExecutionOptions['downloadEvidence']) {
  const runId = frozen.preview.runId
  const path = `evolution/runs/${runId}/inputs.lock.json`
  assert.equal(source.inputs_lock_path, path, '须回读本次 Run 的正式输入锁')
  const body = download ? await download(runId, path) : await platform('agents/runs/read-file', { run_id: runId, path }).then(response => {
    assert.equal(response.path, path, '回读改变了封存输入锁路径')
    assert.equal(response.truncated, false, '封存输入锁预览不完整')
    return response.content
  })
  assert.ok(typeof body === 'string' && Buffer.byteLength(body) <= 16 * 1024 * 1024, '封存输入锁必须为预算内完整文本')
  const lock = JSON.parse(body)
  assert.equal(lock?.run_id, runId, '封存输入锁的 Run 身份不一致')
  assert.equal(lock.source_id, frozen.request.source, '封存输入锁的业务来源不一致')
  assert.equal(lock.source_ref, frozen.request.source_ref, '封存输入锁的业务版本不一致')
  assert.equal(lock.evaluation_source, frozen.request.evaluation_source, '封存输入锁的用例来源不一致')
  assert.equal(lock.candidate_sha256, source.candidate_sha256, '封存输入锁的候选摘要不一致')
  assert.equal(lock.evaluation_sha256, source.evaluation_sha256, '封存输入锁的用例摘要不一致')
  assertCaseSet(lock.evaluation_cases?.map((item: { case_id: string }) => item.case_id), frozen.caseIds, '封存输入锁的用例范围不一致')
  if (frozen.preview.executionProgram) checkProgramOrigin(frozen.preview.executionProgram, lock)
  if (frozen.preview.sourceDiagnosis) assert.equal(lock.source_diagnosis_mode ?? 'always', frozen.preview.sourceDiagnosis, '原始输入锁的源码诊断策略与预览不同')
  return { requiredTools: lock.required_mcp_tools, fileSha256: hash(body) }
}

async function caseEvidence(platform: PlatformCall, runId: string, runtime: any,
  indexedFiles: Set<string>, download?: ExecutionOptions['downloadEvidence']) {
  const files: Partial<Record<EvidenceKind, string>> = {}, sources: Partial<Record<EvidenceKind, FileReference>> = {}
  for (const kind of Object.keys(evidenceNames) as EvidenceKind[]) {
    const filename = evidenceNames[kind], raw = runtime.raw_evidence?.[filename]
    if (!raw?.present) continue
    checkFilePath(runId, raw.path)
    assert.ok(indexedFiles.has(raw.path), '原始证据须出现在封存文件索引')
    const response = await platform('agents/runs/evidence', { run_id: runId, case_id: runtime.case_id, filename })
    assert.equal(response.path, raw.path, '证据回读改变了封存文件位置')
    const body = response.truncated ? await download?.(runId, raw.path) : response.content
    sources[kind] = typeof body === 'string'
      ? { path: raw.path, sha256: hash(body), bytes: Buffer.byteLength(body), complete: true }
      : { path: raw.path, complete: false }
    if (typeof body === 'string') files[kind] = body
  }
  return { caseId: runtime.case_id as string, runtime, trials: runtime.trials, routes: runtime.actual_routes,
    review: runtime.review, files, sources }
}

/** 派发同一条冻结请求，复提后回读封存结果。任一传输异常只核对已保留的 Run。 */
export async function executeBaselineRun(platform: PlatformCall, frozen: Frozen, save: Save, options: ExecutionOptions = {}) {
  assert.equal(requestDigest(frozen.request), frozen.requestSha256, '冻结请求内容已漂移')
  assert.ok(options.verifyEnvironment, '启动 05 基线须核对当前运行环境')
  if (frozen.request.mcp_fixture) {
    assert.ok(frozen.preview.fixtureSha256 && !options.publishedMock, '独立评测须绑定已冻结的本地 Mock 映射')
  } else {
    const publication = options.publishedMock
    const bridge = dockerBridgeAddress()
    assert.ok(publication && bridge, '托管评测须绑定 04 私有平台发布的只读 Mock')
    const config = await platform('mcp/configuration')
    assert.equal(verifyMcpAssetPublication(config, publication.data, bridge, publication.mcpRevision), publication.runtimeProjectionRevision,
      '托管评测的实际 MCP 投影已变化')
  }
  await options.verifyEnvironment()
  const program = frozen.preview.executionProgram
  if (program) {
    assert.deepEqual(executionProgram(program.root, program.commit), program, '启动前本机执行程序已变化')
  }
  const runId = frozen.preview.runId
  save('baseline-operation.json', { runId, inputsSha256: frozen.preview.inputsSha256, requestSha256: frozen.requestSha256 })
  let first: Awaited<ReturnType<typeof submit>>
  if (options.submission === 'resume') {
    const status = await readStatus(() => platform('agents/eval/status', { run_id: runId }), options.signal)
    first = { receipt: checkedReceipt(status, frozen), via: 'status' }
  } else if (options.submitInBrowser) {
    await options.submitInBrowser(frozen)
    const status = await platform('agents/eval/status', { run_id: runId })
    first = { receipt: checkedReceipt(status, frozen), via: 'status' }
  } else first = await submit(platform, frozen, options.signal)
  assert.equal(requestDigest(frozen.request), frozen.requestSha256)
  const duplicate = options.submission ? undefined : await submit(platform, frozen, options.signal)
  if (duplicate) assert.deepEqual(duplicate.receipt, first.receipt, '重复提交改变了 Run ID 或冻结输入')
  const repeated = { first, duplicate, verified: duplicate?.via === 'submission', inputsSha256: frozen.preview.inputsSha256 }
  save('baseline-submit.json', repeated)
  const status = await waitForSeal(platform, runId, options)
  save('baseline-status.json', { runId, status: status.status, processFinished: status.process_finished,
    cleanupComplete: status.cleanup_complete, instanceOwned: status.instance_owned, instanceStopped: status.instance_stopped,
    modelCalls: status.actual_model_calls, tokenUsage: status.token_usage, modelCallsComplete: status.model_calls_complete,
    tokenUsageComplete: status.token_usage_complete, observedTokenUsage: status.observed_token_usage,
    modelCallsByRole: status.model_calls_by_role, modelCallsByModelRole: status.model_calls_by_model_role,
    modelCallsUnknownReasons: status.model_calls_unknown_reasons,
    stdout: logReference(status.stdout), stderr: logReference(status.stderr), failureReason: status.failure_reason })
  const requiredMcpTools = frozen.preview.requiredMcpTools
  if (requiredMcpTools && status.status !== 'completed') {
    const reason = typeof status.failure_reason === 'string' && status.failure_reason.trim()
    throw new Error(reason || `Run ${runId} 终止于 ${status.status}，平台未提供主要失败原因`)
  }
  assert.deepEqual(checkedReceipt(status, frozen), first.receipt, '封存时的输入身份与提交回执不同')
  const [view, index, trace] = await Promise.all([
    platform('agents/runs/show', { run_id: runId }), platform('agents/runs/files', { run_id: runId }),
    platform('agents/runs/trace', { run_id: runId, limit: 50 }),
  ])
  assert.equal(view.run_id, runId)
  assert.equal(view.manifest.status, status.status)
  assert.equal(view.source.source_id, frozen.request.source)
  assert.equal(view.source.source_ref, frozen.request.source_ref)
  assert.equal(view.source.evaluation_source, frozen.request.evaluation_source)
  if (frozen.preview.sourceDiagnosis) assert.equal(view.source.source_diagnosis_mode, frozen.preview.sourceDiagnosis, '封存 Run 的源码诊断策略与预览不同')
  assert.equal(view.source.candidate_sha256, first.receipt.candidateSha256)
  assert.equal(view.source.evaluation_sha256, first.receipt.evaluationCasesSha256)
  assertCaseSet(view.cases.map((item: any) => item.case_id), frozen.caseIds, '封存实际用例与冻结适用集不一致')
  if (frozen.programCommit) assert.equal(view.source.program_origin?.commit, frozen.programCommit, 'Run 使用了非交接程序提交')
  if (program) {
    checkProgramOrigin(program, view.source)
    assert.deepEqual(executionProgram(program.root, program.commit), program, 'Run 封存前本机执行程序已变化')
  }
  if (frozen.preview.fixtureSha256) assert.equal(view.source.mcp_fixture?.sha256, frozen.preview.fixtureSha256)
  assert.equal(index.sealed, true, 'Run 应可从封存文件入口回读')
  assert.equal(trace.run_id, runId)
  if (status.status === 'completed') {
    assert.equal(view.image?.local_image_id, frozen.preview.imageId, '评测实际镜像与 04 交接不一致')
    assert.equal(view.image?.image_build_fingerprint, frozen.preview.imageFingerprint, '评测实际镜像指纹与预览不一致')
    for (const item of view.cases) {
      assert.ok(item.trials?.some((trial: any) => trial.execution_status === 'completed'), `用例 ${item.case_id} 缺少实际完成的测试`)
      assert.equal(item.load_observation?.preset_matches, true, `用例 ${item.case_id} 未确认实际角色装载`)
    }
  }
  const paths: string[] = index.files.map((item: { path: string }) => item.path)
  paths.forEach(path => checkFilePath(runId, path))
  const indexedFiles = new Set(paths)
  assert.ok(indexedFiles.has(view.source.inputs_lock_path), '封存 Run 的冻结输入缺失')
  if (requiredMcpTools && Object.hasOwn(view.source, 'required_mcp_tools')) {
    assert.deepEqual(view.source.required_mcp_tools, requiredMcpTools, '封存 Run 的首轮必需工具与预览不同')
  }
  const locked = requiredMcpTools || program ? await readBaselineInputLock(platform, frozen, view.source, options.downloadEvidence) : undefined
  if (locked) assert.deepEqual(locked.requiredTools, requiredMcpTools, '封存 Run 的首轮必需工具与预览不同')
  const cases = await Promise.all(view.cases.map((item: any) => caseEvidence(platform, runId, item, indexedFiles, options.downloadEvidence)))
  const sealed = {
    runId, state: status.status as string, sealed: true as const, cleanupComplete: status.cleanup_complete === true,
    candidateSha256: first.receipt.candidateSha256, evaluationDocumentSha256: frozen.preview.evaluationDocumentSha256,
    evaluationCasesSha256: first.receipt.evaluationCasesSha256, source: frozen.request.source,
    sourceRef: frozen.request.source_ref, caseIds: frozen.caseIds, uncoveredCaseIds: view.uncovered_case_ids,
    ...(program ? { executionProgram: program } : {}),
    ...(requiredMcpTools ? { requiredMcpTools } : {}),
    ...(frozen.preview.sourceDiagnosis ? { sourceDiagnosis: frozen.preview.sourceDiagnosis } : {}),
    image: view.image?.local_image_id, imageFingerprint: view.image?.image_build_fingerprint,
    inputsSha256: frozen.preview.inputsSha256, inputsPath: view.source.inputs_lock_path,
    ...(locked ? { inputsFileSha256: locked.fileSha256 } : {}),
    review: view.summary.review_status, verdict: view.summary.effective_verdict,
    trace: { sourceSha256: trace.source_sha256, observedEvents: trace.events?.length ?? 0 },
    cases: cases.map(({ caseId, sources }) => ({ caseId, sources })),
  }
  save('baseline-sealed.json', sealed)
  return { runId, preview: frozen.preview, repeated, status, view, trace, sealed, cases,
    evidencePaths: ['baseline-preview.json', 'baseline-submit.json', 'baseline-status.json', 'baseline-sealed.json'] }
}
