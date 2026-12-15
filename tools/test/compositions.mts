import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mcpCredentialFile } from '../../harness-engineering-platform/platform/plugin/src/mcp/credential-path.ts'

const { values } = parseArgs({ options: {
  'data-root': { type: 'string' }, base: { type: 'string' }, output: { type: 'string' },
  'timeout-ms': { type: 'string', default: '180000' }, gui: { type: 'boolean' }, help: { type: 'boolean' },
} })
if (values.help) {
  console.log('tools/with-env.sh node tools/test/compositions.mts [--gui] [--data-root PATH] [--base URL] [--output PATH] [--timeout-ms 180000]\n发现真实平台全部组合，使用固定无害输入调用已发布工具和草稿，读取原运行、节点与报告；--gui 另通过标准 Runtime 浏览器逐个点击 MCP 调试。')
  process.exit(0)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const program = process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform')
const data = resolve(values['data-root'] || process.env.HARNESS_ASSET_ROOT || join(root, 'manager-workspace/harness-engineering-platform-data'))
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const state = read(join(data, '.hep/state/platform-service/state.json'))
const base = new URL(values.base || state.publicUrl || state.url)
if (!base.pathname.endsWith('/')) base.pathname += '/'
const timeout = Number(values['timeout-ms'])
assert.ok(Number.isSafeInteger(timeout) && timeout >= 1000, '--timeout-ms 必须为至少 1000 的整数')
const directory = resolve(values.output || join(root, '.hep/evidence/compositions', new Date().toISOString().replace(/[:.]/g, '-')))
mkdirSync(directory, { recursive: true, mode: 0o700 })
const privateKey = /^(?:password|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|set-cookie|secret|headers)$/i
const publicValue = (value: any): any => Array.isArray(value) ? value.map(publicValue) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, privateKey.test(key) ? '[redacted]' : publicValue(item)]))
  : typeof value === 'string' ? value.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]').replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[redacted]') : value
const save = (name: string, value: unknown) => writeFileSync(join(directory, name), JSON.stringify(publicValue(value), null, 2) + '\n', { mode: 0o600 })
const report: any = { at: new Date().toISOString(), base: base.href, state: 'running', scope: '真实平台发现、调用、原运行与报告读回；本地固定 Mock 结果不代表外部业务系统效果', tools: [], drafts: [], gui: null }
const managerPath = join(data, existsSync(join(data, 'mcp/manager.json')) ? 'mcp/manager.json' : 'config/mcp-manager.json')
const managerBefore = createHash('sha256').update(readFileSync(managerPath)).digest('hex')
const credentialFile = mcpCredentialFile(data)
const credentialBefore = createHash('sha256').update(readFileSync(credentialFile)).digest('hex')
const manager = read(managerPath)
for (const server of manager.servers) {
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(server.specUrl || server.url).hostname), `组合验收需要本地 Mock 服务：${server.id}`)
}
const account = read(join(data, '.hep/state/credentials/admin.json'))
let cookie = ''
async function request(path: string, payload: unknown) {
  const response = await fetch(new URL(path, base), { method: 'POST', headers: { origin: base.origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeout) })
  const text = await response.text()
  let result: any
  try { result = JSON.parse(text) } catch { throw new Error(`${path} HTTP ${response.status} 未返回 JSON`) }
  if (!response.ok) throw new Error(`${path} HTTP ${response.status}：${JSON.stringify(publicValue(result)).slice(0, 500)}`)
  return result
}
async function rpc(action: string, payload: unknown = {}) {
  const rpcId = randomUUID(), method = `mcp/${action}`
  const response = await request(`harness-platform/${method}`, { type: 'client-request', rpcId, method, payload })
  assert.equal(response.rpcId, rpcId, 'RPC 回执标识一致')
  if (!response.result?.ok) throw Object.assign(new Error(response.result?.error?.message || '平台 RPC 无有效结果'), { code: response.result?.error?.code })
  return response.result.value
}
const diagnostic = (payload: any) => request('api/mcp-manager', { serverId: 'platform-compositions', ...payload })
function unpack(value: any): any {
  if (value?.structuredContent) return value.structuredContent
  if (value?.content?.length || value?.contents?.length) {
    const text = (value.content || value.contents).filter((part: any) => typeof part.text === 'string').map((part: any) => part.text).join('\n')
    try { return JSON.parse(text) } catch { return { ok: !value.isError, error: { message: text } } }
  }
  return value
}
function inputFor(name: string): any {
  if (/^inspection_/.test(name)) return { scope: { assetIds: [9106] }, ...(/reachability|routine|deep/.test(name) ? { reachability: { srcIp: '192.0.2.10', dstIp: '192.0.2.20', protocol: 'tcp', port: 443 } } : {}) }
  if (name === 'policy_change') return { stop: 'preview', changes: [{ deviceId: 'mock-device-01', configKind: 'ACL', operation: 'ADD', policyConfigKey: 'mock-policy', payload: {} }] }
  if (name === 'emergency_action') return { actionKey: 'mock-action', deviceId: 'mock-device-01', params: {}, stop: 'preview' }
  if (name === 'diagnose_business_access') return { source: { ip: '192.0.2.10', assetId: 9106 }, target: { ip: '192.0.2.20', assetId: 9107 }, protocol: 'tcp', port: 443 }
  if (name === 'diagnose_device_offline') return { asset: { ip: '192.0.2.10', assetId: 9106 }, observer: { ip: '192.0.2.20', assetId: 9107 } }
  if (name === 'xx_device_command') return { hostIp: '192.0.2.10', commandid: '87654321-3333-2222-1111-9876543210a1', stop: 'preview' }
  if (name === 'xx_device_policy') return { hostip: '192.0.2.10', delta: {}, stop: 'preview' }
  return undefined
}
function failures(run: any): any[] {
  const rows = Object.entries<any>(run?.nodes || {}).filter(([, node]) => node.status === 'failed' || node.error).map(([id, node]) => ({ node_id: id, status: node.status, error: node.error, httpStatus: node.httpStatus, operation: node.operationId }))
  if (!rows.length) for (const id of run?.nodes_summary?.failed || []) rows.push({ node_id: id, status: 'failed', error: run.error, httpStatus: undefined, operation: undefined })
  if (run?.error && !rows.length) rows.push({ node_id: 'prepare', status: 'failed', error: run.error, httpStatus: undefined, operation: undefined })
  return rows
}
async function inspect(row: any, raw: any) {
  const value = unpack(raw)
  row.tool_error = Boolean(raw?.isError || value?.ok === false)
  row.run_id = value?.result?.run_id || value?.run_id
  let run = row.run_id ? await rpc('compositionRun', { run_id: row.run_id }) : undefined
  const until = Date.now() + timeout
  while (run && ['accepted', 'queued', 'running', 'recovering'].includes(run.status) && Date.now() < until) {
    await new Promise(done => setTimeout(done, 300))
    run = await rpc('compositionRun', { run_id: row.run_id })
  }
  row.status = run?.status || (row.tool_error ? 'failed' : 'responded')
  row.failures = failures(run)
  row.error = publicValue(value?.error || (run?.error ? { message: run.error } : undefined))
  if (!run && row.error) row.failures.push({ node_id: 'prepare', status: 'failed', error: row.error.message, upstream_http_status: null })
  row.requests = run?.metrics?.requests
  row.artifacts = run?.artifacts?.map((artifact: any) => ({ id: artifact.id, filename: artifact.filename })) || []
  row.ok = !row.tool_error && (!run || ['completed', 'responded'].includes(run.status))
  row.configuration_gap = /^xx_device_/.test(row.name) && /真实XX(?:连接|工具)未配置/.test(JSON.stringify(row.error))
  if (run && ['accepted', 'queued', 'running'].includes(run.status)) row.error = { message: '等待原运行超时；不重新执行' }
  const queries: any = { artifacts: [], nodes: [] }
  if (row.run_id) {
    queries.run = await diagnostic({ action: 'callTool', toolName: 'get_composition_run', arguments: { run_id: row.run_id } })
    if (queries.run.isError) row.ok = false
    if (run?.status === 'completed') {
      for (const artifact of row.artifacts) {
        const response = await diagnostic({ action: 'callTool', toolName: 'get_composition_artifact', arguments: { run_id: row.run_id, artifactId: artifact.id } })
        queries.artifacts.push({ id: artifact.id, response })
        if (response.isError) {
          row.ok = false
          const error = unpack(response)?.error
          row.failures.push({ phase: 'artifact-read', artifact_id: artifact.id, http_status: 200, error })
          row.error ??= error
        }
        const receipt = unpack(response)?.result
        if (receipt?.contentType?.includes('application/json') && typeof receipt.body === 'string') {
          try {
            const result = JSON.parse(receipt.body)
            row.business = Object.fromEntries(['status', 'complete', 'execution_status', 'conclusion', 'counts', 'gaps', 'stop_reason'].filter(key => result[key] !== undefined).map(key => [key, result[key]]))
          } catch { row.ok = false; row.error = { message: '报告声明为 JSON，但正文无法解析' } }
        }
      }
      for (const nodeId of [...new Set<string>(Object.values<string[]>(run.detail_nodes || {}).flat())]) {
        const response = await diagnostic({ action: 'callTool', toolName: 'get_composition_details', arguments: { run_id: row.run_id, node_id: nodeId, offset: 0, limit: 50 } })
        queries.nodes.push({ node_id: nodeId, response })
        if (response.isError) {
          row.ok = false
          const error = unpack(response)?.error
          row.failures.push({ phase: 'node-read', node_id: nodeId, http_status: 200, error })
          row.error ??= error
        }
      }
    }
  }
  row.readback = { run: Boolean(queries.run && !queries.run.isError), artifacts: queries.artifacts.length, nodes: queries.nodes.length }
  save(`${row.name}.json`, { request: row.request, response: raw, run, queries })
  console.log(`${row.ok ? '通过' : '失败'}：${row.name}，${row.status}${row.run_id ? `，${row.run_id}` : ''}${row.error?.message ? `，${row.error.message}` : ''}`)
}
try {
  const auth = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual', headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(account), signal: AbortSignal.timeout(30_000) })
  assert.equal(auth.status, 303, '真实平台认证')
  cookie = auth.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  const catalog = await rpc('list'), discovered = await diagnostic({ action: 'test' })
  report.composition_revision_before = catalog.revision
  assert.ok(Array.isArray(discovered.tools), 'MCP 真实发现工具列表')
  save('discovery.json', { revision: catalog.revision, compositions: catalog.compositions, tools: discovered.tools })
  const queries = new Set(['get_composition_run', 'get_composition_artifact', 'get_composition_details'])
  for (const tool of discovered.tools.filter((tool: any) => !queries.has(tool.name))) {
    const row: any = { name: tool.name, inputSchema: tool.inputSchema }
    report.tools.push(row)
    const input = inputFor(tool.name)
    if (!input) { row.ok = false; row.status = 'blocked'; row.error = { message: '该组合尚无已核对的无害验收输入' }; continue }
    row.request = { action: 'callTool', serverId: 'platform-compositions', toolName: tool.name, arguments: input }
    try { await inspect(row, await diagnostic(row.request)) }
    catch (error) { row.ok = false; row.status = 'failed'; row.error = { message: (error as Error).message }; save(`${row.name}.json`, row) }
  }
  for (const entry of catalog.compositions.filter((entry: any) => entry.draft && !entry.published)) {
    const row: any = { name: entry.draft.toolName, composition_id: entry.id }, input = inputFor(entry.draft.toolName)
    report.drafts.push(row)
    const workflow = catalog.extension?.workflows?.find((item: any) => item.id === entry.draft.workflow)
    row.inputSchema = workflow?.inputSchema
    if (!input) { row.ok = false; row.status = 'blocked'; continue }
    row.request = { revision: catalog.revision, compositionId: entry.id, version: 'draft', input }
    try { await inspect(row, await rpc('executeComposition', row.request)) }
    catch (error) { row.ok = false; row.status = 'failed'; row.error = { message: (error as Error).message }; save(`${row.name}.json`, row) }
  }
  if (values.gui) {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    const identity = JSON.parse(execFileSync(process.env.HEP_PYTHON || 'python3', [join(program, 'runtime/adapters/dsh-container/source_contract.py'), '--image-identity-for', `linux/${arch}`], { encoding: 'utf8' }))
    const child = spawn('docker', ['run', '--rm', '-i', '--network', 'host', '--shm-size', '256m', '--workdir', '/opt/dsh/apps/web', '--mount', `type=bind,src=${directory},dst=/evidence`, '--entrypoint', 'node', identity.tag, '--input-type=module', '-e', browserSource()], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdin.end(JSON.stringify({ base: base.href, account,
      optionalCredentialServers: manager.servers.filter((server: any) => server.specUrl && server.authType !== 'login').map((server: any) => server.id),
      cases: report.tools.map((row: any) => ({ name: row.name, input: row.request?.arguments })) }))
    child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr)
    report.gui = { exitCode: await new Promise<number>((done, reject) => { child.once('error', reject); child.once('close', code => done(code ?? 1)) }) }
    if (existsSync(join(directory, 'gui.json'))) report.gui = { ...report.gui, ...read(join(directory, 'gui.json')) }
  }
  report.composition_revision_after = (await rpc('list')).revision
  report.compositions_unchanged = report.composition_revision_before === report.composition_revision_after
  const rows = [...report.tools, ...report.drafts]
  report.state = rows.some(row => !row.ok && !row.configuration_gap) || values.gui && !['pass', 'blocked'].includes(report.gui?.state) || !report.compositions_unchanged
    ? 'fail' : rows.some(row => row.configuration_gap) || report.gui?.state === 'blocked' ? 'blocked' : 'pass'
} catch (error) { report.state = 'fail'; report.error = { message: (error as Error).message } }
finally {
  report.configuration_unchanged = managerBefore === createHash('sha256').update(readFileSync(managerPath)).digest('hex')
  report.credentials_unchanged = credentialBefore === createHash('sha256').update(readFileSync(credentialFile)).digest('hex')
  if (!report.configuration_unchanged || !report.credentials_unchanged) report.state = 'fail'
  save('result.json', report)
  console.log(JSON.stringify({ state: report.state, published: report.tools.length, drafts: report.drafts.length, gui: report.gui?.state || 'not_run', evidence: directory }))
  process.exitCode = report.state === 'pass' ? 0 : report.state === 'blocked' ? 2 : 1
}

function browserSource() { return String.raw`
import { chromium } from 'playwright'; import {writeFileSync} from 'node:fs';
const chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);const config=JSON.parse(Buffer.concat(chunks).toString());
const browser=await chromium.launch({headless:true,executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']});
const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage();page.setDefaultTimeout(30000);
const report={state:'running',cases:[],configuration_checks:[],errors:[]};page.on('pageerror',error=>report.errors.push(error.message));
const fixture='gui-group-'+Date.now().toString(36);let groupSaved=false;
const check=(name,ok,detail)=>{report.configuration_checks.push({name,ok:!!ok,...(detail===undefined?{}:{detail})});if(!ok)throw new Error(name);};
const saveChanges=async()=>{const response=page.waitForResponse(r=>r.url().includes('/harness-platform/mcp/saveConfiguration')&&r.request().method()==='POST');await page.getByRole('button',{name:'保存更改',exact:true}).first().click();const r=await response,v=await r.json();check('GUI配置保存返回成功回执',r.ok()&&v.result?.ok===true);};
const removeOwnGroup=async()=>{await page.goto(config.base+'#/mcp?tab=groups',{waitUntil:'domcontentloaded'});const list=page.getByRole('complementary',{name:'分组列表'});await list.waitFor();const own=list.getByRole('button').filter({hasText:fixture});if(await own.count()){await own.click();page.once('dialog',dialog=>dialog.accept());await page.getByRole('button',{name:'删除分组',exact:true}).click();await saveChanges();await own.waitFor({state:'detached'});}groupSaved=false;};
try{
  const login=await context.request.post(config.base+'login',{form:config.account,headers:{origin:new URL(config.base).origin},maxRedirects:0});if(login.status()!==303)throw new Error('GUI认证失败');
 await page.goto(config.base+'#/mcp?tab=servers',{waitUntil:'domcontentloaded'});
 const servers=page.getByRole('complementary',{name:'服务器列表'});await servers.waitFor();
 for(const id of config.optionalCredentialServers){const item=servers.locator('[data-server-id="'+id+'"]');await item.waitFor();const badge=await item.locator('.mcp-service-badge').innerText();check('可选凭据服务不显示缺必填凭据：'+id,!/凭据待补充|登录授权信息待补充|请求 Header 凭据待补充/.test(badge),{server_id:id,badge});}
 await page.screenshot({path:'/evidence/gui-optional-credentials.png'});
 await page.goto(config.base+'#/mcp?tab=groups',{waitUntil:'domcontentloaded'});const token=page.locator('#mcp-shared-token');await token.waitFor();const existingToken=await token.inputValue();check('分组页无需点击生成即可使用已持久化Token',existingToken.length>0);
 await page.getByRole('button',{name:'＋ 新增分组',exact:true}).click();await page.getByRole('textbox',{name:'分组 ID',exact:true}).fill(fixture);check('未保存分组尚未发布链接',await page.locator('code.mcp-link').count()===0);groupSaved=true;await saveChanges();
 const link=page.locator('code.mcp-link');await link.waitFor();const href=await link.innerText();check('保存分组后立即生成v2链接',new URL(href).pathname.endsWith('/mcp/groups/'+fixture+'/v2'),{group:fixture,url:href});check('现有Token未被轮换',await token.inputValue()===existingToken);check('保存后复制链接按钮可用',await page.getByRole('button',{name:'复制分组链接',exact:true}).isEnabled());await page.screenshot({path:'/evidence/gui-saved-group-link.png'});
 await page.reload({waitUntil:'domcontentloaded'});await page.getByRole('complementary',{name:'分组列表'}).getByRole('button').filter({hasText:fixture}).click();await page.locator('code.mcp-link').waitFor();check('刷新后分组链接与Token保留',await page.locator('code.mcp-link').innerText()===href&&await page.locator('#mcp-shared-token').inputValue()===existingToken);
 await removeOwnGroup();check('本次分组已清理',await page.getByRole('complementary',{name:'分组列表'}).getByRole('button').filter({hasText:fixture}).count()===0);check('清理保存后现有Token保持',await page.locator('#mcp-shared-token').inputValue()===existingToken);
 await page.goto(config.base+'#/mcp?tab=connection&server_id=platform-compositions',{waitUntil:'domcontentloaded'});
 await page.getByRole('button',{name:'发现工具与资源',exact:true}).click();
 await page.getByRole('combobox',{name:'工具',exact:true}).waitFor();
 for(const item of config.cases){const row={name:item.name};report.cases.push(row);try{
  await page.getByRole('combobox',{name:'工具',exact:true}).click();const popup=page.locator('.hep-search-popup');await popup.getByRole('textbox').fill(item.name);await popup.getByRole('option').filter({hasText:item.name}).first().click();
  await page.getByRole('button',{name:'JSON 编辑',exact:true}).click();await page.getByRole('textbox',{name:'调用参数 JSON',exact:true}).fill(JSON.stringify(item.input));
  const pending=page.waitForResponse(response=>response.url().endsWith('/api/mcp-manager')&&response.request().method()==='POST'&&response.request().postDataJSON()?.action==='callTool',{timeout:180000});
  await page.getByRole('button',{name:'调用工具',exact:true}).click();const response=await pending;const result=await response.json();row.request=response.request().postDataJSON();row.httpStatus=response.status();row.toolError=!!result.isError;
  let value=result.structuredContent;try{value??=JSON.parse((result.content||[]).filter(x=>typeof x.text==='string').map(x=>x.text).join('\n'));}catch{}
  row.run_id=value?.result?.run_id||value?.run_id;row.error=value?.error;
  if(row.run_id){let run;const until=Date.now()+180000;do{const rpcId=crypto.randomUUID(),r=await context.request.post(config.base+'harness-platform/mcp/compositionRun',{headers:{origin:new URL(config.base).origin},data:{type:'client-request',rpcId,method:'mcp/compositionRun',payload:{run_id:row.run_id}}});run=(await r.json()).result?.value;if(!['accepted','queued','running'].includes(run?.status))break;await new Promise(r=>setTimeout(r,300));}while(Date.now()<until);row.workflow_status=run?.status;row.error??=run?.error;}
  await page.locator('.mcp-debug-status').filter({hasText:/调用完成|工具返回错误|请求失败|结果待核对/}).waitFor();row.phase=await page.locator('.mcp-debug-status').getAttribute('data-phase');row.ok=response.ok()&&!result.isError&&(!row.run_id||row.workflow_status==='completed');row.configuration_gap=/^xx_device_/.test(item.name)&&/真实XX(?:连接|工具)未配置/.test(JSON.stringify(row.error));await page.screenshot({path:'/evidence/gui-'+item.name+'.png'});
 }catch(error){row.ok=false;row.error=error.message;await page.screenshot({path:'/evidence/gui-'+item.name+'-failed.png'}).catch(()=>{});}}
 report.state=report.cases.length!==config.cases.length||report.cases.some(row=>!row.ok&&!row.configuration_gap)||report.errors.length?'fail':report.cases.some(row=>row.configuration_gap)?'blocked':'pass';
}catch(error){report.state='fail';report.error=error.message;}finally{if(groupSaved){try{await removeOwnGroup();report.fixture_cleanup=true;}catch(error){report.state='fail';report.cleanup_error=error.message;}}await browser.close();writeFileSync('/evidence/gui.json',JSON.stringify(report,null,2));console.log(JSON.stringify({gui:report.state,cases:report.cases.length,error:report.error}));process.exitCode=report.state==='pass'?0:report.state==='blocked'?2:1;}
` }
