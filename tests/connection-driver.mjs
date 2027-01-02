import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { writeFileSync } from 'node:fs'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const config = JSON.parse(Buffer.concat(chunks).toString())
const report = { state: 'running', started: new Date().toISOString(), checks: [], console: [], sockets: [], failures: [], responses: [], clientBundles: [], scope: '现有业务实例新建专用会话、真实模型只读对话及三分钟浏览器原生事件连接；不调用 SOC 写操作' }
const check = (name, ok) => { report.checks.push({ name, ok: !!ok }); assert.ok(ok, name); console.log('通过：' + name) }
const path = url => { try { return new URL(url).pathname } catch { return url } }
const stamp = () => new Date().toISOString()
const save = () => writeFileSync('/evidence/result.json', JSON.stringify(report, null, 2) + '\n')
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
await context.addInitScript(() => {
  const Original = window.WebSocket
  window.WebSocket = class extends Original {
    constructor(...args) {
      super(...args)
      this.addEventListener('close', event => console.warn('[connection-evidence] ' + JSON.stringify({ path: new URL(this.url).pathname, code: event.code, reason: event.reason, wasClean: event.wasClean })))
    }
  }
})
const page = await context.newPage()
page.setDefaultTimeout(30000)
page.on('console', event => {
  if (['warning', 'error'].includes(event.type())) { report.console.push({ at: stamp(), type: event.type(), text: event.text() }); save() }
})
page.on('pageerror', error => { report.console.push({ at: stamp(), type: 'pageerror', text: error.message }); save() })
page.on('requestfailed', request => { report.failures.push({ at: stamp(), path: path(request.url()), error: request.failure()?.errorText }); save() })
page.on('response', response => {
  const url = new URL(response.url())
  if (url.pathname.endsWith('/plugins/') && url.search.includes('client.js')) report.clientBundles.push(url.pathname + url.search)
  if (response.status() >= 400) { report.responses.push({ at: stamp(), path: path(response.url()), status: response.status() }); save() }
})
page.on('websocket', socket => {
  const entry = { path: path(socket.url()), opened: stamp(), sent: 0, received: 0 }
  report.sockets.push(entry)
  socket.on('framesent', () => { entry.sent++ })
  socket.on('framereceived', ({ payload }) => {
    entry.received++; entry.lastReceived = stamp()
    try {
      const frame = JSON.parse(String(payload))
      if (['error', 'end'].includes(frame.type)) (entry.streamEnds ??= []).push({ at: stamp(), type: frame.type, error: frame.error })
    } catch {}
  })
  socket.on('socketerror', error => { entry.error = error; save() })
  socket.on('close', () => { entry.closed = stamp(); save() })
  save()
})
async function rpc(base, prefix, method, payload) {
  const response = await context.request.post(new URL(prefix + '/' + method, base).href, {
    headers: { origin: new URL(base).origin }, data: { type: 'client-request', rpcId: crypto.randomUUID(), method, payload },
  })
  assert.ok(response.ok(), method + ' HTTP ' + response.status())
  const body = await response.json()
  assert.ok(body.result?.ok, body.result?.error?.message || method)
  return body.result.value
}
try {
  const base = config.base.endsWith('/') ? config.base : config.base + '/'
  const login = await context.request.post(new URL('login', base).href, { form: config.account, headers: { origin: new URL(base).origin }, maxRedirects: 0 })
  check('真实平台认证', login.status() === 303)
  const instance = await rpc(base, 'harness-platform', 'instances/url', { name: config.instance || config.agent + '-1' })
  report.business_url = instance.url
  const native = (method, request) => rpc(instance.url, 'api', method, { args: { request } })
  const session = await native('session/create', {})
  report.session_id = session.sessionId
  check('业务原生会话创建成功', !!session.sessionId && session.agentPreset === config.agent)
  await native('session/rename', { sessionId: session.sessionId, title: '连接稳定性验收 ' + stamp() })
  const accepted = await native('session/prompt', { requestId: crypto.randomUUID(), sessionId: session.sessionId, mode: 'queue', content: [{ type: 'text', text: '这是连接稳定性验收，请只回复“连接验收收到”，不要调用工具。' }] })
  check('真实模型对话受理', accepted.accepted === true)
  await page.goto(instance.url, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-sidebar-toggle]:visible, [data-sidebar-opener]:visible').first().waitFor()
  const open = page.getByRole('button', { name: /^(打开侧边栏|Open sidebar)$/ }).first()
  if (await open.isVisible()) await open.click()
  const row = page.locator('[data-row-key="session:' + session.sessionId + '"]')
  await row.waitFor()
  await row.click()
  save()
  report.queries = []
  const started = Date.now()
  let round = 0
  while (Date.now() - started < 180000) {
    if (round++ % 3 === 0) await Promise.all(['agents/list', 'instances/sources', 'agents/business/detail'].map(async method => {
      const began = Date.now()
      await rpc(base, 'harness-platform', method, method === 'agents/business/detail' ? { agent_id: config.agent } : {})
      report.queries.push({ method, elapsed_ms: Date.now() - began })
    }))
    await page.waitForTimeout(5000)
    report.elapsed_ms = Date.now() - started
    save()
  }
  report.body_tail = (await page.locator('body').innerText()).slice(-3000)
  await page.screenshot({ path: '/evidence/connection.png' })
  check('真实模型回答呈现', report.body_tail.includes('连接验收收到'))
  check('原生事件连接无非预期重连', !report.console.some(event => /\[connection\].*(connection lost|not ready)/.test(event.text)))
  check('长连接覆盖三分钟对话观察', report.sockets.some(socket => socket.received > 0 && !socket.closed))
  check('原生事件连接未关闭或报错', report.sockets.length > 0 && report.sockets.every(socket => !socket.closed && !socket.error))
  check('业务页面不装载管理端客户端', report.clientBundles.length > 0 && report.clientBundles.every(url =>
    !/\b(?:harness-platform|hep-platform-client)\/client\.js(?:[?,&]|$)/.test(url)))
  check('并发智能体目录、详情和版本来源查询正常完成', report.queries.length >= 18)
  report.state = 'pass'
} catch (error) {
  report.state = 'fail'
  report.error = error.message
  await page.screenshot({ path: '/evidence/failure.png' }).catch(() => {})
} finally {
  report.finished = stamp()
  save()
  await browser.close()
  console.log(JSON.stringify({ state: report.state, error: report.error, sockets: report.sockets.length, warnings: report.console.length }))
  process.exitCode = report.state === 'pass' ? 0 : 1
}
