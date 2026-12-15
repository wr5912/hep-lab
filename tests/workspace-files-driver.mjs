import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { writeFileSync } from 'node:fs'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const config = JSON.parse(Buffer.concat(chunks).toString())
const base = config.base.endsWith('/') ? config.base : config.base + '/'
const report = { state: 'running', base, checks: [], errors: [], scope: '管理助手和现有业务实例的原生工作区文件树、隐藏文件开关与浏览器偏好，保留管理助手文件搜索；不修改 Harness 文件' }
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, detail }); assert.ok(ok, name); console.log(`通过：${name}`) }
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
const page = await context.newPage()
page.setDefaultTimeout(30_000)
page.on('pageerror', error => report.errors.push(error.message))
const rpc = async (endpoint, payload = {}) => {
  const response = await context.request.post(new URL('harness-platform/' + endpoint, base).href, {
    headers: { origin: new URL(base).origin },
    data: { type: 'client-request', rpcId: crypto.randomUUID(), method: endpoint, payload },
  })
  const body = await response.json()
  assert.ok(body.result?.ok, body.result?.error?.message)
  return body.result.value
}
async function selectSession(sessionId) {
  const row = page.locator(sessionId ? '[data-row-key="session:' + sessionId + '"]' : '[data-row-key^="session:"]').first()
  await page.locator('[data-sidebar-toggle]:visible, [data-sidebar-opener]:visible').first().waitFor()
  const open = page.getByRole('button', { name: /^(打开侧边栏|Open sidebar)$/ }).first()
  if (await open.isVisible()) await open.click()
  await row.click()
}
async function openFiles() {
  const search = page.locator('[data-files-search-toggle]')
  if (!await search.isVisible()) {
    await page.locator('[data-sidebar-right-toggle]:visible, [data-sidebar-right-expand]:visible').first().waitFor()
    const expand = page.getByRole('button', { name: /^(打开右侧边栏|Open right sidebar)$/ })
    if (await expand.isVisible()) await expand.click()
    const tab = page.getByRole('tab', { name: /^(文件|Files)(\s|$)/ }).first()
    if (await tab.isVisible()) await tab.click()
    else {
      const files = page.locator('[data-sidebar-right-guide-entry="files"]')
      if (!await files.isVisible()) await page.getByRole('button', { name: /^(新标签页|New tab)$/ }).first().click()
      await files.click()
    }
  }
  await search.waitFor({ state: 'visible' })
  if (await search.getAttribute('aria-expanded') !== 'true') await search.click()
  const toggle = page.locator('[data-files-show-hidden]')
  await toggle.waitFor({ state: 'visible' })
  return toggle
}
async function verifyFiles(label, marker) {
  const toggle = await openFiles()
  report[label] = await page.locator('[data-path-label][data-files-path]').evaluate(path => ({
    header: [...path.parentElement.children].map(node => ({ tag: node.tagName, html: node.outerHTML.slice(0, 2500) })),
    duplicateToggleCount: document.querySelectorAll('[data-workspace-files-show-hidden]').length,
  }))
  check(`${label}原生搜索栏提供隐藏文件开关`, /^(显示隐藏项|Show hidden entries)$/.test(await toggle.getAttribute('aria-label')))
  if (await toggle.getAttribute('aria-pressed') === 'true') await toggle.click()
  await page.getByText(marker, { exact: true }).waitFor({ state: 'hidden' })
  await toggle.click()
  await page.getByText(marker, { exact: true }).waitFor({ state: 'visible' })
  check(`${label}切换后真实文件树显示隐藏资产`, await toggle.getAttribute('aria-pressed') === 'true')
  await page.screenshot({ path: `/evidence/${label}-hidden-files.png` })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openFiles()
  check(`${label}刷新后保留原生显示偏好`, await toggle.getAttribute('aria-pressed') === 'true')
  await page.getByText(marker, { exact: true }).waitFor({ state: 'visible' })
  await toggle.click()
  await page.getByText(marker, { exact: true }).waitFor({ state: 'hidden' })
  check(`${label}可以恢复隐藏文件默认设置`, await toggle.getAttribute('aria-pressed') === 'false')
  check(`${label}没有重复扩展按钮`, report[label].duplicateToggleCount === 0)
  check(`${label}原生搜索仍可打开`, await page.locator('[data-files-search]').isVisible())
}
async function verifyManagerSearch() {
  const trigger = page.getByRole('button', { name: '查找文件和文件夹', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '查找工作区文件', exact: true })
  await dialog.getByRole('textbox', { name: '文件或文件夹关键字' }).fill('business-agents/README.md')
  const file = dialog.locator('button[title="business-agents/README.md"]')
  await file.waitFor()
  check('管理助手保留搜索弹窗和真实文件检索', await file.isVisible())
  await file.click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('tab', { name: /^README\.md(\s|$)/ }).waitFor()
  check('保留的搜索结果通过原生标签页打开文件', true)
}
try {
  const login = await context.request.post(new URL('login', base).href, { form: config.account, headers: { origin: new URL(base).origin }, maxRedirects: 0 })
  check('真实平台认证', login.status() === 303)
  const prepared = await rpc('assistant/prepare-session')
  report.manager_session_id = prepared.session_id
  await page.goto(base + '#/conversations', { waitUntil: 'domcontentloaded' })
  await selectSession(prepared.session_id)
  await verifyFiles('manager', '.manager-workspace')
  await verifyManagerSearch()
  const instance = await rpc('instances/url', { name: 'security-operations-expert-1' })
  await page.goto(instance.url, { waitUntil: 'domcontentloaded' })
  await selectSession()
  await verifyFiles('business', '.agents')
  check('两类页面没有脚本异常', report.errors.length === 0, report.errors)
  report.state = 'pass'
} catch (error) {
  report.state = 'fail'
  report.failure = error.message
  report.body = (await page.locator('body').innerText().catch(() => '')).slice(-7000)
  await page.screenshot({ path: '/evidence/failure.png' }).catch(() => {})
} finally {
  await browser.close()
  writeFileSync('/evidence/result.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ state: report.state, checks: report.checks.length, failure: report.failure }))
  process.exitCode = report.state === 'pass' ? 0 : 1
}
