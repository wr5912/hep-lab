import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const program = process.env.HARNESS_PROGRAM_ROOT || join(root, 'harness-engineering-platform')
const data = process.env.HARNESS_ASSET_ROOT || join(root, 'manager-workspace/harness-engineering-platform-data')
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const state = read(join(data, '.local/platform-service/state.json'))
const base = state.publicUrl || state.url
if (!base || state.status === 'stopped') throw new Error('GUI 验收需要已启动的平台；使用 platform/hep platform start')
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const identity = JSON.parse(execFileSync(process.env.HEP_PYTHON || 'python3', [join(program, 'runtime/adapters/dsh-container/source_contract.py'), '--image-identity-for', `linux/${arch}`], { encoding: 'utf8' }))
execFileSync('docker', ['image', 'inspect', identity.tag], { stdio: 'ignore' })
const exporting = process.argv.includes('--export')
const evidence = join(root, exporting ? '.hep-lab/evidence/export' : '.hep-lab/evidence/gui', new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(evidence, { recursive: true, mode: 0o700 })
const driver = fileURLToPath(new URL(exporting ? './export-driver.mjs' : './gui-driver.mjs', import.meta.url))
// 浏览器、Playwright 和 Node 统一由标准 Runtime 提供，宿主不安装浏览器测试依赖。
const child = spawn('docker', ['run', '--rm', '-i', '--network', 'host', '--shm-size', '256m',
  '--user', `${process.getuid!()}:${process.getgid!()}`, '--env', 'HOME=/tmp',
  '--mount', `type=bind,src=${driver},dst=/opt/dsh/apps/web/hep-gui-acceptance.mjs,readonly`,
  '--mount', `type=bind,src=${evidence},dst=/evidence`,
  '--entrypoint', 'node', identity.tag, '/opt/dsh/apps/web/hep-gui-acceptance.mjs'], { stdio: ['pipe', 'pipe', 'pipe'] })
const config = { base, account: read(join(data, '.local/credentials/admin.json')), agent: process.argv[2] || 'security-operations-expert' }
child.stdin.end(JSON.stringify(config))
child.stdout.pipe(process.stdout)
child.stderr.pipe(process.stderr)
const code = await new Promise<number>((done, reject) => { child.once('error', reject); child.once('close', value => done(value ?? 1)) })
if (!existsSync(join(evidence, 'result.json'))) writeFileSync(join(evidence, 'failure.json'), JSON.stringify({ state: 'fail', exitCode: code, message: '浏览器驱动未留下验收回执' }))
console.log(JSON.stringify({ evidence, exitCode: code }))
process.exitCode = code
