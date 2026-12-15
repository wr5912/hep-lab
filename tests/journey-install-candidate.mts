import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, createReadStream, lstatSync, mkdirSync, openSync,
  readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { publicOutput, repositorySnapshot } from '../tools/package.mts'
import { readReleaseCandidate } from '../tools/release.mts'
import { selectRelease } from './deploy.mts'

type CandidateOptions = {
  root: string
  environment?: string
  release?: string
  evidenceDir: string
  timeoutMs?: number
  signal?: AbortSignal
  onProgress?: (message: string) => void
}
type PackageRequest = { root: string; environment: string; output: string; log: string; signal: AbortSignal; onProgress?: CandidateOptions['onProgress'] }
type PackageRunner = (options: PackageRequest) => Promise<void>

const candidateReceipt = 'evidence/journey-install-source.json'
const packageProgress = /^(?:正在打包 (?:prepare|platform)；日志 |正在(?:复用|收集|打包机准备)|pack: (?:正在|ZIP 归档用时 )|hep-lab: (?:正在解析打包计划|(?:release-plan|release-prepare|pack) 仍在执行)|hep: (?:正在构建当前源码|[a-z0-9._-]+ 仍在执行))/
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const fail = (message: string, state: 'blocked' | 'fail', log?: string) => Object.assign(new Error(message), { state, ...(log ? { log } : {}) })
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

function worktreeStat(path: string) {
  try { return lstatSync(path) }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return undefined
  }
}

async function fileDigest(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const before = lstatSync(path)
  if (!before.isFile()) throw new Error('候选输入包含非常规文件')
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, signal, highWaterMark: 1_048_576 })) hash.update(bytes)
  const after = lstatSync(path)
  if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw new Error('候选输入在摘要计算期间发生变化，请重新运行阶段 01')
  }
  return hash.digest('hex')
}

async function sourceSnapshot(root: string, signal: AbortSignal) {
  const hash = createHash('sha256')
  const heads: Record<string, string> = {}
  for (const [key, repo] of Object.entries(repositorySnapshot(root)).sort(([left], [right]) => left.localeCompare(right))) {
    signal.throwIfAborted()
    heads[key] = repo.commit
    hash.update(JSON.stringify([key, repo.path, repo.commit]) + '\n')
    const directory = resolve(root, repo.path)
    const indexed = execFileSync('git', ['-C', directory, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { maxBuffer: 64 * 1024 * 1024, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const paths = new Set(new TextDecoder('utf-8', { fatal: true }).decode(indexed).split('\0').filter(Boolean))
    // 与出包的工作树投影一致，遍历实际文件而非 porcelain 的目录占位。
    for (const path of [...paths].sort()) {
      signal.throwIfAborted()
      const parts = path.split('/')
      if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Git 工作树含无效的相对路径')
      if (parts.slice(0, -1).some((_, index) => worktreeStat(join(directory, ...parts.slice(0, index + 1)))?.isSymbolicLink())) continue
      const file = join(directory, path)
      const stat = worktreeStat(file)
      if (stat?.isDirectory()) continue
      let content: string | null = null
      if (stat?.isFile()) content = await fileDigest(file, signal)
      else if (stat?.isSymbolicLink()) content = digest(readlinkSync(file, { encoding: 'buffer' }))
      else if (stat) throw new Error('Git 工作树含不支持的文件类型')
      hash.update(JSON.stringify([path, stat?.mode ?? null, content]) + '\n')
    }
  }
  return { sourceSha256: hash.digest('hex'), heads }
}

function regularFile(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || realpathSync(path) !== path) throw new Error('阶段 01 候选制品须为批次内的常规文件')
  return stat
}

async function inspectCandidate(root: string, location: string, environment: string | undefined, source: Awaited<ReturnType<typeof sourceSnapshot>>, signal: AbortSignal) {
  const selected = selectRelease(root, location)
  const { directory, manifest, snapshot, archive, artifact, installer } = selected
  if (environment && snapshot.environment !== environment) throw new Error('阶段 01 候选批次与指定验收环境不一致')
  if (typeof snapshot.environment !== 'string' || !snapshot.environment) throw new Error('阶段 01 候选未记录验收环境')
  const keys = Object.keys(source.heads)
  if (keys.length !== Object.keys(manifest.repositories ?? {}).length
      || keys.some(key => source.heads[key] !== manifest.repositories[key]?.commit)) {
    throw new Error('阶段 01 候选批次与当前五仓提交不一致')
  }
  const manifestPath = join(directory, 'release.manifest.yaml')
  const configPath = join(directory, 'config.snapshot.json')
  const checksum = archive + '.sha256'
  for (const path of [manifestPath, configPath, archive, checksum, installer]) regularFile(path)
  if (!/^[a-f0-9]{64}$/.test(artifact.sha256 ?? '')
      || regularFile(archive).size !== artifact.size || readFileSync(checksum, 'utf8').trim().split(/\s+/)[0] !== artifact.sha256) {
    throw new Error('阶段 01 候选 ZIP 大小或随包摘要不一致')
  }
  const configSha256 = await fileDigest(configPath, signal)
  if (manifest.configSnapshotSha256 !== configSha256) throw new Error('阶段 01 候选配置快照摘要不一致')
  const archiveSha256 = await fileDigest(archive, signal)
  if (artifact.sha256 !== archiveSha256) throw new Error('阶段 01 候选 ZIP 内容摘要不一致')
  return {
    release: directory, environment: snapshot.environment as string,
    receipt: { schemaVersion: 1, sourceSha256: source.sourceSha256, heads: source.heads, environment: snapshot.environment,
      manifestSha256: await fileDigest(manifestPath, signal), configSha256, archiveSha256, installerSha256: await fileDigest(installer, signal) },
  }
}

async function buildPackage({ root, environment, output, log, signal, onProgress }: PackageRequest) {
  const fd = openSync(log, 'wx', 0o600)
  try {
    await new Promise<void>((done, reject) => {
      let problem: Error | undefined
      let logFailed = false
      // 正式发布由全量旅程把关。这里只生成用于验收的新候选。
      const child = spawn(join(root, 'tools/hep-lab'),
        ['package', '--root', root, '--environment', environment, '--kind', 'platform', '--output', output, '--accept-risk'],
        { cwd: root, signal, stdio: ['ignore', 'pipe', 'pipe'] })
      for (const stream of [child.stdout, child.stderr]) {
        const lines = createInterface({ input: stream, crlfDelay: Infinity, terminal: false })
        lines.on('line', value => {
          if (logFailed) return
          const line = publicOutput(stripVTControlCharacters(value))
          try { writeSync(fd, line + '\n') }
          catch (error) { logFailed = true; problem ??= error as Error; child.kill(); return }
          if (packageProgress.test(line)) onProgress?.(line.slice(0, 500))
        })
      }
      child.once('error', error => { problem ??= error })
      child.once('close', (code, stop) => {
        if (problem) reject(problem)
        else if (code !== 0) reject(new Error(`阶段 01 候选包构建失败（${code ?? stop}）`))
        else done()
      })
    })
  } finally { closeSync(fd) }
}

/** 每次自动验收构建新 ZIP，只由产品复用 Runtime 与离线依赖缓存。 */
export async function prepareInstallCandidate(options: CandidateOptions, runPackage: PackageRunner = buildPackage) {
  const root = realpathSync(options.root)
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 3_600_000)
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline
  const { onProgress } = options
  onProgress?.('旅程 01 正在冻结五仓工作树')
  let source
  try { source = await sourceSnapshot(root, signal) }
  catch (error) { throw fail('阶段 01 无法冻结当前五仓工作树：' + (error as Error).message, 'blocked') }
  const matchesCurrent = async () => {
    if ((await sourceSnapshot(root, signal)).sourceSha256 !== source.sourceSha256) {
      throw fail('阶段 01 候选准备期间五仓工作树发生变化，请重新构建', 'blocked')
    }
  }
  if (options.release) {
    try {
      onProgress?.('旅程 01 正在复验指定候选批次的来源和 ZIP 摘要')
      const selected = selectRelease(root, options.release)
      if (selected.manifest.sourceMode === 'committed') {
        repositorySnapshot(root, true)
        const frozen = readReleaseCandidate(root, selected.directory)
        const { release, environment, receipt } = await inspectCandidate(root, options.release, options.environment, source, signal)
        if (frozen.release.archive !== selected.archive || frozen.release.artifact.sha256 !== receipt.archiveSha256
          || digest(frozen.manifestBytes) !== receipt.manifestSha256 || digest(frozen.snapshotBytes) !== receipt.configSha256) {
          throw new Error('阶段 01 正式候选的发布制品或身份发生变化')
        }
        await matchesCurrent()
        repositorySnapshot(root, true)
        onProgress?.('旅程 01 已核对正式发布候选和当前五仓提交')
        return { release, environment, sourceSha256: frozen.manifest.sourceSha256 as string, reused: true }
      }
      const receiptPath = join(selected.directory, candidateReceipt)
      if (!worktreeStat(receiptPath)) throw new Error('阶段 01 指定候选未记录当前代码来源，请用默认入口重新构建')
      regularFile(receiptPath)
      const previous = json(receiptPath)
      if (previous.sourceSha256 !== source.sourceSha256) throw new Error('阶段 01 指定候选的代码来源已过期，请重新构建')
      const { release, environment, receipt } = await inspectCandidate(root, options.release, options.environment, source, signal)
      if (JSON.stringify(previous) !== JSON.stringify(receipt)) throw new Error('阶段 01 指定候选的制品已变化，请重新构建')
      await matchesCurrent()
      onProgress?.('旅程 01 已核对指定候选批次及当前五仓来源')
      return { release, environment, sourceSha256: source.sourceSha256, reused: true }
    } catch (error) { throw fail((error as Error).message, 'blocked') }
  }

  const environment = options.environment ?? (process.arch === 'arm64' ? 'lab' : 'acceptance-amd64')
  const candidateId = `journey-01-${source.sourceSha256.slice(0, 12)}-${randomUUID().slice(0, 8)}`
  const parent = join(root, '.hep/releases')
  const output = join(parent, candidateId)
  const temporaryLog = join(parent, `.${candidateId}.log`)
  const log = join(options.evidenceDir, 'candidate-build.log')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  let failed: ReturnType<typeof fail> | undefined
  try {
    onProgress?.(`旅程 01 正在构建 ${environment} 候选包 ${candidateId}`)
    await runPackage({ root, environment, output, log: temporaryLog, signal, onProgress })
    onProgress?.('旅程 01 候选包已生成，正在核对 ZIP 摘要和五仓来源')
    const { release, receipt } = await inspectCandidate(root, output, environment, source, signal)
    await matchesCurrent()
    const path = join(release, candidateReceipt), temporary = path + '.tmp'
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    try {
      writeFileSync(temporary, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      renameSync(temporary, path)
    } finally { rmSync(temporary, { force: true }) }
    onProgress?.('旅程 01 已核对候选包及当前五仓来源')
    return { release, environment, sourceSha256: source.sourceSha256, reused: false }
  } catch (error) {
    failed = fail((error as Error).message, (error as { state?: string }).state === 'blocked' ? 'blocked' : 'fail',
      worktreeStat(temporaryLog) ? log : undefined)
    throw failed
  } finally {
    if (worktreeStat(temporaryLog)) {
      try {
        mkdirSync(options.evidenceDir, { recursive: true, mode: 0o700 })
        copyFileSync(temporaryLog, log, constants.COPYFILE_EXCL)
        rmSync(temporaryLog)
      } catch (error) {
        if (!failed) throw fail('阶段 01 打包日志无法保存到本次证据目录', 'fail', temporaryLog)
        failed.log = temporaryLog
      }
    }
  }
}
