import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const { base: address, account, request, preview, previewResult, requestSha256, hostBrowser } = JSON.parse(Buffer.concat(chunks).toString())
const base = new URL(address)
const privateHost = /^(?:127\.0\.0\.1|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2[0-9]|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)$/
assert.ok(base.protocol === 'http:' && privateHost.test(base.hostname) && base.port && base.port !== '18120'
  && base.pathname === '/hep/' && !base.username && !base.password && !base.hash && !base.search, '只验收同批私有平台')
const agent = journeyAgentId
assert.match(request.source, new RegExp(`^business:${agent}@[a-f0-9]{40}$`))
assert.equal(preview.source, request.source)
assert.equal(preview.inputsSha256, previewResult.inputs_sha256)
assert.match(preview.runId, /^run-[a-f0-9-]{36}$/)
const evidence = hostBrowser?.evidence ?? '/evidence'
const report = { state: 'fail', runId: preview.runId, inputsSha256: preview.inputsSha256, requestSha256,
  starts: 0, queries: [], layouts: [], detailReadRetries: 0 }
const browserModule = await import(hostBrowser ? pathToFileURL(hostBrowser.module).href : 'playwright')
const chromium = browserModule.chromium ?? browserModule.default.chromium
const browser = await chromium.launch({ headless: true, executablePath: hostBrowser?.executable ?? '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server'] })
report.browserVersion = browser.version()

function checkControls(payload) {
  assert.equal(payload.source, request.source)
  assert.equal(payload.executor, request.executor)
  assert.equal(payload.mode, request.mode)
  assert.equal(payload.review, request.review)
  assert.deepEqual(payload.cases?.toSorted(), request.cases.toSorted())
}

async function checkReceipt(response, { method, rpcId }) {
  assert.ok(response.ok(), `${method} HTTP ${response.status()}`)
  const envelope = await response.json()
  assert.equal(envelope.rpcId, rpcId, `${method} 回执身份不一致`)
  const receipt = envelope.result
  if (receipt?.ok !== true) {
    const code = /^[a-z0-9_-]{1,64}$/i.test(receipt?.error?.code ?? '') ? receipt.error.code : 'missing_receipt'
    const message = typeof receipt?.error?.message === 'string'
      ? receipt.error.message.trim().replace(/\s*\r?\n\s*/gu, ' / ').slice(-1200) : ''
    throw new Error(`${method} HTTP ${response.status()} ${code}${message ? ` ${message}` : ''}`)
  }
  assert.equal(receipt.value.run_id, preview.runId)
  assert.equal(receipt.value.run_created, true)
  assert.equal(receipt.value.source, request.source)
  assert.equal(receipt.value.request_sha256, requestSha256)
  assert.equal(receipt.value.frozen_inputs_available, true)
}

const release = Promise.withResolvers()
let reloaded = false, recovering = false, closing = false
try {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } })
  const login = await context.request.post(new URL('login', base).href, { form: account, headers: { origin: base.origin }, maxRedirects: 0 })
  assert.equal(login.status(), 303, '隔离平台登录失败')
  const page = await context.newPage()
  page.setDefaultTimeout(35_000)
  await context.route('**/harness-platform/agents/eval/*', async route => {
    const rpc = route.request().postDataJSON()
    try {
      if (rpc?.method === 'agents/eval/preview') {
        // 复用阶段 05 的真实预留，页面选择与完整验收请求须一致。
        checkControls(rpc.payload)
        return await route.fulfill({ json: { type: 'server-response', rpcId: rpc.rpcId,
          result: { ok: true, value: { run_id: preview.runId, run_created: false, result: previewResult } } } })
      }
      if (rpc?.method === 'agents/eval/start') {
        assert.equal(++report.starts, 1, '页面重复发送评测启动')
        checkControls(rpc.payload)
        assert.equal(rpc.payload.run_id, preview.runId)
        // 只补齐该批次已冻结、页面没有输入项的环境参数。
        const accepted = await route.fetch({ timeout: 95_000, postData: JSON.stringify({ ...rpc, payload: { ...request, run_id: preview.runId } }) })
        await checkReceipt(accepted, rpc)
        report.acceptedBeforeAbort = true
        return await route.abort('failed')
      }
      if (rpc?.method === 'agents/eval/status' && rpc.payload?.run_id === preview.runId) {
        report.queries.push({ runId: rpc.payload.run_id, afterReload: reloaded })
        if (!recovering) return await route.abort('failed')
        await release.promise
        const observed = await route.fetch()
        await checkReceipt(observed, rpc)
        return await route.fulfill({ response: observed })
      }
      if (rpc?.method === 'agents/eval/cancel' && rpc.payload?.run_id === preview.runId) {
        throw new Error('页面切换或恢复时取消了原评测')
      }
      await route.continue()
    } catch (error) {
      if (closing) return
      report.routeError ??= String(error.message).split('\n', 1)[0]
      await route.abort('failed').catch(() => {})
    }
  })
  const url = new URL(`#/evaluation?${new URLSearchParams({ agent_id: agent, experiment_id: request.source, tab: 'runs' })}`, base)
  const [detail] = await Promise.all([
    page.waitForResponse(response => {
      if (!response.url().endsWith('/harness-platform/agents/detail') || !response.ok()) return false
      return response.request().postDataJSON()?.payload?.experiment_id === request.source
    }, { timeout: 65_000 }),
    page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 65_000 }),
  ])
  await detail.finished()
  const dialog = page.locator('dialog[aria-labelledby="evaluation-config-title"]')
  const checkbox = id => dialog.getByRole('checkbox', { name: `执行 ${id}`, exact: true })
  const openCases = async () => {
    await page.getByRole('button', { name: '新建评测', exact: true }).click()
    await dialog.getByLabel('证据复核').selectOption(request.review)
    await dialog.getByRole('button', { name: '自选用例', exact: true }).click()
  }
  await openCases()
  const firstCase = checkbox(request.cases[0])
  const detailTimeout = dialog.getByRole('alert').filter({ hasText: '评测数据读取超时，请重试。' })
  await firstCase.or(detailTimeout).first().waitFor()
  if (!await firstCase.isVisible()) {
    report.detailReadRetries++
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    const refresh = page.getByRole('button', { name: '刷新', exact: true })
    await refresh.click()
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(button =>
      button.textContent?.trim() === '刷新' && button.getAttribute('aria-busy') === 'false'))
    await openCases()
  }
  for (const id of request.cases) {
    await dialog.getByRole('textbox', { name: '搜索待评测用例' }).fill(id)
    await checkbox(id).check()
  }
  await dialog.getByRole('button', { name: '启动评测', exact: true }).click()
  await dialog.getByRole('button', { name: '核对此次 Run', exact: true }).waitFor({ timeout: 120_000 })
  assert.ok(report.acceptedBeforeAbort && !report.routeError, report.routeError || '服务器须先实际受理，浏览器再丢弃回执')
  assert.ok(report.queries.some(row => !row.afterReload), '断线时须查询原 Run')

  reloaded = true
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 65_000 })
  const versions = page.getByRole('combobox', { name: '评测版本', exact: true })
  await versions.click()
  await page.getByRole('option', { name: /^当前工作树/ }).click()
  await page.waitForFunction(source => new URLSearchParams(location.hash.split('?')[1]).get('experiment_id') === source, `business:${agent}`)
  const retry = page.getByRole('button', { name: '核对原评测请求', exact: true })
  recovering = true
  await retry.click()
  await versions.focus()
  const selected = page.url()
  release.resolve()
  const receipt = page.getByRole('region', { name: '评测受理回执' })
  await receipt.getByText('已找到原评测', { exact: false }).waitFor()
  assert.equal(page.url(), selected, '迟到回执移换了当前对象')
  assert.equal(await versions.evaluate(element => element === document.activeElement), true, '迟到回执抢占了焦点')
  const link = receipt.getByRole('link', { name: '查看此评测' })
  assert.equal(new URLSearchParams((await link.getAttribute('href')).split('?')[1]).get('run_id'), preview.runId)
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 950 })
    const bounds = await link.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width, '窄屏回执链接应完整可达')
    report.layouts.push(width)
  }
  await link.click()
  await page.waitForFunction(runId => new URLSearchParams(location.hash.split('?')[1]).get('run_id') === runId, preview.runId)
  assert.ok(report.queries.some(row => row.afterReload), '刷新后须通过真实状态查询找回原 Run')
  assert.equal(report.starts, 1)
  assert.ok(!report.routeError, report.routeError)
  report.state = 'pass'
} catch (error) {
  report.error = String(error.message).split('\n', 1)[0]
  process.exitCode = 1
} finally {
  closing = true
  release.resolve()
  await browser.close()
  writeFileSync(join(evidence, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
}
