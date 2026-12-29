import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { directory, testScratch } from '../tools/storage.mts'

const program = resolve(import.meta.dirname, '..')
const execute = promisify(execFile)

function workspaceFixture(test) {
  const root = testScratch(program)
  const evidence = mkdtempSync(join(directory(program, '.hep/evidence', true), 'zz-test-research-'))
  test.after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(evidence, { recursive: true, force: true })
  })
  return { root, evidence }
}

test('07 未核对同一智能体的独立留出集时不编辑资产、不启动评测', async t => {
  const { root, evidence } = workspaceFixture(t)
  const data = join(root, 'data'), business = join(root, 'business-agents')
  const agent = 'zz-test-07-scope', workspace = 'workspace-j07-scope'
  const editPath = 'dsh/workspace/note.md'
  const file = join(business, 'agents', agent, editPath)
  mkdirSync(join(data, '.hep/state/credentials'), { recursive: true })
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(join(data, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'fixture', password: 'fixture' }))

  const git = (...args) => execFileSync('git', ['-C', business, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=HEP Fixture',
    '-c', 'user.email=hep-fixture@localhost', ...args], { encoding: 'utf8', timeout: 10_000 }).trim()
  git('init', '-q')
  const commits = ['原内容\n', '候选内容\n'].map(content => {
    writeFileSync(file, content)
    git('add', '--', file)
    git('commit', '--no-gpg-sign', '-qm', content.trim())
    return git('rev-parse', 'HEAD')
  })
  writeFileSync(file, '原内容\n')

  const model = { provider: 'fixture', model: 'fixture' }
  const reads = new Map([
    ['inventory', { root: data, workspace: { id: workspace } }],
    ['models/list', { business_default: model, provider_readiness: { fixture: { state: 'ready' } }, business_allowed: [model] }],
  ])
  const requests = []
  const server = createServer(async (request, response) => {
    if (request.url === '/hep/login') return response.writeHead(303, { 'set-cookie': 'fixture=session' }).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const { method, rpcId } = JSON.parse(Buffer.concat(chunks))
    requests.push(method)
    const result = reads.has(method) ? { ok: true, value: reads.get(method) }
      : { ok: false, error: { code: 'unexpected', message: '此回归只允许读取基础核对信息' } }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rpcId, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${server.address().port}/hep/`
  const improvement = { agent, editPath, commits, cases: ['U-ASSET-001'], improvement_evidence: { budget: { max_model_calls: 1, max_tokens: 10 } } }
  const regression = { agent, holdout_case_ids: ['U-ASSET-002'] }
  const scenarios = [
    [undefined, '需要同一智能体的有效独立留出集'],
    [{ ...regression, agent: 'zz-test-07-other' }, '需要同一智能体的有效独立留出集'],
    [{ ...regression, holdout_case_ids: ['U-ASSET-002', 'U-ASSET-002'] }, '需要同一智能体的有效独立留出集'],
    [{ ...regression, holdout_case_ids: ['U-ASSET-001'] }, '独立留出集重合'],
  ]
  for (const [index, [scope, reason]] of scenarios.entries()) {
    const target = join(root, `target-${index}.json`), output = join(evidence, `output-${index}`)
    writeFileSync(target, JSON.stringify({ base, data, workspace, program, improvement, regression: scope }))
    requests.length = 0
    await assert.rejects(execute(process.execPath, [join(program, 'tests/research-journeys.mts'),
      '--target', target, '--output', output, '--journey', '07'], { timeout: 45_000 }), error => error.code === 2)
    const report = JSON.parse(readFileSync(join(output, 'result.json'), 'utf8'))
    assert.ok(report.journeys['07'].checkpoints.every(item => item.state === 'blocked' && item.reason.includes(reason)))
    assert.deepEqual(requests, ['inventory', 'models/list'])
    assert.equal(readFileSync(file, 'utf8'), '原内容\n')
  }
})

test('08 手写目标绕不开正式交接，旧入口不请求平台', async t => {
  const { root, evidence } = workspaceFixture(t)
  const data = join(root, 'data')
  mkdirSync(join(data, '.hep/state/credentials'), { recursive: true })
  mkdirSync(join(root, 'business-agents'))
  writeFileSync(join(data, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'fixture', password: 'fixture' }))
  const requests = []
  const server = createServer((request, response) => {
    requests.push(request.url)
    response.writeHead(503).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })

  const target = join(root, 'target.json'), output = join(evidence, 'output')
  writeFileSync(target, JSON.stringify({
    base: `http://127.0.0.1:${server.address().port}/hep/`,
    data, workspace: 'workspace-j08-handoff', program,
    regression: { agent: 'zz-test-j08-handoff', commits: ['a'.repeat(40), 'b'.repeat(40)],
      repeat_case_ids: ['U-ASSET-001'], holdout_case_ids: ['U-ASSET-002'] },
  }))
  await assert.rejects(execute(process.execPath, [join(program, 'tests/research-journeys.mts'),
    '--target', target, '--output', output, '--journey', '08'], { timeout: 10_000 }), error => error.code === 2)
  const report = JSON.parse(readFileSync(join(output, 'result.json'), 'utf8'))
  assert.equal(report.state, 'blocked')
  assert.equal(report.journeys['08'].checkpoints.length, 5)
  assert.ok(report.journeys['08'].checkpoints.every(item => item.state === 'blocked' && item.reason.includes('同批正式交接')))
  assert.deepEqual(requests, [])
})

test('固定变体预览核对两侧冻结来源和 Case，全部场景均不派发', async t => {
  const { root, evidence } = workspaceFixture(t)
  const data = join(root, 'harness-engineering-platform-data'), business = join(root, 'manager-workspace', 'business-agents')
  mkdirSync(join(root, '.hep'), { recursive: true })
  writeFileSync(join(root, '.hep/sources.json'), JSON.stringify({ directory_layout_version: 3 }))
  const agent = 'zz-test-research-pair', workspace = 'workspace-research-pair'
  const agentRoot = join(business, 'agents', agent)
  mkdirSync(join(data, '.hep/state/credentials'), { recursive: true })
  mkdirSync(agentRoot, { recursive: true })
  writeFileSync(join(data, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'fixture', password: 'fixture' }))
  const git = (...args) => execFileSync('git', ['-C', business, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=HEP Fixture',
    '-c', 'user.email=hep-fixture@localhost', ...args], { encoding: 'utf8', timeout: 10_000 }).trim()
  git('init', '-q')
  const caseId = 'U-FIXTURE-001'
  const document = (expected, ancillaryExpected) =>
    `# 测试业务\n\n## 只读回执\n\n#### ${caseId} 固定输入\n\n**用户输入**\n\n> 回读样例甲。\n\n**预期**\n\n${expected}\n\n#### U-FIXTURE-002 未选择\n\n**用户输入**\n\n> 回读样例乙。\n\n**预期**\n\n${ancillaryExpected}\n`
  const commit = (label, expected, ancillaryExpected) => {
    writeFileSync(join(agentRoot, 'evaluation.md'), document(expected, ancillaryExpected))
    writeFileSync(join(agentRoot, 'fixture.txt'), label)
    git('add', '.')
    git('commit', '--no-gpg-sign', '-qm', label)
    return git('rev-parse', 'HEAD')
  }
  const first = commit('parent', '返回样例甲编号。', '返回样例乙编号。')
  const left = commit('left', '返回样例甲编号。', '返回样例乙编号。')
  git('checkout', '-q', '--detach', first)
  const unchanged = commit('right', '返回样例甲编号。', '返回样例乙编号和状态。')
  git('checkout', '-q', '--detach', first)
  const changed = commit('right-changed-case', '返回样例甲编号和状态。', '返回样例乙编号。')

  const model = { provider: 'fixture', model: 'fixture' }
  const leftId = 'run-11111111-1111-4111-8111-111111111111'
  const rightId = 'run-22222222-2222-4222-8222-222222222222'
  const reads = new Map([
    ['inventory', { root: data, workspace: { id: workspace } }],
    ['models/list', { business_default: model, provider_readiness: { fixture: { state: 'ready' } }, business_allowed: [model] }],
    ['agents/eval/status', { status: 'not_found' }],
  ])
  const requests = []
  let rightOverride
  const server = createServer(async (request, response) => {
    if (request.url === '/hep/login') return response.writeHead(303, { 'set-cookie': 'fixture=session' }).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const { method, payload, rpcId } = JSON.parse(Buffer.concat(chunks))
    requests.push({ method, payload })
    const isLeft = payload?.source_ref === `git:${left}`
    const success = value => ({ ok: true, value })
    const result = method === 'agents/eval/preview'
      ? success({ run_id: isLeft ? leftId : rightId, run_created: false, result: {
        source_id: payload.source, source_ref: payload.source_ref, evaluation_source: 'source', case_ids: [caseId],
        selection_mode: 'explicit', executor: 'api', requested_mode: 'full', review_mode: 'ai',
        case_schedule: { concurrency: 1, parallel_cases: [] }, missing_env_names: [], image: 'fixture-image',
        image_build_fingerprint: `sha256:${'f'.repeat(64)}`, inputs_sha256: (isLeft ? 'a' : 'b').repeat(64),
        ...(isLeft ? {} : rightOverride),
      } })
      : reads.has(method) ? success(reads.get(method))
        : { ok: false, error: { code: 'fixture', message: '夹具停在派发边界' } }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rpcId, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })

  const base = `http://127.0.0.1:${server.address().port}/hep/`
  const variants = { agent, cases: [caseId] }
  const scenarios = [
    { commit: changed, reason: '结构化用例合同不同' },
    { commit: unchanged, override: { case_ids: ['U-FIXTURE-002'] }, reason: 'U-FIXTURE-002' },
    { commit: unchanged, override: { image_build_fingerprint: `sha256:${'1'.repeat(64)}` }, reason: '镜像指纹不一致' },
    { commit: unchanged, override: { evaluation_sha256: 'e'.repeat(64) }, reason: '用例摘要与固定版本不同' },
    { commit: unchanged, reason: '固定变体仅预览', previewed: true },
  ]
  for (const [index, scenario] of scenarios.entries()) {
    const target = join(root, `target-${index}.json`), output = join(evidence, `output-${index}`)
    writeFileSync(target, JSON.stringify({ base, data, workspace, program: join(program, 'harness-engineering-platform'),
      variants: { ...variants, commits: [left, scenario.commit] } }))
    requests.length = 0
    rightOverride = scenario.override
    await assert.rejects(execute(process.execPath, [join(program, 'tests/research-journeys.mts'),
      '--target', target, '--output', output, '--journey', '09', '--preview-variant-pair'], { timeout: 15_000 }),
    error => error.code === (scenario.previewed ? 3 : 1))
    const report = JSON.parse(readFileSync(join(output, 'result.json'), 'utf8'))
    assert.match(report.journeys['09'].reason, new RegExp(scenario.reason))
    const evaluations = requests.filter(item => item.method.startsWith('agents/eval/'))
    const previews = evaluations.filter(item => item.method === 'agents/eval/preview')
    const starts = evaluations.filter(item => item.method === 'agents/eval/start')
    assert.equal(previews.length, 2)
    assert.equal(starts.length, 0)
    if (!scenario.previewed) continue
    assert.deepEqual(evaluations.slice(0, 2).map(item => item.method), ['agents/eval/preview', 'agents/eval/preview'])
    const preflight = JSON.parse(readFileSync(join(output, '09-variants-preflight.json'), 'utf8'))
    assert.deepEqual(preflight.runs, [{ id: leftId, inputsSha256: 'a'.repeat(64) }, { id: rightId, inputsSha256: 'b'.repeat(64) }])
  }
  requests.length = 0
  await assert.rejects(execute(process.execPath, [join(program, 'tests/research-journeys.mts'),
    '--target', join(root, 'target-4.json'), '--output', join(evidence, 'blocked-09'), '--journey', '09'], { timeout: 15_000 }),
  error => error.code === 2)
  assert.equal(requests.length, 0, '没有正式交接时旧入口不得请求平台')
})
