import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright'
import { writeFileSync } from 'node:fs'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const config = JSON.parse(Buffer.concat(chunks).toString())
const base = config.base.endsWith('/') ? config.base : config.base + '/'
const origin = new URL(base).origin, name = `gui-acceptance-${Date.now().toString(36)}`
const report = { at: new Date().toISOString(), base, name, agent: config.agent, checks: [], requests: [], network: [], errors: [], cleanup: null }
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }), page = await context.newPage()
page.setDefaultTimeout(60_000)
const check = (name, condition, detail) => { report.checks.push({ name, ok: Boolean(condition), detail }); assert.ok(condition, name); console.log(`通过：${name}`) }
const rpc = async (endpoint, payload = {}) => {
  const response = await context.request.post(base + 'harness-platform/instances/' + endpoint, { headers: { origin }, timeout: 120_000,
    data: { type: 'client-request', rpcId: crypto.randomUUID(), method: 'instances/' + endpoint, payload } })
  const result = (await response.json()).result
  if (!result?.ok) throw new Error(result?.error?.message || `实例接口 HTTP ${response.status()}`)
  return result.value
}
const current = async () => (await rpc('list')).instances.find(item => item.name === name)
const native = async (entry, method, request = {}) => {
  const response = await context.request.post(new URL(`api/${method}`, entry).href, { headers: { origin: new URL(entry).origin }, timeout: 120_000,
    data: { type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { [method === 'session/list' ? '_request' : 'request']: request } } } })
  const result = (await response.json()).result
  if (!result?.ok) throw new Error(result?.error?.message || `原生会话接口 HTTP ${response.status()}`)
  return result.value
}
const sessionEvents = async (entry, sessionId) => (await native(entry, 'session/events', { address: { kind: 'session', sessionId }, maxMessages: 100 })).records.map(record => record.event)
const eventsDigest = events => createHash('sha256').update(JSON.stringify(events)).digest('hex')
const instanceIdentity = instance => ({
  source_id: instance?.source_id,
  port: instance?.port,
  home_directory: instance?.home_directory,
  image_id: instance?.image_id,
  model_policy_sha256: createHash('sha256').update(JSON.stringify(instance?.model_policy ?? null)).digest('hex'),
})
let originalIdentity
let dropAck = false, dropQueries = 0, accepted
page.on('pageerror', error => report.errors.push(error.message))
page.on('requestfailed', request => report.network.push({ path: new URL(request.url()).pathname, error: request.failure()?.errorText }))
await context.route('**/harness-platform/instances/*', async route => {
  const request = route.request(), endpoint = new URL(request.url()).pathname.split('/').at(-1), input = request.postDataJSON()?.payload
  if (['start-operation', 'operation'].includes(endpoint)) report.requests.push({ endpoint, operation: input.operation, name: input.name, id: input.operation_id })
  if (endpoint === 'start-operation' && dropAck) {
    dropAck = false
    const response = await route.fetch({ timeout: 60_000 }), result = (await response.json()).result
    check('真实服务器受理后模拟丢失响应', result?.ok && result.value.state === 'running')
    await route.abort('failed'); accepted?.(); return
  }
  if (endpoint === 'operation' && dropQueries > 0) { dropQueries--; await route.abort('failed'); return }
  await route.continue()
})
const action = () => page.locator('dialog[aria-labelledby="instance-action-title"]')
const successful = async label => {
  await action().getByText(/操作回执：成功 [1-9]|失败 [1-9]|结果未知 [1-9]|未派发 [1-9]/).waitFor({ timeout: 180_000 })
  const receipt = await action().innerText()
  assert.match(receipt, /操作回执：成功 1 项，失败 0 项，结果未知 0 项/, receipt)
  check(label, true)
  await page.screenshot({ path: `/evidence/${report.checks.length}.png` })
  await action().getByRole('button', { name: '关闭', exact: true }).click()
}
async function openCreate() {
  await page.getByRole('button', { name: '新建实例', exact: true }).click()
  const dialog = page.locator('#instance-create')
  await dialog.getByRole('combobox', { name: '来源智能体', exact: true }).click()
  const popup = page.locator('.hep-search-popup')
  await popup.getByRole('textbox').fill(config.agent)
  await popup.getByRole('option').filter({ hasText: config.agent }).first().click()
  await dialog.getByRole('textbox', { name: '实例名', exact: true }).fill(name)
  await dialog.getByRole('button', { name: '查看创建预览', exact: true }).click()
  await action().getByRole('button', { name: '确认创建', exact: true }).waitFor()
}
async function lifecycle(button, confirmation, operation) {
  const previous = report.requests.filter(item => item.endpoint === 'start-operation' && item.operation === operation).length
  await page.getByLabel('状态筛选', { exact: true }).selectOption('all')
  const row = page.locator('tbody tr').filter({ hasText: name })
  await row.getByRole('button', { name: button, exact: true }).click()
  await action().getByRole('button', { name: confirmation, exact: true }).click()
  await successful(`GUI ${button}收到真实回执`)
  const calls = report.requests.filter(item => item.endpoint === 'start-operation' && item.operation === operation)
  check(`${button}仅派发一次`, calls.length === previous + 1)
  const receipt = await rpc('operation', { operation_id: calls.at(-1).id, name, operation })
  check(`${button}回执可独立查询`, receipt.state === 'responded' && receipt.result?.ok === true)
  if (operation !== 'delete') {
    const identity = instanceIdentity(await current())
    check(`${button}保持来源、端口、HOME、镜像与模型配置`, JSON.stringify(identity) === JSON.stringify(originalIdentity), { expected: originalIdentity, actual: identity })
  }
}
try {
  const response = await context.request.post(base + 'login', { form: config.account, headers: { origin }, maxRedirects: 0 })
  check('真实平台认证', response.status() === 303)
  await page.goto(base + '#/instances', { waitUntil: 'domcontentloaded' })
  await page.getByRole('heading', { name: '实例管理', exact: true }).waitFor()
  await openCreate()
  dropAck = true; dropQueries = 2
  const ack = new Promise(resolve => { accepted = resolve })
  await action().getByRole('button', { name: '确认创建', exact: true }).click()
  await ack
  report.storageBeforeReload = await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage).filter(([key]) => key.startsWith('harness-instance-operations:'))))
  await page.reload({ waitUntil: 'domcontentloaded' })
  report.storageAfterReload = await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage).filter(([key]) => key.startsWith('harness-instance-operations:'))))
  await page.screenshot({ path: '/evidence/reloaded.png' })
  await page.getByRole('button', { name: '查看历史操作回执', exact: true }).click()
  await successful('丢失受理响应并刷新页面后恢复原创建结果')
  let instance = await current()
  check('容器、来源和实际加载一致', instance?.state === 'running' && instance.asset_status?.status === 'current', { port: instance?.port, source: instance?.source_id, image: instance?.image_id })
  originalIdentity = instanceIdentity(instance)
  check('创建使用当前业务来源和持久运行身份', originalIdentity.source_id === `business:${config.agent}` && Number.isInteger(originalIdentity.port) && originalIdentity.port > 0
    && typeof originalIdentity.home_directory === 'string' && originalIdentity.home_directory.length > 0 && /^sha256:[0-9a-f]{64}$/.test(originalIdentity.image_id), originalIdentity)
  report.instance_identity = originalIdentity
  const creations = report.requests.filter(item => item.endpoint === 'start-operation' && item.operation === 'create')
  check('创建没有重复派发', creations.length === 1)
  const entry = (await rpc('url', { name })).url
  const session = await native(entry, 'session/create')
  report.session_id = session.sessionId
  const title = `${name} 同名重建会话保持`
  await native(entry, 'session/rename', { sessionId: session.sessionId, title })
  const beforeEvents = await sessionEvents(entry, session.sessionId)
  report.session_before = { events: beforeEvents.length, sha256: eventsDigest(beforeEvents), title }
  check('专用原生空会话已持久读取', beforeEvents.length > 0)
  await lifecycle('停止', '确认停止', 'stop')
  check('停止保留 HOME', (await current())?.home_preserved === true)
  await lifecycle('启动', '确认启动 1 项', 'start')
  await lifecycle('重启', '确认重启 1 项', 'restart')
  await lifecycle('重载', '确认重载 1 项', 'reload')
  instance = await current()
  check('生命周期后实际加载保持当前状态', instance?.asset_status?.status === 'current')
  const home = instance.home_directory
  await lifecycle('删除', '确认删除 1 项', 'delete')
  check('删除后无实例登记', !await current())
  await openCreate()
  await action().getByRole('button', { name: '确认创建', exact: true }).click()
  await successful('删除后 GUI 同名重建收到真实回执')
  const recreated = await current()
  check('同名重建复用持久 HOME 并核验实际加载', recreated?.home_directory === home && recreated?.asset_status?.status === 'current')
  const restoredEntry = (await rpc('url', { name })).url
  const sessions = await native(restoredEntry, 'session/list')
  check('同名重建保留原生会话身份', sessions.items.some(item => item.sessionId === session.sessionId))
  const afterEvents = await sessionEvents(restoredEntry, session.sessionId)
  check('同名重建保留原生会话标题', afterEvents.some(event => event.type === 'session/title' && event.data?.title === title))
  check('同名重建保留原生会话历史前缀', afterEvents.length >= beforeEvents.length && eventsDigest(afterEvents.slice(0, beforeEvents.length)) === report.session_before.sha256)
  check('同名重建仅追加一次创建派发', report.requests.filter(item => item.endpoint === 'start-operation' && item.operation === 'create').length === 2)
  await lifecycle('删除', '确认删除 1 项', 'delete')
  check('同名重建验收后无残留实例登记', !await current())
  report.cleanup = { complete: true, home_preserved: true }
  check('页面无脚本异常', report.errors.length === 0, report.errors)
} catch (error) {
  report.failure = error.stack?.replace(/^(\s*-\s*(?:cookie|authorization|proxy-authorization):).*$/gim, '$1 [redacted]')
  await page.screenshot({ path: '/evidence/failure.png' }).catch(() => {})
  process.exitCode = 1
} finally {
  // 验收只清理自己唯一命名的实例；失败证据、HOME 和会话继续保留。
  if (!report.cleanup) {
    try {
      const row = await current()
      if (row) { const receipt = await rpc('run', { name, operation: 'delete', expected_source_id: row.source_id }); report.cleanup = { complete: receipt.ok === true, receipt } }
      else report.cleanup = { complete: true }
    } catch (error) { report.cleanup = { complete: false, message: error.message } }
  }
  await browser.close()
  report.state = report.failure || !report.cleanup.complete ? 'fail' : 'pass'
  writeFileSync('/evidence/result.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ state: report.state, checks: report.checks.length, failure: report.failure, cleanup: report.cleanup.complete }))
}
