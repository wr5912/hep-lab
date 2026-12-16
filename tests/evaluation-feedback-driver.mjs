import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const { base, account, agent, journey, hostBrowser } = JSON.parse(Buffer.concat(chunks).toString())
const browserModule = await import(hostBrowser ? pathToFileURL(hostBrowser.module).href : 'playwright')
const chromium = browserModule.chromium ?? browserModule.default.chromium
const evidence = hostBrowser?.evidence ?? '/evidence'
const origin = new URL(base).origin
const report = { agent, state: 'fail' }
const browser = await chromium.launch({ headless: true, executablePath: hostBrowser?.executable ?? '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server'] })

async function verifyFeedbackJourney(context, page, panel) {
  const { entry, instance, runId, caseId } = journey
  const businessEntry = new URL(entry)
  assert.equal(businessEntry.hostname, new URL(base).hostname, '业务入口与本次隔离平台同主机')
  assert.equal(businessEntry.protocol, 'http:')
  assert.equal(businessEntry.pathname, `/agents/${agent}/instances/${instance}/`)
  assert.match(agent, /^zz-test-[a-z0-9-]+$/)
  assert.match(instance, /^zz-test-[a-z0-9-]+$/)
  assert.match(runId, /^[a-f0-9-]{36}$/)
  const note = `原生反馈验收 ${runId}`
  const business = await context.newPage()
  try {
    report.stage = 'business-open'
    await business.goto(entry, { waitUntil: 'domcontentloaded' })
    await business.getByText('project', { exact: true }).first().click()
    const editor = business.locator('textarea:visible, [contenteditable="true"]:visible').last()
    await editor.fill('请只读取本地 Mock 台账列表，注明数据来源和资产总数。')
    const sent = business.waitForResponse(response => new URL(response.url()).pathname.endsWith('/api/session/prompt')
      && response.request().method() === 'POST')
    await editor.press('Enter')
    assert.equal((await (await sent).json()).result?.value?.accepted, true)
    report.stage = 'native-feedback'
    await business.getByRole('button', { name: '好的回答', exact: true }).last().click({ timeout: 80_000 })
    const dialog = business.getByRole('dialog', { name: '提交反馈', exact: true })
    await dialog.getByRole('textbox', { name: '反馈详情' }).fill(note)
    const saved = business.waitForResponse(response => new URL(response.url()).pathname.endsWith('/api/business-control/evaluation-feedback')
      && response.request().postDataJSON()?.native_version)
    await dialog.getByRole('button', { name: '提交', exact: true }).click()
    const scope = business.getByRole('dialog', { name: '评测反馈', exact: true })
    await scope.getByRole('button', { name: '保存评测反馈', exact: true }).click()
    const captured = await saved
    assert.equal(captured.status(), 200, '平台接收本次原生评分')
    const native = captured.request().postDataJSON()
    const captureReceipt = await captured.json()
    assert.equal(native.turn_count, 1)
    assert.ok(native.session_id && native.message_id && native.native_version)
    assert.equal(captureReceipt.native_version, native.native_version)
    assert.match(captureReceipt.feedback_id, /^feedback-[a-f0-9-]{36}$/)
    await scope.waitFor({ state: 'hidden' })
    report.journey = { runId, instance, sessionId: native.session_id, messageId: native.message_id,
      turnCount: native.turn_count, nativeVersion: native.native_version, feedbackId: captureReceipt.feedback_id }
  } catch (error) {
    await business.screenshot({ path: join(evidence, 'feedback-native-failure.png'), timeout: 5000 }).catch(() => undefined)
    throw error
  } finally {
    await business.close()
  }

  const route = new URL(`#/evaluation?${new URLSearchParams({ tab: 'feedback', agent_id: agent, instance_name: instance })}`, base)
  report.stage = 'case-confirmation'
  await page.goto('about:blank')
  await page.goto(route.href, { waitUntil: 'domcontentloaded', timeout: 65_000 })
  await panel.getByRole('combobox', { name: '筛选用例关联' }).selectOption('unlinked')
  try {
    await panel.getByRole('link', { name: note, exact: true }).click({ timeout: 45_000 })
  } catch (error) {
    await page.screenshot({ path: join(evidence, 'feedback-list-failure.png'), timeout: 5000 }).catch(() => undefined)
    throw error
  }
  await panel.getByRole('region', { name: '原始交互与证据' }).waitFor()
  const archiveResponse = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/agents/feedback/selected-trace'))
  await panel.getByRole('button', { name: '查看所选原始轨迹', exact: true }).click()
  const archive = (await (await archiveResponse).json()).result
  assert.equal(archive?.ok, true, '已授权的平台入口可回查所选原生记录')
  assert.equal(archive.value.status, 'archived')
  assert.equal(archive.value.trace.turns.length, report.journey.turnCount)
  assert.equal(archive.value.trace.turns.at(-1).events.at(-1).id, report.journey.messageId, '已封存轨迹截止被评回复')
  assert.match(archive.value.trace_sha256, /^sha256:[a-f0-9]{64}$/)
  await panel.getByRole('region', { name: '所选原始轨迹' }).getByText('显示截至被评回复的已选原生事件。文本已脱敏，附件仅留类型。', { exact: true }).waitFor()
  report.journey.traceSha256 = archive.value.trace_sha256
  await panel.getByRole('button', { name: '返回反馈列表', exact: true }).click()
  const operations = panel.getByRole('button', { name: '操作 ' + note, exact: true })
  const actions = panel.getByRole('group', { name: '反馈操作 ' + note, exact: true })
  await operations.click()
  const [confirmation] = await Promise.all([
    page.waitForEvent('dialog').then(async dialog => {
      const message = dialog.message()
      await dialog.dismiss()
      return message
    }),
    actions.getByRole('button', { name: '删除反馈', exact: true }).click(),
  ])
  assert.match(confirmation, /^删除反馈「/)
  await operations.click()
  await actions.getByRole('button', { name: '整理复测用例', exact: true }).click()
  const draft = panel.getByRole('region', { name: '复测用例' })
  await draft.getByRole('button', { name: '新增用例', exact: true }).click()
  await draft.getByRole('textbox', { name: '新增用例名称' }).fill('核对本地模拟台账资产总数')
  await draft.getByRole('textbox', { name: '新增用例编号' }).fill(caseId)
  await draft.getByRole('textbox', { name: '复测条件', exact: true }).fill('本地 Mock 台账固定为两条只读模拟资产。')
  await draft.getByRole('textbox', { name: '新增用例预期行为' }).fill('依据台账回执给出准确的资产总数，并明确数据来自本地模拟台账。')
  const previewed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/agents/feedback/candidate-preview')
    && response.request().postDataJSON()?.payload?.draft)
  await draft.getByRole('button', { name: '预览加入用例', exact: true }).click()
  const previewResult = (await (await previewed).json()).result
  if (!previewResult?.ok || !previewResult.value?.diff) throw new Error(previewResult?.error?.message || '平台未返回用例预览差异')
  await draft.getByText('新增用例差异', { exact: true }).waitFor()
  await page.screenshot({ path: join(evidence, 'feedback-case-preview.png') })
  const applied = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/agents/feedback/candidate-apply'))
  await draft.getByRole('button', { name: '确认加入用例', exact: true }).click()
  const response = await applied
  const receipt = (await response.json()).result
  const submitted = response.request().postDataJSON()?.payload
  assert.equal(receipt?.ok, true, '平台确认写入用例')
  assert.equal(receipt.value.case?.id, caseId)
  assert.match(receipt.value.sha256, /^[a-f0-9]{64}$/)
  assert.match(submitted.feedback_id, /^feedback-[a-f0-9-]{36}$/)
  assert.equal(report.journey.feedbackId, submitted.feedback_id, '真实归档、平台列表和确认用例使用同一网关回执')
  assert.equal(archive.value.feedback_id, submitted.feedback_id)
  await draft.getByRole('heading', { name: '已纳入用例 · 尚未复测' }).waitFor()
  await page.screenshot({ path: join(evidence, 'feedback-case-confirmed.png') })
  await panel.getByRole('button', { name: '返回反馈列表', exact: true }).click()
  const association = panel.getByRole('combobox', { name: '筛选用例关联' })
  assert.equal(await association.inputValue(), 'unlinked')
  await association.selectOption('linked')
  await panel.getByRole('link', { name: note, exact: true }).waitFor()
  await operations.click()
  assert.equal(await actions.getByRole('button', { name: '删除反馈（已关联用例）', exact: true }).isDisabled(), true)
  Object.assign(report.journey, { feedbackId: submitted.feedback_id, caseId, documentSha256: receipt.value.sha256 })
}

try {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } })
  const auth = await context.request.post(new URL('login', base).href, { form: account, headers: { origin }, maxRedirects: 0 })
  assert.equal(auth.status(), 303, '隔离平台登录失败')
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  await page.goto(new URL(`#/evaluation?${new URLSearchParams({ agent_id: agent })}`, base).href,
    { waitUntil: 'domcontentloaded', timeout: 65_000 })
  const tabs = page.getByRole('tablist', { name: '评测工作区' })
  const feedback = tabs.getByRole('tab', { name: '评测反馈', exact: true })
  await feedback.click()
  const panelId = await feedback.getAttribute('aria-controls')
  assert.ok(panelId && /^[a-z0-9-]+$/.test(panelId), '评测反馈页签须关联独立内容面板')
  const panel = page.getByRole('tabpanel').and(page.locator(`#${panelId}`))
  await panel.waitFor({ state: 'visible' })
  assert.equal(await feedback.getAttribute('aria-selected'), 'true')
  assert.equal(await page.getByRole('dialog', { name: '评测反馈' }).count(), 0)
  await page.screenshot({ path: join(evidence, 'feedback-tab.png') })
  await tabs.getByRole('tab', { name: '测试用例', exact: true }).click()
  await panel.waitFor({ state: 'hidden' })
  await feedback.click()
  await panel.waitFor({ state: 'visible' })
  if (journey) await verifyFeedbackJourney(context, page, panel)
  report.state = 'pass'
} catch (error) {
  report.error = error.message
  process.exitCode = 1
} finally {
  await browser.close()
  writeFileSync(join(evidence, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify(report))
}
