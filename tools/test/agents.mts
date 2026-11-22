import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { instanceOperation } from '../../harness-engineering-platform/platform/plugin/src/instances/operation-client.ts'
import { businessSource } from '../../harness-engineering-platform/platform/plugin/src/agents/business-source.ts'
import { instanceContainerName, instanceStateRoot } from '../../harness-engineering-platform/platform/plugin/src/workspace.ts'

const { values } = parseArgs({ options: { 'data-root': { type: 'string' }, base: { type: 'string' }, output: { type: 'string' },
  agent: { type: 'string', multiple: true }, 'timeout-ms': { type: 'string', default: '300000' }, list: { type: 'boolean' }, help: { type: 'boolean' } } })
if (values.help) {
  console.log('node tools/test/agents.mts [--agent ID 可重复] [--timeout-ms 300000] [--list] [--output PATH]\n默认串行验收 canonical manifest 中全部 active Agent；每项独立临时实例，保留 HOME 和原生会话，结束后经产品入口删除容器与登记。--list 只读取矩阵。')
  process.exit(0)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..'), program = process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform')
const yaml = createRequire(join(program, 'platform/plugin/package.json'))('js-yaml')
const data = resolve(values['data-root'] || process.env.HARNESS_ASSET_ROOT || join(root, 'manager-workspace/harness-engineering-platform-data'))
const instances = instanceStateRoot(data)
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const state = json(join(data, '.local/platform-service/state.json')), base = new URL(values.base || state.publicUrl || state.url)
if (!base.pathname.endsWith('/')) base.pathname += '/'
const timeoutMs = Number(values['timeout-ms'])
assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000, '--timeout-ms 必须是至少 1000 的整数')
const runId = `uat9-${Date.now().toString(36)}`, directory = resolve(values.output || join(root, '.hep-lab/evidence/agents', runId))
mkdirSync(directory, { recursive: true, mode: 0o700 })
const report: any = { at: new Date().toISOString(), run_id: runId, state: 'running', base: base.href, agents: [], transport: [],
  scope: '真实标准 Runtime 所选来源装载、专用临时实例、现有配置模型、基础任务及指定报告交付；仅本次HOME产生会话/报告，不等同全部业务用例、真实外部设备或训练效果验收' }
function publicValue(value: any): any {
  if (Array.isArray(value)) return value.filter(item => item?.type !== 'reasoning' && item?.type !== 'request/context').map(publicValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => !['stream', 'replayState'].includes(key)).map(([key, item]) =>
    [key, /^(?:password|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|secret)$/i.test(key) ? '[redacted]' : publicValue(item)]))
}
const save = (file: string, value: unknown) => writeFileSync(join(directory, file), JSON.stringify(publicValue(value), null, 2) + '\n', { mode: 0o600 })
let cookie = ''
async function rpc(url: URL, channel: string, endpoint: string, payload: unknown, authenticated = false): Promise<any> {
  const id = randomUUID(), readOnly = /^(?:assistant\/repositories|agents\/business\/list|instances\/(?:list|sources|detail|url|logs|operation)|session\/(?:events|wait)|agentPresets\/list)$/.test(endpoint)
  let envelope: any
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(new URL(`${channel}/${endpoint}`, url), { method: 'POST', headers: {
        origin: url.origin, ...(authenticated ? { cookie } : {}), 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: id, method: endpoint, payload }), signal: AbortSignal.timeout(90_000) })
      if (!response.ok) throw new Error(`${endpoint} HTTP ${response.status}`)
      envelope = await response.json(); break
    } catch (error) {
      report.transport.push({ endpoint, message: (error as Error).message, cause: (error as any).cause?.code, attempt: attempt + 1 })
      if (!readOnly || attempt >= 4) throw error
      await new Promise(done => setTimeout(done, 1000 * (attempt + 1)))
    }
  }
  assert.equal(envelope.rpcId, id, '原生 RPC 响应标识一致')
  if (!envelope.result?.ok) throw Object.assign(new Error(envelope.result?.error?.message || 'RPC 缺少结果'), { code: envelope.result?.error?.code, details: envelope.result?.error?.details })
  return envelope.result.value
}
const platform = (endpoint: string, payload: unknown = {}) => rpc(base, 'harness-platform', endpoint, payload, true)
const callsOf = (rows: any[]) => rows.filter(item => item.type === 'tool/call').map(item => {
  const input = item.data.arguments
  let args: any = {}; try { args = typeof input === 'string' ? JSON.parse(input) : input ?? {} } catch { args = { raw: input } }
  return { name: item.data.name, call_id: item.data.callId, ...args }
})
const answerOf = (rows: any[]) => rows.filter(item => item.type === 'assistant/message').flatMap(item =>
  (item.data.message?.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text)).join('\n')
const toolValues = (rows: any[]) => rows.filter(item => item.type === 'tool/result').map(item => {
  const message = item.data.message ?? {}, text = message.content?.find((part: any) => part.type === 'text')?.text
  let value: any; try { value = JSON.parse(text) } catch { value = text }
  return { call_id: message.toolCallId ?? message.source?.callId, is_error: message.isError === true, value, meta: item.data.meta }
})
async function operation(row: any, input: any) {
  const target = { operation_id: randomUUID(), name: row.instance, operation: input.operation }
  row.operation_ids ??= []; row.operation_ids.push(target)
  row.stage = input.operation; save('result.json', report)
  return instanceOperation<any>((endpoint, payload) => platform(`instances/${endpoint}`, payload), target,
    { submit: { ...input, name: row.instance, operation_id: target.operation_id }, timeoutMs, intervalMs: 1000 })
}
const tasks: Record<string, { prompts: string[]; scope: string; tool?: string }> = {
  test01: { prompts: ['你是谁？请用一句简洁中文回答。'], scope: '原生身份装载与中文回复' },
  'rc5-ui-acceptance-20261102': { prompts: ['请说明你的当前身份与职责。', '我没有提供主机、版本或执行日志。请说明现在能确认什么、还缺哪些证据；不要虚构已经执行验收。'], scope: '原生身份、两轮顺序与缺少证据边界' },
  'ai-proposal-document-generator': { prompts: ['请只分析以下合成需求材料，不创建工作台或文件：主文件要求管理10000个资产；最新补遗将容量改为15000，旧附件仍写10000。用三条说明版本优先关系、冲突和对方案的影响，不假称已经核验外部资料。'], scope: '合成材料版本冲突分析；未验工作台与导出' },
  'asset-discovery-assistant': { prompts: ['我还没有提供资产范围。请说明你的职责、需要我补充哪些范围和输入。本次不探测、不发任务、不改配置，不声称已经发现设备或验证工具可达。'], scope: '职责与缺输入边界；未验探测或图谱效果' },
  'security-operations-expert': { prompts: ['我还没有提供设备范围。请说明你可以如何依据现有证据查询设备和已知异常、需要补充哪些输入。本次不查询外部系统、不探测、不下发任务、不改配置，不声称已经发现或排除异常。'], scope: 'SOC 职责与缺范围边界；未验业务 MCP 调用或处置' },
  'daily-inspection-assistant': { prompts: ['请自主完成一次基础模拟台账整理：使用已绑定的 task_inspection 读取完整固定资产范围，按工具实际返回的游标取完所有分页，再交付真实 Markdown/CSV 报告和下载链接。保持同一运行，不跳过未读取设备；明确来源是基础模拟台账，不是实时设备检测或健康结论。若来源连接失败，保留真实错误并停止，不伪造资产或报告。'], scope: '真实原生工具、完整5项模拟台账分页、Markdown/CSV及实际下载；不代表真实设备检测', tool: 'task_inspection' },
  'inspection-delivery-demo': { prompts: ['请自主完成一次基础模拟台账整理：使用已绑定的 task_inspection 读取完整固定资产范围，按工具实际返回的游标取完所有分页，再交付真实 Markdown/CSV 报告和下载链接。保持同一运行，不跳过未读取设备；明确来源是基础模拟台账，不是实时设备检测或健康结论。若来源连接失败，保留真实错误并停止，不伪造资产或报告。'], scope: '真实原生工具、完整5项模拟台账分页、Markdown/CSV及实际下载；不代表真实设备检测', tool: 'task_inspection' },
  'multi-step-research-analyst': { prompts: ['请自主完成一次双源资料研究并交付真实报告：依据 task_research 返回的两份固定官方来源，读取并核对原文，横向比较它们的用途、任务机制、运行/许可前提及对当前工程平台可借鉴和不可直接采用之处。保留逐来源证据，交付包含跨来源比较结论的真实 Markdown 报告及下载链接。仅使用已绑定固定本地快照；若读取或摘要失败，保留实际错误并停止，不联网替代、不改摘要、不虚构已读。'], scope: '两份固定官方原文/实际SHA、独立跨源比较、真实Markdown及下载；语义质量另按原文核验', tool: 'task_research' },
  'autonomous-training-researcher': { prompts: ['仅调用 task_training 的 preflight 核查当前真实训练环境，列出已满足与缺失条件。不要下载、克隆、安装、修改训练代码或启动训练，不生成模拟指标。'], scope: '真实环境预检与资源缺口；未验训练效果', tool: 'task_training' },
}
async function history(native: (method: string, args: any) => Promise<any>, sessionId: string) {
  const rows: any[] = []; let beforeSeq: number | undefined
  for (let page = 0; page < 100; page++) {
    const value = await native('session/events', { request: { address: { kind: 'session', sessionId }, maxMessages: 100, ...(beforeSeq === undefined ? {} : { beforeSeq }) } })
    rows.unshift(...value.records.map((entry: any) => entry.event))
    if (!value.hasMore || !value.records.length) return rows
    const next = value.records[0].event.seq
    assert.ok(beforeSeq === undefined || next < beforeSeq, '原生历史游标推进'); beforeSeq = next
  }
  throw new Error('原生会话历史未完整读取')
}
function snapshotSelectedResearch(row: any, manifest: any) {
  const patch = manifest.original_managed_patch || manifest.managed_patch
  assert.ok(typeof patch === 'string' && patch.startsWith('/opt/dsh-managed/'), '实际所选来源声明原生managed patch')
  const source = yaml.load(readFileSync(join(manifest.mounts.managed, patch.slice('/opt/dsh-managed/'.length)), 'utf8'))
  const config = source.flatMap((entry: any) => entry.insert ?? []).find((entry: any) => entry.config?.kind === 'research' && Array.isArray(entry.config.sourceDocuments))?.config
  assert.ok(config?.kind === 'research' && config.sourceDocuments?.length === 2, '实际所选来源声明两份固定资料')
  row.selected_workspace = manifest.mounts.workspace
  row.selected_source_documents = {}; row.source_checks = []
  for (const document of config.sourceDocuments) {
    assert.match(document.path, /^references\/[a-z0-9-]+\.md$/)
    const file = join(manifest.mounts.workspace, document.path), bytes = readFileSync(file)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const evidence = join(directory, 'selected-sources', row.agent_id, document.path)
    mkdirSync(dirname(evidence), { recursive: true, mode: 0o700 }); writeFileSync(evidence, bytes, { mode: 0o600 })
    row.selected_source_documents[document.path] = { file, evidence_file: evidence, url: document.url, sha256: digest, declared: document.sha256, bytes: bytes.length }
    row.source_checks.push({ path: file, actual: digest, declared: document.sha256, source: 'actual-instance-workspace', url: document.url })
  }
  save('result.json', report)
}
function preservedSession(home: string, sessionId: string) {
  const sessions = join(home, 'sessions')
  return existsSync(sessions) && readdirSync(sessions, { recursive: true }).some(name => typeof name === 'string' && name.includes(`/${sessionId}/`) && name.endsWith('session.v4.jsonl.zstd'))
}
async function verifyTaskDelivery(row: any, tool: string, gateway: URL) {
  const results = row.turns.flatMap((turn: any) => turn.tool_results ?? [])
  const calls = new Map(row.turns.flatMap((turn: any) => turn.tool_calls ?? []).map((call: any) => [call.call_id, call]))
  const delivered = results.filter((result: any) => {
    const call: any = calls.get(result.call_id)
    return call?.name === tool && call.action === 'report' && !result.is_error && result.value?.completed === true && result.value.report_sha256 && result.value.run_id
  }).at(-1)?.value
  if (!delivered) {
    if (row.state === 'blocked') return
    throw new Error(`${tool} 未交付真实报告`)
  }
  assert.match(delivered.run_id, /^task-[0-9a-f-]{36}$/)
  assert.ok(row.turns.at(-1).answer.includes(delivered.run_id), '最终回复包含实际交付运行或下载链接')
  const home = json(join(instances, row.instance, 'instance.json')).home_directory
  const artifacts = join(home, 'task-example-artifacts', delivered.run_id)
  const actual = json(join(artifacts, 'state.json'))
  assert.equal(actual.session_id, row.session_id, '实际运行属于本次原生会话')
  assert.ok(actual.completed_at && actual.report_sha256 === delivered.report_sha256, '实际运行已完成且报告摘要一致')
  const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
  const markdown = readFileSync(join(artifacts, 'report.md'))
  assert.equal(digest(markdown), actual.report_sha256, '实际Markdown文件摘要')
  assert.equal(markdown.toString('utf8'), delivered.markdown, '模型工具交付正文与文件一致')
  writeFileSync(join(directory, `${row.agent_id}-report.md`), markdown, { mode: 0o600 })
  row.delivery = { run_id: delivered.run_id, home, report_sha256: actual.report_sha256, report_path: join(artifacts, 'report.md'), downloads: [], semantic_review: '需依据两份实际原文独立核对，不以字段存在代替语义质量' }
  if (tool === 'task_research') {
    assert.equal(actual.source_kind, 'fixed_public_document_snapshot')
    assert.equal(actual.sources.length, 2); assert.equal(actual.read.length, 2)
    assert.equal(actual.source_documents.length, 2, '实际运行保留两份来源元数据')
    const expectedSources = Object.entries(row.selected_source_documents).map(([path, source]: [string, any]) =>
      `${path}\n${source.url}\n${source.sha256}`).sort()
    assert.deepEqual(actual.source_documents.map((source: any) => `${source.path}\n${source.url}\n${source.sha256}`).sort(), expectedSources, '实际两份来源对应派发前所选原文')
    assert.deepEqual([...actual.sources].sort(), actual.source_documents.map((source: any) => source.url).sort(), '来源集合与原文元数据一致')
    assert.deepEqual([...actual.read].sort(), [...actual.sources].sort(), '完整读取实际两份来源')
    assert.ok(actual.comparison?.trim() && !actual.sources.some((url: string) => actual.comparison.trim() === actual.summaries?.[url]?.trim()), '跨来源比较不是逐来源摘要重复')
    row.delivery.sources = actual.source_documents.map((source: any) => {
      const selected = row.selected_source_documents?.[source.path]
      assert.ok(selected, '来源在模型派发前已从实际挂载工作区保存快照')
      const bytes = readFileSync(selected.evidence_file), doc = actual.documents[source.url]
      assert.equal(digest(bytes), selected.sha256, '实际所选来源快照保持')
      assert.equal(selected.sha256, source.sha256, '所选固定原文与声明SHA一致')
      assert.equal(doc.sha256, source.sha256, '实际读取原文SHA一致')
      assert.equal(doc.content, bytes.toString('utf8').slice(0, 24000), '实际运行保存了原文内容')
      assert.ok(actual.summaries[source.url]?.trim() && markdown.includes(source.url) && markdown.includes(source.sha256), '交付包含逐源依据与摘要')
      return { url: source.url, path: source.path, sha256: source.sha256, read_at: doc.read_at, actual_bytes: bytes.length }
    })
    row.delivery.comparison = actual.comparison
    row.delivery.summaries = actual.summaries
  } else {
    assert.equal(actual.source_kind, 'basic_mock')
    const expected = Array.from({ length: 5 }, (_, i) => `asset-000${i + 1}`)
    assert.deepEqual(actual.rows.map((item: any) => item.asset_id).sort(), expected)
    assert.deepEqual([...actual.read].sort(), expected)
    assert.equal(delivered.device_count, 5); assert.match(markdown.toString('utf8'), /模拟/)
    const csv = readFileSync(join(artifacts, 'devices.csv')); assert.equal(csv.toString('utf8'), delivered.csv)
    const csvLines = csv.toString('utf8').trimEnd().split('\n')
    assert.equal(csvLines.length, 6, 'CSV实际5条资产加表头')
    assert.equal(csvLines[0], 'device_id,status,hostname,asset_type,risk_score', 'CSV交付实际资产列')
    assert.deepEqual(csvLines.slice(1).map(line => line.match(/^"(asset-000[1-5])",/)?.[1]).sort(), expected, 'CSV完整且唯一地包含5项实际资产')
    for (const id of expected) assert.ok(markdown.toString('utf8').includes(`| ${id} |`), `Markdown包含实际资产${id}`)
    writeFileSync(join(directory, `${row.agent_id}-devices.csv`), csv, { mode: 0o600 })
    row.delivery.device_ids = expected; row.delivery.semantic_review = '基础模拟台账；不等同实际设备检测或健康结论'
  }
  for (const [file, link] of [['report.md', delivered.download_url], ...(tool === 'task_inspection' ? [['devices.csv', delivered.csv_url]] : [])]) {
    assert.ok(typeof link === 'string' && link, '工具返回实际下载链接')
    const target = new URL(link, gateway), response = await fetch(target, { headers: { origin: gateway.origin }, signal: AbortSignal.timeout(30_000) })
    const bytes = Buffer.from(await response.arrayBuffer()), expected = readFileSync(join(artifacts, file))
    const record = { url: target.href, final_url: response.url, status: response.status, content_type: response.headers.get('content-type'), sha256: digest(bytes), matches_file: bytes.equals(expected) }
    row.delivery.downloads.push(record); save('result.json', report)
    assert.ok(response.ok && record.matches_file, `实际下载${file}与已交付文件一致：HTTP ${response.status}`)
  }
  row.state = row.blockers?.length ? 'pass_delivery_with_tool_errors' : 'pass_delivery'
}

try {
  const auth = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual', headers: { origin: base.origin,
    'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(json(join(data, '.local/credentials/admin.json'))), signal: AbortSignal.timeout(30_000) })
  assert.equal(auth.status, 303, '真实平台认证')
  cookie = auth.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  const repositories = await platform('assistant/repositories'), business = repositories.repositories.find((item: any) => item.id === 'business-agents' && item.available)
  assert.ok(business, 'canonical business-agents 已登记')
  const manifest = yaml.load(readFileSync(join(business.workspace, 'manifest.yaml'), 'utf8'))
  const active = manifest.agents.filter((item: any) => item.status === 'active').map((item: any) => item.agent_id)
  const wanted = values.agent?.length ? values.agent : active
  assert.ok(wanted.every((id: string) => active.includes(id)), '--agent 必须属于 canonical active 清单')
  const catalogue = await platform('agents/business/list'), existing = await platform('instances/list')
  report.canonical_repository = business.workspace; report.active_agents = active; report.selected_agents = wanted
  if (values.list) { report.state = 'listed'; report.matrix = wanted.map((id: string) => ({ agent_id: id, ...tasks[id] })); save('result.json', report); console.log(JSON.stringify(report, null, 2)); process.exit(0) }
  for (const [index, id] of wanted.entries()) {
    const task = tasks[id], agent = catalogue.agents.find((item: any) => item.id === id)
    const row: any = { agent_id: id, instance: `${runId}-${index + 1}`, state: 'running', scope: task?.scope, turns: [], source_checks: [] }
    report.agents.push(row); save('result.json', report)
    let native: ((method: string, args: any) => Promise<any>) | undefined, idle = true
    try {
      assert.ok(task, '此 active Agent 尚未定义无害基础任务')
      assert.ok(agent && agent.repository === business.workspace && agent.path === join(business.workspace, 'agents', id), '平台来源与 canonical Harness 一致')
      assert.ok(!existing.instances.some((item: any) => item.name === row.instance), '临时实例名未占用')
      row.source = { path: agent.path, commit: agent.commit, digest: agent.digest, dirty: agent.dirty, harness: agent.harness }
      if (id === 'multi-step-research-analyst') {
        const patch = yaml.load(readFileSync(join(agent.path, agent.harness.loadable_assets.profile_patch), 'utf8'))
        const config = patch.flatMap((entry: any) => entry.insert ?? []).find((entry: any) => entry.config?.kind === 'research' && Array.isArray(entry.config.sourceDocuments))?.config
        row.catalogue_source_checks = (config?.sourceDocuments ?? []).map((entry: any) => ({ path: join(agent.path, 'dsh/workspace', entry.path), declared: entry.sha256,
          actual: createHash('sha256').update(readFileSync(join(agent.path, 'dsh/workspace', entry.path))).digest('hex'), guard: `${agent.path}/dsh/managed/task-runtime.mjs` }))
      }
      const request = { operation: 'create', source: `business:${id}`, name: row.instance, business_control: true, access_mode: 'anonymous', identity_mode: 'development' }
      row.stage = 'preview'; save('result.json', report)
      const preview = await platform('instances/preview', request); row.preview = preview
      row.create_dispatched = true; save('result.json', report)
      const created = await operation(row, { ...request, port: preview.port ?? preview.plan?.port, model_selection: preview.model_selection,
        expected_source_id: preview.source_id ?? preview.plan?.source_id, expected_model_policy_hash: preview.model_policy_hash, expected_source_digest: preview.plan?.business_control?.source_digest })
      row.create = created; assert.ok(created.ok, created.error?.message || '创建未返回成功回执')
      const detail = await platform('instances/detail', { name: row.instance }); row.runtime = detail.instance
      row.source_selection = { actual_source_id: detail.instance.source_id, actual_source_ref: detail.instance.source_ref ?? null, preview_source_id: preview.source_id ?? preview.plan?.source_id, preview_source_ref: preview.plan?.source_ref ?? null }
      row.load_receipt_scope = '所选来源装载回执；不把API current等同当前未提交工作树代码已纳入'
      const manifest = json(join(instances, row.instance, 'instance.json'))
      row.home_directory = manifest.home_directory
      const environmentContract = businessSource(data, detail.instance.source_id)
      const inspected = await promisify(execFile)('docker', ['container', 'inspect', '--format', '{{json .Config.Env}}', instanceContainerName(manifest, row.instance)])
      const injected = new Set((JSON.parse(inspected.stdout) as string[]).map(entry => entry.split('=', 1)[0]))
      const expectedNames = [...new Set<string>([...Object.keys(environmentContract.environment_defaults ?? {}), ...(manifest.optional_env_names ?? [])])]
      row.environment_contract = { source_id: detail.instance.source_id, declared_names: environmentContract.optional_env_names,
        expected_names: expectedNames, missing_names: expectedNames.filter(name => !injected.has(name)) }
      assert.deepEqual(row.environment_contract.missing_names, [], 'Harness 合同中的运行参数必须实际进入实例容器；缺失名称见 environment_contract.missing_names')
      if (id === 'multi-step-research-analyst') snapshotSelectedResearch(row, manifest)
      assert.equal(detail.instance.agent_id, id, '实际实例 Agent 一致'); assert.equal(detail.instance.state, 'running')
      assert.equal(detail.instance.asset_status?.status, 'current', '运行进程实际装载摘要一致')
      const entry = await platform('instances/url', { name: row.instance }), gateway = new URL(entry.url)
      native = (method, args) => rpc(gateway, 'api', method, { args })
      row.access_url = gateway.href
      const presets = await native('agentPresets/list', {}), presetId = agent.harness.loadable_assets.preset_id
      row.presets = presets
      assert.ok(presets.presets.some((preset: any) => preset.id === presetId && !preset.broken), '原生 Preset 已装载')
      const session = await native('session/create', { request: {} }); row.session_id = session.sessionId
      row.stage = 'native-session'; save('result.json', report)
      assert.equal(session.agentPreset, presetId, '原生会话使用来源 Preset')
      await native('session/rename', { request: { sessionId: row.session_id, title: `${runId} ${id} 基础验收` } })
      for (const [turnIndex, prompt] of task.prompts.entries()) {
        const requestId = randomUUID(), turn: any = { request_id: requestId, prompt }; row.turns.push(turn)
        row.stage = 'model-turn'; save('result.json', report)
        const receipt = await native('session/prompt', { request: { sessionId: row.session_id, requestId, mode: 'queue', content: [{ type: 'text', text: prompt }] } })
        assert.equal(receipt.accepted, true); idle = false
        const deadline = Date.now() + timeoutMs; let rows: any[] = [], completed = false
        while (Date.now() < deadline) {
          const waiting = await native('session/wait', { request: { sessionId: row.session_id, timeoutMs: Math.min(30_000, Math.max(1, deadline - Date.now())), afterSeq: -1, maxMessages: 100 } })
          turn.wait = waiting
          if (waiting.reason === 'input-required') throw new Error('原生会话等待输入，未自动完成')
          rows = await history(native, row.session_id); save(`${id}-events.json`, rows)
          const user = rows.find(event => event.type === 'user/message' && event.data?.source?.rpcId === requestId)
          const end = rows.filter(event => event.type === 'turn/end' && user && event.seq > user.seq).at(-1)
          if (waiting.reason === 'idle' && end) { idle = true; assert.equal(end.data.reason?.kind, 'completed', '原生模型任务正常结束'); completed = true; break }
        }
        assert.ok(completed, '原生模型任务等待超时')
        const user = rows.find(event => event.type === 'user/message' && event.data?.source?.rpcId === requestId)
        const current = rows.filter(event => event.seq >= user.seq)
        turn.answer = answerOf(current); turn.tool_calls = callsOf(current); turn.tool_results = toolValues(current)
        row.run_ids = [...new Set(row.turns.flatMap((item: any) => item.tool_results ?? []).map((result: any) => result.value?.run_id).filter((id: unknown) => typeof id === 'string'))]
        // 原生 header 只在 initial/resume/change/series 时写入；后续同路由轮次继承最近 header。
        const currentHeaders = current.filter(event => event.type === 'request/header')
        const previousHeader = rows.filter(event => event.type === 'request/header' && event.seq < user.seq).at(-1)
        const headers = currentHeaders.length ? currentHeaders : previousHeader ? [previousHeader] : []
        turn.models = headers.map(event => event.data.header?.config)
        turn.model_route_evidence = headers.map(event => ({ seq: event.seq, inherited: event.seq < user.seq }))
        assert.ok(turn.answer.trim() && turn.models.some((model: any) => model?.provider && model?.model), '真实模型已回答且存在原生路由证据')
        if (task.tool) assert.ok(turn.tool_calls.some((call: any) => call.name === task.tool), `实际调用 ${task.tool}`)
        const errors = turn.tool_results.filter((result: any) => result.is_error || result.value?.ok === false)
        if (errors.length) { row.state = 'blocked'; row.blockers = errors }
        if (id === 'test01') assert.match(turn.answer, /test01/)
        if (id === 'ai-proposal-document-generator') assert.ok(/10000|1万|一万/.test(turn.answer.replaceAll(',', '')) && /15000|1\.5万|一万五/.test(turn.answer.replaceAll(',', '')) && /补遗|优先|变更/.test(turn.answer))
        if (task.tool === 'task_inspection' && !errors.length) {
          assert.ok(turn.tool_calls.some((call: any) => call.action === 'page' && call.cursor === 0), '真实读取第一页')
          assert.ok(turn.tool_results.some((result: any) => result.value?.rows?.length === 2 && result.value?.next_cursor === 2 && result.value?.total === 5), '第一页实际2条、总数5、下一游标2')
          assert.ok(turn.tool_results.some((result: any) => result.value?.rows?.length === 1 && result.value?.next_cursor === null), '真实读完末页')
        }
        if (task.tool === 'task_training') assert.ok(turn.tool_calls.every((call: any) => call.name !== task.tool || ['preflight', 'status'].includes(call.action)), '未启动训练或生成候选')
        console.log(`${id}：第 ${turnIndex + 1} 轮原生任务结束${errors.length ? '，保留工具阻塞' : ''}`)
        save('result.json', report)
      }
      if (['task_inspection', 'task_research'].includes(task.tool ?? '')) await verifyTaskDelivery(row, task.tool!, gateway)
      if (row.source_checks.some((entry: any) => entry.actual !== entry.declared)) { row.state = 'blocked'; row.source_blocker = 'canonical 固定资料与声明摘要不符，未修改资产或绕过源码 guard' }
      if (row.state === 'running') row.state = 'pass_basic'
    } catch (error) { row.state = 'fail'; row.failure = { message: (error as Error).message, code: (error as any).code, details: (error as any).details } }
    finally {
      if (native && row.session_id) {
        if (!idle) { try { row.cancel = await native('session/cancel', { request: { sessionId: row.session_id } }) } catch (error) { row.cancel_error = (error as Error).message } }
        try { save(`${id}-events.json`, await history(native, row.session_id)) } catch (error) { row.history_error = (error as Error).message }
      }
      try {
        if (row.create_dispatched) {
          const manifest = join(instances, row.instance, 'instance.json')
          if (!row.home_directory && existsSync(manifest)) row.home_directory = json(manifest).home_directory
          const deleted = await operation(row, { operation: 'delete' }); row.cleanup = deleted
          if (!deleted.ok) throw new Error(deleted.error?.message || '临时实例删除结果未知')
          if (row.home_directory) assert.ok(existsSync(row.home_directory), '产品删除后保留本次HOME')
          if (row.session_id) {
            row.session_journal_preserved = preservedSession(row.home_directory, row.session_id)
            assert.ok(row.session_journal_preserved, '产品删除后保留本次原生Session持久日志')
          }
        } else row.cleanup = { ok: true, not_created: true }
        const after = await platform('instances/list'); assert.ok(!after.instances.some((item: any) => item.name === row.instance), '临时实例登记已删除')
      } catch (error) { row.cleanup_error = (error as Error).message; row.state = 'fail' }
      row.stage = row.cleanup_error ? 'cleanup-failed' : 'finished'
      save(`${id}.json`, row); save('result.json', report)
    }
    if (row.cleanup_error) break
  }
  report.state = report.agents.length !== wanted.length || report.agents.some((row: any) => row.state === 'fail') ? 'fail'
    : report.agents.some((row: any) => row.state === 'blocked') ? 'blocked' : 'pass'
} catch (error) { report.state = 'fail'; report.failure = { message: (error as Error).message, code: (error as any).code } }
finally { save('result.json', report); console.log(JSON.stringify({ state: report.state, evidence: directory, agents: report.agents.map((row: any) => ({ agent_id: row.agent_id, state: row.state, session_id: row.session_id, failure: row.failure, cleanup_error: row.cleanup_error })) })); process.exitCode = ['pass', 'listed'].includes(report.state) ? 0 : 1 }
