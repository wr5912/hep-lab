import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { listRepositories } from './hep-lab-repos.mts'
import { readWorkspaceLock } from './workspace-lock.mts'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
const git = (root: string, args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
const resilienceCases = ['module-start', 'async-reject', 'mcp-upstream', 'optional-plugin', 'model-429', 'supervisor-restart', 'evidence-disk', 'postgres-offline']
const releaseReport = 'evidence/platform-resilience.json'
type Resilience = { status: 'verified' | 'required' | 'risk-accepted'; commit: string; reason?: string; report?: string; sha256?: string }

function platformSource(root: string) {
  const path = join(root, 'harness-engineering-platform')
  return { commit: git(path, ['rev-parse', 'HEAD']), dirty: Boolean(git(path, ['--no-optional-locks', 'status', '--porcelain'])) }
}

function reportIssue(report: any, commit: string) {
  if (report?.schemaVersion !== 1) return '报告版本无效'
  if (report.commit !== commit) return `报告提交与打包程序 ${commit} 不一致`
  if (report.dirty !== false || report.complete !== true || !Array.isArray(report.results)) return '报告须来自干净工作树并完整通过'
  const passed = report.results.filter((row: any) => row?.status === 'passed' && Number.isSafeInteger(row.passed) && row.passed > 0)
  const ids = new Set(passed.map((row: any) => row.id))
  if (report.results.length !== resilienceCases.length || !resilienceCases.every(id => ids.has(id))) return '报告须包含八个完整通过的故障场景'
}

function resilienceEvidence(root: string, file: string | undefined, acceptRisk = false): { result: Resilience; bytes?: Buffer } {
  const { commit, dirty } = platformSource(root)
  let reason = dirty ? '程序仓包含未提交改动' : file ? undefined : '缺少当前程序的 resilience 报告'
  if (!reason && file) {
    try {
      const bytes = readFileSync(resolve(root, file))
      reason = reportIssue(JSON.parse(bytes.toString('utf8')), commit)
      if (!reason) return { result: { status: 'verified', commit, report: releaseReport, sha256: createHash('sha256').update(bytes).digest('hex') }, bytes }
    } catch { reason = 'resilience 报告无法读取或不是有效 JSON' }
  }
  return { result: { status: acceptRisk ? 'risk-accepted' : 'required', commit, reason } }
}

function verifyPackageSource(root: string, result: Resilience) {
  if (result.status !== 'verified') return
  const current = platformSource(root)
  if (current.dirty || current.commit !== result.commit) throw Error('C-ISO-03 打包期间程序提交或工作树发生变化，已有报告失效')
}

export function repositorySnapshot(root: string) {
  return Object.fromEntries(listRepositories(root, 'normal').map(repo => {
    if (repo.error || !repo.commit) throw Error(repo.error ?? `${repo.name} 缺少提交`)
    return [repo.key, { path: relative(root, repo.path) || '.', url: repo.url, ref: repo.ref, commit: repo.commit }]
  }))
}

function assetContractLock(root: string, repositories: ReturnType<typeof repositorySnapshot>) {
  const platform = repositories.platform, business = repositories.business_agents
  const program = join(root, platform.path)
  const metadata = 'platform/plugin/package.json'
  if (!existsSync(join(program, metadata))) return undefined
  const { hepAssetContract: range } = JSON.parse(git(program, ['show', `${platform.commit}:${metadata}`]))
  if (!range) return undefined
  const path = 'contract/asset-contract.v1.schema.json'
  const schema = execFileSync('git', ['-C', join(root, business.path), 'show', `${business.commit}:${path}`])
  const { $id: schemaId } = JSON.parse(schema.toString())
  return { range, schemaId, sha256: createHash('sha256').update(schema).digest('hex'), path }
}

async function platformPlan(root: string, environment: string) {
  const program = join(root, 'harness-engineering-platform'), data = join(root, 'manager-workspace/harness-engineering-platform-data')
  console.error('hep-lab: 正在解析打包计划并准备构建环境')
  return JSON.parse(await runPackageCommand(root, ['release-plan', '--program-root', program, '--data-root', data, '--environment', environment], { capture: true }))
}

export function assertLocked(root: string, lock: any, plan: any) {
  const warnings: string[] = []
  if (lock?.schemaVersion !== 1) warnings.push('工作区锁缺失或版本未知；继续使用当前工作区并记录 warning')
  for (const repo of listRepositories(root, 'normal')) {
    if (repo.error) throw Error(`无法读取仓库 ${repo.name}（${repo.path}）：${repo.error}`)
    if (repo.dirty) warnings.push(`${repo.name} 尚有未提交改动（${repo.path}）；继续打包并记录 dirty`)
    const pinned = lock.repositories?.[repo.key]?.commit
    if (repo.key === 'workspace' && pinned) {
      // 入库锁记录控制仓基线；发布快照另记实际 HEAD，避免自引用提交哈希。
      try { git(root, ['merge-base', '--is-ancestor', pinned, 'HEAD']) }
      catch { warnings.push(`workspace 当前提交不包含锁定基线 ${pinned}；继续使用当前 HEAD`) }
    } else if (pinned !== repo.commit) warnings.push(`${repo.name} 与工作区锁不符：期望提交 ${pinned ?? '缺失'}，实际 ${repo.commit}；继续使用当前工作树`)
  }
  for (const key of ['environment', 'arch', 'image', 'runtime', 'config']) {
    if (JSON.stringify(lock[key]) !== JSON.stringify(plan[key])) warnings.push(`${key} 与工作区锁不符：期望 ${JSON.stringify(lock[key]) ?? '缺失'}，实际 ${JSON.stringify(plan[key]) ?? '缺失'}；继续使用当前计划`)
  }
  for (const warning of warnings) console.error(`hep-lab warning: ${warning}`)
  return warnings
}

function commands(root: string, plan: any, out: string, kind: string, agent?: string) {
  const program = join(root, 'harness-engineering-platform'), data = join(root, 'manager-workspace/harness-engineering-platform-data')
  const common = ['--program-root', program, '--data-root', data, '--arch', plan.arch]
  const result: Array<{ name: string; args: string[] }> = [{ name: 'prepare', args: ['release-prepare', '--program-root', program, '--data-root', data, '--environment', plan.environment, '--kind', kind, ...(agent ? ['--agent-id', agent] : [])] }]
  if (kind === 'platform' || kind === 'all') result.push({ name: 'platform', args: ['pack', ...common, '--assets-dir', plan.platform.assetsDir, '--image-archive', plan.platform.imageArchive, '--include-working-tree', '--out', join(out, 'platform-bundle')] })
  if (kind === 'agent' || kind === 'all') {
    if (!agent) throw Error('独立包需要 --agent <智能体ID>')
    result.push({ name: 'agent', args: ['agent-pack', ...common, '--agent-id', agent, '--source', `business:${agent}`, '--mode', plan.agent.mode, '--resources-dir', plan.agent.resourcesDir, '--out', join(out, 'agent-bundles'), '--evidence-dir', join(out, 'evidence')] })
  }
  return result
}

const publicOutput = (value: string) => value
  .replace(/((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:Basic|Bearer)\s+)[^\s"'\\,&}]+/gi, '$1[REDACTED]')
  .replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[REDACTED]@')
  .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, '[REDACTED]')
  .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
  .replace(/Bearer\s+[^\s"'&\\]+/gi, 'Bearer [REDACTED]')
  .replace(/((?:api[_-]?key|password|passwd|secret|authorization|cookie|(?:access[_-]?|refresh[_-]?)?token)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,"'&}]+)/gi, '$1"[REDACTED]"')

/** stdout 可保留机器可读结果；所有过程输出同时进入终端与私有日志。 */
export async function runPackageCommand(root: string, args: string[], options: { log?: string; capture?: boolean; heartbeatMs?: number } = {}) {
  const fd = options.log ? openSync(options.log, 'wx', 0o600) : undefined
  try {
    return await new Promise<string>((done, fail) => {
      const child = spawn(join(root, 'harness-engineering-platform/platform/dsh-deploy'), args, { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
      const started = Date.now()
      const captured = new StringDecoder('utf8')
      let lastOutput = started, stdout = '', failure: Error | undefined, interrupted: NodeJS.Signals | undefined
      let force: ReturnType<typeof setTimeout> | undefined
      const publish = (value: string) => {
        const text = publicOutput(value)
        process.stderr.write(text)
        if (fd !== undefined) writeSync(fd, text)
        lastOutput = Date.now()
      }
      const stream = () => {
        const decoder = new StringDecoder('utf8')
        let pending = ''
        const append = (value: string) => {
          pending += value
          const lines = pending.split(/([\r\n]+)/)
          pending = lines.pop() || ''
          for (let i = 0; i < lines.length; i += 2) publish(lines[i] + lines[i + 1])
        }
        return { write: (chunk: Buffer) => append(decoder.write(chunk)), end: () => { append(decoder.end()); if (pending) publish(pending + '\n') } }
      }
      const output = stream(), errors = stream()
      const terminate = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
          else child.kill(signal)
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
      const stop = () => { terminate('SIGTERM'); force ??= setTimeout(() => terminate('SIGKILL'), 2000) }
      const interrupt = () => { interrupted = 'SIGINT'; stop() }
      const end = () => { interrupted = 'SIGTERM'; stop() }
      process.once('SIGINT', interrupt); process.once('SIGTERM', end)
      child.stdout.on('data', (chunk: Buffer) => {
        if (!options.capture) output.write(chunk)
        else {
          stdout += captured.write(chunk)
          if (Buffer.byteLength(stdout) > 4 * 1024 * 1024 && !failure) { failure = new Error('打包计划输出超过 4 MiB'); stop() }
        }
      })
      child.stderr.on('data', (chunk: Buffer) => errors.write(chunk))
      const heartbeatMs = options.heartbeatMs ?? 15_000
      const timer = setInterval(() => {
        if (Date.now() - lastOutput >= heartbeatMs) publish(`hep-lab: ${args[0]} 仍在执行，已用时 ${Math.floor((Date.now() - started) / 1000)} 秒；等待子命令输出${options.log ? `，日志 ${relative(root, options.log)}` : ''}\n`)
      }, heartbeatMs)
      child.once('error', error => { failure = error })
      child.once('close', (code, signal) => {
        clearInterval(timer)
        // 父命令可能先退出并关闭 pipe；忽略 TERM 的孙进程仍属于本次进程组。
        if (force && child.pid && process.platform !== 'win32') {
          try { process.kill(-child.pid, 0) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') clearTimeout(force) }
        } else clearTimeout(force)
        process.off('SIGINT', interrupt); process.off('SIGTERM', end)
        output.end(); errors.end()
        stdout += captured.end()
        if (interrupted) fail(new Error(`打包已中断（${interrupted}）`, { cause: { code: 'ABORT_ERR', signal: interrupted } }))
        else if (failure) fail(failure)
        else if (code === 0) done(stdout)
        else fail(Error(`平台打包失败：${args[0]}（${code ?? signal}）${options.log ? `，详见 ${options.log}` : '，请查看上方原始输出'}`))
      })
    })
  } finally { if (fd !== undefined) closeSync(fd) }
}

export async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    root: { type: 'string' }, environment: { type: 'string' }, agent: { type: 'string' }, kind: { type: 'string' }, output: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    'sources-only': { type: 'boolean' }, 'resilience-report': { type: 'string' }, 'accept-risk': { type: 'boolean' },
  } })
  if (values.help || !positionals.length) {
    console.log('hep-lab lock|package --environment <环境> [--agent <ID>] [--kind platform|agent|all] [--output <新目录>] [--dry-run]\nhep-lab lock --sources-only [--dry-run] 更新五仓 Git 来源。\n打包需要 --resilience-report <通过的 JSON 报告>，可通过 --accept-risk 明确记录放行。\n默认输出：.hep-lab/releases/<ID>；可指定其他磁盘上的新目录。\n部署配置：manager-workspace/harness-engineering-platform-data/config/deployment.yaml；实际打包：平台 dsh-deploy。')
    return
  }
  const [command] = positionals
  const root = resolve(values.root ?? defaultRoot)
  if (command !== 'package' && (values['resilience-report'] !== undefined || values['accept-risk'])) throw Error('resilience 报告与风险参数仅用于 package')
  if (values['sources-only']) {
    if (positionals.length !== 1 || command !== 'lock' || values.environment || values.kind || values.agent || values.output) {
      throw Error('使用 lock --sources-only [--dry-run]')
    }
    const existing = readWorkspaceLock(root)
    if (existing?.schemaVersion !== 1) throw Error('更新来源前须具备有效的 .hep-lab/workspace.lock.yaml')
    const repositories = repositorySnapshot(root)
    const lock = { ...existing, repositories, assetContract: assetContractLock(root, repositories), controlCommit: 'base; release snapshot records exact HEAD' }
    if (values['dry-run']) console.log(JSON.stringify(lock, null, 2))
    else { save(join(root, '.hep-lab/workspace.lock.yaml'), lock); console.log('.hep-lab/workspace.lock.yaml') }
    return
  }
  if (positionals.length !== 1 || !['lock', 'package'].includes(command) || !values.environment) throw Error('使用 lock|package --environment <环境>')
  const evidence = command === 'package' ? resilienceEvidence(root, values['resilience-report'], values['accept-risk']) : undefined
  if (evidence?.result.status === 'required' && !values['dry-run']) throw Error(`C-ISO-03 ${evidence.result.reason}；请提供 --resilience-report <文件>，或显式 --accept-risk`)
  const plan = await platformPlan(root, values.environment)
  if (command === 'lock') {
    const repositories = repositorySnapshot(root)
    const lock = { schemaVersion: 1, repositories, assetContract: assetContractLock(root, repositories), controlCommit: 'base; release snapshot records exact HEAD', ...plan }
    // 绝对资源路径属于本地计划，不写进可移植的来源锁。
    delete lock.platform; delete lock.agent
    if (values['dry-run']) console.log(JSON.stringify(lock, null, 2))
    else { save(join(root, '.hep-lab/workspace.lock.yaml'), lock); console.log('.hep-lab/workspace.lock.yaml') }
    return
  }
  await packageWithPlan(root, { ...values, environment: values.environment }, plan, evidence!)
}

type PackageOptions = { environment: string; agent?: string; kind?: string; output?: string; 'dry-run'?: boolean }

async function packageWithPlan(root: string, values: PackageOptions, plan: any, evidence: ReturnType<typeof resilienceEvidence>) {
  const kind = values.kind ?? (values.agent ? 'agent' : 'platform')
  if (!['platform', 'agent', 'all'].includes(kind)) throw Error('--kind 只能是 platform、agent 或 all')
  const resilience = evidence.result
  const warnings = assertLocked(root, readWorkspaceLock(root), plan)
  if (resilience.status === 'risk-accepted') {
    const warning = `C-ISO-03 已显式接受风险：${resilience.reason}`
    warnings.push(warning)
    console.error(`hep-lab warning: ${warning}`)
  }
  const releases = join(root, '.hep-lab/releases'), out = resolve(root, values.output ?? join(releases, new Date().toISOString().replace(/[:.]/g, '-')))
  const steps = commands(root, plan, out, kind, values.agent)
  if (values['dry-run']) { console.log(JSON.stringify({ out, steps, resilience }, null, 2)); return }
  if (existsSync(out)) throw Error(`发布目录已存在，请使用新的 release-id：${out}`)
  verifyPackageSource(root, resilience)
  mkdirSync(join(out, 'logs'), { recursive: true, mode: 0o700 })
  mkdirSync(join(out, 'evidence'), { mode: 0o700 })
  const repositories = repositorySnapshot(root)
  const snapshot = { schemaVersion: 1, environment: plan.environment, arch: plan.arch, config: plan.config, image: plan.image, runtime: plan.runtime }
  save(join(out, 'workspace.lock.yaml'), { ...readWorkspaceLock(root), repositories, controlCommit: 'exact' })
  save(join(out, 'config.snapshot.json'), snapshot)
  if (evidence.bytes) writeFileSync(join(out, releaseReport), evidence.bytes, { flag: 'wx', mode: 0o600 })
  const manifest: any = { schemaVersion: 1, id: basename(out), status: 'building', createdAt: new Date().toISOString(), kind, agent: values.agent, repositories, resilience, warnings, configSnapshotSha256: createHash('sha256').update(readFileSync(join(out, 'config.snapshot.json'))).digest('hex'), image: plan.image, artifacts: [] }
  const manifestPath = join(out, 'release.manifest.yaml')
  save(manifestPath, manifest)
  try {
    for (const step of steps) {
      verifyPackageSource(root, resilience)
      console.log(`正在打包 ${step.name}；日志 ${relative(root, join(out, 'logs', step.name + '.log'))}`)
      await runPackageCommand(root, step.args, { log: join(out, 'logs', step.name + '.log') })
      if (step.name === 'prepare') {
        const prepared = await platformPlan(root, values.environment)
        manifest.image = prepared.image
        snapshot.image = prepared.image
        save(join(out, 'config.snapshot.json'), snapshot)
        manifest.configSnapshotSha256 = createHash('sha256').update(readFileSync(join(out, 'config.snapshot.json'))).digest('hex')
        save(join(out, 'workspace.lock.yaml'), { ...readWorkspaceLock(root), ...snapshot, repositories, controlCommit: 'exact' })
        continue
      }
      const folder = join(out, step.name === 'platform' ? 'platform-bundle' : 'agent-bundles')
      for (const name of readdirSync(folder).filter(name => name.endsWith('.zip'))) {
        const sha256 = readFileSync(join(folder, name + '.sha256'), 'utf8').split(/\s+/)[0]
        manifest.artifacts.push({ path: relative(out, join(folder, name)), size: statSync(join(folder, name)).size, sha256 })
      }
    }
    warnings.push(...assertLocked(root, readWorkspaceLock(root), await platformPlan(root, values.environment)))
    verifyPackageSource(root, resilience)
    const repositoriesAtFinish = repositorySnapshot(root)
    if (JSON.stringify(repositoriesAtFinish) !== JSON.stringify(repositories)) {
      const warning = '打包期间仓库提交发生变化；各安装包保留其实际冻结来源，请核对包内来源清单'
      console.error(`hep-lab warning: ${warning}`)
      warnings.push(warning)
      manifest.repositoriesAtFinish = repositoriesAtFinish
    }
    manifest.status = 'completed'
    console.log(relative(root, manifestPath))
  } catch (error) {
    manifest.status = 'failed'; manifest.error = (error as Error).message
    throw error
  } finally { manifest.finishedAt = new Date().toISOString(); save(manifestPath, manifest) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`hep-lab: ${error.message}`); process.exitCode = error.cause?.code === 'ABORT_ERR' ? error.cause.signal === 'SIGINT' ? 130 : 143 : 1 })
}
