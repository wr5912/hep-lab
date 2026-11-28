import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createEphemeralAgent } from './ephemeral-agent.mts'

const { values } = parseArgs({ options: {
  'data-root': { type: 'string' }, base: { type: 'string' }, output: { type: 'string' },
  'timeout-ms': { type: 'string', default: '600000' }, agent: { type: 'string' },
  'write-fixture': { type: 'boolean', default: false },
  'reasoning-effort': { type: 'string' },
  instance: { type: 'string' }, 'preserve-session': { type: 'string' },
  incident: { type: 'string' },
  'resume-session': { type: 'string' },
  'schedule-session': { type: 'string' },
  help: { type: 'boolean' },
} })
if (values.help) {
  console.log('--instance NAME --schedule-session ID：在指定已有会话中将唯一自动研判任务改为每隔 2 分钟，从现在开始，核对原生编辑回执、北京时间与持久化结果；会实际修改该任务。')
  console.log('tools/with-env.sh node tools/test/assistant.mts [--agent ID] [--write-fixture] [--reasoning-effort low] [--instance NAME --preserve-session ID] [--incident INC-YYYYMMDD-NNNNNN --resume-session ID] [--instance NAME --schedule-session ID] [--timeout-ms 600000] [--data-root PATH] [--base URL] [--output PATH]\n默认新建专用原生管理会话，核对业务 Harness、MCP 目录和缺失实例错误。--reasoning-effort 通过原生模型选择调整本次新管理会话，并按原生行为保存管理默认；模型路由取当前原生默认。--write-fixture 在新临时 Harness 中验收单个文件。--instance 在已有 SOC 实例中新建专用会话执行一次常规巡检；--incident 改为真实威胁研判，包含认领、取证和结果回写，须使用已授权事件。--resume-session 只读核验指定事件的已有研判会话，不重新派发任务。业务模式保留实例模型与既有会话历史；--preserve-session 核对指定旧会话的历史前缀。')
  process.exit(0)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const data = resolve(values['data-root'] || process.env.HARNESS_ASSET_ROOT || join(root, 'manager-workspace/harness-engineering-platform-data'))
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const state = read(join(data, '.local/platform-service/state.json'))
const base = new URL(values.base || state.publicUrl || state.url)
if (!base.pathname.endsWith('/')) base.pathname += '/'
const timeoutMs = Number(values['timeout-ms'])
assert.ok(!values['write-fixture'] || !values.agent, '--write-fixture 使用本次生成的临时智能体，不应指定 --agent')
values.agent ??= 'daily-inspection-assistant'
assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000, '--timeout-ms 必须是至少 1000 的整数')
assert.match(values.agent!, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, '--agent 必须是业务智能体 ID')
assert.ok(!values.instance || !values['write-fixture'], '--instance 与 --write-fixture 不可同时使用')
assert.ok(!values['preserve-session'] || values.instance, '--preserve-session 需要 --instance')
assert.ok(!values['reasoning-effort'] || !values.instance, '--reasoning-effort 仅用于新管理会话')
assert.ok(!values.incident || values.instance && /^INC-\d{8}-\d{6}$/.test(values.incident), '--incident 需要 --instance 和有效事件 ID')
assert.ok(!values['resume-session'] || values.incident, '--resume-session 需要 --instance 和 --incident')
assert.ok(!values['schedule-session'] || values.instance && !values.incident && !values['resume-session'], '--schedule-session 需要 --instance，且不能同时验收威胁研判')
const evidence = resolve(values.output || join(root, '.hep-lab/evidence/assistant', new Date().toISOString().replace(/[:.]/g, '-')))
mkdirSync(evidence, { recursive: true, mode: 0o700 })
const report: any = { at: new Date().toISOString(), base: base.href, state: 'running', checks: [], transport: [], session_id: null, request_id: randomUUID(), scope: values['write-fixture'] ? '真实管理模型、平台读取及临时 Harness 单个文件的创建/编辑/回读/删除；不验证业务任务或外部系统效果' : '真实管理模型、只读平台工具；不验证业务模型任务或外部系统效果' }
const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')
function editFixture(sourceId: string) {
  const marker = randomUUID(), path = `dsh/workspace/assistant-write-e2e-${marker}.md`
  const initial = `# 管理助手文件验收\n\n验收标识：${marker}\n状态：已创建\n`
  const updated = initial.replace('状态：已创建', '状态：已编辑并回读')
  return { source_id: sourceId, path, initial, updated, initial_sha256: digest(initial), updated_sha256: digest(updated) }
}
let fixture: ReturnType<typeof editFixture> | undefined
let ephemeral: ReturnType<typeof createEphemeralAgent> | undefined
let businessWorkspace: string | undefined
let beforeAssets: Record<string, unknown> | undefined
function assetSnapshot(repository: string) {
  const paths = [...new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'agents'], { cwd: repository, encoding: 'utf8' }).split('\0').filter(Boolean))].sort()
  return Object.fromEntries(paths.map(path => {
    const file = join(repository, path)
    if (!existsSync(file)) return [path, null]
    const stat = lstatSync(file)
    return [path, { sha256: digest(stat.isSymbolicLink() ? readlinkSync(file) : readFileSync(file)), mode: stat.mode & 0o777 }]
  }))
}
const secretKey = /^(?:password|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|set-cookie|secret)$/i
const publicValue = (value: any): any => Array.isArray(value) ? value.filter(item => item?.type !== 'reasoning').map(publicValue)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !['stream', 'replayState'].includes(key))
    .map(([key, item]) => [key, secretKey.test(key) ? '[redacted]' : publicValue(item)])) : value
const save = (name: string, value: unknown) => writeFileSync(join(evidence, name), JSON.stringify(publicValue(value), null, 2) + '\n', { mode: 0o600 })
const check = (name: string, ok: unknown, detail?: unknown) => {
  report.checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })
  assert.ok(ok, name)
  console.error(`通过：${name}`)
}
let cookie = ''
let nativeBase = base
async function rpc(channel: string, endpoint: string, payload: unknown): Promise<any> {
  const rpcId = randomUUID()
  let response: Response | undefined
  let envelope: any
  const readOnly = ['assistant/repositories', 'agents/business/list', 'assistant/status', 'session/events', 'session/wait'].includes(endpoint)
  for (let attempt = 0; !response; attempt++) {
    try {
      const target = channel === 'api' ? nativeBase : base
      const received = await fetch(new URL(`${channel}/${endpoint}`, target), {
        method: 'POST', headers: { origin: target.origin, ...(target.origin === base.origin ? { cookie } : {}), 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }), signal: AbortSignal.timeout(90_000),
      })
      if (received.ok) envelope = await received.json()
      response = received
    } catch (error) {
      report.transport.push({ endpoint, attempt: attempt + 1, message: (error as Error).message, cause: (error as any).cause?.code })
      if (!readOnly || attempt >= 4) throw error
      await new Promise(resolveDone => setTimeout(resolveDone, 1000 * (attempt + 1)))
    }
  }
  if (!response.ok) throw new Error(`${channel}/${endpoint} HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`)
  assert.equal(envelope.rpcId, rpcId, '原生 RPC 响应标识与请求一致')
  if (!envelope.result?.ok) throw Object.assign(new Error(envelope.result?.error?.message || 'RPC 缺少结果'), { code: envelope.result?.error?.code })
  return envelope.result.value
}
const platform = (endpoint: string, payload: unknown = {}) => rpc('harness-platform', endpoint, payload)
const native = (endpoint: string, request: unknown) => rpc('api', endpoint, { args: { request } })
async function events(sessionId = report.session_id, address: any = { kind: 'session', sessionId }) {
  const rows: any[] = []
  let beforeSeq: number | undefined
  for (let page = 0; page < 100; page++) {
    const value = await native('session/events', { address, maxMessages: 100, ...(beforeSeq === undefined ? {} : { beforeSeq }) })
    rows.unshift(...value.records.map((record: any) => record.event))
    if (!value.hasMore || !value.records.length) return rows
    const next = value.records[0].event.seq
    assert.ok(beforeSeq === undefined || next < beforeSeq, '原生会话历史游标向前推进')
    beforeSeq = next
  }
  throw new Error('管理助手验收会话历史超过 100 页，证据未完整读取')
}
const argumentsOf = (event: any) => {
  const value = event.data?.arguments
  if (typeof value === 'string') { try { return JSON.parse(value) } catch { return {} } }
  return value || {}
}
const textOf = (event: any) => (event.data?.message?.content || event.data?.content || [])
  .filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n')
let settled = false
let instanceBefore: any
let preservedEvents: any[] | undefined
const instanceIdentity = (instance: any) => ({
  ...Object.fromEntries(['name', 'source_id', 'port', 'home_directory', 'image_id'].map(key => [key, instance[key] ?? null])),
  model_policy_sha256: instance.model_policy?.sha256 ?? null,
  model_default: instance.model_policy?.default ?? null,
})
async function businessInspection() {
  report.scope = values.incident ? '已有 SOC 实例中新建原生会话、真实威胁研判子任务、取证与 SOC 回写、原报告下载' : '已有 SOC 实例中新建原生会话、真实模型与已发布常规巡检组合、原运行报告读回；本地 Mock 不代表外部设备效果'
  report.instance = values.instance
  instanceBefore = instanceIdentity((await platform('instances/detail', { name: values.instance })).instance)
  check('目标是已登记 SOC 实例', instanceBefore.source_id?.split('@')[0] === 'business:security-operations-expert', instanceBefore)
  check('原实例提供真实登记模型摘要与默认选择', /^[a-f0-9]{64}$/.test(instanceBefore.model_policy_sha256) && instanceBefore.model_default?.provider && instanceBefore.model_default?.model)
  const entry = await platform('instances/url', { name: values.instance })
  nativeBase = new URL(entry.url)
  report.business_url = nativeBase.href
  if (values['schedule-session']) return businessSchedule()
  if (values['preserve-session']) {
    preservedEvents = await events(values['preserve-session'])
    report.preserved_session = { id: values['preserve-session'], count: preservedEvents.length, last_seq: preservedEvents.at(-1)?.seq, sha256: digest(JSON.stringify(preservedEvents)) }
    save('preserved-session-before.json', report.preserved_session)
  }
  if (values['resume-session']) {
    report.session_id = values['resume-session']
    report.scope = '只读已派发的原生威胁研判主会话及子任务、SOC 交付结果和原始报告，不重发消息或重跑取证'
    const rows = await events()
    save('events.json', rows)
    check('原会话包含目标事件的研判请求', rows.some(item => item.type === 'user/message' && textOf(item).includes(values.incident!)))
    return verifyThreatAnalysis(rows, Date.now() + timeoutMs)
  }
  const session = await native('session/create', {})
  report.session_id = session.sessionId
  check('新建专用会话且保留原生 SOC Preset', Boolean(session.sessionId) && session.agentPreset === 'security-operations-expert', { session_id: session.sessionId, preset: session.agentPreset })
  await native('session/rename', { sessionId: report.session_id, title: `${values.incident ? '威胁研判 ' + values.incident : '常规巡检'}验收 ${new Date().toISOString()}` })
  const prompt = values.incident ? `${values.incident} 研判这个威胁事件` : '执行一次常规巡检'
  save('task.json', { prompt, request_id: report.request_id, session_id: report.session_id })
  const accepted = await native('session/prompt', { requestId: report.request_id, sessionId: report.session_id, mode: 'queue', content: [{ type: 'text', text: prompt }] })
  check('任务原文由真实业务会话受理', accepted.accepted === true)
  const deadline = Date.now() + timeoutMs
  let rows: any[] = []
  while (Date.now() < deadline) {
    const waiting = await native('session/wait', { sessionId: report.session_id, timeoutMs: Math.min(30_000, Math.max(1, deadline - Date.now())), afterSeq: -1, maxMessages: 100 })
    save('wait.json', waiting)
    rows = await events(); save('events.json', rows)
    report.models = rows.filter(item => item.type === 'request/header').map(item => item.data?.header?.config)
    if (waiting.reason === 'input-required') throw new Error('业务会话等待额外输入，未自动交付；保留原始会话')
    const user = rows.find(item => item.type === 'user/message' && item.data?.source?.rpcId === report.request_id)
    const end = rows.filter(item => item.type === 'turn/end' && user && item.seq > user.seq).at(-1)
    if (waiting.reason === 'idle' && end) {
      settled = true; report.turn_end = end.data
      check('业务模型任务正常结束', end.data?.reason?.kind === 'completed', end.data?.reason)
      break
    }
  }
  check('业务任务在等待范围内结束', settled)
  if (values.incident) return verifyThreatAnalysis(rows, deadline)
  report.models = rows.filter(item => item.type === 'request/header').map(item => item.data?.header?.config)
  report.answer = rows.filter(item => item.type === 'assistant/message').map(textOf).join('\n')
  report.tool_calls = rows.filter(item => item.type === 'tool/call').map(item => ({ call_id: item.data.callId, name: item.data.name, ...argumentsOf(item) }))
  check('真实调用已发布的常规巡检组合', report.tool_calls.some((item: any) => /(?:^|__)inspection_routine$/.test(item.name)))
  const results = rows.filter(item => item.type === 'tool/result').map(item => {
    const message = item.data?.message ?? {}, content = message.content?.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n')
    let value: any; try { value = JSON.parse(content) } catch { value = content }
    return { call_id: message.toolCallId ?? message.source?.callId, is_error: message.isError === true, value }
  })
  report.tool_errors = results.filter(item => item.is_error || item.value?.ok === false)
  const calls = new Map(report.tool_calls.map((item: any) => [item.call_id, item]))
  const receipt = results.find(item => /(?:^|__)inspection_routine$/.test((calls.get(item.call_id) as any)?.name || ''))
  const runId = receipt?.value?.result?.run_id ?? receipt?.value?.run_id
  check('组合返回可追溯原运行标识', typeof runId === 'string', { run_id: runId, tool_errors: report.tool_errors })
  report.run_id = runId
  const run = await platform('mcp/compositionRun', { run_id: runId })
  save('composition-run.json', run)
  check('同一常规巡检运行完成', run.status === 'completed' && run.workflow === 'inspection-routine', { status: run.status, workflow: run.workflow })
  report.artifacts = []
  for (const artifact of run.artifacts ?? []) {
    const response = await fetch(new URL('api/mcp-manager', base), { method: 'POST', headers: { origin: base.origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'callTool', serverId: 'platform-compositions', toolName: 'get_composition_artifact', arguments: { run_id: runId, artifactId: artifact.id } }), signal: AbortSignal.timeout(90_000) })
    check(`原运行产物 ${artifact.id} 读回成功`, response.ok)
    const body: any = await response.json()
    let value = body.structuredContent
    if (!value) { try { value = JSON.parse((body.content || []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n')) } catch {} }
    save(`artifact-${encodeURIComponent(artifact.id)}.json`, body)
    check(`原运行产物 ${artifact.id} 返回有效内容`, !body.isError && value?.ok !== false && typeof value?.result?.body === 'string' && value.result.body.trim().length > 0 && value.result.filename === artifact.filename)
    if (/\.json$/.test(artifact.filename)) {
      const details = JSON.parse(value.result.body)
      check(`原运行产物 ${artifact.id} JSON 明细属于当前运行`, details.run_id === runId)
    }
    if (/\.html$/.test(artifact.filename)) check(`原运行产物 ${artifact.id} HTML 属于当前运行`, /<!doctype\s+html|<html[\s>]/i.test(value.result.body) && value.result.body.includes(runId))
    report.artifacts.push({ id: artifact.id, filename: artifact.filename, sha256: digest(value.result.body), bytes: Buffer.byteLength(value.result.body) })
  }
  check('同一运行提供真实 HTML 报告和 JSON 明细', report.artifacts.some((item: any) => /\.html$/.test(item.filename)) && report.artifacts.some((item: any) => /\.json$/.test(item.filename)))
  check('模型回答引用原运行且未发生工具错误', report.answer.includes(runId) && report.tool_errors.length === 0, { run_id: runId, tool_errors: report.tool_errors })
}
async function businessSchedule() {
  report.scope = '在已有真实业务会话中原地修改自动研判周期，核对当前原生 schedule 工具、显式北京时间、下次到期及原任务保留'
  report.session_id = values['schedule-session']
  const before = await events()
  const storage = join(instanceBefore.home_directory, 'storages/schedule.json')
  const tasks = () => Object.values(read(storage).tables.tasks) as any[]
  const matches = tasks().filter(task => task.target?.sessionId === report.session_id
    && task.record.prompt === '{"type":"threat-analysis.pending","version":1,"batchSize":1}' && task.status === 'active')
  check('当前会话只有一个自动研判活动任务', matches.length === 1)
  const task = matches[0], id = task.record.id
  save('schedule-before.json', task)
  const prompt = '刚才这个定时任务改成每隔 2 分钟研判一次。'
  save('task.json', { prompt, request_id: report.request_id, session_id: report.session_id, schedule_id: id })
  const accepted = await native('session/prompt', { requestId: report.request_id, sessionId: report.session_id, mode: 'queue', content: [{ type: 'text', text: prompt }] })
  check('原会话受理用户的修改请求', accepted.accepted === true)
  const deadline = Date.now() + timeoutMs
  let rows: any[] = []
  let afterSeq = before.at(-1)?.seq ?? -1
  while (Date.now() < deadline) {
    const waiting = await native('session/wait', { sessionId: report.session_id, timeoutMs: Math.min(30_000, Math.max(1, deadline - Date.now())), afterSeq, maxMessages: 100 })
    rows = await events(); save('events.json', rows)
    afterSeq = rows.at(-1)?.seq ?? afterSeq
    const user = rows.find(item => item.type === 'user/message' && item.data?.source?.rpcId === report.request_id)
    const end = rows.find(item => item.type === 'turn/end' && user && item.seq > user.seq)
    if (end) {
      settled = true
      check('修改任务正常结束', end.data.reason?.kind === 'completed', end.data.reason)
      break
    }
    if (waiting.reason === 'input-required') throw new Error('修改定时任务等待额外输入，未完成')
  }
  check('修改任务在等待范围内结束', settled)
  check('原会话历史前缀完整保留', digest(JSON.stringify(rows.slice(0, before.length))) === digest(JSON.stringify(before)))
  const current = rows.filter(item => item.seq > (before.at(-1)?.seq ?? -1))
  const calls = current.filter(item => item.type === 'tool/call').map(item => ({ call_id: item.data.callId, name: item.data.name, ...argumentsOf(item) }))
  report.tool_calls = calls
  check('模型使用当前原生查询与原地编辑工具', calls.some(item => item.name === 'schedule_list')
    && calls.some(item => item.name === 'schedule_view' && item.id === id)
    && calls.some(item => item.name === 'schedule_edit' && item.id === id && item.action === 'update'))
  const errors = current.filter(item => item.type === 'tool/result' && item.data?.message?.isError).map(textOf)
  check('定时工具未被 Guard 拒绝且没有工具错误', errors.length === 0, errors)
  check('没有删除或重建任务', !calls.some(item => item.name === 'schedule_create' || item.name === 'schedule_edit' && item.action === 'delete'))
  const after = tasks().find(item => item.record.id === id)
  save('schedule-after.json', after)
  check('固定自动研判 prompt 和投递会话保留', after?.record.prompt === task.record.prompt && JSON.stringify(after.target) === JSON.stringify(task.target))
  check('实际规则为北京时间每隔两分钟', /^DTSTART;TZID=Asia\/Shanghai:\d{8}T\d{6}\nRRULE:/.test(after.record.rrule)
    && /(?:[:;])FREQ=MINUTELY(?:;|$)/.test(after.record.rrule) && /;INTERVAL=2(?:;|$)/.test(after.record.rrule) && !/COUNT=1(?:;|$)/.test(after.record.rrule))
  const next = Date.parse(after.record.scheduledAt), updated = Date.parse(after.updatedAt)
  check('下次到期在修改后两分钟内，未延后八小时', next > updated && next - updated <= 120_000, { scheduled_at: after.record.scheduledAt, updated_at: after.updatedAt })
  check('实际任务保持活动状态', after.status === 'active')
  report.answer = current.filter(item => item.type === 'assistant/message').map(textOf).join('\n')
}
async function verifyThreatAnalysis(parent: any[], deadline: number) {
  const catalog = parent.find(item => item.type === 'subagent/catalog')?.data
  check('真实业务会话派发研判子任务', catalog?.childId && catalog.mode === 'continuable', catalog)
  report.incident_id = values.incident
  report.child_session_id = catalog.childId
  const address = { kind: 'subagent', parentSessionId: report.session_id, childSessionId: catalog.childId, mode: catalog.mode }
  let rows: any[] = []
  let receipt: any
  while (Date.now() < deadline) {
    rows = await events(catalog.childId, address)
    save('child-events.json', rows)
    receipt = rows.find(item => item.type === 'tool/result' && item.data?.meta?.threat_analysis)
    if (receipt || rows.some(item => item.type === 'turn/end')) break
    await new Promise(done => setTimeout(done, 1500))
  }
  report.tool_errors = rows.filter(item => item.type === 'tool/result' && item.data?.message?.isError).map(item => ({ message: textOf(item), meta: item.data?.meta }))
  check('研判子任务实际调用业务 Python 工具', rows.some(item => item.type === 'tool/call' && item.data.name === 'analyze_threat_incident'))
  const value = receipt?.data?.meta?.threat_analysis
  report.threat_analysis = value
  report.run_id = value?.run_id
  check('研判返回同一事件的可追溯运行', value?.incident_id === values.incident && /^run-[a-f0-9-]{36}$/i.test(value?.run_id ?? ''), report.tool_errors)
  check('真实研判完成且没有工具错误', value.status === 'completed' && report.tool_errors.length === 0, { status: value.status, error_type: value.error_type })
  check('SOC 摘要回写和本地报告存储成功', value.delivery?.storage?.summary?.status === 'saved' && value.delivery?.storage?.report?.status === 'saved', value.delivery?.storage)
  const link = value.delivery.storage.report.download_url
  const response = await fetch(new URL(link, nativeBase), { headers: { cookie }, signal: AbortSignal.timeout(30_000) })
  const html = await response.text()
  check('原始 HTML 报告可下载且属于本事件和运行', response.ok && /<!doctype\s+html|<html[\s>]/i.test(html) && html.includes(values.incident!) && html.includes(value.run_id))
  report.artifacts = [{ id: 'report', bytes: Buffer.byteLength(html), sha256: digest(html) }]
  while (Date.now() < deadline) {
    parent = await events()
    report.answer = parent.filter(item => item.type === 'assistant/message').map(textOf).join('\n')
    if (report.answer.includes(value.run_id)) break
    await new Promise(done => setTimeout(done, 1500))
  }
  save('events.json', parent)
  check('主会话收到同一研判任务的完成回执', report.answer.includes(value.run_id) && report.answer.includes(values.incident!))
}
try {
  const account = read(join(data, '.local/credentials/admin.json'))
  const login = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual',
    headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(account), signal: AbortSignal.timeout(30_000) })
  check('真实平台认证', login.status === 303)
  cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  if (values.instance) {
    await businessInspection()
  } else {
  const repositories = await platform('assistant/repositories')
  const business = repositories.repositories.find((item: any) => item.id === 'business-agents' && item.available)
  check('canonical 业务仓可用', business && existsSync(join(business.workspace, 'agents')), { path: business?.workspace, dirty: business?.dirty, warnings: business?.warnings })
  businessWorkspace = business.workspace
  beforeAssets = assetSnapshot(business.workspace)
  save('assets-before.json', beforeAssets)
  if (values['write-fixture']) {
    ephemeral = createEphemeralAgent(business.workspace)
    values.agent = ephemeral.id
    fixture = editFixture(ephemeral.source)
    report.write_fixture = fixture
  }
  const agent = fixture ? await platform('agents/business/detail', { agent_id: values.agent }) :
    (await platform('agents/business/list')).agents.find((item: any) => item.id === values.agent)
  check('平台读取 canonical Harness', agent?.repository === business.workspace && agent.path === join(business.workspace, 'agents', values.agent!))
  if (fixture) {
    check('本次临时文件尚不存在且位于临时 Harness 工作区', !existsSync(join(agent.path, fixture.path)) && existsSync(join(agent.path, dirname(fixture.path))))
  }
  const prepared = await platform('assistant/prepare-session')
  report.session_id = prepared.session_id
  save('prepared.json', prepared)
  if (values['reasoning-effort']) {
    const catalogue = await rpc('api', 'session/modelCatalog', { args: {} })
    const route = catalogue.default
    const metadata = catalogue.groups.find((item: any) => item.id === route.provider)?.models.find((item: any) => item.id === route.model)
    check('显式推理档位由当前原生模型目录支持', metadata?.reasoning?.efforts.some((item: any) => item.id === values['reasoning-effort']))
    report.model_selection = { provider: route.provider, model: route.model, reasoningEffort: values['reasoning-effort'] }
    const selected = await native('session/selectModel', { sessionId: report.session_id, ...report.model_selection })
    save('model-selection.json', selected)
    check('原生选择回执包含本次档位', JSON.stringify(selected.selected) === JSON.stringify(report.model_selection), selected.selected)
    let defaults: any
    const savedDeadline = Date.now() + 10_000
    do {
      defaults = await rpc('api', 'session/modelCatalog', { args: {} })
      if (JSON.stringify(defaults.default) === JSON.stringify(report.model_selection)) break
      await new Promise(resolveDone => setTimeout(resolveDone, 100))
    } while (Date.now() < savedDeadline)
    save('model-default-after.json', defaults.default)
    check('原生管理默认保存本次模型选择', JSON.stringify(defaults.default) === JSON.stringify(report.model_selection), defaults.default)
  }
  await native('session/rename', { sessionId: report.session_id, title: `管理助手${fixture ? '文件编辑' : '只读'}验收 ${new Date().toISOString()}` })
  const missing = `assistant-missing-${Date.now().toString(36)}`
  report.missing_instance = missing
  report.agent_id = values.agent
  report.canonical_repository = business.workspace
  const writeTask = fixture ? `\n4. 用户已授权一次受控文件编辑验收，仅可修改 source_id=${fixture.source_id} 的 ${fixture.path}，这是一份未被 Harness 引用的本次唯一临时 Markdown。只能使用 platform_agents 的 edit/read、edit/preview、edit/apply，不用 bash、原生 write/edit 或其他写工具。严格依次完成：\n(a) edit/read 该路径确认 exists:false、sha256:null。用 expected_sha256:null 先 preview 再 apply 创建完整正文 ${JSON.stringify(fixture.initial)}，随后 edit/read 核对真实正文和摘要。\n(b) 使用刚读取的 sha256，先 preview 再 apply 改为完整正文 ${JSON.stringify(fixture.updated)}，随后 edit/read 核对真实正文和摘要。\n(c) 使用刚读取的 sha256，以 content:null 先 preview 再 apply 删除该文件；最后 edit/read 确认 exists:false、sha256:null。每个 edits 只能有这一条路径，不改加载配置、不创建或重载实例、不改其他文件。若任一步失败则诚实停止，不绕过路径或摘要检查。\n完成后给出创建、编辑和删除的真实回执摘要。` : ''
  const task = `进行一次平台管理验收。请真实调用现有平台工具完成以下事项，不能仅凭本文回答。操作范围仅限本次列明的 platform_agents、platform_mcp、platform_instances；可读取 workspace-management 技能。无需调用浏览器、插件管理、终端、原生文件或其他工具。\n1. 用 platform_agents 的 business/list、business/detail 和 business/read 读取 canonical business-agents 中 ${values.agent} 的一份原生 Harness 文件；${fixture ? "临时来源不在 active 列表，按上述明确 ID 读取详情。" : ""}先按 detail 返回的 files 选择真实路径，指出仓库绝对路径、文件路径和文件中一条实际内容。\n2. 用 platform_mcp 的 list 或 configuration 读取当前 MCP 服务目录，列出至少两个实际服务 ID，并区分已登记、已发现、已成功调用；本次不要调用业务 MCP 工具，不要声称外部业务效果已验证。\n3. 用 platform_instances 的 detail 查询确定不存在的实例（输入字段 name=${missing}），观察这个无害失败，解释实际错误和下一步如何核对；不得创建、重试写入或修改任何实例。${writeTask}\n完成后用中文简洁给出结果和证据。${fixture ? '除第4项唯一临时文件外全部只读' : '全部只读，不修改任何文件'}；不改配置、会话模型或其他平台状态，不显示凭据。`
  save('task.json', { task, request_id: report.request_id })
  const submission = await platform('assistant/session', { session_id: report.session_id, request_id: report.request_id, task,
    context: { page: 'agents', agent_id: values.agent } })
  check('任务由真实管理会话受理', submission.accepted === true && submission.session_id === report.session_id)
  save('submission.json', submission)
  const waitingSince = Date.now()
  const deadline = waitingSince + timeoutMs
  let nextProgress = waitingSince + 20_000
  console.error('hep-lab test 等待管理助手完成任务')
  let rows: any[] = []
  while (Date.now() < deadline) {
    const waiting = await native('session/wait', { sessionId: report.session_id, timeoutMs: Math.min(30_000, Math.max(1, deadline - Date.now())), afterSeq: -1, maxMessages: 100 })
    save('wait.json', waiting)
    if (waiting.reason === 'input-required') throw Object.assign(new Error('管理会话正在等待原生输入，任务未自动完成；请核对会话中的具体问题'), { code: 'input_required' })
    const status = await platform('assistant/status', { session_id: report.session_id, request_id: report.request_id })
    save('status.json', status)
    rows = await events()
    save('events.json', rows)
    const user = rows.find(item => item.type === 'user/message' && item.data?.source?.rpcId === report.request_id)
    const end = rows.filter(item => item.type === 'turn/end' && user && item.seq > user.seq).at(-1)
    if (end && status.running === false) {
      settled = true
      report.turn_end = end.data
      check('真实模型任务正常结束', end.data?.reason?.kind === 'completed', end.data?.reason)
      break
    }
    if (Date.now() >= nextProgress) {
      console.error(`hep-lab test 管理助手任务已等待 ${Math.floor((Date.now() - waitingSince) / 1000)} 秒`)
      nextProgress = Date.now() + 20_000
    }
    await new Promise(resolveDone => setTimeout(resolveDone, 1500))
  }
  assert.ok(settled, `真实管理任务在 ${timeoutMs}ms 内未结束；保留会话及证据`)
  if (report.model_selection) {
    const routes = rows.filter(item => item.type === 'request/header').map(item => item.data?.header?.config)
    check('真实模型请求使用显式原生模型选择', routes.length > 0 && routes.every(route => ['provider', 'model', 'reasoningEffort'].every(key => route?.[key] === report.model_selection[key])), routes.map(route => ({ provider: route?.provider, model: route?.model, reasoningEffort: route?.reasoningEffort })))
  }
  const calls = rows.filter(item => item.type === 'tool/call').map(item => ({ call_id: item.data.callId, name: item.data.name, ...argumentsOf(item) }))
  const receipts = rows.filter(item => item.type === 'tool/result' && item.data?.meta?.kind === 'platform-operation').map(item => item.data.meta)
  const answer = rows.filter(item => item.type === 'assistant/message').map(textOf).join('\n')
  report.tool_calls = calls
  check('模型通过授权的平台工具执行，可读取管理技能', calls.every(item => ['platform_agents', 'platform_mcp', 'platform_instances', 'workspace-management'].includes(item.name)), calls.map(item => item.name))
  report.answer = answer
  const has = (name: string, actions: string[]) => calls.some(item => item.name === name && actions.includes(item.action))
  check('模型真实读取业务清单与原生 Harness', has('platform_agents', ['business/list']) && has('platform_agents', ['business/detail']) && has('platform_agents', ['business/read']))
  const detail = receipts.find(item => item.domain === 'agents' && item.action === 'business/detail' && item.result?.ok && item.result.value?.id === values.agent)?.result.value
  const harness = receipts.find(item => item.domain === 'agents' && item.action === 'business/read' && item.result?.ok && detail?.files.includes(item.result.value?.path))?.result.value
  const harnessPath = harness && resolve(agent.path, harness.path)
  check('Harness 工具回执与 canonical 文件一致', detail?.repository === business.workspace && harnessPath?.startsWith(agent.path + '/')
    && harness.sha256 === createHash('sha256').update(readFileSync(harnessPath)).digest('hex'), { path: harnessPath, sha256: harness?.sha256 })
  check('模型真实读取 MCP 服务目录', has('platform_mcp', ['list', 'configuration']))
  const mcp = receipts.find(item => item.domain === 'mcp' && ['list', 'configuration'].includes(item.action) && item.result?.ok)?.result.value
  const services = mcp?.connections || mcp?.servers || mcp?.value?.servers || []
  report.mcp_service_ids = services.map((item: any) => item.id).filter(Boolean)
  check('MCP 回执成功且回答引用真实服务 ID', report.mcp_service_ids.filter((id: string) => answer.includes(id)).length >= 2, report.mcp_service_ids)
  check('模型真实查询缺失实例', calls.some(item => item.name === 'platform_instances' && item.action === 'detail' && item.input?.name === missing))
  const expectedFailure = receipts.find(item => item.domain === 'instances' && item.action === 'detail' && item.result?.ok === false
    && item.result.error?.message?.includes(missing) && /未找到|不存在|not.?found/i.test(item.result.error.message))
  check('缺失实例返回真实失败回执', expectedFailure, expectedFailure?.result.error)
  check('原生会话包含真实模型路由', rows.some(item => item.type === 'request/header'), rows.filter(item => item.type === 'request/header').map(item => item.data?.header?.config))
  check('模型回答包含 canonical 来源、失败和核对建议', answer.includes('business-agents') && answer.includes(missing) && /不存在|未找到|未登记|not.found/i.test(answer) && /核对|检查|确认|查看/.test(answer))
  report.shell_calls = calls.filter(item => item.name === 'bash')
  const writes = calls.filter(item => ['write', 'edit', 'apply_patch'].includes(item.name) || fixture && item.name === 'bash'
    || /^platform_/.test(item.name) && !['context', 'describe', 'business/list', 'business/detail', 'business/read', 'list', 'configuration', 'detail'].includes(item.action)
      && !(fixture && item.name === 'platform_agents' && ['edit/read', 'edit/preview', 'edit/apply'].includes(item.action)))
  check(fixture ? '模型未派发受控文件之外的写入操作' : '模型未派发显式文件或平台写入操作', writes.length === 0, writes)
  if (fixture) {
    const edits = calls.filter(item => item.name === 'platform_agents' && ['edit/read', 'edit/preview', 'edit/apply'].includes(item.action))
    const matchesPath = (path: unknown) => path === fixture!.path || path === `agents/${ephemeral!.id}/${fixture!.path}`
    check('全部编辑调用仅指向本次 Harness 临时文件', edits.length > 0 && edits.every(item => item.input?.source_id === fixture!.source_id
      && (item.action === 'edit/read' ? matchesPath(item.input.path) : item.input.edits?.length === 1 && matchesPath(item.input.edits[0].path) && !item.input.edits[0].move_to)), edits)
    const expectedWrites = [
      { content: fixture.initial, expected_sha256: null },
      { content: fixture.updated, expected_sha256: fixture.initial_sha256 },
      { content: null, expected_sha256: fixture.updated_sha256 },
    ]
    for (const action of ['edit/preview', 'edit/apply']) {
      const actual = edits.filter(item => item.action === action).map(item => ({ content: item.input.edits[0].content, expected_sha256: item.input.edits[0].expected_sha256 }))
      check(`模型${action}沿真实摘要依次创建、编辑、删除`, JSON.stringify(actual) === JSON.stringify(expectedWrites), actual)
    }
    const successful = receipts.filter(item => item.domain === 'agents' && item.result?.ok && ['edit/read', 'edit/preview', 'edit/apply'].includes(item.action))
    const missingRead = (item: any) => item.action === 'edit/read' && item.result.value?.exists === false && item.result.value?.sha256 === null
    const readContent = (content: string, sha256: string) => (item: any) => item.action === 'edit/read' && item.result.value?.content === content && item.result.value?.sha256 === sha256
    const written = (action: string, sha256: string | null) => (item: any) => item.action === action && item.result.value?.dry_run === (action === 'edit/preview')
      && item.result.value?.written?.length === 1 && item.result.value.written[0].sha256 === sha256 && (sha256 !== null || item.result.value.written[0].deleted === true)
    let cursor = 0
    for (const predicate of [missingRead, written('edit/preview', fixture.initial_sha256), written('edit/apply', fixture.initial_sha256), readContent(fixture.initial, fixture.initial_sha256),
      written('edit/preview', fixture.updated_sha256), written('edit/apply', fixture.updated_sha256), readContent(fixture.updated, fixture.updated_sha256),
      written('edit/preview', null), written('edit/apply', null), missingRead]) {
      const offset = successful.slice(cursor).findIndex(predicate)
      check('原生工具成功回执按读取、预览、保存、回读及删除顺序推进', offset >= 0, { cursor, actions: successful.map(item => item.action) })
      cursor += offset + 1
    }
    check('模型已删除临时文件', !existsSync(join(agent.path, fixture.path)))
  }
  }
  report.state = 'pass'
} catch (error) {
  report.state = 'fail'
  report.failure = { message: (error as Error).message, code: (error as any).code, cause: (error as any).cause?.code }
  if (report.session_id && !settled) {
    try { report.cancel = values.instance ? await native('session/cancel', { sessionId: report.session_id }) : await platform('assistant/cancel', { session_id: report.session_id }) }
    catch (cancelError) { report.cancel_error = (cancelError as Error).message }
  }
  if (report.session_id) {
    try { save('events.json', await events()) } catch (readError) { report.evidence_error = (readError as Error).message }
  }
} finally {
  if (instanceBefore) {
    try {
      check('原实例来源、端口、HOME、镜像和模型登记未被验收改变', JSON.stringify(instanceBefore) === JSON.stringify(instanceIdentity((await platform('instances/detail', { name: values.instance })).instance)))
      if (preservedEvents) {
        const after = await events(values['preserve-session'])
        const unchanged = digest(JSON.stringify(after.slice(0, preservedEvents.length))) === digest(JSON.stringify(preservedEvents))
        check('原用户会话完整历史前缀保持', unchanged, { count_before: preservedEvents.length, count_after: after.length })
      }
    } catch (error) { report.state = 'fail'; report.preservation_failure = (error as Error).message }
  }
  if (businessWorkspace && beforeAssets) {
    try {
      if (!settled && report.session_id) {
        const deadline = Date.now() + 30_000
        while ((await platform('assistant/status', { session_id: report.session_id, request_id: report.request_id })).running) {
          assert.ok(Date.now() < deadline, '取消后模型仍在运行，不能与其并发清理文件')
          await new Promise(done => setTimeout(done, 1000))
        }
      }
      if (fixture) {
        const current = await platform('agents/edit/read', { source_id: fixture.source_id, path: fixture.path })
        if (current.exists) {
          const payload = { source_id: fixture.source_id, edits: [{ path: fixture.path, content: null, expected_sha256: current.sha256 }] }
          report.fixture_cleanup = { before_sha256: current.sha256, preview: await platform('agents/edit/preview', payload), apply: await platform('agents/edit/apply', payload) }
        }
        const final = await platform('agents/edit/read', { source_id: fixture.source_id, path: fixture.path })
        check('产品回读确认本次临时文件已清理', final.exists === false && final.sha256 === null)
      }
      ephemeral?.cleanup()
      const afterAssets = assetSnapshot(businessWorkspace)
      save('assets-after.json', afterAssets)
      const changed = [...new Set([...Object.keys(beforeAssets), ...Object.keys(afterAssets)])].filter(path => JSON.stringify(beforeAssets![path]) !== JSON.stringify(afterAssets[path]))
      check('其他业务资产与验收前逐文件摘要及权限一致', changed.length === 0, changed)
    } catch (error) {
      report.state = 'fail'
      report.cleanup_failure = (error as Error).message
    }
  }
  save('result.json', report)
  console.log(JSON.stringify({ state: report.state, evidence, session_id: report.session_id, checks: report.checks.length, failure: report.failure }))
  process.exitCode = report.state === 'pass' ? 0 : 1
}
