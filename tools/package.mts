import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { listRepositories } from './hep-lab-repos.mts'
import { readWorkspaceLock } from './workspace-lock.mts'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
const git = (root: string, args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const sha256Pattern = /^[0-9a-f]{64}$/
const packageInputKeys = ['environment', 'arch', 'image', 'runtime', 'config', 'assetContract'] as const
const combinedInputKeys = [...packageInputKeys, 'agentImage'] as const
export const candidateBuildChecks = ['C-CFG-02', 'C-CFG-03', 'C-CFG-04', 'C-DEP-07'] as const
type CandidateBuildCheck = typeof candidateBuildChecks[number]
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

export function repositorySnapshot(root: string, requireClean = false) {
  return Object.fromEntries(listRepositories(root, 'normal').map(repo => {
    if (repo.error || !repo.commit) throw Error(repo.error ?? `${repo.name} 缺少提交`)
    if (requireClean && repo.dirty) throw Error(`正式候选要求五仓工作树干净：${repo.name} 有未提交改动`)
    return [repo.key, { path: relative(root, repo.path) || '.', url: repo.url, ref: repo.branch, commit: repo.commit }]
  }))
}

function assetContractLock(root: string, repositories: ReturnType<typeof repositorySnapshot>, workingTree = false) {
  const platform = repositories.platform, business = repositories.business_agents
  const program = join(root, platform.path)
  const read = (repo: typeof platform, path: string) => workingTree
    ? readFileSync(join(root, repo.path, path))
    : execFileSync('git', ['-C', join(root, repo.path), 'show', `${repo.commit}:${path}`])
  const metadataAt = (path: string) => {
    const present = workingTree ? existsSync(join(program, path)) : git(program, ['ls-tree', platform.commit, '--', path])
    return present ? JSON.parse(read(platform, path).toString()) : undefined
  }
  const owner = metadataAt('packages/host/hep-assets/package.json')
  const ownsContract = Object.hasOwn(owner?.exports ?? {}, './business-asset-contract')
  const range = ownsContract ? owner.hepAssetContract : metadataAt('platform/plugin/package.json')?.hepAssetContract
  if (ownsContract && (typeof range !== 'string' || !range)) throw Error('H02 业务资产合同缺少 hepAssetContract 兼容范围')
  if (!range) return undefined
  const path = 'contract/asset-contract.v1.schema.json'
  const schema = read(business, path)
  const { $id: schemaId } = JSON.parse(schema.toString())
  return { range, schemaId, sha256: digest(schema), path }
}

async function readPackagePlan(root: string, environment: string, options: { strictImage?: boolean; strictAgentImage?: boolean } = {}) {
  const program = join(root, 'harness-engineering-platform')
  const { releasePlan } = await import(pathToFileURL(join(program, 'packages/tooling/hep-deploy/release-config.mts')).href)
  return releasePlan(program, join(root, 'manager-workspace/harness-engineering-platform-data'), environment, options)
}

function packageInputDrift(lock: any, plan: any, keys: readonly string[] = packageInputKeys) {
  return keys.filter(key => !isDeepStrictEqual(lock?.[key], plan[key]))
}

export async function inspectPackageInputs(root: string, environment: string) {
  const lock = readWorkspaceLock(root), repositories = repositorySnapshot(root)
  const plan = { ...await readPackagePlan(root, environment), assetContract: assetContractLock(root, repositories, true) }
  const keys = plan.agentImage || lock?.agentImage ? combinedInputKeys : packageInputKeys
  const inputs = Object.fromEntries(keys.map(key => [key, plan[key]]))
  return { inputs, expected: Object.fromEntries(keys.map(key => [key, lock?.[key]])), drift: packageInputDrift(lock, plan, keys), warnings: plan.warnings ?? [] }
}

export function frozenSourceDigest(repositories: unknown, configSnapshotSha256: string) {
  return digest(JSON.stringify({ repositories, configSnapshotSha256 }))
}

function candidateLock(root: string, repositories: ReturnType<typeof repositorySnapshot>) {
  const lock = readWorkspaceLock(root)
  if (lock?.schemaVersion !== 1) throw Error('正式候选需要已提交的工作区锁')
  if (readFileSync(join(root, '.hep/workspace.lock.yaml'), 'utf8').trim() !== git(root, ['show', `${repositories.workspace.commit}:.hep/workspace.lock.yaml`])) {
    throw Error('正式候选的工作区锁与控制仓提交不同')
  }
  for (const [key, source] of Object.entries(repositories)) {
    const pinned = lock.repositories?.[key]?.commit
    if (!/^[0-9a-f]{40}$/.test(pinned ?? '')) throw Error(`正式候选的工作区锁缺少 ${key} 来源提交`)
    if (source.commit === pinned) continue
    if (key === 'workspace' && lock.controlCommit !== 'exact') {
      try { git(root, ['merge-base', '--is-ancestor', pinned, source.commit]); continue } catch {}
    }
    throw Error(`正式候选的 ${key} 来源提交与工作区锁不同`)
  }
  return lock
}

async function candidatePlan(root: string, environment: string, repositories: ReturnType<typeof repositorySnapshot>, lock: any, combined: boolean) {
  const assetContract = assetContractLock(root, repositories)
  const currentContract = assetContractLock(root, repositories, true)
  if (!assetContract || !isDeepStrictEqual(assetContract, currentContract)) throw Error('正式候选的业务资产合同必须与业务仓提交一致')
  const plan = { ...await readPackagePlan(root, environment, { strictImage: true, strictAgentImage: combined }), assetContract }
  const drift = packageInputDrift(lock, plan, combined ? combinedInputKeys : packageInputKeys)
  if (drift.length) throw Error(`正式候选的打包输入与工作区锁不同：${drift.join('、')}`)
  assertCandidateIdentity(plan, combined)
  return plan
}

export function assertCandidateIdentity(plan: any, combined = false) {
  if (!/^sha256:[0-9a-f]{64}$/.test(plan.image?.id ?? '') || !/^sha256:[0-9a-f]{64}$/.test(plan.image?.fingerprint ?? '')
      || !['amd64', 'arm64'].includes(plan.arch) || plan.image.arch !== plan.arch
      || !sha256Pattern.test(plan.runtime?.sha256 ?? '') || !sha256Pattern.test(plan.config?.sha256 ?? '')
      || !Array.isArray(plan.config?.references) || plan.config.references.some((item: any) => !sha256Pattern.test(item.sha256 ?? ''))) {
    throw Error('正式候选必须具备可核对的 Runtime 镜像、运行来源与部署配置引用摘要')
  }
  const asset = plan.assetContract
  if (!asset?.range || !asset.schemaId || !asset.path || !sha256Pattern.test(asset.sha256 ?? '')) {
    throw Error('正式候选必须具备业务资产合同摘要')
  }
  if (combined) assertSharedRuntime(plan)
  else if (plan.image.role) throw Error('正式候选须使用共享标准 Runtime')
}

function assertSharedRuntime(plan: any) {
  if (plan.image?.role || plan.agentImage?.role || plan.agentImage?.arch !== plan.arch
    || !/^sha256:[a-f0-9]{64}$/.test(plan.image?.id ?? '') || plan.agentImage?.id !== plan.image.id
    || !/^sha256:[a-f0-9]{64}$/.test(plan.image?.fingerprint ?? '') || plan.agentImage?.fingerprint !== plan.image.fingerprint) {
    throw Error('平台与独立交付须共用同一架构、Image ID 和构建指纹的标准 Runtime')
  }
}

export function verifyBuildCheck(bytes: Buffer, id: CandidateBuildCheck, platformCommit: string, checkerVersion: string, createdAt: string, finishedAt: number) {
  const report = JSON.parse(bytes.toString('utf8'))
  const checker = report?.checker
  assert.equal(checker?.version, checkerVersion, `候选构建前检查 ${id} 的检查器版本与候选不一致`)
  assert.ok(report?.schema_version === 1
    && [checker.nodeVersion, checker.platform, checker.arch].every(value => typeof value === 'string' && value), `候选构建前检查 ${id} 的检查器版本或环境缺失`)
  assert.ok(report.ok === true && Array.isArray(report.repositories) && report.repositories.length === 1, `候选构建前检查 ${id} 未通过`)
  const repository = report.repositories[0]
  assert.equal(repository?.source?.commit, platformCommit, `候选构建前检查 ${id} 的程序提交与候选不一致`)
  assert.ok(repository?.source?.dirty === false && repository.source.changedOnly === false && repository.point === 'B',
    `候选构建前检查 ${id} 须在干净程序仓执行 B 点全量检查`)
  const check = repository.checks?.[0]
  assert.ok(repository.ok === true && Array.isArray(repository.checks) && repository.checks.length === 1 && check?.id === id
    && check.mode === 'block' && check.status === 'pass' && Array.isArray(check.findings) && !check.findings.length,
    `候选构建前检查 ${id} 缺少通过原件`)
  const start = Date.parse(repository.startedAt), finish = Date.parse(repository.finishedAt)
  assert.ok(start >= Date.parse(createdAt) && finish >= start && finish <= finishedAt, `候选构建前检查 ${id} 的执行时间不在候选批次内`)
  return checker
}

export function candidateChecker(program: string, platformCommit: string) {
  const entries = ['scripts/check/runner.mts', 'platform/check/runner.mts']
  const committed = new Set(git(program, ['ls-tree', '-r', '--name-only', platformCommit, '--', ...entries]).split('\n'))
  const entry = entries.find(path => committed.has(path))
  if (!entry || !existsSync(join(program, entry))) throw Error('正式候选缺少该提交的程序仓检查入口')
  const manifest = dirname(entry) + '/package.json'
  const { version: checkerVersion } = JSON.parse(git(program, ['show', `${platformCommit}:${manifest}`]))
  assert.ok(typeof checkerVersion === 'string' && checkerVersion, '正式候选缺少已提交的检查器版本')
  return { runner: join(program, entry), checkerVersion }
}

function checkCandidateBuild(root: string, out: string, platformCommit: string, createdAt: string) {
  const program = join(root, 'harness-engineering-platform')
  const { runner, checkerVersion } = candidateChecker(program, platformCommit)
  const reports = Object.fromEntries(candidateBuildChecks.map(id => {
    const report = join(out, 'evidence', `${id}.json`)
    const result = spawnSync(process.execPath, [runner, '--root', program, '--point', 'B', '--id', id, '--json'], { stdio: ['ignore', 'pipe', 'inherit'] })
    if (result.stdout?.length) writeFileSync(report, result.stdout, { mode: 0o600, flag: 'wx' })
    if (result.status !== 0 || result.error || !result.stdout?.length) throw new Error(`正式候选构建前检查 ${id} 未通过，检查原件 ${report}`, { cause: result.error })
    verifyBuildCheck(result.stdout, id, platformCommit, checkerVersion, createdAt, Date.now())
    return [id, digest(result.stdout)]
  }))
  return { checkerVersion, reports }
}

async function platformPlan(root: string, environment: string) {
  const program = join(root, 'harness-engineering-platform'), data = join(root, 'manager-workspace/harness-engineering-platform-data')
  console.error('hep-lab: 正在读取打包计划')
  return JSON.parse(await runPackageCommand(root, ['release-plan', '--program-root', program, '--data-root', data, '--environment', environment], { capture: true }))
}

export function assertLocked(root: string, lock: any, plan: any, combined = false) {
  const warnings: string[] = []
  if (lock?.schemaVersion !== 1) warnings.push('工作区锁缺失或版本未知；继续使用当前工作区并记录 warning')
  for (const repo of listRepositories(root, 'normal')) {
    if (repo.error) throw Error(`无法读取仓库 ${repo.name}（${repo.path}）：${repo.error}`)
    if (repo.dirty) warnings.push(`${repo.name} 尚有未提交改动（${repo.path}）；继续打包并记录 dirty`)
    const pinned = lock?.repositories?.[repo.key]?.commit
    if (repo.key === 'workspace' && pinned) {
      // 入库锁记录控制仓基线；发布快照另记实际 HEAD，避免自引用提交哈希。
      try { git(root, ['merge-base', '--is-ancestor', pinned, 'HEAD']) }
      catch { warnings.push(`workspace 当前提交不包含锁定基线 ${pinned}；继续使用当前 HEAD`) }
    } else if (pinned !== repo.commit) warnings.push(`${repo.name} 与工作区锁不符：期望提交 ${pinned ?? '缺失'}，实际 ${repo.commit}；继续使用当前工作树`)
  }
  const keys = (combined ? combinedInputKeys : packageInputKeys).filter(key => key !== 'assetContract')
  for (const key of packageInputDrift(lock, plan, keys)) {
    warnings.push(`${key} 与工作区锁不符：期望 ${JSON.stringify(lock?.[key]) ?? '缺失'}，实际 ${JSON.stringify(plan[key]) ?? '缺失'}；继续使用当前计划`)
  }
  for (const warning of warnings) console.error(`hep-lab warning: ${warning}`)
  return warnings
}

function commands(root: string, plan: any, out: string, kind: string, agent?: string, frozen?: ReturnType<typeof repositorySnapshot>) {
  const program = join(root, 'harness-engineering-platform'), data = join(root, 'manager-workspace/harness-engineering-platform-data')
  const common = ['--program-root', program, '--data-root', data, '--arch', plan.arch]
  const result: Array<{ name: string; args: string[] }> = [{ name: 'prepare', args: ['release-prepare', '--program-root', program, '--data-root', data, '--environment', plan.environment, '--kind', kind, ...(agent ? ['--agent-id', agent] : [])] }]
  if (kind === 'platform' || kind === 'all') result.push({ name: 'platform', args: ['pack', ...common, '--assets-dir', plan.platform.assetsDir, '--image-archive', plan.platform.imageArchive,
    ...(frozen ? ['--image-id', plan.image.id, '--image-fingerprint', plan.image.fingerprint] : ['--include-working-tree']), '--out', join(out, 'platform-bundle')] })
  if (kind === 'agent' || kind === 'all') {
    if (!agent) throw Error('独立包需要 --agent <智能体ID>')
    const source = `business:${agent}${frozen ? `@${frozen.business_agents.commit}` : ''}`
    result.push({ name: 'agent', args: ['agent-pack', ...common, '--agent-id', agent, '--source', source, '--mode', plan.agent.mode,
      '--resources-dir', plan.agent.resourcesDir, ...(plan.agent.platformUrl ? ['--target-platform-url', plan.agent.platformUrl] : []),
      '--current-runtime', ...(frozen ? ['--expected-image-id', plan.image.id] : []),
      '--out', join(out, 'agent-bundles'), '--evidence-dir', join(out, 'evidence')] })
  }
  return result
}

export const publicOutput = (value: string) => value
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
    'sources-only': { type: 'boolean' }, 'resilience-report': { type: 'string' }, 'accept-risk': { type: 'boolean' }, 'release-candidate': { type: 'boolean' },
  } })
  if (values.help || !positionals.length) {
    console.log('hep-lab lock|package --environment <环境> [--agent <ID>] [--kind platform|agent|all] [--output <新目录>] [--dry-run]\nhep-lab lock --sources-only [--dry-run] 更新五仓 Git 来源。\n开发打包可通过 --accept-risk 明确记录放行。正式签发使用 --release-candidate，要求五仓干净、工作区锁与目标环境一致，并提供 --resilience-report <通过的 JSON 报告>。\n默认输出：.hep/releases/<ID>；可指定其他磁盘上的新目录。\n部署配置：manager-workspace/harness-engineering-platform-data/config/deployment.yaml；实际打包：平台 dsh-deploy。')
    return
  }
  const [command] = positionals
  const root = resolve(values.root ?? defaultRoot)
  if (command !== 'package' && (values['resilience-report'] !== undefined || values['accept-risk'] || values['release-candidate'])) throw Error('resilience 报告、风险参数与 --release-candidate 仅用于 package')
  if (values['sources-only']) {
    if (positionals.length !== 1 || command !== 'lock' || values.environment || values.kind || values.agent || values.output) {
      throw Error('使用 lock --sources-only [--dry-run]')
    }
    const existing = readWorkspaceLock(root)
    if (existing?.schemaVersion !== 1) throw Error('更新来源前须具备有效的 .hep/workspace.lock.yaml')
    const repositories = repositorySnapshot(root)
    const lock = { ...existing, repositories, assetContract: assetContractLock(root, repositories), controlCommit: 'base; release snapshot records exact HEAD' }
    if (values['dry-run']) console.log(JSON.stringify(lock, null, 2))
    else { save(join(root, '.hep/workspace.lock.yaml'), lock); console.log('.hep/workspace.lock.yaml') }
    return
  }
  if (positionals.length !== 1 || !['lock', 'package'].includes(command) || !values.environment) throw Error('使用 lock|package --environment <环境>')
  if (values['release-candidate'] && values['accept-risk']) throw Error('正式候选要求通过 resilience 验收')
  const kind = values.kind ?? (values.agent ? 'agent' : 'platform')
  if (values['release-candidate'] && !['platform', 'all'].includes(kind)) throw Error('正式候选须包含平台包，使用 --kind platform 或 --kind all')
  const frozen = values['release-candidate'] ? repositorySnapshot(root, true) : undefined
  const lock = frozen ? candidateLock(root, frozen) : undefined
  const evidence = command === 'package' ? resilienceEvidence(root, values['resilience-report'], values['accept-risk']) : undefined
  if (evidence?.result.status === 'required' && !values['dry-run']) {
    throw Error(`C-ISO-03 ${evidence.result.reason}；请提供 --resilience-report <文件>${frozen ? '' : '，或显式 --accept-risk'}`)
  }
  const resolvePlan = values['dry-run'] ? readPackagePlan : platformPlan
  const plan = frozen ? await candidatePlan(root, values.environment, frozen, lock, kind === 'all') : await resolvePlan(root, values.environment)
  if (command === 'lock') {
    const repositories = repositorySnapshot(root)
    const lock = { schemaVersion: 1, repositories, assetContract: assetContractLock(root, repositories), controlCommit: 'base; release snapshot records exact HEAD', ...plan }
    // 绝对资源路径属于本地计划，不写进可移植的来源锁。
    delete lock.platform; delete lock.agent
    if (values['dry-run']) console.log(JSON.stringify(lock, null, 2))
    else { save(join(root, '.hep/workspace.lock.yaml'), lock); console.log('.hep/workspace.lock.yaml') }
    return
  }
  await packageWithPlan(root, { ...values, environment: values.environment }, plan, evidence!, frozen && { repositories: frozen, lock })
}

type PackageOptions = { environment: string; agent?: string; kind?: string; output?: string; 'dry-run'?: boolean }
type FrozenSources = { repositories: ReturnType<typeof repositorySnapshot>; lock: any }

async function verifyPackageAtFinish(root: string, environment: string, manifest: any, checkSource: () => void, frozen?: FrozenSources) {
  if (frozen) {
    await candidatePlan(root, environment, frozen.repositories, frozen.lock, manifest.kind === 'all')
    checkSource()
    return
  }
  manifest.warnings.push(...assertLocked(root, readWorkspaceLock(root), await platformPlan(root, environment), manifest.kind === 'all'))
  checkSource()
  const repositoriesAtFinish = repositorySnapshot(root)
  if (!isDeepStrictEqual(repositoriesAtFinish, manifest.repositories)) {
    const warning = '打包期间仓库提交发生变化；各安装包保留其实际冻结来源，请核对包内来源清单'
    console.error(`hep-lab warning: ${warning}`)
    manifest.warnings.push(warning)
    manifest.repositoriesAtFinish = repositoriesAtFinish
  }
}

async function runReleaseStep(root: string, out: string, step: { name: string; args: string[] }, imageArgs: string[] = []) {
  const log = join(out, 'logs', step.name + '.log')
  console.log(`正在打包 ${step.name}；日志 ${relative(root, log)}`)
  await runPackageCommand(root, [...step.args, ...imageArgs], { log })
}

function preparedImageArgs(name: string, manifest: any) {
  const agent = name === 'agent'
  const image = manifest.image
  if (!/^sha256:[a-f0-9]{64}$/.test(image?.id ?? '')) throw Error(`合并打包缺少 ${name} 已准备的 Runtime 镜像 ID`)
  return [agent ? '--expected-image-id' : '--image-id', image.id]
}

function* releaseArchives(out: string, name: string) {
  const folder = join(out, name === 'platform' ? 'platform-bundle' : 'agent-bundles')
  for (const name of readdirSync(folder).filter(name => name.endsWith('.zip'))) {
    const archive = join(folder, name)
    const sha256 = readFileSync(archive + '.sha256', 'utf8').split(/\s+/)[0]
    yield { path: relative(out, archive), size: statSync(archive).size, sha256 }
  }
}

async function recordPreparedSources(root: string, out: string, environment: string, snapshot: any, manifest: any,
  frozen?: FrozenSources) {
  const combined = manifest.kind === 'all'
  if (frozen) {
    await candidatePlan(root, environment, frozen.repositories, frozen.lock, combined)
    save(join(out, 'workspace.lock.yaml'), { ...frozen.lock, ...snapshot, repositories: manifest.repositories, controlCommit: 'exact' })
    return
  }
  const prepared = await platformPlan(root, environment)
  manifest.image = snapshot.image = prepared.image
  if (combined) {
    assertSharedRuntime(prepared)
    manifest.agentImage = snapshot.agentImage = prepared.agentImage
  }
  save(join(out, 'config.snapshot.json'), snapshot)
  manifest.configSnapshotSha256 = digest(readFileSync(join(out, 'config.snapshot.json')))
  save(join(out, 'workspace.lock.yaml'), { ...readWorkspaceLock(root), ...snapshot, repositories: manifest.repositories, controlCommit: 'exact' })
}

async function packageWithPlan(root: string, values: PackageOptions, plan: any, evidence: ReturnType<typeof resilienceEvidence>,
  frozen?: FrozenSources) {
  const kind = values.kind ?? (values.agent ? 'agent' : 'platform')
  if (!['platform', 'agent', 'all'].includes(kind)) throw Error('--kind 只能是 platform、agent 或 all')
  const resilience = evidence.result
  const combined = kind === 'all'
  const warnings = frozen ? [] : assertLocked(root, readWorkspaceLock(root), plan, combined)
  if (resilience.status === 'risk-accepted') {
    const warning = `C-ISO-03 已显式接受风险：${resilience.reason}`
    warnings.push(warning)
    console.error(`hep-lab warning: ${warning}`)
  }
  const releases = join(root, '.hep/releases'), out = resolve(root, values.output ?? join(releases, new Date().toISOString().replace(/[:.]/g, '-')))
  const steps = commands(root, plan, out, kind, values.agent, frozen?.repositories)
  const sourceMode = frozen ? 'committed' : 'working-tree'
  const checkSource = () => {
    if (frozen) {
      if (!isDeepStrictEqual(frozen.repositories, repositorySnapshot(root, true))) throw Error('正式候选打包期间五仓来源提交发生变化')
    } else verifyPackageSource(root, resilience)
  }
  if (frozen) checkSource()
  if (values['dry-run']) { console.log(JSON.stringify({ out, steps, resilience, sourceMode, ...(frozen ? { buildChecks: candidateBuildChecks } : {}) }, null, 2)); return }
  if (existsSync(out)) throw Error(`发布目录已存在，请使用新的 release-id：${out}`)
  checkSource()
  mkdirSync(join(out, 'logs'), { recursive: true, mode: 0o700 })
  mkdirSync(join(out, 'evidence'), { mode: 0o700 })
  const repositories = frozen?.repositories ?? repositorySnapshot(root)
  const snapshot = { schemaVersion: 1, sourceMode, environment: plan.environment, arch: plan.arch, config: plan.config, image: plan.image, runtime: plan.runtime,
    ...(combined ? { agentImage: plan.agentImage } : {}),
    ...(frozen ? { assetContract: plan.assetContract } : {}) }
  save(join(out, 'workspace.lock.yaml'), { ...readWorkspaceLock(root), repositories, controlCommit: 'exact' })
  save(join(out, 'config.snapshot.json'), snapshot)
  if (evidence.bytes) writeFileSync(join(out, releaseReport), evidence.bytes, { flag: 'wx', mode: 0o600 })
  const configSnapshotSha256 = digest(readFileSync(join(out, 'config.snapshot.json')))
  const manifest: any = { schemaVersion: 1, id: basename(out), status: 'building', createdAt: new Date().toISOString(), kind, agent: values.agent, sourceMode,
    repositories, resilience, warnings, configSnapshotSha256, image: plan.image, artifacts: [],
    ...(combined ? { agentImage: plan.agentImage } : {}),
    ...(frozen ? { sourceSha256: frozenSourceDigest(repositories, configSnapshotSha256) } : {}) }
  const manifestPath = join(out, 'release.manifest.yaml')
  save(manifestPath, manifest)
  try {
    const buildReports = frozen ? checkCandidateBuild(root, out, repositories.platform.commit, manifest.createdAt) : undefined
    const [prepare, ...pack] = steps
    checkSource()
    await runReleaseStep(root, out, prepare)
    if (frozen) checkSource()
    await recordPreparedSources(root, out, values.environment, snapshot, manifest, frozen)
    for (const step of pack) {
      checkSource()
      await runReleaseStep(root, out, step, combined && !frozen ? preparedImageArgs(step.name, manifest) : [])
      if (frozen) checkSource()
      for (const artifact of releaseArchives(out, step.name)) manifest.artifacts.push(artifact)
    }
    await verifyPackageAtFinish(root, values.environment, manifest, checkSource, frozen)
    if (buildReports) manifest.buildCheckEvidence = { schemaVersion: 1, sourceSha256: manifest.sourceSha256,
      workspaceLockSha256: digest(readFileSync(join(out, 'workspace.lock.yaml'))), ...buildReports }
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
