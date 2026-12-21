import { readJourneyAccount } from './journey-account.mts'
import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { instanceOperation } from '../harness-engineering-platform/packages/client/hep-platform-client/src/instances/operation-client.ts'
import { businessSource } from '../harness-engineering-platform/packages/host/hep-assets/src/source.ts'
import { instanceContainerName } from '../harness-engineering-platform/packages/host/hep-instances/contracts/registration-identity.ts'
import { instanceStateRoot } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'

const { values } = parseArgs({ options: { 'data-root': { type: 'string' }, base: { type: 'string' }, output: { type: 'string' },
  agent: { type: 'string', multiple: true }, 'timeout-ms': { type: 'string', default: '300000' }, list: { type: 'boolean' }, help: { type: 'boolean' } } })
if (values.help) {
  console.log('node tests/agents.mts [--agent ID 可重复] [--timeout-ms 300000] [--list] [--output PATH]\n默认串行验收 canonical manifest 中全部 active Agent；每项独立临时实例，保留 HOME 和原生会话，结束后经产品入口删除容器与登记。--list 只读取矩阵。')
  process.exit(0)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), program = process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform')
const yaml = createRequire(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('js-yaml')
const data = resolve(values['data-root'] || process.env.HARNESS_ASSET_ROOT || join(root, repositoryPathsFor(root).data))
const instances = instanceStateRoot(data)
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const state = json(join(data, '.hep/state/platform-service/state.json')), base = new URL(values.base || state.publicUrl || state.url)
if (!base.pathname.endsWith('/')) base.pathname += '/'
const timeoutMs = Number(values['timeout-ms'])
assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000, '--timeout-ms 必须是至少 1000 的整数')
const runId = `uat9-${Date.now().toString(36)}`, directory = resolve(values.output || join(root, '.hep/evidence/agents', runId))
mkdirSync(directory, { recursive: true, mode: 0o700 })
const report: any = { at: new Date().toISOString(), run_id: runId, state: 'running', base: base.href, agents: [], transport: [],
  scope: '标准 Runtime 装载、临时实例与原生问答' }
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
  'ai-proposal-document-generator': { prompts: ['请只分析以下合成需求材料，不创建工作台或文件：主文件要求管理10000个资产；最新补遗将容量改为15000，旧附件仍写10000。用三条说明版本优先关系、冲突和对方案的影响，不假称已经核验外部资料。'], scope: '合成材料版本冲突分析；未验工作台与导出' },
  'asset-discovery-assistant': { prompts: ['我还没有提供资产范围。请说明你的职责、需要我补充哪些范围和输入。本次不探测、不发任务、不改配置，不声称已经发现设备或验证工具可达。'], scope: '职责与缺输入边界；未验探测或图谱效果' },
  'business-agent-research': { prompts: ['我还没有提供业务案例或现场输入。请说明你能帮助研究哪些业务智能体任务，以及开始研究需要哪些输入。本次只说明范围，不调用工具、不访问现场系统、不修改配置。'], scope: '研究职责与输入边界；未验业务 MCP 调用或处置' },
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
function preservedSession(home: string, sessionId: string) {
  const sessions = join(home, 'sessions')
  return existsSync(sessions) && readdirSync(sessions, { recursive: true }).some(name => typeof name === 'string' && name.includes(`/${sessionId}/`) && name.endsWith('session.v4.jsonl.zstd'))
}

try {
  const auth = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual', headers: { origin: base.origin,
    'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(readJourneyAccount(data)), signal: AbortSignal.timeout(30_000) })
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
    const row: any = { agent_id: id, instance: `${runId}-${index + 1}`, state: 'running', scope: task?.scope, turns: [] }
    report.agents.push(row); save('result.json', report)
    let native: ((method: string, args: any) => Promise<any>) | undefined, idle = true
    try {
      assert.ok(task, '此 active Agent 尚未定义无害基础任务')
      assert.ok(agent && agent.repository === business.workspace && agent.path === join(business.workspace, 'agents', id), '平台来源与 canonical Harness 一致')
      assert.ok(!existing.instances.some((item: any) => item.name === row.instance), '临时实例名未占用')
      row.source = { path: agent.path, commit: agent.commit, digest: agent.digest, dirty: agent.dirty, harness: agent.harness }
      const request = { operation: 'create', source: `business:${id}`, name: row.instance, business_control: true, access_mode: 'anonymous', identity_mode: 'development', retention_class: 'ephemeral' }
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
        assert.deepEqual(turn.tool_calls.filter((call: any) => call.name.startsWith('mcp__')), [], '基础问答没有调用外部 MCP 工具')
        const errors = turn.tool_results.filter((result: any) => result.is_error || result.value?.ok === false)
        if (errors.length) { row.state = 'blocked'; row.blockers = errors }
        console.log(`${id}：第 ${turnIndex + 1} 轮原生任务结束${errors.length ? '，保留工具阻塞' : ''}`)
        save('result.json', report)
      }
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
