import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { createHash } from 'node:crypto'
import { closeSync, createReadStream, openSync, readSync, statSync, writeFileSync } from 'node:fs'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const config = JSON.parse(Buffer.concat(chunks).toString())
const base = config.base.endsWith('/') ? config.base : config.base + '/', origin = new URL(base).origin
const report = { at: new Date().toISOString(), base, agent: config.agent, checks: [], errors: [] }
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true }), page = await context.newPage()
page.setDefaultTimeout(60_000)
page.on('pageerror', error => report.errors.push(error.message))
const check = (name, condition, detail) => { report.checks.push({ name, ok: Boolean(condition), detail }); assert.ok(condition, name); console.log(`通过：${name}`) }
const rpc = async (action, payload = {}) => {
  const response = await context.request.post(base + 'harness-platform/agents/deployment/' + action, { headers: { origin }, timeout: 120_000,
    maxRetries: action === 'status' ? 2 : 0,
    data: { type: 'client-request', rpcId: crypto.randomUUID(), method: 'agents/deployment/' + action, payload } })
  const result = (await response.json()).result
  if (!result?.ok) throw new Error(result?.error?.message || `导出接口 HTTP ${response.status()}`)
  return result.value
}
const dialog = () => page.getByRole('dialog', { name: '导出独立运行包', exact: true })
const notifications = () => page.getByRole('region', { name: '导出通知', exact: true })
try {
  const login = await context.request.post(base + 'login', { form: config.account, headers: { origin }, maxRedirects: 0 })
  check('真实平台认证', login.status() === 303)
  await page.goto(base + '#/agents', { waitUntil: 'domcontentloaded' })
  await page.getByRole('searchbox', { name: '搜索智能体', exact: true }).fill(config.agent)
  await page.locator('.harness-agent-list').getByRole('button').filter({ hasText: config.agent }).first().click()
  await page.getByText('更多操作', { exact: true }).click()
  await page.getByRole('button', { name: '导出独立运行包', exact: true }).click()
  await dialog().getByLabel('部署网络').selectOption('offline')
  await dialog().getByRole('button', { name: '检查安装包', exact: true }).click()
  await dialog().getByText('可以生成安装包。包内包含连接凭据，请妥善保管。', { exact: true }).waitFor()
  check('当前业务资产离线导出预览通过', true)
  const accepted = page.waitForResponse(response => response.url().endsWith('/agents/deployment/export'))
  await dialog().getByRole('button', { name: /^(?:准备并)?生成安装包$/ }).click()
  const response = await accepted, result = (await response.json()).result
  assert.ok(result?.ok, JSON.stringify(result?.error))
  report.jobId = result.value.id
  check('生成请求受理并返回持久任务', result.value.state === 'running' && Boolean(report.jobId))
  await dialog().getByRole('progressbar', { name: '安装包生成进度' }).waitFor()
  await page.screenshot({ path: '/evidence/progress.png' })
  await dialog().getByRole('button', { name: '收起进度', exact: true }).click()
  check('收起进度后窗口关闭且任务继续', !await dialog().count() && (await rpc('status', { job_id: report.jobId })).state === 'running')
  await page.getByRole('button', { name: /^通知(?:，.*)?$/ }).click()
  await notifications().getByText('正在生成安装包', { exact: true }).first().waitFor()
  await notifications().getByRole('button', { name: '查看进度', exact: true }).first().click()
  await dialog().getByRole('progressbar', { name: '安装包生成进度' }).waitFor()
  check('顶部通知可重新打开真实导出进度', true)
  await dialog().getByRole('button', { name: '收起进度', exact: true }).click()
  await page.reload({ waitUntil: 'domcontentloaded' })
  let job
  const deadline = Date.now() + 600_000
  while (Date.now() < deadline) {
    job = await rpc('status', { job_id: report.jobId })
    if (job.state !== 'running') break
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  check('实际离线安装包生成完成', job?.state === 'completed', { state: job?.state, error: job?.error, filename: job?.filename, size: job?.size })
  await page.getByRole('button', { name: /^通知(?:，.*)?$/ }).click()
  const item = notifications().locator('li').filter({ has: page.locator(`a[href*="job_id=${report.jobId}"]`) })
  await item.getByRole('link', { name: '下载安装包', exact: true }).waitFor()
  await item.getByText('下载地址', { exact: true }).click()
  const href = await item.getByRole('link', { name: '下载安装包', exact: true }).getAttribute('href')
  check('刷新后完成通知包含文件名和下载地址', (await item.innerText()).includes(job.filename) && new URL(href).origin === origin)
  report.download = href
  assert.match(job.filename, /^[a-zA-Z0-9._-]+\.zip$/)
  const receiving = page.waitForEvent('download', { timeout: 120_000 })
  await item.getByRole('link', { name: '下载安装包', exact: true }).click()
  const download = await receiving, file = `/evidence/${job.filename}`
  await download.saveAs(file)
  assert.equal(await download.failure(), null)
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  const prefix = Buffer.alloc(4), descriptor = openSync(file, 'r')
  try { readSync(descriptor, prefix, 0, 4, 0) } finally { closeSync(descriptor) }
  report.downloaded = { file: job.filename, bytes: statSync(file).size, sha256: hash.digest('hex'), expected_sha256: job.sha256, suggested_filename: download.suggestedFilename() }
  check('浏览器完整下载 ZIP 并核对实际大小和 SHA256', report.downloaded.suggested_filename === job.filename
    && prefix.toString('hex') === '504b0304' && report.downloaded.bytes === job.size && report.downloaded.sha256 === job.sha256, report.downloaded)
  await page.screenshot({ path: '/evidence/completed.png' })
  await page.setViewportSize({ width: 390, height: 844 })
  const box = await notifications().boundingBox()
  check('移动端通知窗口在视口内可操作', box && box.x >= 0 && box.x + box.width <= 391)
  await page.screenshot({ path: '/evidence/mobile.png' })
  check('页面无脚本异常', report.errors.length === 0, report.errors)
} catch (error) {
  report.failure = error.stack?.replace(/^(\s*-\s*(?:cookie|authorization|proxy-authorization):).*$/gim, '$1 [redacted]')
  await page.screenshot({ path: '/evidence/failure.png' }).catch(() => {})
  if (report.jobId) {
    try { const job = await rpc('status', { job_id: report.jobId }); if (job.state === 'running') await rpc('cancel', { job_id: report.jobId }) } catch {}
  }
  process.exitCode = 1
} finally {
  await browser.close()
  report.state = report.failure ? 'fail' : 'pass'
  writeFileSync('/evidence/result.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ state: report.state, checks: report.checks.length, jobId: report.jobId, failure: report.failure }))
}
