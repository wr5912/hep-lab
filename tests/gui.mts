import { readJourneyAccount } from './journey-account.mts'
import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deployToolRoot } from './deploy-tool-path.mts'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const program = process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform')
const data = process.env.HARNESS_ASSET_ROOT || join(root, repositoryPathsFor(root).data)
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const state = read(join(data, '.hep/state/platform-service/state.json'))
const base = state.publicUrl || state.url
if (!base || state.status === 'stopped') throw new Error('GUI 验收需要已启动的平台；使用 packages/tooling/hep-deploy/platform-support/hep platform start')
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const imageIndex = process.argv.indexOf('--image')
const browserTools = join(program, 'packages/runtime/hep-business-runtime/adapter/browser-tools.mts')
const tools = imageIndex < 0 && existsSync(browserTools) ? JSON.parse(execFileSync(process.execPath, [browserTools,
  'inspect-tools', '--arch', arch, '--json'], { encoding: 'utf8' })) : null
const image = tools?.id ? tools : await browserRuntime()
async function browserRuntime() {
  const identity = JSON.parse(execFileSync(process.env.HEP_NODE || process.execPath, [join(program, 'packages/runtime/hep-business-runtime/adapter/image-identity.mts'),
    '--image-identity-for', `linux/${arch}`], { encoding: 'utf8' }))
  const imageTarget = imageIndex < 0 ? identity.tag : process.argv[imageIndex + 1]
  if (!imageTarget || imageTarget.startsWith('--')) throw new Error('--image 需要标准 Runtime 镜像标签或 ID')
  const { inspectRuntimeImage } = await import(pathToFileURL(join(deployToolRoot(program), 'runtime-image.mts')).href)
  const { image } = inspectRuntimeImage(program, data, imageTarget, 'lab', arch)
  if (!image.standard) throw new Error(`GUI 浏览器 Runtime 校验失败：${image.warnings.join('；')}`)
  return image
}
const exporting = process.argv.includes('--export')
const homeOnly = process.argv.includes('--home')
const workspaceFiles = process.argv.includes('--workspace-files')
const connection = process.argv.includes('--connection')
const evaluationFeedback = process.argv.includes('--evaluation-feedback')
const feedbackJourneyIndex = process.argv.indexOf('--feedback-journey')
const feedbackJourneyFile = feedbackJourneyIndex < 0 ? undefined : resolve(root, process.argv[feedbackJourneyIndex + 1] || '')
const feedbackJourney = feedbackJourneyFile ? read(feedbackJourneyFile) : undefined
const instanceIndex = process.argv.indexOf('--instance')
const instance = instanceIndex < 0 ? undefined : process.argv[instanceIndex + 1]
const outputIndex = process.argv.indexOf('--output')
const output = outputIndex < 0 ? undefined : process.argv[outputIndex + 1]
if (outputIndex >= 0 && (!output || output.startsWith('--'))) throw new Error('--output 须指定同次运行的证据目录')
if (instanceIndex >= 0 && (!connection || !instance || instance.startsWith('--'))) throw new Error('--instance 需要与 --connection 同用并指定实例名称')
const businessReportIndex = process.argv.indexOf('--business-report')
const businessReport = businessReportIndex < 0 ? null : read(resolve(root, process.argv[businessReportIndex + 1] || ''))
if (workspaceFiles && (exporting || businessReport)) throw new Error('--workspace-files 不可与 --export 或 --business-report 同用')
if (connection && (workspaceFiles || exporting || businessReport)) throw new Error('--connection 不可与其他 GUI 验收模式同用')
if (businessReport && (exporting || businessReport.state !== 'pass' || !businessReport.session_id || !businessReport.run_id || !businessReport.business_url)) throw new Error('--business-report 需要已通过的已有实例巡检回执，且不能与 --export 同用')
if (evaluationFeedback && (connection || workspaceFiles || exporting || businessReport)) throw new Error('--evaluation-feedback 需单独执行')
if (homeOnly && (connection || workspaceFiles || exporting || businessReport || evaluationFeedback)) throw new Error('--home 需单独执行')
if (feedbackJourney && (!evaluationFeedback || !/^zz-test-[a-z0-9-]+$/.test(process.argv[2]) || !/^zz-test-[a-z0-9-]+$/.test(feedbackJourney.instance))) {
  throw new Error('反馈写入旅程需要专用 zz-test- 智能体和实例')
}
const [evidenceScope, driverName] = connection ? ['connection-gui', 'connection-driver.mjs']
  : workspaceFiles ? ['workspace-files-gui', 'workspace-files-driver.mjs']
  : businessReport ? ['business-report-gui', 'gui-driver.mjs']
  : exporting ? ['export', 'export-driver.mjs']
  : evaluationFeedback ? ['evaluation-feedback-gui', 'evaluation-feedback-driver.mjs']
  : homeOnly ? ['home-gui', 'gui-driver.mjs']
  : ['gui', 'gui-driver.mjs']
const evidence = output ? resolve(root, output) : feedbackJourneyFile ? join(dirname(feedbackJourneyFile), '06-browser')
  : join(root, '.hep/evidence', evidenceScope, new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(evidence, { recursive: !feedbackJourneyFile, mode: 0o700 })
const driver = fileURLToPath(new URL(`./${driverName}`, import.meta.url))
// 浏览器来自锁定工具镜像或显式选择的标准 Runtime。
const child = spawn('docker', ['run', '--rm', '--pull', 'never', '-i', '--network', 'host', '--shm-size', '256m', '--workdir', '/opt/dsh/apps/web',
  '--user', `${process.getuid!()}:${process.getgid!()}`, '--env', 'HOME=/tmp',
  ...(!businessReport ? ['--mount', `type=bind,src=${driver},dst=/opt/dsh/apps/web/hep-gui-acceptance.mjs,readonly`] : []),
  '--mount', `type=bind,src=${evidence},dst=/evidence`,
  '--entrypoint', 'node', image.id, ...(businessReport ? ['--input-type=module', '-e', businessReportSource()] : ['/opt/dsh/apps/web/hep-gui-acceptance.mjs'])], { stdio: ['pipe', 'pipe', 'pipe'] })
const config = businessReport ? { base: businessReport.business_url, session_id: businessReport.session_id, run_id: businessReport.run_id,
  artifact: businessReport.artifacts.find((item: any) => item.id === 'report') } : { base, account: readJourneyAccount(data),
  ...(homeOnly ? { homeOnly } : { agent: process.argv[2] || 'security-operations-expert' }),
  ...(instance ? { instance } : {}), ...(feedbackJourney ? { journey: feedbackJourney } : {}) }
child.stdin.end(JSON.stringify(config))
child.stdout.pipe(process.stdout)
child.stderr.pipe(process.stderr)
const code = await new Promise<number>((done, reject) => { child.once('error', reject); child.once('close', value => done(value ?? 1)) })
if (!existsSync(join(evidence, 'result.json'))) writeFileSync(join(evidence, 'failure.json'), JSON.stringify({ state: 'fail', exitCode: code, message: '浏览器驱动未留下验收回执' }))
console.log(JSON.stringify({ evidence, exitCode: code, browserRuntime: { id: image.id, fingerprint: image.fingerprint } }))
process.exitCode = code

function businessReportSource() { return String.raw`
import assert from 'node:assert/strict';import{chromium}from'playwright';import{readFileSync,writeFileSync}from'node:fs';import{createHash}from'node:crypto';
const chunks=[];for await(const c of process.stdin)chunks.push(c);const config=JSON.parse(Buffer.concat(chunks).toString()),report={state:'running',at:new Date().toISOString(),base:config.base,session_id:config.session_id,run_id:config.run_id,checks:[],errors:[],scope:'只读现有巡检会话报告卡、原生HTML预览和浏览器下载；不重发模型任务、不重跑巡检。'};
const check=(name,ok,detail)=>{report.checks.push({name,ok:!!ok,...(detail===undefined?{}:{detail})});assert.ok(ok,name);console.log('通过：'+name);};
const browser=await chromium.launch({headless:true,executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']}),context=await browser.newContext({acceptDownloads:true,viewport:{width:1440,height:1000}}),page=await context.newPage();page.setDefaultTimeout(45000);page.on('pageerror',e=>report.errors.push(e.message));
try{
 check('输入包含本次真实HTML摘要',config.artifact?.bytes>0&&/^[a-f0-9]{64}$/.test(config.artifact?.sha256));
 await page.goto(config.base,{waitUntil:'domcontentloaded'});await page.locator('[data-row-key="session:'+config.session_id+'"]').click();
 let card;const until=Date.now()+45000;while(Date.now()<until&&!card){for(const candidate of page.frames().filter(frame=>frame!==page.mainFrame())){if(await candidate.getByRole('button',{name:'原始 HTML 预览',exact:true}).isVisible().catch(()=>false)&&await candidate.locator('body').innerText().then(text=>text.includes(config.run_id)).catch(()=>false)){card=candidate;break;}}if(!card)await page.waitForTimeout(200);}
 check('本会话原生报告卡真实呈现当前Run',!!card);const preview=card.getByRole('button',{name:'原始 HTML 预览',exact:true});report.card={run_id:config.run_id,title:await card.title(),resource_bridge:await card.evaluate(()=>typeof window.dsh?.requestResource)};check('巡检卡资源桥接已装载',report.card.resource_bridge==='function');await page.screenshot({path:'/evidence/report-card.png'});
 await preview.click();const frame=page.locator('iframe[title="HTML 文档预览"]');await frame.waitFor();const body=page.frameLocator('iframe[title="HTML 文档预览"]').locator('body');await body.filter({hasText:config.run_id}).waitFor();const previewBody=await body.innerText();
 report.preview={title:await frame.getAttribute('title'),sandbox:await frame.getAttribute('sandbox'),body:previewBody};check('原生HTML预览呈现同Run内容',previewBody.includes(config.run_id));await page.screenshot({path:'/evidence/report-preview.png'});
 const pending=page.waitForEvent('download');await card.getByRole('button',{name:'下载原始 HTML',exact:true}).click();const download=await pending,path='/evidence/'+download.suggestedFilename();await download.saveAs(path);check('浏览器下载完成',await download.failure()===null);
 const bytes=readFileSync(path),sha256=createHash('sha256').update(bytes).digest('hex');report.download={filename:download.suggestedFilename(),bytes:bytes.length,sha256,matches_original:bytes.length===config.artifact.bytes&&sha256===config.artifact.sha256};check('浏览器下载逐字节对应原Run报告',report.download.matches_original);check('下载正文包含当前Run',bytes.toString('utf8').includes(config.run_id));check('原生页面没有脚本异常',report.errors.length===0,report.errors);report.state='pass';
}catch(error){report.state='fail';report.error=error.message;report.frames=await Promise.all(page.frames().map(async frame=>({url:frame.url(),title:await frame.title().catch(()=>''),resource_status:await frame.locator('.resource-status').allTextContents().catch(()=>[]),body_tail:(await frame.locator('body').innerText().catch(()=>'')).slice(-4000)})));await page.screenshot({path:'/evidence/failure.png'}).catch(()=>{});}finally{await browser.close();writeFileSync('/evidence/result.json',JSON.stringify(report,null,2));console.log(JSON.stringify({state:report.state,checks:report.checks.length,error:report.error}));process.exitCode=report.state==='pass'?0:1;}
` }
