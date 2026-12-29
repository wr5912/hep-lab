import { assertFeedbackMockSources, journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const agent = journeyAgentId
const tool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const localFeedback = '/api/business-control/evaluation-feedback'
const nativePut = '/api/messageFeedback/put'
const digest = /^sha256:[a-f0-9]{64}$/
const prompt = `请仅通过工具 ${tool} 查询一次本地模拟台账中的资产 9106，参数为 {"assetId":9106}。根据回执简短回复资产编号、主机名和是否为模拟数据。无需调用其他工具或读取文件。`
const operationsPrompt = '请对固定模拟资产 ID 9106 重新执行一次实时的只读查询。只调用一次，只回复资产编号、主机名和是否为模拟数据。'
const followup = '请只根据刚才的查询结果，复述本地模拟资产的编号和主机名。无需发出新的工具调用。'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const { base: baseUrl, account, workspaceId, instance, entry: entryUrl, sourceId, sourceDigest, loadedDigest, runtimeGeneration, toolProbe, hostBrowser, operations } = JSON.parse(Buffer.concat(chunks).toString())
const base = new URL(baseUrl), entry = new URL(entryUrl)
const privateHost = /^(?:127\.0\.0\.1|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2[0-9]|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)$/
assert.ok([base, entry].every(url => url.protocol === 'http:' && privateHost.test(url.hostname) && url.port && !url.username && !url.password && !url.hash && !url.search))
assert.equal(base.pathname, '/hep/')
assert.equal(entry.hostname, base.hostname)
assert.notEqual(base.port, '18120')
assert.match(instance, operations ? /^zz-test-10-[a-z0-9-]+$/ : /^zz-test-06-[a-z0-9-]+$/)
assert.equal(entry.pathname, `/agents/${agent}/instances/${instance}/`)
assert.match(workspaceId, /^workspace-[a-f0-9-]{36}$/)
assert.match(sourceId, /^business:security-operations-expert@[a-f0-9]{40}$/)
assert.match(sourceDigest, digest)
assert.match(loadedDigest, digest)
assert.match(runtimeGeneration, /^[a-f0-9]{32}$/)
if (operations) {
  assert.match(operations.deliveryRunId, /^[a-f0-9-]{36}$/)
  assert.match(operations.lifecycleSha256, /^[a-f0-9]{64}$/)
  assert.match(operations.runtimeId, /^[a-f0-9]{64}$/)
}
if (toolProbe !== undefined) assert.match(toolProbe, /^api\/hep-uat\/j04-[a-f0-9]{12}$/)

const browserModule = await import(hostBrowser ? pathToFileURL(hostBrowser.module).href : 'playwright')
const chromium = browserModule.chromium ?? browserModule.default.chromium
const evidence = hostBrowser?.evidence ?? '/evidence'
const report = { state: 'fail', agent, instance, workspaceId, sourceId, sourceDigest, loadedDigest, runtimeGeneration, stage: 'preflight', feedback: [] }
if (operations) {
  const { reopen, ...binding } = operations
  report.operations = binding
  if (reopen) report.reopen = reopen
}
const acceptanceId = randomUUID()
const browser = await chromium.launch({ headless: true, executablePath: hostBrowser?.executable ?? '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server'] })
report.browserVersion = browser.version()

function checkpoint(stage) {
  report.stage = stage
  console.error(`旅程 ${operations ? '11' : '06'} 浏览器 ${stage}`)
}

async function rpc(request, origin, prefix, method, payload = {}) {
  const rpcId = randomUUID()
  const response = await request.post(new URL(`${prefix}/${method}`, origin).href, { maxRedirects: 0,
    headers: { origin: origin.origin }, data: { type: 'client-request', rpcId, method, payload } })
  assert.equal(response.status(), 200, `${method} HTTP 状态异常`)
  const envelope = await response.json()
  assert.equal(envelope.rpcId, rpcId, `${method} RPC 回执身份不符`)
  assert.ok(envelope.result?.ok, `${method} ${envelope.result?.error?.message ?? '未成功'}`)
  return envelope.result.value
}

async function preflight(platform) {
  const [inventory, detail, endpoint, { value }, stored] = await Promise.all([
    platform('inventory'), platform('instances/detail', { name: instance }), platform('instances/url', { name: instance }),
    platform('mcp/configuration'), platform('agents/feedback/list', { agent_id: agent, instance_id: instance }),
  ])
  assert.equal(inventory.workspace.id, workspaceId, '管理员会话未绑定本轮隔离工作区')
  const runtime = detail.instance
  assert.ok(runtime.name === instance && runtime.source_id === sourceId && runtime.state === 'running'
    && runtime.identity_mode === 'development' && runtime.business_gateway === true && runtime.asset_status?.status === 'current'
    && runtime.asset_status.loaded?.verification === 'runtime-observer' && runtime.asset_status.loaded.digest === loadedDigest,
  '试用实例的来源、阶段或加载身份与本轮不符')
  assert.equal(endpoint.url, entry.href)
  if (!operations) assert.deepEqual(stored.items, [], '试用实例已有历史反馈，不能复用作本轮新对象')
  if (operations) assert.equal(runtime.asset_status.loaded.container_id, operations.runtimeId, '运维实例已离开本次生命周期确认的容器代次')
  assertFeedbackMockSources(value.servers)
}

function post(page, path, predicate = () => true) {
  return page.waitForResponse(response => response.url().startsWith(entry.origin + entry.pathname)
    && new URL(response.url()).pathname === entry.pathname.slice(0, -1) + path
    && response.request().method() === 'POST' && predicate(response.request().postDataJSON()), { timeout: 30_000 })
}

function nativeRequest(response, method) {
  const envelope = response.request().postDataJSON()
  assert.equal(envelope.method, method)
  return envelope.payload.args.request
}

async function submitTurn(page, sessionId, content, expectedReplies) {
  const panel = page.locator(`[data-conversation-session="${sessionId}"]:visible`)
  const editor = panel.locator('textarea:visible, [contenteditable="true"]:visible').last()
  await editor.fill(content)
  const [response] = await Promise.all([post(page, '/api/session/prompt'), editor.press('Enter')])
  const accepted = await response.json()
  assert.equal(accepted.result?.value?.accepted, true, '未受理原生会话输入')
  const request = nativeRequest(response, 'session/prompt')
  const rpcId = response.request().postDataJSON()?.rpcId
  assert.match(request.sessionId, /^session-[a-f0-9-]{36}$/)
  await page.getByRole('button', { name: '有问题的回答', exact: true }).nth(expectedReplies - 1).waitFor({ timeout: 120_000 })
  return { sessionId: request.sessionId, requestId: request.requestId, browserRpcId: rpcId }
}

async function waitForToolDiscovery(page, sessionId) {
  await page.locator(`[data-conversation-session="${sessionId}"]`).waitFor()
  if (!toolProbe) return
  const url = new URL(toolProbe, entry)
  url.searchParams.set('sessionId', sessionId)
  const deadline = Date.now() + 30_000
  do {
    const response = await page.request.get(url.href, { maxRedirects: 0, timeout: 5000 })
    if (response.ok() && (await response.json()).ready === true) return
    await delay(750)
  } while (Date.now() < deadline)
  throw new Error('固定 Mock 工具未出现在本次原生会话，模型请求尚未提交')
}

async function verifyDialogGeometry(dialog) {
  const details = dialog.getByRole('textbox', { name: '反馈详情', exact: true })
  const setting = dialog.getByRole('button', { name: '轮次设定', exact: true })
  const preview = dialog.getByRole('button', { name: '预览', exact: true })
  const submit = dialog.getByRole('button', { name: '提交', exact: true })
  const [outer, box, rounds, showing, action] = await Promise.all([dialog, details, setting, preview, submit].map(field => field.boundingBox()))
  assert.ok(outer && box && rounds && showing && action, '原生弹窗没有显示完整反馈控件')
  assert.ok([rounds, showing].every(field => field.x >= outer.x - 1 && field.x + field.width <= outer.x + outer.width + 1
    && field.y >= box.y + box.height - 1 && field.y + field.height <= action.y + 1), '选轮控件应位于同一弹窗的详情和提交之间')
}

async function archive(page, panel, row, selection) {
  const query = new URLSearchParams({ feedback_id: row.id }).toString()
  const target = panel.getByRole('link').and(panel.locator(`a[href*="?${query}&"], a[href*="&${query}&"], a[href$="?${query}"], a[href$="&${query}"]`))
  await Promise.all([
    page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).get('feedback_id') === row.id, { timeout: 40_000 }),
    target.click({ timeout: 40_000 }),
  ])
  const region = panel.getByRole('region', { name: '原始交互与证据' })
  const [archiveResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/agents/feedback/selected-trace')
      && response.request().postDataJSON()?.payload?.feedback_id === row.id, { timeout: 30_000 }),
    region.getByRole('button', { name: '查看所选原始轨迹', exact: true }).click(),
  ])
  const archived = (await archiveResponse.json()).result
  assert.ok(archived?.ok, '拥有者无法读取已授权的原始轨迹')
  const result = archived.value
  assert.equal(result.feedback_id, row.id)
  assert.equal(result.status, 'archived')
  assert.match(result.trace_sha256, digest)
  assert.equal(result.trace.selection_sha256, selection.selection_sha256)
  assert.deepEqual(result.trace.turns.map(turn => turn.id), row.selected_turn_ids)
  assert.equal(result.trace.turns.at(-1).events.at(-1).id, row.message_id, '轨迹截止点应是本次被评回复')
  await region.getByRole('region', { name: '所选原始轨迹' }).waitFor()
  return result
}

const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } })
const platform = (method, payload) => rpc(context.request, base, 'harness-platform', method, payload)
const native = (method, request) => rpc(context.request, entry, 'api', method, { args: { request } })
let business, platformPage
try {
  const login = await context.request.post(new URL('login', base).href, { form: account, headers: { origin: base.origin }, maxRedirects: 0 })
  assert.equal(login.status(), 303, '隔离平台登录失败')
  await preflight(platform)
  business = await context.newPage()
  platformPage = await context.newPage()
  const reopen = operations?.reopen
  const blockedWrites = []
  if (reopen) {
    assert.match(reopen.sessionId, /^session-[a-f0-9-]{36}$/)
    assert.match(reopen.requestId, /^[a-f0-9-]{36}$/)
    assert.match(reopen.messageId, /^[a-f0-9-]{36}$/)
    assert.match(reopen.browserRpcId, /^[a-f0-9-]{36}$/)
    assert.ok(typeof reopen.title === 'string' && reopen.title)
    await business.route(url => url.origin === entry.origin && /\/api\/session\/(?:create|prompt)$/.test(url.pathname), route => {
      if (route.request().method() !== 'POST') return route.continue()
      blockedWrites.push(new URL(route.request().url()).pathname.split('/').at(-1))
      return route.abort()
    })
  }
  checkpoint(reopen ? '回到已有原生回复，不发送模型请求' : '打开试用实例并新建会话')
  await business.goto(entry.href, { waitUntil: 'domcontentloaded' })
  let sessionId, first
  if (reopen) {
    sessionId = reopen.sessionId
    const history = business.locator(`[role="treeitem"][data-row-key="session:${sessionId}"]`).first()
    if (!await history.waitFor({ state: 'visible', timeout: 7000 }).then(() => true, () => false)) {
      await business.getByText('project', { exact: true }).first().click()
    }
    await history.click({ timeout: 30_000 })
    await business.locator(`[data-conversation-session="${sessionId}"]:visible`).waitFor()
    const nativeFeedback = await native('messageFeedback/list', { sessionId })
    assert.ok(nativeFeedback.ok && !nativeFeedback.value.items.some(item => item.messageId === reopen.messageId), '已有该回复原生评分，停止重复提交')
    const { items } = await platform('agents/feedback/list', { agent_id: agent, instance_id: instance })
    assert.ok(!items.some(item => item.session_id === sessionId && item.message_id === reopen.messageId), '已有该回复平台反馈，停止重复提交')
    first = { sessionId, requestId: reopen.requestId, browserRpcId: reopen.browserRpcId }
  } else {
    const conversation = business.locator('[data-conversation-session]:visible').last()
    const selectedBlank = async () => {
      const selected = await conversation.getAttribute('data-conversation-session', { timeout: 1000 }).catch(() => null)
      if (!selected) return
      const sessions = await rpc(context.request, entry, 'api', 'session/list', { args: { _request: {} } })
      const row = sessions.items.find(item => item.sessionId === selected)
      if (row?.blank === true && row.projections?.values?.agentPreset === agent) return selected
    }
    // 首次打开时 DSH 可自动选中空白会话；已有对话时通过页面开始下一次会话。
    await business.locator('textarea:visible, [contenteditable="true"]:visible').last().waitFor()
    sessionId = await selectedBlank()
    if (!sessionId) {
      await business.getByRole('button', { name: '新建会话', exact: true }).last().click()
      const deadline = Date.now() + 30_000
      do {
        sessionId = await selectedBlank()
        if (sessionId) break
        await delay(250)
      } while (Date.now() < deadline)
    }
    assert.match(sessionId ?? '', /^session-[a-f0-9-]{36}$/, '页面须选中属于本次 Mock Preset 的空白原生会话')
    await waitForToolDiscovery(business, sessionId)
    first = await submitTurn(business, sessionId, operations ? operationsPrompt : prompt, 1)
    assert.equal(first.sessionId, sessionId, '工具探针与实际输入不是同一原生会话')
  }
  report.sessionId = sessionId
  const extraFields = []
  let reviewedMessageId
  if (operations) {
    assert.match(first.browserRpcId, /^[a-f0-9-]{36}$/)
    report.browserRpcId = first.browserRpcId
    const deadline = Date.now() + 20_000
    let events
    do {
      const snapshot = await native('session/events', { address: { kind: 'session', sessionId }, maxMessages: 100 })
      assert.equal(snapshot.hasMore, false, '运维回访须回读该独立会话的全部原生事件')
      events = snapshot.records.map(record => record.event)
      if (events.some(event => event.type === 'turn/end')) break
      await delay(250)
    } while (Date.now() < deadline)
    const user = events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && event.data.source.rpcId)
    const turn = user.length === 1 ? user[0] : undefined
    assert.ok(turn, '运维原生会话不是本次唯一提交')
    report.requestId = turn.data.source.rpcId
    assert.equal(report.requestId, first.requestId, '原生请求身份与浏览器提交内容不一致')
    assert.equal((turn.data.content ?? turn.data.message?.content).filter(part => part.type === 'text').map(part => part.text).join('\n'),
      operationsPrompt, '运维原生 Trace 未保存本次验收问题')
    const calls = events.filter(event => event.type === 'tool/call')
    const results = events.filter(event => event.type === 'tool/result')
    const assets = calls.filter(event => event.data.name === tool)
    const answer = events.filter(event => event.type === 'assistant/message').at(-1)?.data?.message
    const reply = answer?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? ''
    assert.ok(events.find(event => event.type === 'turn/end' && event.seq > turn.seq)?.data?.reason?.kind === 'completed'
      && assets.length === 1 && calls.length === results.length
      && calls.every(call => {
        const args = typeof call.data.arguments === 'string' ? JSON.parse(call.data.arguments) : call.data.arguments
        return results.filter(event => event.seq > call.seq && event.data.message?.toolCallId === call.data.callId && !event.data.message?.isError).length === 1
          && (call === assets[0] ? args?.assetId === 9106 && Object.keys(args).length === 1
            : call.data.name === 'skill' ? /^zz-test-j04-[a-f0-9]{12}$/.test(args?.name) && Object.keys(args).length === 1
            : ['list_mcp_resources', 'list_mcp_resource_templates'].includes(call.data.name) && args?.server === 'journey-test-soc-readonly' && Object.keys(args).length === 1)
      }), '反馈前须确认唯一的固定资产读取，辅助调用限本机验收 Skill 和只读发现')
    assert.ok(/\b9106\b/.test(reply) && /\bmock-app\b/.test(reply) && /模拟|mock/i.test(reply.replace(/mock-app/g, '')),
      '回复各项验收结果待确认，尚未提交反馈')
    reviewedMessageId = answer.id
    assert.match(reviewedMessageId, /^[a-f0-9-]{36}$/)
    if (reopen) {
      assert.equal(report.requestId, reopen.requestId)
      assert.equal(reviewedMessageId, reopen.messageId)
    }
    for (const [field, pattern] of [
      ['IP 地址', /\b192\.0\.2\.10\b/],
      ['资产类型', /\bSERVER\b|资产类型[^\n]{0,12}服务器/],
      ['状态', /(?:状态|status)[^\n]{0,12}\bonline\b|\bonline\s*[（(]\s*在线/i],
      ['归属部门', /\bdeptId\b[\s:：=]*\d+/i],
      ['网络层级', /(?:网络层级|网络层|networkLevel)[^\n]{0,30}\btest\b/i],
      ['最后观测时间', /\b2026-11-15T00:00:00(?:\.000)?Z\b/],
      ['回执标记', /\bHEP-J04-[A-F0-9]{12}\b/],
    ]) {
      const match = reply.match(pattern)
      if (match) extraFields.push({ field, quoted: match[0] })
    }
    report.requestedFields = ['资产编号', '主机名', '是否为模拟数据']
    report.prompt = operationsPrompt
    report.extraFields = extraFields
  } else assert.equal((await submitTurn(business, sessionId, followup, 2)).sessionId, sessionId)

  const nativeWrites = [], platformWrites = []
  business.on('request', request => {
    const url = new URL(request.url())
    if (url.origin !== entry.origin || request.method() !== 'POST') return
    if (url.pathname === entry.pathname.slice(0, -1) + nativePut) nativeWrites.push(request.postDataJSON()?.payload?.args?.request)
    if (url.pathname === entry.pathname.slice(0, -1) + localFeedback && request.postDataJSON()?.native_version) platformWrites.push(request.postDataJSON())
  })

  const ratings = [extraFields.length ? [0, 'negative', '有问题的回答', 1] : [0, 'positive', '好的回答', 1]]
  if (!operations) ratings.push([1, 'negative', '有问题的回答', 2])
  for (const [index, rating, label, count] of ratings) {
    checkpoint(`提交原生${rating === 'positive' ? '点赞' : '点踩'}并保存${count}轮评测反馈`)
    const before = [nativeWrites.length, platformWrites.length]
    const scores = business.getByRole('button', { name: label, exact: true })
    await (operations ? scores.last() : scores.nth(index)).click()
    const nativeDialog = business.getByRole('dialog', { name: '提交反馈', exact: true })
    const note = !operations ? `原生反馈验收 ${acceptanceId} ${rating}`
      : extraFields.length ? `同批运维回访 ${acceptanceId}：资产编号 9106、主机名 mock-app 和模拟来源正确。此请求只需这三项，回复额外提供了${extraFields.map(item => item.field).join('、')}。`
        : `同批运维回访 ${acceptanceId}：已确认本地模拟资产 9106、主机名 mock-app 及模拟来源。`
    await nativeDialog.getByRole('textbox', { name: '反馈详情', exact: true }).fill(note)
    const [nativeResponse] = await Promise.all([
      post(business, nativePut), nativeDialog.getByRole('button', { name: '提交', exact: true }).click(),
    ])
    assert.equal(nativeResponse.status(), 200, '原生评分 HTTP 写入失败')
    const nativeBody = nativeRequest(nativeResponse, 'messageFeedback/put')
    const persisted = (await nativeResponse.json()).result
    assert.ok(persisted?.ok === true && persisted.value?.ok === true, '原生评分未保存')
    await nativeDialog.waitFor({ state: 'hidden' })
    const dialog = business.getByRole('dialog', { name: '评测反馈', exact: true })
    await dialog.getByRole('button', { name: '轮次设定', exact: true }).click()
    const spinner = dialog.getByRole('spinbutton', { name: '最近轮数' })
    assert.equal(await spinner.inputValue(), '1', '新反馈默认选择最近一轮')
    await spinner.fill(String(count))
    const [previewResponse] = await Promise.all([
      post(business, localFeedback, body => body?.turn_count === count && !body.native_version
        && (!operations || body.message_id === reviewedMessageId)),
      dialog.getByRole('button', { name: '预览', exact: true }).click(),
    ])
    assert.equal(previewResponse.status(), 200, '无法预览所选回复的轮次范围')
    const selection = await previewResponse.json()
    assert.match(selection.selection_sha256, digest)
    assert.equal(selection.turns.length, count)
    const scope = dialog.getByRole('list', { name: '选中轮次', exact: true })
    await scope.getByRole('listitem').nth(count - 1).waitFor()
    assert.equal(await scope.getByRole('listitem').count(), count)
    assert.deepEqual([nativeWrites.length, platformWrites.length], [before[0] + 1, before[1]], '选轮预览只读，原生评分已保存一次')
    await dialog.screenshot({ path: join(evidence, `${rating}-selected-turns.png`) })

    const [actualResponse] = await Promise.all([
      post(business, localFeedback, body => Boolean(body?.native_version)),
      dialog.getByRole('button', { name: '保存评测反馈', exact: true }).click(),
    ])
    assert.equal(actualResponse.status(), 200, '平台未接收本次原生评分')
    const captured = actualResponse.request().postDataJSON()
    const receipt = await actualResponse.json()
    assert.equal(receipt.status, 'received')
    assert.match(receipt.feedback_id, /^feedback-[a-f0-9-]{36}$/)
    assert.equal(captured.session_id, sessionId)
    assert.equal(captured.message_id, nativeBody.messageId)
    assert.equal(captured.turn_count, count)
    assert.equal(captured.expected_selection_sha256, selection.selection_sha256)
    assert.equal(captured.native_version, receipt.native_version)
    assert.equal(captured.native_version, persisted.value.value.version)
    assert.equal(nativeBody.sessionId, sessionId)
    assert.equal(nativeBody.rating, rating)
    assert.equal(nativeBody.note, note)
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual([nativeWrites.length, platformWrites.length], before.map(value => value + 1), '一次提交应恰好写入一次原生和一次平台反馈')
    const readback = await native('messageFeedback/list', { sessionId })
    assert.equal(readback.ok, true)
    const latest = readback.value.items.find(item => item.messageId === captured.message_id)
    assert.ok(latest?.version === captured.native_version && latest.rating === rating, '原生评分回读的版本或极性不符')
    const { items } = await platform('agents/feedback/list', { agent_id: agent, instance_id: instance, feedback_id: receipt.feedback_id })
    assert.equal(items.length, 1, '同次提交仅允许一条平台记录')
    const [row] = items
    assert.ok(row.id === receipt.feedback_id && row.agent_id === agent && row.instance_id === instance && row.source_id === sourceId && row.source_digest === sourceDigest
      && row.session_id === sessionId && row.message_id === captured.message_id && row.native_version === captured.native_version
      && row.rating === rating && row.note === note && row.runtime_generation === runtimeGeneration,
    '平台反馈缺少与原生评分一致的运行代次、来源、会话或回复')
    assert.deepEqual(row.selected_turn_ids, selection.turns.map(turn => turn.id))

    checkpoint(`回查${count}轮反馈的授权轨迹`)
    const route = new URL(`#/evaluation?${new URLSearchParams({ tab: 'feedback', agent_id: agent, instance_name: instance })}`, base)
    await platformPage.goto(route.href, { waitUntil: 'domcontentloaded' })
    const tabs = platformPage.getByRole('tablist', { name: '评测工作区' })
    const feedbackTab = tabs.getByRole('tab', { name: '评测反馈', exact: true, selected: true })
    await feedbackTab.waitFor()
    const panelId = await feedbackTab.getAttribute('aria-controls')
    assert.match(panelId, /^[a-z0-9-]+$/)
    const panel = platformPage.locator(`#${panelId}[role="tabpanel"]`)
    await panel.waitFor()
    const selected = await archive(platformPage, panel, row, selection)
    const events = selected.trace.turns.flatMap(turn => turn.events)
    const calls = events.filter(event => event.type === 'tool/call' && (!operations || event.name === tool))
    assert.equal(calls.length, 1, '所选轨迹应只有一次固定本地资产查询')
    assert.equal(calls[0].name, tool)
    const arguments_ = JSON.parse(calls[0].text)
    assert.deepEqual(typeof arguments_ === 'string' ? JSON.parse(arguments_) : arguments_, { assetId: 9106 })
    assert.ok(events.some(event => event.type === 'tool/result' && event.id === calls[0].id && !event.failed
      && /\b9106\b/.test(event.text) && /\bmock-app\b/i.test(event.text)), '未回查到实际 Mock 9106 回执')
    assert.ok(/\b9106\b/.test(events.at(-1).text) && /\bmock-app\b/i.test(events.at(-1).text), '被评回复缺少固定模拟资产结果')
    report.feedback.push({ id: row.id, rating, sessionId, messageId: row.message_id, runtimeGeneration: row.runtime_generation,
      nativeVersion: row.native_version, selectedTurnIds: row.selected_turn_ids, selectionSha256: selection.selection_sha256,
      traceSha256: selected.trace_sha256, nativeWrites: 1, platformWrites: 1, mock: { assetId: 9106, hostname: 'mock-app' } })
  }

  assert.equal(nativeWrites.length, ratings.length)
  assert.equal(platformWrites.length, ratings.length)
  if (!operations) {
    assert.notEqual(report.feedback[0].messageId, report.feedback[1].messageId)
    assert.equal(report.feedback[0].selectedTurnIds[0], report.feedback[1].selectedTurnIds[0])
  }
  const persisted = await platform('agents/feedback/list', { agent_id: agent, instance_id: instance })
  assert.deepEqual(persisted.items.filter(item => !operations || item.session_id === sessionId).map(item => item.id).sort(),
    report.feedback.map(item => item.id).sort(),
    '隔离实例须恰好保留本轮两条评分')
  const unauthorized = await browser.newContext()
  try {
    const rpcId = randomUUID(), method = 'agents/feedback/selected-trace'
    const response = await unauthorized.request.post(new URL(`harness-platform/${method}`, base).href, { maxRedirects: 0,
      headers: { origin: base.origin }, data: { type: 'client-request', rpcId, method, payload: { feedback_id: report.feedback.at(-1).id } } })
    assert.ok([303, 401, 403].includes(response.status()) || response.status() === 200 && (await response.json()).result?.ok === false,
      '匿名客户端不能回查评测反馈轨迹')
  } finally { await unauthorized.close() }
  if (reopen) report.preventedNavigationWrites = blockedWrites
  report.state = 'pass'
  report.stage = 'complete'
} catch (error) {
  report.error = String(error.message).split('\n', 1)[0]
  await business?.screenshot({ path: join(evidence, 'feedback-failure.png'), timeout: 5000 }).catch(() => {})
  if (report.stage.startsWith('回查')) {
    await platformPage?.screenshot({ path: join(evidence, 'feedback-list-failure.png'), timeout: 5000 }).catch(() => {})
  }
  process.exitCode = 1
} finally {
  await browser.close()
  writeFileSync(join(evidence, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify(report))
}
