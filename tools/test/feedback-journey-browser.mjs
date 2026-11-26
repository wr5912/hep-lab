import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const agent = 'security-operations-expert-mock'
const tool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'
const localFeedback = '/api/business-control/evaluation-feedback'
const nativePut = '/api/messageFeedback/put'
const digest = /^sha256:[a-f0-9]{64}$/
const prompt = `请仅通过工具 ${tool} 查询一次本地模拟台账中的资产 9106，参数为 {"assetId":9106}。根据回执简短回复资产编号、主机名和是否为模拟数据。无需调用其他工具或读取文件。`
const followup = '请只根据刚才的查询结果，复述本地模拟资产的编号和主机名。无需发出新的工具调用。'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const { base: baseUrl, account, workspaceId, instance, entry: entryUrl, sourceId, sourceDigest, loadedDigest, runtimeGeneration, toolProbe, hostBrowser } = JSON.parse(Buffer.concat(chunks).toString())
const base = new URL(baseUrl), entry = new URL(entryUrl)
const privateHost = /^(?:127\.0\.0\.1|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2[0-9]|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)$/
assert.ok([base, entry].every(url => url.protocol === 'http:' && privateHost.test(url.hostname) && url.port && !url.username && !url.password && !url.hash && !url.search))
assert.equal(base.pathname, '/hep/')
assert.equal(entry.hostname, base.hostname)
assert.notEqual(base.port, '18120')
assert.match(instance, /^zz-test-06-[a-z0-9-]+$/)
assert.equal(entry.pathname, `/agents/${agent}/instances/${instance}/`)
assert.match(workspaceId, /^workspace-[a-f0-9-]{36}$/)
assert.match(sourceId, /^business:security-operations-expert-mock@[a-f0-9]{40}$/)
assert.match(sourceDigest, digest)
assert.match(loadedDigest, digest)
assert.match(runtimeGeneration, /^[a-f0-9]{32}$/)
if (toolProbe !== undefined) assert.match(toolProbe, /^api\/hep-uat\/j04-[a-f0-9]{12}$/)

const browserModule = await import(hostBrowser ? pathToFileURL(hostBrowser.module).href : 'playwright')
const chromium = browserModule.chromium ?? browserModule.default.chromium
const evidence = hostBrowser?.evidence ?? '/evidence'
const report = { state: 'fail', agent, instance, workspaceId, sourceId, sourceDigest, loadedDigest, runtimeGeneration, stage: 'preflight', feedback: [] }
const acceptanceId = randomUUID()
const browser = await chromium.launch({ headless: true, executablePath: hostBrowser?.executable ?? '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server'] })
report.browserVersion = browser.version()

function checkpoint(stage) {
  report.stage = stage
  console.error(`旅程 06 浏览器 ${stage}`)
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
  assert.deepEqual(stored.items, [], '试用实例已有历史反馈，不能复用作本轮新对象')
  const mock = new URL(`http://${entry.hostname}:18087/mcp/`)
  const active = value.servers.filter(server => server.enabled !== false)
  const master = active.find(server => server.id === 'ai-soc-master')
  assert.ok(master && master.url === mock.href && !master.specUrl && !master.managementUrl, '资产工具没有绑定本地只读 Mock')
  assert.deepEqual(master.tools, { mode: 'selected', names: ['get_soc_asset_by_asset_id'] })
  assert.ok(active.filter(server => server.id !== master.id).every(server => /^zz-test-02-src-[a-f0-9]{12}$/.test(server.id)
    && !server.specUrl && (server.url === mock.href || server.url === 'http://127.0.0.1:18087/mcp/')),
  '仅允许本轮及 02 的隔离本机 MCP 源')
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

async function submitTurn(page, content, expectedReplies) {
  const editor = page.locator('textarea:visible, [contenteditable="true"]:visible').last()
  await editor.fill(content)
  const [response] = await Promise.all([post(page, '/api/session/prompt'), editor.press('Enter')])
  assert.equal((await response.json()).result?.value?.accepted, true, '未受理原生会话输入')
  const request = nativeRequest(response, 'session/prompt')
  assert.match(request.sessionId, /^session-[a-f0-9-]{36}$/)
  await page.getByRole('button', { name: '有问题的回答', exact: true }).nth(expectedReplies - 1).waitFor({ timeout: 120_000 })
  return request.sessionId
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

async function archive(page, panel, row, note, selection) {
  await panel.getByRole('button', { name: `查看反馈 ${note}`, exact: true }).click({ timeout: 40_000 })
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
  checkpoint('打开试用实例并新建会话')
  await business.goto(entry.href, { waitUntil: 'domcontentloaded' })
  const [created] = await Promise.all([post(business, '/api/session/create'),
    business.getByRole('button', { name: '新建会话', exact: true }).last().click()])
  const creation = (await created.json()).result
  assert.ok(creation?.ok === true && creation.value?.agentPreset === agent, '原生会话未绑定本次 Mock Preset')
  const { sessionId } = creation.value
  assert.match(sessionId, /^session-[a-f0-9-]{36}$/)
  await waitForToolDiscovery(business, sessionId)
  assert.equal(await submitTurn(business, prompt, 1), sessionId, '工具探针与实际输入不是同一原生会话')
  assert.equal(await submitTurn(business, followup, 2), sessionId)
  report.sessionId = sessionId

  const nativeWrites = [], platformWrites = []
  business.on('request', request => {
    const url = new URL(request.url())
    if (url.origin !== entry.origin || request.method() !== 'POST') return
    if (url.pathname === entry.pathname.slice(0, -1) + nativePut) nativeWrites.push(request.postDataJSON()?.payload?.args?.request)
    if (url.pathname === entry.pathname.slice(0, -1) + localFeedback && request.postDataJSON()?.native_version) platformWrites.push(request.postDataJSON())
  })

  for (const [index, rating, label, count] of [[0, 'positive', '好的回答', 1], [1, 'negative', '有问题的回答', 2]]) {
    checkpoint(`在原生弹窗设置并提交${count}轮${rating === 'positive' ? '点赞' : '点踩'}`)
    const before = [nativeWrites.length, platformWrites.length]
    await business.getByRole('button', { name: label, exact: true }).nth(index).click()
    const dialog = business.getByRole('dialog', { name: '提交反馈', exact: true })
    await verifyDialogGeometry(dialog)
    const note = `原生反馈验收 ${acceptanceId} ${rating}`
    await dialog.getByRole('textbox', { name: '反馈详情', exact: true }).fill(note)
    await dialog.getByRole('button', { name: '轮次设定', exact: true }).click()
    const spinner = dialog.getByRole('spinbutton', { name: '最近轮数' })
    assert.equal(await spinner.inputValue(), '1', '新反馈默认选择最近一轮')
    await spinner.fill(String(count))
    const [previewResponse] = await Promise.all([
      post(business, localFeedback, body => body?.turn_count === count && !body.native_version),
      dialog.getByRole('button', { name: '预览', exact: true }).click(),
    ])
    assert.equal(previewResponse.status(), 200, '无法预览所选回复的轮次范围')
    const selection = await previewResponse.json()
    assert.match(selection.selection_sha256, digest)
    assert.equal(selection.turns.length, count)
    const scope = dialog.getByRole('list', { name: '选中轮次', exact: true })
    await scope.getByRole('listitem').nth(count - 1).waitFor()
    assert.equal(await scope.getByRole('listitem').count(), count)
    assert.deepEqual([nativeWrites.length, platformWrites.length], before, '试用反馈预览不应保存评分或平台记录')
    await dialog.screenshot({ path: join(evidence, `${rating}-selected-turns.png`) })

    const [nativeResponse, actualResponse] = await Promise.all([
      post(business, nativePut), post(business, localFeedback, body => Boolean(body?.native_version)),
      dialog.getByRole('button', { name: '提交', exact: true }).click(),
    ])
    assert.equal(nativeResponse.status(), 200, '原生评分 HTTP 写入失败')
    const nativeBody = nativeRequest(nativeResponse, 'messageFeedback/put')
    const persisted = (await nativeResponse.json()).result
    assert.ok(persisted?.ok === true && persisted.value?.ok === true, '原生评分未保存')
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
    assert.ok(row.agent_id === agent && row.instance_id === instance && row.source_id === sourceId && row.source_digest === sourceDigest
      && row.session_id === sessionId && row.message_id === captured.message_id && row.native_version === captured.native_version
      && row.rating === rating && row.note === note && row.runtime_generation === runtimeGeneration,
    '平台反馈缺少与原生评分一致的运行代次、来源、会话或回复')
    assert.deepEqual(row.selected_turn_ids, selection.turns.map(turn => turn.id))

    checkpoint(`回查${count}轮反馈的授权轨迹`)
    const route = new URL(`#/evaluation?${new URLSearchParams({ tab: 'feedback', agent_id: agent, instance_name: instance })}`, base)
    await platformPage.goto('about:blank')
    await platformPage.goto(route.href, { waitUntil: 'domcontentloaded' })
    const tabs = platformPage.getByRole('tablist', { name: '评测工作区' })
    const feedbackTab = tabs.getByRole('tab', { name: '评测反馈', exact: true })
    await feedbackTab.waitFor()
    const panelId = await feedbackTab.getAttribute('aria-controls')
    assert.match(panelId, /^[a-z0-9-]+$/)
    const panel = platformPage.getByRole('tabpanel').and(platformPage.locator(`#${panelId}`))
    const selected = await archive(platformPage, panel, row, note, selection)
    const events = selected.trace.turns.flatMap(turn => turn.events)
    const calls = events.filter(event => event.type === 'tool/call')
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

  assert.equal(nativeWrites.length, 2)
  assert.equal(platformWrites.length, 2)
  assert.notEqual(report.feedback[0].messageId, report.feedback[1].messageId)
  assert.equal(report.feedback[0].selectedTurnIds[0], report.feedback[1].selectedTurnIds[0])
  const persisted = await platform('agents/feedback/list', { agent_id: agent, instance_id: instance })
  assert.deepEqual(persisted.items.map(item => item.id).sort(), report.feedback.map(item => item.id).sort(),
    '隔离实例须恰好保留本轮两条评分')
  const unauthorized = await browser.newContext()
  try {
    const rpcId = randomUUID(), method = 'agents/feedback/selected-trace'
    const response = await unauthorized.request.post(new URL(`harness-platform/${method}`, base).href, { maxRedirects: 0,
      headers: { origin: base.origin }, data: { type: 'client-request', rpcId, method, payload: { feedback_id: report.feedback[1].id } } })
    assert.ok([303, 401, 403].includes(response.status()) || response.status() === 200 && (await response.json()).result?.ok === false,
      '匿名客户端不能回查评测反馈轨迹')
  } finally { await unauthorized.close() }
  report.state = 'pass'
  report.stage = 'complete'
} catch (error) {
  report.error = String(error.message).split('\n', 1)[0]
  await business?.screenshot({ path: join(evidence, 'feedback-failure.png'), timeout: 5000 }).catch(() => {})
  process.exitCode = 1
} finally {
  await browser.close()
  writeFileSync(join(evidence, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify(report))
}
