import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright'

const config = JSON.parse(readFileSync('/evidence/browser-config.llm-api-key', 'utf8'))
const report = { state: 'running', checks: [], errors: [] }
const check = (name, ok, detail) => { report.checks.push({ name, ok: Boolean(ok), detail }); assert.ok(ok, name); console.log('通过：' + name) }
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage', `--unsafely-treat-insecure-origin-as-secure=${new URL(config.base).origin}`] })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] })
const page = await context.newPage(), base = new URL(config.base)
page.setDefaultTimeout(45_000)
page.on('pageerror', error => report.errors.push(error.message))
try {
  const authenticated = await context.request.post(new URL('login', base).href, { form: config.account, headers: { origin: base.origin }, maxRedirects: 0 })
  check('私有平台浏览器登录', authenticated.status() === 303)
  await page.goto(new URL('#/mcp', base).href, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: '工具与资源分组', exact: true }).click()
  const manager = page.locator('.mcp-manager')
  await manager.getByRole('button', { name: '＋ 新增分组', exact: true }).click()
  await manager.getByLabel('分组 ID', { exact: true }).fill(config.groupId)
  const server = manager.locator(`details[data-server-id="${config.serverId}"]`)
  await server.locator('summary').click()
  await server.getByRole('button', { name: '发现工具与资源', exact: true }).click()
  await server.getByRole('searchbox').fill(config.toolName)
  const row = server.locator('.mcp-check').filter({ hasText: config.toolName }).first()
  await row.locator('input[type="checkbox"]').first().check()
  if (await row.locator('input[type="checkbox"]').count() > 1) await row.locator('input[type="checkbox"]').last().check()
  else {
    await server.getByRole('searchbox').fill(config.resourceTemplate)
    await server.locator('.mcp-check').filter({ hasText: config.resourceTemplate }).first().locator('input[type="checkbox"]').check()
  }
  await manager.getByRole('button', { name: '保存更改', exact: true }).first().click()
  const copy = manager.getByRole('button', { name: '复制分组链接', exact: true })
  await copy.waitFor(); await assert.doesNotReject(() => copy.click())
  const link = await page.evaluate(() => navigator.clipboard.readText())
  check('保存分组即可复制原生v2链接', link === new URL(`mcp/groups/${config.groupId}/v2`, base).href, { link })
  report.link = link
  check('无需另行生成Token', await manager.locator('#mcp-shared-token').inputValue().then(value => /^[a-f0-9]{64}$/.test(value)))
  check('当前页面没有脚本异常', report.errors.length === 0, report.errors)
  await page.screenshot({ path: '/evidence/group-saved.png' })
  report.state = 'pass'
} catch (error) {
  report.state = 'fail'; report.error = error.message
  await page.screenshot({ path: '/evidence/group-failure.png' }).catch(() => {})
} finally {
  await browser.close()
  writeFileSync('/evidence/browser-result.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify({ state: report.state, checks: report.checks.length, error: report.error }))
  process.exitCode = report.state === 'pass' ? 0 : 1
}
