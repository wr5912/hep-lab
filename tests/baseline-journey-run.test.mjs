import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { mcpRuntimeCatalogPath } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/runtime-catalog.ts'
import { testScratch } from '../tools/storage.mts'
import { verifyConfirmedMockCases, verifyMcpAssetPublication } from './baseline-journey-coverage.mts'
import { checkProgramOrigin, executeBaselineRun, executionProgram, freezeBaselineRun, publishedAssetTool } from './baseline-journey-run.mts'
import { firstRequiredToolsProof, verifyBaselineToolSource } from './journey-checks.mts'
import { groupedAssetTool, journeyAssetGroup, journeyAssetTemplate, journeyMockAssetSpec } from './journey-contract.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { mockAssetFollowup } from './mock-asset-followup.mts'
import { journeyModel } from './configuration-settings.mts'

test('开发对照可读取 06 新增用例，要求同一原文摘要和精确只读合同', async () => {
  const agentId = 'security-operations-expert'
  const authored = { id: 'U-ASSET-001', inputs: ['查询固定台账资产'] }
  const document = '当前已确认的双轮评测文档'
  const sha256 = createHash('sha256').update(document).digest('hex')
  const ids = [authored.id, mockAssetFollowup.id]
  const read = async (mutate = response => response) => verifyConfirmedMockCases(async (method, request) => {
    if (method === 'agents/detail') return { id: agentId, evaluation: { content: document, sha256 } }
    assert.equal(method, 'agents/cases/read')
    assert.equal(request.experiment_id, `business:${agentId}`)
    return request.case_id === authored.id ? { case: authored, sha256 } : mutate({ case: mockAssetFollowup, sha256 })
  }, ids, sha256, authored)
  await read()
  await assert.rejects(read(response => ({ ...response, sha256: 'b'.repeat(64) })), /当前评测原文/)
  await assert.rejects(read(response => ({ ...response, case: { ...response.case, title: '本次未确认的用例' } })), /固定只读 Mock 合同/)
})

test('开发对照预览必须回显所选策略与必需工具', async t => {
  const gateway = '192.0.2.35'
  const execute = childProcess.execFileSync
  const commands = t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    if (file === 'docker' && args.join(' ') === 'network inspect bridge --format {{json .}}') {
      return JSON.stringify({ Driver: 'bridge', Scope: 'local', IPAM: { Config: [{ Gateway: gateway }] } })
    }
    if (file === 'ip' && args.join(' ') === '-j -4 addr show dev docker0') {
      return JSON.stringify([{ ifname: 'docker0', addr_info: [{ family: 'inet', local: gateway }] }])
    }
    return execute(file, args, options)
  })
  syncBuiltinESMExports()
  t.after(() => { commands.mock.restore(); syncBuiltinESMExports() })
  const commit = 'a'.repeat(40)
  const source = {
    source: `business:security-operations-expert@${commit}`, sourceRef: `git:${commit}`,
    evaluationSha256: 'b'.repeat(64), imageId: `sha256:${'c'.repeat(64)}`, cases: ['U-ASSET-001'],
    model: journeyModel,
  }
  const runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  let actualRequest
  let strategy = 'always'
  let requiredTools
  const platform = async (method, request) => {
    assert.equal(method, 'agents/eval/preview')
    actualRequest = request
    return { run_id: runId, run_created: false,
      result: { source_id: source.source, source_ref: source.sourceRef, evaluation_source: 'source',
        executor: 'api', requested_mode: 'full', review_mode: 'ai', source_diagnosis: strategy,
        selection_mode: 'explicit', case_ids: source.cases, case_schedule: { concurrency: 1, parallel_cases: [] },
        inputs_sha256: 'd'.repeat(64), image_build_fingerprint: `sha256:${'e'.repeat(64)}`, missing_env_names: [],
        ...(request.mcp_fixture ? { mcp_fixture: { ...request.mcp_fixture, sha256: '7'.repeat(64) } } : {}),
        ...(requiredTools ? { required_mcp_tools: requiredTools } : {}) } }
  }
  const saved = []
  const save = (name, value) => saved.push({ name, value })
  const baseline = await freezeBaselineRun(platform, source, save)
  assert.equal(Object.hasOwn(actualRequest, 'source_diagnosis'), false)
  assert.equal(Object.hasOwn(baseline.preview, 'sourceDiagnosis'), false)
  assert.equal(Object.hasOwn(actualRequest, 'program_root'), false)
  assert.equal(Object.hasOwn(baseline.preview, 'executionProgram'), false)
  assert.equal(Object.hasOwn(actualRequest, 'required_mcp_tools'), false)
  assert.equal(Object.hasOwn(baseline.preview, 'requiredMcpTools'), false)

  const development = { ...source, sourceDiagnosis: 'on-failure' }
  await assert.rejects(freezeBaselineRun(platform, development, save), /评测预览未绑定本次源码诊断策略/)
  assert.equal(saved.length, 1)

  strategy = 'on-failure'
  const candidate = await freezeBaselineRun(platform, development, save)
  assert.equal(actualRequest.source_diagnosis, strategy)
  assert.equal(saved[1].value.sourceDiagnosis, strategy)
  assert.notEqual(candidate.requestSha256, baseline.requestSha256)

  const selected = { ...development, requiredMcpTools: [publishedAssetTool] }
  await assert.rejects(freezeBaselineRun(platform, selected, save), /评测预览未绑定本次首轮必需工具/)
  requiredTools = [publishedAssetTool]
  const withRequiredTool = await freezeBaselineRun(platform, selected, save)
  assert.deepEqual(actualRequest.required_mcp_tools, requiredTools)
  assert.deepEqual(withRequiredTool.preview.requiredMcpTools, requiredTools)
  assert.notEqual(withRequiredTool.requestSha256, candidate.requestSha256)
  await assert.rejects(freezeBaselineRun(platform, { ...selected, requiredMcpTools: ['mcp__another__tool'] }, save), /固定资产查询工具/)
  const endpoint = 'http://' + dockerBridgeAddress() + ':19111/openapi.json'
  const standalone = { ...selected, mockEndpoint: endpoint, mcpFixture: { schema_version: 1, mode: 'mock',
    connections: [{ server_id: 'ai-soc-master', original_url: endpoint, url: endpoint, enabled: true }] } }
  const projected = await freezeBaselineRun(platform, standalone, save)
  assert.deepEqual(projected.preview.requiredMcpTools, [publishedAssetTool])
  assert.equal(projected.preview.fixtureSha256, '7'.repeat(64))
  requiredTools = undefined
  await assert.rejects(freezeBaselineRun(platform, standalone, save), /首轮必需工具/)
  await assert.rejects(freezeBaselineRun(platform, { ...standalone, requiredMcpTools: ['unconfigured'] }, save), /固定资产查询工具/)

})

test('开发候选冻结指定程序根、Git 提交和执行文件，拒绝异版回执与启动前漂移', async t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const adapter = join(root, 'packages/runtime/hep-business-runtime/adapter')
  const fileNames = ['dsh-eval', 'dsh-eval-api.mjs', 'dsh-eval-common.mjs', 'evaluation-wait.mts', 'mcp-fixture.mts',
    'run_record.py', 'scenario_analysis.py', 'harness-runtime.mts', 'workspace_paths.py', 'business.ts',
    'dsh-dev.mts', 'instance-execution.mts', 'instance-compose.mts', 'instance.compose.json', 'instance-workspace.mts',
    'verification.compose.yaml', 'managed-compose.mts', 'standalone-instance.mts', 'standalone-compose.mts', 'sdk-input.mts',
    'install-location.mts', 'instance_startup.py']
  const parser = 'packages/host/hep-compute-variants/tools/evaluation_contract.py'
  const rootFiles = [parser, 'packages/tooling/hep-deploy/platform-support/plugin/lib/dsh-eval-common.mjs', 'packages/tooling/hep-deploy/platform-support/plugin/lib/evaluation-wait.mjs']
  const files = [...fileNames.map(name => [name, join(adapter, name)]), ...rootFiles.map(name => [name, join(root, name)])]
  const hash = value => createHash('sha256').update(value).digest('hex')
  for (const [name, file] of files) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, name)
  }
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Acceptance', '-c', 'user.email=acceptance@localhost', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', '最小执行程序夹具')
  const commit = git('rev-parse', 'HEAD')
  const source = {
    source: `business:security-operations-expert@${commit}`, sourceRef: `git:${commit}`, programRoot: root, programCommit: commit,
    evaluationSha256: 'b'.repeat(64), imageId: `sha256:${'c'.repeat(64)}`, cases: ['U-ASSET-002'],
    model: journeyModel,
  }
  const runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const imageFingerprint = `sha256:${'e'.repeat(64)}`
  const program = { root, commit, implementation: Object.fromEntries(files.map(([name]) => [name, hash(name)])) }
  let entry = join(root, 'dsh-eval')
  const preview = async (method, request) => {
    assert.equal(method, 'agents/eval/preview')
    assert.equal(request.program_root, root)
    return { command: ['python3', entry], run_id: runId, run_created: false,
      result: { source_id: source.source, source_ref: source.sourceRef, evaluation_source: 'source',
        executor: 'api', requested_mode: 'full', review_mode: 'ai', selection_mode: 'explicit',
        case_ids: source.cases, case_schedule: { concurrency: 1, parallel_cases: [] },
        inputs_sha256: 'd'.repeat(64), image_build_fingerprint: imageFingerprint, missing_env_names: [] } }
  }
  const saved = new Map()
  const save = (name, value) => saved.set(name, value)
  await assert.rejects(freezeBaselineRun(preview, { ...source, programCommit: 'f'.repeat(40) }, save), /本机执行程序提交/)
  await assert.rejects(freezeBaselineRun(preview, source, save), /预览未使用已冻结程序入口/)
  assert.equal(saved.size, 0)
  entry = join(adapter, 'dsh-eval')
  const frozen = await freezeBaselineRun(preview, source, save)
  assert.deepEqual(saved.get('baseline-preview.json').executionProgram, program)

  // 只模拟已通过隔离环境检查的 RPC，不需要本机运行 Docker 或模型。
  const request = { ...frozen.request, mcp_fixture: { connections: [], mode: 'mock', schema_version: 1 } }
  const requestSha256 = hash(JSON.stringify(request, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value))
  const fixtureSha256 = '1'.repeat(64)
  const selected = { ...frozen, request, requestSha256, preview: { ...frozen.preview, fixtureSha256 } }
  const origin = { root, commit }
  const receipt = { run_id: runId, run_created: true, frozen_inputs_available: true, source: source.source,
    source_ref: source.sourceRef, evaluation_source: 'source', cases: source.cases, candidate_sha256: '2'.repeat(64),
    evaluation_sha256: '3'.repeat(64), request_sha256: requestSha256, mcp_fixture: { sha256: fixtureSha256 },
    program_origin: origin, evaluation_implementation: program.implementation }
  const platform = async (method, payload) => {
    if (method === 'agents/eval/start') {
      assert.deepEqual(payload, { ...request, run_id: runId })
      return receipt
    }
    assert.deepEqual(payload, method === 'agents/runs/trace' ? { run_id: runId, limit: 50 } : { run_id: runId })
    const inputsPath = `evolution/runs/${runId}/inputs.lock.json`
    if (method === 'agents/eval/status') return { ...receipt, status: 'completed', process_finished: true, cleanup_complete: true }
    if (method === 'agents/runs/show') return { run_id: runId, manifest: { status: 'completed' },
      source: { ...receipt, source_id: source.source, inputs_lock_path: inputsPath },
      cases: [{ case_id: source.cases[0], trials: [{ execution_status: 'completed' }], load_observation: { preset_matches: true } }],
      image: { local_image_id: source.imageId, image_build_fingerprint: imageFingerprint }, summary: { review_status: 'completed' } }
    if (method === 'agents/runs/files') return { sealed: true, files: [{ path: inputsPath }] }
    if (method === 'agents/runs/trace') return { run_id: runId }
    assert.fail(method)
  }
  const locked = { run_id: runId, source_id: source.source, source_ref: source.sourceRef, evaluation_source: 'source',
    candidate_sha256: receipt.candidate_sha256, evaluation_sha256: receipt.evaluation_sha256,
    evaluation_cases: source.cases.map(case_id => ({ case_id })), program_origin: { ...origin }, evaluation_implementation: program.implementation }
  const options = { verifyEnvironment: async () => {}, downloadEvidence: async (id, path) => {
    assert.equal(id, runId)
    assert.equal(path, `evolution/runs/${runId}/inputs.lock.json`)
    return JSON.stringify(locked)
  } }
  origin.root = join(root, 'old-program')
  await assert.rejects(executeBaselineRun(platform, selected, save, options), /实际执行程序根/)
  origin.root = root
  receipt.evaluation_implementation = { ...program.implementation, 'scenario_analysis.py': '4'.repeat(64) }
  await assert.rejects(executeBaselineRun(platform, selected, save, options), /实际评测执行文件摘要.*scenario_analysis\.py/)
  receipt.evaluation_implementation = { ...program.implementation, 'instance-execution.mts': '4'.repeat(64) }
  await assert.rejects(executeBaselineRun(platform, selected, save, options), /实际评测执行文件摘要.*instance-execution\.mts/)
  receipt.evaluation_implementation = { ...program.implementation, [parser]: '4'.repeat(64) }
  await assert.rejects(executeBaselineRun(platform, selected, save, options),
    error => error.message.includes('实际评测执行文件摘要与冻结候选不同：' + parser))
  receipt.evaluation_implementation = program.implementation
  locked.program_origin.commit = 'f'.repeat(40)
  await assert.rejects(executeBaselineRun(platform, selected, save, options), /实际执行程序提交/)
  locked.program_origin.commit = commit
  const completed = await executeBaselineRun(platform, selected, save, options)
  assert.deepEqual(completed.sealed.executionProgram, program)
  assert.equal(completed.sealed.inputsFileSha256, hash(JSON.stringify(locked)))

  writeFileSync(join(root, parser), 'changed')
  await assert.rejects(executeBaselineRun(async () => assert.fail('用例解析器漂移时不得提交评测'), selected, save, options), /启动前本机执行程序已变化/)
  writeFileSync(join(root, parser), parser)
  writeFileSync(join(adapter, 'instance_startup.py'), 'changed')
  await assert.rejects(executeBaselineRun(async () => assert.fail('摘要漂移时不得提交评测'), selected, save, options), /启动前本机执行程序已变化/)

  const h06 = 'packages/host/hep-evaluation'
  const contract = `${h06}/lib/contract.js`
  const parserSources = ['packages/host/hep-compute-variants/tools/evaluation_contract.mts', `${h06}/src/contract.ts`, contract]
  mkdirSync(join(root, h06), { recursive: true })
  writeFileSync(join(root, h06, 'package.json'), JSON.stringify({ exports: { './contract': './lib/contract.js' } }))
  writeFileSync(join(adapter, 'evaluation_asset.py'), 'evaluation_asset.py')
  for (const path of parserSources) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), path)
  }
  const current = executionProgram(root, commit)
  for (const path of parserSources) assert.equal(current.implementation[path], hash(path))
  assert.equal(current.implementation['evaluation_asset.py'], hash('evaluation_asset.py'))
  assert.throws(() => checkProgramOrigin(current, { program_origin: { root, commit },
    evaluation_implementation: { ...current.implementation, [contract]: '0'.repeat(64) } }), /实际评测执行文件摘要.*hep-evaluation\/lib\/contract\.js/)
  rmSync(join(root, contract))
  assert.throws(() => executionProgram(root, commit), /hep-evaluation\/lib\/contract\.js/)
})

test('按目标程序同一清单冻结 TypeScript 评测、启动和重载，捕获来源漂移和缺件', t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', 'commit', '-q', '--allow-empty', '-m', 'fixture')
  const commit = git('rev-parse', 'HEAD')
  const adapter = join(root, 'packages/runtime/hep-business-runtime/adapter')
  mkdirSync(adapter, { recursive: true })
  const manifest = join(adapter, 'evaluation-implementation.mts')
  const entries = ['dsh-eval.mts', 'managed-instance-up.mts', 'managed-instance-reload.mts', 'managed-launch-assembly.mts']
  const putManifest = names => writeFileSync(manifest, `export function evaluationImplementationFiles() { return ${JSON.stringify(names.map(name => [name, join(adapter, name)]))} }`)
  for (const name of entries) writeFileSync(join(adapter, name), name)
  putManifest(entries)
  const frozen = executionProgram(root, commit)
  assert.deepEqual(frozen.implementation, Object.fromEntries(entries.map(name => [name, createHash('sha256').update(name).digest('hex')])))
  const changed = 'managed-launch-assembly.mts'
  writeFileSync(join(adapter, changed), 'replacement-source')
  const replacement = executionProgram(root, commit)
  assert.notEqual(replacement.implementation[changed], frozen.implementation[changed])
  assert.throws(() => checkProgramOrigin(frozen, { program_origin: { root, commit }, evaluation_implementation: replacement.implementation }),
    /实际评测执行文件摘要.*managed-launch-assembly/)
  for (const required of entries.slice(0, 3)) {
    putManifest(entries.filter(name => required !== name))
    assert.throws(() => executionProgram(root, commit), error => error.message.includes('未登记实际入口：' + required))
  }
  putManifest(entries)
  rmSync(join(adapter, 'managed-instance-reload.mts'))
  assert.throws(() => executionProgram(root, commit), /managed-instance-reload\.mts/)
})

test('首轮必需工具回读同次原始输入锁，终止时优先保留已记载的主因', async () => {
  const runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const source = `business:security-operations-expert@${'a'.repeat(40)}`
  const sourceRef = `git:${'a'.repeat(40)}`
  const caseIds = ['U-ASSET-002']
  const requiredMcpTools = [publishedAssetTool]
  const imageId = `sha256:${'d'.repeat(64)}`, imageFingerprint = `sha256:${'e'.repeat(64)}`
  const request = { evaluation_source: 'current', mcp_fixture: { connections: [], mode: 'mock', schema_version: 1 },
    required_mcp_tools: requiredMcpTools, source, source_ref: sourceRef }
  const requestSha256 = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  const fixtureSha256 = 'f'.repeat(64)
  const frozen = { request, requestSha256, caseIds, preview: { runId, inputsSha256: '1'.repeat(64), fixtureSha256,
    requiredMcpTools, imageId, imageFingerprint } }
  const receipt = { run_id: runId, run_created: true, frozen_inputs_available: true, source, source_ref: sourceRef,
    evaluation_source: 'current', cases: caseIds, candidate_sha256: '2'.repeat(64), evaluation_sha256: '3'.repeat(64),
    request_sha256: requestSha256, mcp_fixture: { sha256: fixtureSha256 } }
  const path = `evolution/runs/${runId}/inputs.lock.json`
  const lock = { ...receipt, source_id: source, evaluation_cases: caseIds.map(case_id => ({ case_id })), required_mcp_tools: requiredMcpTools }
  const view = { run_id: runId, manifest: { status: 'completed' }, source: { ...receipt, source_id: source, inputs_lock_path: path },
    cases: [{ case_id: caseIds[0], trials: [{ execution_status: 'completed' }], load_observation: { preset_matches: true } }],
    image: { local_image_id: imageId, image_build_fingerprint: imageFingerprint }, summary: { review_status: 'completed' } }
  const saved = new Map()
  const calls = []
  let status = { ...receipt, status: 'completed', process_finished: true, cleanup_complete: true }
  const platform = async (method, payload) => {
    calls.push(method)
    assert.equal(payload.run_id, runId)
    if (method === 'agents/eval/start') return receipt
    if (method === 'agents/eval/status') return status
    if (method === 'agents/runs/show') return view
    if (method === 'agents/runs/files') return { sealed: true, files: [{ path }, { path: `evolution/runs/${runId}/other.json` }] }
    if (method === 'agents/runs/trace') return { run_id: runId }
    assert.fail(method)
  }
  let downloads = 0
  const options = { verifyEnvironment: async () => {}, downloadEvidence: async (actualRunId, actualPath) => {
    assert.equal(actualRunId, runId)
    assert.equal(actualPath, path)
    downloads++
    return JSON.stringify(lock)
  } }
  const execute = () => executeBaselineRun(platform, frozen, (name, value) => saved.set(name, value), options)
  assert.deepEqual((await execute()).sealed.requiredMcpTools, requiredMcpTools)
  assert.equal(downloads, 1)
  view.source.required_mcp_tools = requiredMcpTools
  lock.required_mcp_tools = []
  await assert.rejects(execute, /首轮必需工具与预览不同/)
  assert.equal(downloads, 2, '投影匹配仍须回读原始锁')
  lock.required_mcp_tools = requiredMcpTools
  view.source.required_mcp_tools = []
  await assert.rejects(execute, /首轮必需工具与预览不同/)
  assert.equal(downloads, 2, '显式差异不能触发旧投影兼容分支')
  delete view.source.required_mcp_tools
  lock.run_id = 'other-run'
  await assert.rejects(execute, /Run 身份不一致/)
  view.source.inputs_lock_path = `evolution/runs/${runId}/other.json`
  await assert.rejects(execute, /本次 Run 的正式输入锁/)
  assert.equal(downloads, 3)

  status = { run_id: runId, status: 'failed', process_finished: true, failure_reason: '固定运行服务在启动时停止' }
  calls.length = 0
  await assert.rejects(execute, /固定运行服务在启动时停止/)
  assert.equal(saved.get('baseline-status.json').failureReason, status.failure_reason)
  assert.deepEqual(calls, ['agents/eval/start', 'agents/eval/start', 'agents/eval/status'])

  const controller = new AbortController()
  const stop = new Error('验收调用方已退出')
  const observed = []
  const interrupted = async (method, payload, signal) => {
    if (method !== 'agents/eval/status') return platform(method, payload)
    observed.push(payload.run_id)
    controller.abort(stop)
    assert.equal(signal?.reason, stop, '原有 Run 的在途查询应随验收调用方一起停止')
    signal.throwIfAborted()
  }
  await assert.rejects(executeBaselineRun(interrupted, frozen, () => {}, { ...options, signal: controller.signal, timeoutMs: 20 }),
    error => error === stop)
  assert.deepEqual(observed, [runId], '退出后不能重新查询或重新下发 Run')
})

test('首轮就绪证据覆盖每个实际会话并绑定封存的原始轨迹摘要', () => {
  const runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const requiredMcpTools = [publishedAssetTool]
  const source = (caseId, sessionId, visible, name = publishedAssetTool) => {
    const request = visible => ({ type: 'request/header', data: { header: { tools: visible ? [{ name }] : [] } } })
    const trace = [{ type: 'session', id: sessionId }, request(visible), request(true)]
      .map(event => JSON.stringify({ session_log: 'root', event })).join('\n')
    const traceSha256 = createHash('sha256').update(trace).digest('hex')
    return { caseId, runtime: { load_observation: { session_id: sessionId } }, files: { trace },
      sources: { trace: { sha256: traceSha256, complete: true } } }
  }
  const first = source('U-ASSET-002', 'session-a', true), second = source('U-ASSET-003', 'session-b', true)
  assert.deepEqual(firstRequiredToolsProof({ runId, cases: [first, second] }, requiredMcpTools), {
    runId, requiredMcpTools, cases: [first, second].map(row => ({ caseId: row.caseId,
      sessionId: row.runtime.load_observation.session_id, traceSha256: row.sources.trace.sha256 })),
  })
  assert.throws(() => firstRequiredToolsProof({ runId, cases: [first, source('U-ASSET-003', 'session-b', false)] }, requiredMcpTools), /U-ASSET-003/)
  assert.equal(firstRequiredToolsProof({ runId, cases: [source('U-ASSET-002', 'session-a', true, groupedAssetTool)] },
    [groupedAssetTool]).cases.length, 1)
  assert.throws(() => firstRequiredToolsProof({ runId, cases: [first] }, [groupedAssetTool]), /U-ASSET-002/)
  second.sources.trace.sha256 = '0'.repeat(64)
  assert.throws(() => firstRequiredToolsProof({ runId, cases: [first, second] }, requiredMcpTools), /完整原生轨迹/)
})

test('基线提交被平台明确拒绝时保留原因且不进入未知 Run 的轮询', async () => {
  const runId = 'run-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const request = { mcp_fixture: { connections: [], mode: 'mock', schema_version: 1 } }
  const requestSha256 = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  const frozen = { request, requestSha256, preview: { runId, inputsSha256: 'a'.repeat(64), fixtureSha256: 'b'.repeat(64) } }
  const failure = Object.assign(new Error('业务默认评审模型不在当前可用模型范围中'), { rpcCode: 'creation_failed' })
  const events = []
  const platform = async (method, payload) => {
    events.push(method)
    assert.equal(method, 'agents/eval/start')
    assert.deepEqual(payload, { ...request, run_id: runId })
    throw failure
  }
  const save = (name, receipt) => {
    events.push(name)
    assert.equal(receipt.runId, runId)
    assert.equal(receipt.requestSha256, requestSha256)
  }

  await assert.rejects(executeBaselineRun(platform, frozen, save, {
    verifyEnvironment: async () => { events.push('environment') },
  }), error => error === failure)
  assert.deepEqual(events, ['environment', 'baseline-operation.json', 'agents/eval/start'])
})

test('托管基线缺少私有只读发布证明时不得提交', async () => {
  const request = {}
  const requestSha256 = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  await assert.rejects(executeBaselineRun(
    async () => assert.fail('尚未核对托管 Mock，不应调用平台'),
    { request, requestSha256 },
    () => assert.fail('缺少托管 Mock 证明，不应创建执行回执'),
    { verifyEnvironment: async () => {} },
  ), /托管评测须绑定 04 私有平台发布的只读 Mock/)
})

test('托管基线检查分组发布的工具，拒绝虚拟编排入口', t => {
  const data = testScratch()
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const runtime = mcpRuntimeCatalogPath(data)
  mkdirSync(dirname(runtime), { recursive: true })
  const revision = 'a'.repeat(64)
  const projectionRevision = 'b'.repeat(64)
  const tool = 'get_soc_asset_by_asset_id'
  const servers = [{
    id: 'ai-soc-master', url: 'http://127.0.0.1:18087/mcp/',
    enabled: true, headers: [], tools: { mode: 'selected', names: [tool] },
  }]
  const sharedToken = 'fixture-token'
  const config = { revision, value: { servers, groups: [], sharedToken } }
  function saveGroup(member, id = 'fixture-group') {
    config.value.groups = [{ id, members: [member] }]
    writeFileSync(runtime, JSON.stringify({
      schemaVersion: 'runtime', revision: projectionRevision,
      servers: servers.map(({ headers, ...server }) => server),
      groups: config.value.groups, publicationAuth: { bearerToken: sharedToken },
    }))
  }
  saveGroup({ serverId: 'platform-compositions', names: ['fixture-tool'] })
  assert.throws(() => verifyMcpAssetPublication(config, data, '172.17.0.1', revision), /fixture-group/)
  saveGroup({ serverId: 'ai-soc-master', names: [tool] })
  assert.equal(verifyMcpAssetPublication(config, data, '172.17.0.1', revision), projectionRevision)

  servers[0].specUrl = journeyMockAssetSpec
  delete servers[0].url
  const member = { serverId: 'ai-soc-master', names: [], resourceUris: [], resourceTemplates: [journeyAssetTemplate] }
  saveGroup(member, journeyAssetGroup)
  const verifyGroup = () => verifyMcpAssetPublication(config, data, '172.17.0.1', revision, false, true)
  assert.equal(verifyGroup(), projectionRevision)
  saveGroup({ ...member, names: [tool] }, journeyAssetGroup)
  assert.throws(verifyGroup, /固定资产查询以外/)
})

test('05 两种镜像都核验固定资产来源，独立实例必须对应唯一只读投影与实际规范', () => {
  const fixtureSha256 = '5'.repeat(64), specSha256 = '6'.repeat(64)
  const activeSource = 'ai-soc-master', activeTool = 'get_soc_asset_by_asset_id'
  const projection = { fixtureSha256, patchSha256: '7'.repeat(64), specSha256, activeSource, activeTool,
    connections: [{ serverId: activeSource, field: 'specUrl', enabled: true }] }
  const mock = { sourceId: activeSource, toolName: activeTool, specSha256 }
  const verify = value => verifyBaselineToolSource('standalone', { fixtureSha256 }, { mcpProjection: value }, mock)
  verifyBaselineToolSource('managed', {}, {}, mock)
  verify(projection)
  for (const changed of [{ ...projection, activeTool: 'unknown' }, { ...projection, specSha256: 'a'.repeat(64) },
    { ...projection, connections: [] }, { ...projection, connections: [...projection.connections, { serverId: 'other', enabled: true }] }]) {
    assert.throws(() => verify(changed), /同批只读发布或独立投影/)
  }
  assert.throws(() => verifyBaselineToolSource('standalone', {}, {}, mock), /同批只读发布或独立投影/)
  assert.throws(() => verifyBaselineToolSource('managed', { fixtureSha256 }, { mcpProjection: projection }, mock), /同批只读发布或独立投影/)
})
