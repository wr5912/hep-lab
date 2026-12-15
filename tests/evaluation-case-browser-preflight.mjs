import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { chromium } from 'playwright'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const { base: address, account, agentId, caseId } = JSON.parse(Buffer.concat(chunks).toString())
const base = new URL(address)
const localBridge = /^172\.(?:1[6-9]|2[0-9]|3[01])\.\d+\.\d+$/
assert.ok(base.protocol === 'http:' && (base.hostname === '127.0.0.1' || localBridge.test(base.hostname))
  && base.port && base.port !== '18120' && base.pathname === '/hep/' && !base.username && !base.password && !base.search && !base.hash)
assert.equal(agentId, journeyAgentId)
assert.equal(caseId, 'U-ASSET-002')
const source = `business:${agentId}`
const report = { state: 'fail', source, caseId, blockedActions: 0, phase: 'browser' }
let browser
let started
try {
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server'], timeout: 15_000 })
  const context = await browser.newContext({ locale: 'zh-CN' })
  const login = await context.request.post(new URL('login', base).href, { form: account,
    headers: { origin: base.origin }, maxRedirects: 0, timeout: 10_000 })
  assert.equal(login.status(), 303, '评测页面预检无法登录私有平台')
  await context.route('**/harness-platform/agents/eval/*', async route => {
    if (route.request().postDataJSON()?.method === 'agents/eval/list') return route.continue()
    report.blockedActions++
    return route.abort('blockedbyclient')
  })
  const page = await context.newPage()
  page.setDefaultTimeout(18_000)
  const url = new URL(`#/evaluation?${new URLSearchParams({ agent_id: agentId, experiment_id: source, tab: 'runs' })}`, base)
  started = performance.now()
  report.phase = 'open-dialog'
  const detail = page.waitForResponse(response => response.url().endsWith('/harness-platform/agents/detail')
    && response.request().postDataJSON()?.payload?.experiment_id === source, { timeout: 25_000 })
  const visible = (async () => {
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    await page.getByRole('button', { name: '新建评测', exact: true }).click()
    const dialog = page.locator('dialog[aria-labelledby="evaluation-config-title"]')
    await dialog.getByRole('button', { name: '自选用例', exact: true }).click()
    await dialog.getByRole('textbox', { name: '搜索待评测用例' }).fill(caseId)
    report.phase = 'select-case'
    const choice = dialog.getByRole('checkbox', { name: `执行 ${caseId}`, exact: true })
    const error = dialog.getByRole('alert').filter({ hasText: '评测数据读取' })
    await choice.or(error).first().waitFor()
    if (!await choice.isVisible()) throw new Error((await error.first().textContent()) || '评测页面没有显示固定用例')
  })()
  const [response] = await Promise.all([detail, visible])
  const detailResult = (await response.json()).result
  assert.ok(response.ok() && detailResult?.ok && detailResult.value?.source_id === source
    && detailResult.value?.evaluation?.cases?.some(row => row.id === caseId), '页面未从实际固定版本读回用例')
  assert.equal(report.blockedActions, 0, '读取用例不应触发评测写入')
  report.state = 'pass'
} catch (error) {
  const message = String(error.message).split('\n', 1)[0]
  report.error = report.phase === 'select-case' && error.name === 'TimeoutError'
    ? `评测弹窗等待 18 秒后仍未显示用例 ${caseId}。` : message
  process.exitCode = 1
} finally {
  if (started !== undefined) report.elapsedMs = Math.round(performance.now() - started)
  await browser?.close()
  writeFileSync('/evidence/result.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
}
