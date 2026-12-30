import { persistentOutput } from '../tools/storage.mts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type Server } from 'node:net'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { addAbortSignal } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { listRepositories } from '../tools/hep-lab-repos.mts'
import { repositoryPathsForLayout } from '../tools/hep-lab-space.mts'
import { privateAccountEnvironment } from './account-home.mts'
import { initialAdministratorCheck, initialAdministrators, initializeJourneyAccounts, loginJourneyAccount, readJourneyAccount } from './journey-account.mts'
import { readStatus } from './journey-status.mts'
import { runMcpAcceptance } from './mcp.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { checkpointEvidence, platformArchiveCheck, readConfigurationHandoff } from './journey-checks.mts'
import { readJourneyPluginRelease, verifyJourneyPluginRelease } from './journey-layout.mts'
import { assertOfflineInstallCapacity, dockerInstallStorage, offlineInstallMeasurement, OfflineInstallCapacityError } from './operation-capacity.mts'
import { beginOperation, reconcileOperations } from '../tools/operation-registry.mts'
import { postgresAuditEntry, postgresCoreEntry, postgresStoreEntry } from './deploy-tool-path.mts'
import { journeyModel, journeyModelEnvironment } from './configuration-settings.mts'
import { writeWorkspaceFile } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { bundlePaths, cliApplicationEntries, dataReconciliationCliLayout, deployToolDirectory, deployToolDirectoryForManifest, legacyDeployToolDirectory, platformLifecycleEntry } from '../harness-engineering-platform/packages/tooling/hep-deploy/bundle-layout.mts'
import { installationPayload } from '../harness-engineering-platform/packages/tooling/hep-deploy/installation-preflight.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const installerStages = new Map([
  ['install: 正在解压ZIP安装介质', 'install-extract'],
  ['install: 正在核对安装包文件与目标架构', 'install-verify'],
  ['install: 正在安装程序、工作区和配置', 'install-files'],
  ['install: 正在安装随包 Node、Python、Git 和 DSH', 'install-runtime'],
  ['install: 正在导入或复用随包标准 Runtime 镜像', 'install-image'],
  ['install: 正在使用随包制品离线配置平台', 'install-prepare'],
  ['install: 正在启动并初始化工作区 PostgreSQL', 'install-database'],
])
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const blocked = (message: string) => Object.assign(new Error(message), { blocked: true })
const contained = (base: string, target: string) => { const path = relative(base, target); return !path.startsWith('..' + '/') && path !== '..' && !isAbsolute(path) }
type RecoveryCheck = 'process-recovery' | 'database-recovery' | 'installation-handoff'
type RecoveryReceipt = { id: RecoveryCheck; state: 'pass' | 'blocked' | 'fail'; evidence: string[]; reason?: string }
type PrivatePostgres = { container: string; workspaceId: string; project: string; appUrlFile: string; image: string; volume: string }

function processEnvironment(pid: number) {
  return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(line => line.includes('=')).map(line => {
    const split = line.indexOf('=')
    return [line.slice(0, split), line.slice(split + 1)] as const
  }))
}

function journeyProfile(text: string) {
  const requirePlatform = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
  const { isMap, isSeq, parseDocument } = requirePlatform('yaml')
  const profile = parseDocument(text)
  if (profile.errors.length || !isSeq(profile.contents)) throw Error('私有验收 Profile 必须是有效的插件列表')
  const matches = profile.contents.items.filter((item: unknown) => isMap(item) && (item as { get(key: string): unknown }).get('id') === 'hmr')
  if (matches.length > 1) throw Error('私有验收 Profile 存在重复的 HMR 声明')
  return { profile, hmr: matches[0] }
}

export function privateJourneyHmrDisabled(text: string) {
  return Boolean(text && journeyProfile(text).hmr?.get('disabled') === true)
}

export function preparePrivateJourneyProfile(program: string, manager: string) {
  const path = join(manager, 'profiles/harness-platform/cordis.patch.yml')
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path) {
    throw Error('私有验收 Profile 必须使用管理 HOME 内的实体文件')
  }
  const { profile, hmr } = journeyProfile(readFileSync(path, 'utf8'))
  if (hmr?.get('disabled') === true) return
  if (hmr) hmr.set('disabled', true)
  else profile.add({ id: 'hmr', disabled: true })
  writeWorkspaceFile(program, path, profile.toString(), 0o600)
}

/** 选择完整发布中的本机平台 ZIP，按发布记录核对源码来源。 */
export function selectRelease(workspace: string, explicit?: string, hostArch = arch) {
  const releases = join(workspace, '.hep/releases')
  const locate = (path: string) => {
    let directory = path.endsWith('.zip') || path.endsWith('release.manifest.yaml') ? dirname(path) : path
    for (let level = 0; level < 3; level++, directory = dirname(directory)) {
      if (existsSync(join(directory, 'release.manifest.yaml'))) return directory
    }
    throw blocked(`未找到已完成的 release.manifest.yaml：${path}`)
  }
  const candidate = (directory: string, archive?: string) => {
    const manifest = read(join(directory, 'release.manifest.yaml'))
    const snapshot = read(join(directory, 'config.snapshot.json'))
    if (manifest.status !== 'completed') throw blocked(`发布尚未完成：${directory}（${manifest.status ?? '未知'}）`)
    if (snapshot.arch !== hostArch) throw blocked(`发布架构 ${snapshot.arch} 与本机 ${hostArch} 不符：${directory}`)
    const artifacts = manifest.artifacts?.filter((item: any) => typeof item.path === 'string' && item.path.startsWith('platform-bundle/') && item.path.endsWith('.zip')) ?? []
    const artifact = archive ? artifacts.find((item: any) => resolve(directory, item.path) === archive) : artifacts.length === 1 ? artifacts[0] : undefined
    if (!artifact) throw blocked(`发布中没有唯一匹配的平台 ZIP：${directory}`)
    const path = resolve(directory, artifact.path)
    assert.ok(contained(directory, path), '发布 ZIP 路径必须位于发布目录中')
    return { directory, manifest, snapshot, artifact, archive: path, installer: join(dirname(path), 'install.sh') }
  }
  if (explicit) {
    const path = resolve(workspace, explicit)
    return candidate(locate(path), path.endsWith('.zip') ? path : undefined)
  }
  const candidates = ['.hep/releases', '.hep-lab/releases'].flatMap(relativePath => {
    const releases = join(workspace, relativePath)
    if (!existsSync(releases) || realpathSync(releases) !== releases) return []
    return readdirSync(releases, { withFileTypes: true }).filter(item => item.isDirectory()).flatMap(item => {
      try { return [candidate(join(releases, item.name))] } catch { return [] }
    })
  })
  candidates.sort((a, b) => String(b.manifest.finishedAt ?? b.manifest.createdAt).localeCompare(String(a.manifest.finishedAt ?? a.manifest.createdAt)))
  if (!candidates.length) throw blocked(`没有本机 ${hostArch} 已完成的平台 ZIP；请先运行 tools/hep-lab package --environment <环境> --kind platform --resilience-report <报告>，或传 --release <已完成发布目录或ZIP>`)
  return candidates[0]
}

export async function sha256(file: string, signal?: AbortSignal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  return hash.digest('hex')
}
function parseReceipt(value: string) {
  try { return JSON.parse(value) } catch {
    for (let index = value.lastIndexOf('\n{'); index >= 0; index = index > 0 ? value.lastIndexOf('\n{', index - 1) : -1) {
      try { return JSON.parse(value.slice(index + 1)) } catch { /* 最终回执前可以有原生进度。 */ }
    }
    throw new Error('正式入口未返回可读取的最终 JSON，详见对应阶段日志')
  }
}

/** 核对原始安装证据和当前目录的归属。运行身份在首条业务操作前复查。 */
export function readComponentResume(workspace: string, file: string, hostArch = arch) {
  const source = readConfigurationHandoff(workspace, file)
  const original = source.installation
  const target = original.journey01Details['installation-handoff']
  const directory = dirname(source.installationEvidence)
  const release = selectRelease(workspace, original.release.archive, hostArch)
  const home = join(directory, 'home'), installation = join(home, 'hep-lab')
  const program = join(installation, 'harness-engineering-platform')
  const data = join(installation, repositoryPathsForLayout(release.snapshot.directoryLayoutVersion).data)
  const manager = join(installation, 'platform-manager-dsh-home')
  const paths = { home, installation, program, data, manager }
  assert.ok(original.paths?.evidence === directory && Object.entries(paths).every(([key, value]) =>
    original.paths[key] === value && realpathSync(value) === value)
    && original.install?.status === 'installed' && original.install?.prepare === 'ok'
    && original.install?.installationRoot === installation && original.install?.prefix === program
    && original.install?.dataRoot === data && target.program === program && target.data === data,
  '复用组件更新需要原 01 私有安装目录和回执')
  const repositoryKeys = ['workspace', 'platform', 'data', 'platform_manager_dsh_home', 'business_agents']
  assert.ok(original.release.explicit === true && release.manifest.id === source.releaseId
    && release.artifact.sha256 === source.archiveSha256 && release.snapshot.environment === source.environment
    && original.arch === hostArch && original.release.path === release.directory && original.release.archive === release.archive
    && repositoryKeys.every(key => /^[a-f0-9]{40}$/.test(release.manifest.repositories?.[key]?.commit))
    && isDeepStrictEqual(original.release.repositories, release.manifest.repositories), '原 01 安装发布或来源身份已变化')
  const { host, platform, gateway } = original.ports
  assert.ok(typeof host === 'string' && Number.isSafeInteger(platform) && Number.isSafeInteger(gateway)
    && platform >= 1024 && gateway >= 1024 && platform <= 65535 && gateway <= 65535
    && platform !== 18120 && gateway !== 18120 && platform !== gateway
    && target.base === `http://${host}:${platform}/hep/` && target.businessOrigin === `http://${host}:${gateway}`,
  '原 01 报告没有本次专用平台和业务网关地址')
  const commands = original.commands
  const install = commands.find((command: { label: string }) => command.label === 'offline-install')
  const log = `commands/${String(commands.indexOf(install) + 1).padStart(3, '0')}-offline-install.log`
  assert.ok(install?.code === 0 && install.executable === '/bin/bash' && install.log === log
    && isDeepStrictEqual(install.args, [release.installer, '--archive', release.archive, '--host', host, '--port', String(platform),
      '--gateway-port', String(gateway), '--start=false', '--json']), '原 01 安装命令与冻结的介质和目标不符')
  const installCommandLog = checkpointEvidence(directory, log)
  const logBytes = readFileSync(installCommandLog)
  assert.deepEqual(parseReceipt(logBytes.toString('utf8')), original.install, '原 01 安装器命令回执已变化')
  const originalManifest = read(checkpointEvidence(directory, 'bundle.manifest.json'))
  const installedManifest = read(checkpointEvidence(program, '.hep/state/installation.json'))
  assert.ok(['package', 'source', 'workspace', 'data'].every(key => isDeepStrictEqual(original.package_source[key], originalManifest[key]))
    && isDeepStrictEqual(originalManifest.package, installedManifest.package)
    && original.install.image?.id === originalManifest.image?.id && installedManifest.image?.id === originalManifest.image?.id
    && installedManifest.postgres?.id === originalManifest.postgres?.id
    && original.install.database?.workspace_id === source.workspaceId && target.postgresProject === original.install.database?.project
    && originalManifest.postgres?.id === original.journey01Details['database-recovery']?.image,
  '原 01 介质清单和已安装程序、运行镜像或数据库未对应')
  assert.ok(typeof original.session_id === 'string' && original.session_id && original.session_id === target.sessionId
    && typeof original.session_title === 'string' && original.session_title, '原 01 未登记持久验收会话')
  const receipt = { report: source.path, reportSha256: source.sha256, runId: source.runId, workspaceId: source.workspaceId,
    installationEvidence: source.installationEvidence, installationSha256: createHash('sha256').update(readFileSync(source.installationEvidence)).digest('hex'),
    installCommandLog, installCommandLogSha256: createHash('sha256').update(logBytes).digest('hex') }
  return { source, release, original, originalManifest, paths, target, receipt }
}
const zipLibrary = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const rootAliases = new Set(['program', 'data', 'workspace', 'offline', 'images', 'host-resources', 'repositories', 'manifest.json', 'install.sh'])

export async function inspectZip(archive: string, target: string, signal = new AbortController().signal) {
  const zip = await zipLibrary('yauzl').openPromise(archive, { strictFileNames: true })
  const names = new Set<string>()
  const files = new Map<string, number>()
  const regularFiles = new Set<string>()
  const metadata = new Map<string, Buffer>()
  const program = bundlePaths.program + '/'
  const environments = [program + '.hep/state/config/hep-platform.env', program + 'config/hep-platform.env']
  const cliLauncher = program + 'apps/cli/hep.mts'
  const inspected = new Set([bundlePaths.manifest, ...environments, cliLauncher])
  let uncompressedBytes = 0
  try {
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted()
      const name = entry.fileName.replace(/\/$/, '')
      assert.ok(!names.has(name), 'ZIP 包含重复路径')
      assert.ok(!name.includes('\\') && !name.includes('\0')
        && name.split('/').every((part: string) => part && part !== '.' && part !== '..'), 'ZIP 包含越界路径')
      assert.ok(!rootAliases.has(name.split('/')[0]), 'ZIP 含非当前布局的根目录别名')
      names.add(name)
      uncompressedBytes += entry.uncompressedSize
      if (entry.fileName.endsWith('/')) continue
      files.set(name, entry.uncompressedSize)
      const type = (entry.externalFileAttributes >>> 16) & constants.S_IFMT
      if (!type || type === constants.S_IFREG) regularFiles.add(name)
      if (!inspected.has(name)) continue
      assert.ok(!type || type === constants.S_IFREG, 'ZIP 的配置和清单须为普通文件')
      const chunks: Buffer[] = []
      const stream = await zip.openReadStreamPromise(entry)
      addAbortSignal(signal, stream)
      for await (const chunk of stream) chunks.push(chunk)
      metadata.set(name, Buffer.concat(chunks))
    }
  } finally {
    zip.close()
  }
  const raw = metadata.get(bundlePaths.manifest)
  assert.ok(raw, 'ZIP 缺少安装清单')
  const manifest = JSON.parse(raw.toString('utf8'))
  const expected = new Set<string>(manifest.files.map((entry: { path: string }) => entry.path))
  assert.ok(expected.size === manifest.files.length && files.size === expected.size + 1
    && [...expected].every(path => path !== bundlePaths.manifest && files.has(path)), 'ZIP 内容与文件清单不一致')
  const paths = [...files.keys()]
  const hasPrefix = (prefix: string) => paths.some(path => path.startsWith(prefix))
  const deploy = deployToolDirectoryForManifest(manifest)
  const current = deploy === deployToolDirectory
  assert.ok(current ? !hasPrefix(program + legacyDeployToolDirectory + '/')
    : !files.has(program + deployToolDirectory + '/cli.mts'), 'ZIP 含与声明不符的部署工具目录')
  const support = program + deployToolDirectory + '/platform-support/'
  const required = ['install/install.sh', 'tools/hep-lab', support + 'hep', support + 'dsh-platform', program + deploy + '/cli.mts',
    'platform-manager-dsh-home/AGENTS.md', 'manager-workspace/.manager-workspace', bundlePaths.data + '/workspace.json',
    'manager-workspace/business-agents/AGENTS.md']
  if (current) required.push(program + deploy + '/package.json', program + deploy + '/install.sh', support + 'dsh-deploy')
  for (const path of required) assert.ok(files.has(path), 'ZIP 缺少正式安装/平台入口：' + path)
  const cli = manifest.package.cliLayout
  if (cli !== undefined || hasPrefix(program + 'apps/cli/')) {
    assert.ok(['apps-cli-v1', 'apps-cli-v2'].includes(cli)
      && cliApplicationEntries.every(entry => regularFiles.has(program + entry)), 'ZIP 缺少完整 apps/cli 入口和布局声明')
    assert.ok(!names.has(program + 'platform/hep.mts'), 'ZIP 含旧 CLI 分派实现')
    const actual = dataReconciliationCliLayout(metadata.get(cliLauncher)!.toString(), entry => {
      const path = program + entry
      if (!names.has(path)) return undefined
      return regularFiles.has(path) ? 'file' : 'other'
    })
    assert.equal(cli, actual, 'ZIP 的 CLI 布局与数据对账入口不一致')
  }
  for (const prefix of ['install/offline/node/', 'install/offline/python/', 'install/offline/dsh/',
    'install/offline/standard-node/node_modules/', 'install/repositories/', 'install/images/', 'install/host-resources/']) {
    assert.ok(hasPrefix(prefix), 'ZIP 缺少离线资源：' + prefix)
  }
  const installed = [...installationPayload(manifest)].map(({ path }) => files.get(path)!)
  const preconfigured = environments.some(path => /^HEP_DATABASE_URL_FILE=/m.test(metadata.get(path)?.toString() ?? ''))
    || hasPrefix(bundlePaths.data + '/.hep/state/postgres/')
  writeFileSync(target, raw, { mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW })
  return { zip_entries: names.size, manifest_files: expected.size, uncompressed_bytes: uncompressedBytes,
    installed_entries: installed.length, installed_bytes: installed.reduce((sum, size) => sum + size, 0),
    package: manifest.package, image: manifest.image ?? null, preconfigured_database: preconfigured }
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, options: { release: { type: 'string' }, output: { type: 'string' }, mcp: { type: 'boolean' }, 'match-environment': { type: 'string' }, 'journey-install': { type: 'boolean' }, basic: { type: 'boolean' }, 'business-component': { type: 'string' }, 'data-component': { type: 'string' }, 'resume-components': { type: 'string' }, 'component-asset-plan': { type: 'string' }, 'scratch-root': { type: 'string' }, 'docker-image-store': { type: 'string' }, 'timeout-ms': { type: 'string', default: '1800000' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('node tests/deploy.mts [--release <completed发布目录|平台ZIP>] [--output PATH] [--scratch-root PATH] [--business-component ZIP] [--data-component ZIP] [--mcp] [--journey-install --match-environment <环境>] [--timeout-ms 1800000]\n默认取 .hep/releases 中最近的本机 completed 平台 ZIP，报告其实际来源及当前仓库差异。校验 ZIP 后调用随包外部 install.sh --start=false，在独立 HOME/安装根用已安装平台入口验收启停、重启、认证、RPC 和专用原生空会话持久化。--journey-install --basic 仅做离线安装、登录和隔离交接。--journey-install 对显式批次的本次私有安装注入平台进程与 PostgreSQL 故障，验证恢复与数据保留。--mcp 复用该私有平台，增加同发布SOC独立包与MCP动态连接验收，真实模型仅用于新建专用本地 Qwen3.8-27B 会话，推理关闭。默认不调用模型、不配置自启动、不管理既有平台。没有合适发布返回 blocked/退出2。')
    console.log('--resume-components <01通过报告> 同时需要 --business-component ZIP 与 --data-component ZIP。接续原私有隔离平台，逐一更新并回退，保留平台和 PostgreSQL；独立记录本次命令与原安装证据。')
    console.log('--component-asset-plan JSON 用于接续组件验收，在实际装载及回退时核对同批标记资产。')
    console.log('Docker 镜像存储位于独立目录时，用 --docker-image-store <本机绝对路径> 指定容量检查位置。')
    return
  }
  const basic = values.basic === true
  if (basic) assert.ok(values['journey-install'] && !values.mcp && !values['business-component'] && !values['data-component'])
  const timeoutMs = Number(values['timeout-ms'])
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000, '--timeout-ms 必须是至少1000的整数')
  const resume = values['resume-components']
  if (resume !== undefined) {
    assert.ok(resume && values['business-component'] && values['data-component'] && !values.release && !values.mcp
      && !values['journey-install'], '复用 01 组件更新须同时提供两份组件 ZIP，不指定另一个发布或安装验证')
  }
  if (values['component-asset-plan'] !== undefined) {
    assert.ok(resume && values['component-asset-plan'], '--component-asset-plan 仅用于同批 --resume-components')
  }
  const resumed = resume ? readComponentResume(root, resume) : undefined
  const id = `deploy-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const evidence = resolve(values.output || join(root, '.hep/evidence/deploy', id))
  persistentOutput(root, evidence)
  assert.ok(!existsSync(evidence), `证据目录必须是新的：${evidence}`)
  mkdirSync(evidence, { recursive: true, mode: 0o700 })
  const report: any = { at: new Date().toISOString(), id, state: 'running', arch, checks: [], commands: [], warnings: [],
    scope: resumed ? '接续 01 的同批私有平台，核对两仓离线更新、冷启动、扩展激活和回退' :
      '已完成 ZIP 的本机离线安装、原生平台生命周期/认证/RPC/空会话持久化；不运行模型，不验自启动，不代表当前工作树已被打包' }
  if (resumed) report.resume_components = { ...resumed.receipt, platform: {} }
  const journey01: RecoveryReceipt[] = []
  if (values['journey-install']) report.journey01 = journey01
  const save = (name: string, value: unknown) => writeFileSync(join(evidence, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  const persist = () => save('result.json', report)
  const check = (name: string, ok: unknown, detail?: unknown, id?: string) => {
    report.checks.push({ id, name, ok: Boolean(ok), detail })
    persist()
    assert.ok(ok, name)
    console.error(`通过：${name}`)
  }
  const warn = (message: string) => { report.warnings.push(message); console.error(`提醒：${message}`) }
  const cancellation = new AbortController()
  let cleaning = false, interruptCommand: (() => void) | undefined
  const interrupt = (signal: NodeJS.Signals) => {
    if (report.interrupted) return
    report.interrupted = signal
    report.state = 'fail'
    report.failure = { message: `收到${signal}，${resumed ? '核对组件状态并恢复私有平台' : '停止本次安装的服务'}，保留证据` }
    cancellation.abort(new Error(report.failure.message))
    if (!cleaning) interruptCommand?.()
  }
  const onInterrupt = () => interrupt('SIGINT'), onTerminate = () => interrupt('SIGTERM')
  process.on('SIGINT', onInterrupt); process.on('SIGTERM', onTerminate)
  const home = resumed?.paths.home ?? join(evidence, 'home'), installation = join(home, 'hep-lab')
  const program = join(installation, 'harness-engineering-platform')
  let data = resumed?.paths.data ?? join(installation, repositoryPathsForLayout(undefined).data)
  const managerWorkspace = join(installation, 'manager-workspace')
  const manager = join(installation, 'platform-manager-dsh-home')
  for (const path of [home, join(home, '.config'), join(home, '.cache'), join(home, '.local/share'), join(home, '.runtime'), join(evidence, 'commands')]) mkdirSync(path, { recursive: true, mode: 0o700 })
  // 从白名单构造；不把调用者的管理 HOME、Python/Node 模块路径、代理及 systemd 用户总线带入目标。
  const environment: NodeJS.ProcessEnv = { HOME: home, USER: process.env.USER || 'admin', LOGNAME: process.env.LOGNAME || process.env.USER || 'admin',
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'), XDG_RUNTIME_DIR: join(home, '.runtime'),
    HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: data, HARNESS_MANAGER_DSH_HOME: manager, DSH_HOME: manager,
    HEP_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1', GIT_TERMINAL_PROMPT: '0', NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' }
  if (process.env.DOCKER_HOST) environment.DOCKER_HOST = process.env.DOCKER_HOST
  if (process.env.HEP_TEST_PROCESS_SCOPE) environment.HEP_TEST_PROCESS_SCOPE = process.env.HEP_TEST_PROCESS_SCOPE
  let accountEnvironment: NodeJS.ProcessEnv | undefined
  report.paths = { evidence, home, installation, program, data, manager }
  let operation: ReturnType<typeof beginOperation> | undefined
  const prepareTemporary = (release?: string, archiveSha256?: string) => {
    cancellation.signal.throwIfAborted()
    const previous = reconcileOperations(root, { apply: true })
    report.priorScratchCleanup = previous
    if (previous.failed.length) warn('部分旧批解包暂存回收失败，已记录路径和原因')
    operation = beginOperation(root, { kind: resumed ? 'offline-component-update' : 'offline-install',
      report: join(evidence, 'result.json'), release, archiveSha256 })
    operation.recordRetained(home, '保留私有安装与会话供验收和交接')
    const temporary = operation.createScratch('install-tmp', values['scratch-root'])
    const temporaryEnvironment = { TMPDIR: temporary, TMP: temporary, TEMP: temporary }
    Object.assign(environment, temporaryEnvironment)
    accountEnvironment = privateAccountEnvironment(temporary, home, environment)
    report.paths.temporary = temporary
    report.operationId = operation.id
    persist()
    return { temporary, accountEnvironment }
  }
  function beginCommand(label: string, executable: string, args: string[], entrypoint?: string) {
    if (!cleaning) cancellation.signal.throwIfAborted()
    const log = join(evidence, 'commands', `${String(report.commands.length + 1).padStart(3, '0')}-${label}.log`)
    const fd = openSync(log, 'wx', 0o600), started = Date.now()
    const entry = { label, executable, args, ...(entrypoint && { entrypoint }), log: relative(evidence, log),
      startedAt: new Date().toISOString(), code: null as number | null, elapsed_ms: 0 }
    report.commands.push(entry); persist(); console.error(`阶段：${label}；日志 ${relative(root, log)}`)
    return { log, fd, started, entry }
  }
  const command = async (label: string, executable: string, args: string[], env = environment, allowFailure = false): Promise<{ code: number | null; stdout: string }> => {
    const { log, fd, started, entry } = beginCommand(label, executable, args)
    return await new Promise((done, reject) => {
      let stdout = '', timedOut = false, problem: Error | undefined
      const child = spawn(executable, args, { cwd: evidence, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
      const append = (part: Buffer) => writeSync(fd, part)
      child.stdout.on('data', part => { append(part); stdout = (stdout + part.toString()).slice(-8_000_000) })
      child.stderr.on('data', append)
      if (label === 'offline-install') {
        const phases = createInterface({ input: child.stderr, crlfDelay: Infinity, terminal: false })
        phases.on('line', line => {
          const phase = installerStages.get(line)
          if (basic && phase) timer.refresh()
          if (phase) console.error(`阶段：${phase}`)
        })
      }
      const progress = setInterval(() => console.error(`阶段：${label}，已运行${Math.floor((Date.now() - started) / 1000)}秒`), 20_000)
      const signal = (name: NodeJS.Signals) => {
        try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, name); else child.kill(name) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const timer = setTimeout(() => { timedOut = true; signal('SIGTERM'); killTimer = setTimeout(() => signal('SIGKILL'), 3000) }, timeoutMs)
      const cancel = () => { problem = new Error(report.failure?.message || '验收已中断'); signal('SIGTERM'); killTimer = setTimeout(() => signal('SIGKILL'), 3000) }
      interruptCommand = cancel
      child.once('error', error => { problem = error; writeSync(fd, String(error)) })
      child.once('close', code => {
        clearInterval(progress); clearTimeout(timer); if (killTimer) clearTimeout(killTimer); closeSync(fd)
        if (interruptCommand === cancel) interruptCommand = undefined
        entry.code = code; entry.elapsed_ms = Date.now() - started; persist()
        if (problem || timedOut || code !== 0 && !allowFailure) reject(Object.assign(new Error(`${label}${timedOut ? '超时' : `退出${code}`}；详见 ${log}`), { cause: problem }))
        else done({ code, stdout })
      })
    })
  }
  const parse = parseReceipt
  function resumedPlatform() {
    const live = managedState(data, program)
    if (!live || !resumed) return live
    const { host, platform } = resumed.original.ports
    assert.ok(live.phase === 'running' && live.detached && live.host === host && live.port === platform
      && (live.publicUrl ?? live.url) === resumed.target.base && ownsPort(live.pid, host, platform), '平台进程与原 01 私有运行身份不符')
    const actual = processEnvironment(live.pid)
    assert.ok(actual.HOME === home && actual.DSH_HOME === manager && actual.HARNESS_PROGRAM_ROOT === program
      && actual.HARNESS_ASSET_ROOT === data, '平台进程的 HOME 或工作区与原 01 私有安装不符')
    return live
  }
  const cli = async (action: string, args: string[] = []) => {
    if (resumed && action === 'stop') assert.ok(resumedPlatform(), '仅可停止本次仍在运行的私有进程')
    if (resumed && action === 'start') args = ['--host', resumed.original.ports.host, '--port', String(resumed.original.ports.platform), ...args]
    return command(`platform-${action}`, join(program, 'packages/tooling/hep-deploy/platform-support/hep'), ['platform', action, ...args])
  }
  let reserved: Server[] = [], started = false, cookie = '', base: URL | undefined, businessOrigin: URL | undefined
  let eventsBefore: any[] = [], configurations: Record<string, string> = {}
  let privatePostgres: PrivatePostgres | undefined
  let resumedPostgres: PrivatePostgres | undefined, resumeRecovery: (() => Promise<void>) | undefined
  let observeComponentAsset: Awaited<ReturnType<typeof import('./operations-journey-component-observer.mts').createComponentAssetObserver>> | undefined
  let packageManifest: any, dockerReady = false
  let imageEvents: { stop: () => Promise<{ pulls: any[]; startedAt: string; finishedAt: string; complete: boolean }> } | undefined
  async function collectImageEvents() {
    const startedAt = new Date().toISOString(), log = join(evidence, 'docker-image-events.jsonl'), fd = openSync(log, 'wx', 0o600)
    const child = spawn('docker', ['events', '--since', startedAt, '--filter', 'type=image', '--filter', 'event=pull', '--format', '{{json .}}'], { cwd: evidence, env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
    let pending = '', stopping = false, closed = false, problem: Error | undefined
    const pulls: any[] = []
    const parseLine = (line: string) => { if (line.trim()) { try { pulls.push(JSON.parse(line)) } catch { problem = new Error('Docker连续事件不是完整JSON行') } } }
    child.stdout.on('data', part => {
      writeSync(fd, part); pending += part.toString()
      for (let index = pending.indexOf('\n'); index >= 0; index = pending.indexOf('\n')) { parseLine(pending.slice(0, index)); pending = pending.slice(index + 1) }
    })
    child.stderr.on('data', part => writeSync(fd, part))
    child.once('error', error => { problem = error })
    const finished = new Promise<void>(done => child.once('close', () => { closed = true; if (!stopping) problem ??= new Error('Docker连续事件采集提前断开'); done() }))
    // since 覆盖订阅建立前的短窗口；安装在确认采集进程未失败后才开始。
    await new Promise(done => setTimeout(done, 300))
    return { stop: async () => {
      stopping = true
      if (!closed) child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
      try { await finished; parseLine(pending) } finally { clearTimeout(timer); closeSync(fd) }
      return { pulls, startedAt, finishedAt: new Date().toISOString(), complete: !problem, ...(problem ? { error: problem.message } : {}) }
    }, ready: !closed && !problem }
  }
  async function freePort(host = '127.0.0.1') {
    const server = createServer()
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, host, done) })
    reserved.push(server)
    return (server.address() as { port: number }).port
  }
  async function releasePorts() { await Promise.all(reserved.map(server => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())))); reserved = [] }
  async function rpc(channel: string, method: string, payload: unknown, session = cookie) {
    assert.ok(base)
    const rpcId = randomUUID()
    const response = await fetch(new URL(`${channel}/${method}`, base), { method: 'POST', headers: { origin: base.origin, cookie: session, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload }), signal: AbortSignal.any([AbortSignal.timeout(30_000), cancellation.signal]) })
    assert.equal(response.status, 200, `${method} HTTP状态`)
    const result: any = await response.json()
    assert.equal(result.rpcId, rpcId, '原生RPC请求标识匹配')
    assert.ok(result.result?.ok, `${method}：${result.result?.error?.message || '没有成功回执'}`)
    return result.result.value
  }
  const native = (method: string, request: unknown = {}) => rpc('api', method, { args: { [method === 'session/list' ? '_request' : 'request']: request } })
  async function loginAndInventory(stage: string) {
    const expected = resumedPlatform()
    assert.ok(expected, `${stage}缺少归属本次安装的受管进程`)
    const status = await readStatus(async () => {
      const value = parse((await cli('status', ['--json'])).stdout)
      const { status, pid, birth, owner, programRoot, dataRoot, url, publicUrl } = value
      const owned = pid === expected.pid && birth === expected.birth && owner === 'direct'
        && programRoot === program && dataRoot === data && url === expected.url && publicUrl === expected.publicUrl
      if (owned && ['starting', 'unavailable'].includes(status)) {
        throw Object.assign(new Error(`${stage}平台未就绪（PID ${pid}，${status}）`), { rpcCode: 'unavailable' })
      }
      check(`${stage}状态属于本次安装且就绪`, owned && status === 'running',
        { status, pid, birth, owner, programRoot, dataRoot, url, publicUrl })
      return value
    }, cancellation.signal)
    base = new URL(status.publicUrl || status.url)
    if (resumed) {
      const live = resumedPlatform()
      assert.ok(live && status.pid === live.pid && status.birth === live.birth && base.href === resumed.target.base
        && status.database?.state === 'ready', '复用平台入口或数据库未通过当前状态核对')
    }
    cookie = await loginJourneyAccount(base, readJourneyAccount(data), cancellation.signal)
    check(`${stage}私有安装密码认证`, cookie.length > 0)
    const inventory = await rpc('harness-platform', 'inventory', {})
    check(`${stage}真实清单RPC绑定私有数据根`, inventory.root === data && inventory.workspace?.root === data
      && (!resumed || inventory.workspace?.id === resumed.source.workspaceId), { root: inventory.root, workspace: inventory.workspace?.id })
    if (businessOrigin) {
      const host = businessOrigin.hostname, port = Number(businessOrigin.port), deadline = Date.now() + 10_000
      while (!ownsPort(status.pid, host, port) && Date.now() < deadline) await delay(200, undefined, { signal: cancellation.signal })
      check(`${stage}本次平台在 Docker 私网监听业务网关`, ownsPort(status.pid, host, port), { origin: businessOrigin.origin })
    }
    const verified = await command(`deployment-verify-${report.pids?.length ?? 0}`, join(program, 'packages/tooling/hep-deploy/platform-support/hep'), ['deploy', 'verify', '--prefix', program, '--data-root', data, '--url', base.href, '--json'])
    const verification = parse(verified.stdout)
    if (report.release?.snapshotSchemaVersion === 2) {
      const runtime = verification.checks.find((item: { id: string }) => item.id === 'standard-runtime-source')
      check(`${stage}标准 Runtime 的架构与构建指纹匹配冻结源码`, runtime?.status === 'ok', runtime)
    }
    if (!verification.ok) warn(`${stage}安装后verify存在诊断提醒，保留实际检查记录；不因元信息差异拒绝验收`)
    check(`${stage}安装后正式verify取得真实在线身份`, verification.onlineVerified === true, verification.checks,
      stage === '首次启动' ? 'initial-install-verification' : undefined)
    report.pids ??= []; report.pids.push(status.pid)
    if (process.platform === 'linux') {
      const actual = processEnvironment(status.pid), selected: Record<string, string> = {}
      for (const key of ['HOME', 'DSH_HOME', 'HARNESS_PROGRAM_ROOT', 'HARNESS_ASSET_ROOT', 'HARNESS_MANAGER_DSH_HOME', 'HEP_NODE', 'HEP_PYTHON', 'HEP_LFX_PYTHON', 'HEP_DSH', 'PATH']) selected[key] = actual[key]
      check(`${stage}真实进程使用本次HOME和随包解释器`, actual.HOME === home && actual.DSH_HOME === manager && actual.HARNESS_PROGRAM_ROOT === program && actual.HARNESS_ASSET_ROOT === data
        && ['HEP_NODE', 'HEP_PYTHON', 'HEP_LFX_PYTHON', 'HEP_DSH'].every(key => typeof actual[key] === 'string' && contained(program, actual[key])), selected)
      const oldRoots = [packageManifest.source.programRoot, packageManifest.source.dataRoot, packageManifest.source.managerDshHome, packageManifest.workspace?.sourceRoot].filter(Boolean)
      const references = [...selected.PATH.split(':'), realpathSync(`/proc/${status.pid}/exe`), realpathSync(`/proc/${status.pid}/cwd`)]
        .filter(path => oldRoots.some((old: string) => contained(old, path)) && !contained(installation, path) && !contained(home, path))
      check(`${stage}进程路径不依赖旧开发目录`, references.length === 0, references)
    }
    return status
  }
  async function verifyInitialAccounts(superadmin: Awaited<ReturnType<typeof initializeJourneyAccounts>>) {
    assert.ok(base && superadmin)
    const admin = await rpc('harness-platform', 'auth/current', {})
    const session = await loginJourneyAccount(base, superadmin, cancellation.signal)
    const reviewer = await rpc('harness-platform', 'auth/current', {}, session)
    const accounts = [admin, reviewer].map(({ username, role }) => ({ username, role }))
    const logout = await fetch(new URL('logout', base), { method: 'POST', redirect: 'manual', headers: { origin: base.origin, cookie: session },
      signal: AbortSignal.any([AbortSignal.timeout(15_000), cancellation.signal]) })
    check(initialAdministratorCheck, isDeepStrictEqual(accounts, initialAdministrators) && logout.status === 303,
      { workspaceId: read(join(data, 'workspace.json')).id, accounts })
  }
  async function verifyRetention(stage: string) {
    const sessions = await native('session/list')
    check(`${stage}保留专用原生会话与管理工作区`, sessions.items.some((item: any) => item.sessionId === report.session_id && item.cwd === join(installation, 'manager-workspace')))
    const result = await native('session/events', { address: { kind: 'session', sessionId: report.session_id }, maxMessages: 100 })
    assert.equal(result.hasMore, false, '专用无模型会话事件完整读取')
    const events = result.records.map((item: any) => item.event)
    save(`session-events-${report.pids.length}.json`, events)
    check(`${stage}原生标题事件及已有事件保持`, events.some((item: any) => item.type === 'session/title' && item.data?.title === report.session_title)
      && eventsBefore.every(before => events.some((after: any) => before.seq === after.seq && JSON.stringify(before) === JSON.stringify(after))), { events: events.length })
    for (const [path, expected] of Object.entries(configurations)) check(`${stage}配置保持：${path}`, await sha256(join(data, path)) === expected)
  }
  async function verifyComponent(component: 'business-agents' | 'harness-engineering-platform-data', archive: string) {
    const stage = `${component}独立更新`
    const updateEnvironment = accountEnvironment
    assert.ok(updateEnvironment, '组件更新缺少本次私有账户的暂存')
    const roots = [program, manager, data, join(managerWorkspace, 'business-agents')]
    const heads = () => Promise.all(roots.map(async (path, index) =>
      (await command(`component-${component}-git-${index}`, 'git', ['-C', path, 'rev-parse', 'HEAD'])).stdout.trim()))
    const componentIndex = component === 'business-agents' ? 3 : 2
    const initial = await heads()
    if (resumed) {
      const repositoryKeys = ['platform', 'platform_manager_dsh_home', 'data', 'business_agents']
      check(`${stage}原 01 随包组件提交一致`, initial.every((head, index) =>
        head === resumed.release.manifest.repositories[repositoryKeys[index]]?.commit))
    }
    const before = parse((await cli('status', ['--json'])).stdout)
    const boot = await sha256(join(program, '.hep/state/applied-platform.json'))
    const update = (args: string[], allowFailure = false) => command(`component-${component}`, join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'),
      ['update', '--component', component, '--json', ...args], updateEnvironment, allowFailure)
    const bad = join(evidence, `invalid-${component}.zip`)
    writeFileSync(bad, 'invalid update media\n', { flag: 'wx', mode: 0o600 })
    check(`${stage}拒绝损坏介质`, (await update(['--bundle', bad], true)).code !== 0)
    const bundle = resolve(archive)
    const bundleSha256 = resumed ? await sha256(bundle, cancellation.signal) : undefined
    const preview = parse((await update(['--bundle', bundle, '--dry-run'])).stdout)
    assert.deepEqual(await heads(), initial, `${stage}预检保持原 Git 提交`)
    let activationMayHaveChanged = false
    if (resumed) {
      assert.ok(preview.status === 'planned' && preview.component === component && preview.previous_commit === initial[componentIndex]
        && /^[a-f0-9]{40}$/.test(preview.applied_commit) && preview.applied_commit !== preview.previous_commit
        && /^[a-f0-9]{64}$/.test(preview.generation), `${stage}预检未确认本次候选及代次`)
      resumeRecovery = async () => {
        const current = await heads()
        assert.ok(current.every((head, index) => head === initial[index] || index === componentIndex && head === preview.applied_commit),
          `${stage}发现本轮以外的提交，保留现场`)
        assert.ok(!existsSync(join(program, '.hep/state/component-updates/transaction.json')), `${stage}组件事务尚未确认，保留现场`)
        if (current[componentIndex] !== initial[componentIndex]) {
          const pointer = read(checkpointEvidence(program, '.hep/state/applied-components.json')).components?.[component]
          assert.ok(pointer?.commit === preview.applied_commit && pointer.generation === preview.generation, `${stage}当前代次不明，保留现场`)
          const rollback = parse((await update(['--rollback'])).stdout)
          assert.equal(rollback.applied_commit, initial[componentIndex], `${stage}恢复未返回初始提交`)
        }
        assert.deepEqual(await heads(), initial, `${stage}恢复后仓库提交不同`)
        if (activationMayHaveChanged) {
          if (resumedPlatform()) await cli('stop')
          await cli('prepare', ['--offline', '--use-prebuilt'])
        }
        if (!resumedPlatform()) await cli('start')
        const status = parse((await cli('status', ['--json'])).stdout)
        check(`${stage}失败后恢复原私有平台和扩展代次`, resumedPlatform() && status.database?.state === 'ready'
          && status.dataExtensionGeneration === before.dataExtensionGeneration)
      }
    }
    const applied = parse((await update(['--bundle', bundle])).stdout)
    if (resumed) check(`${stage}实际应用与预览代次一致`, applied.status === 'applied' && applied.component === component
      && applied.previous_commit === preview.previous_commit && applied.applied_commit === preview.applied_commit
      && applied.generation === preview.generation && await sha256(bundle, cancellation.signal) === bundleSha256)
    const after = await heads()
    check(`${stage}仅推进目标资产仓`, initial.every((commit, index) => index === componentIndex ? after[index] !== commit : after[index] === commit), { initial, after })
    const online = await loginAndInventory(stage + '在线')
    check(`${stage}保留原平台进程`, online.pid === before.pid && online.birth === before.birth)
    check(`${stage}保留原核心启动绑定`, await sha256(join(program, '.hep/state/applied-platform.json')) === boot)
    await verifyRetention(stage + '在线')
    await cli('stop')
    await cli('start')
    const cold = await loginAndInventory(stage + '冷启动')
    await verifyRetention(stage + '冷启动')
    if (component === 'harness-engineering-platform-data') {
      check(`${stage}冷启动沿用上次扩展`, cold.dataExtensionGeneration === before.dataExtensionGeneration)
      await observeComponentAsset?.('data-before-activation', cold)
      await cli('stop')
      activationMayHaveChanged = true
      await cli('prepare', ['--offline', '--use-prebuilt'])
      await cli('start')
      const activated = await loginAndInventory(stage + '扩展激活后')
      check(`${stage}新进程绑定已核验的数据扩展代次`, /^[a-f0-9]{64}$/.test(applied.generation)
        && activated.dataExtensionGeneration === applied.generation)
      await verifyRetention(stage + '扩展激活后')
      await observeComponentAsset?.('data-activated', activated)
    } else await observeComponentAsset?.('business-cold', cold)
    const rolledBack = parse((await update(['--rollback'])).stdout)
    assert.deepEqual(await heads(), initial, `${stage}回滚恢复原 Git 提交`)
    await cli('stop')
    if (component === 'harness-engineering-platform-data') await cli('prepare', ['--offline', '--use-prebuilt'])
    await cli('start')
    const recovered = await loginAndInventory(stage + '回滚冷启动')
    check(`${stage}回滚恢复原扩展代次`, recovered.dataExtensionGeneration === before.dataExtensionGeneration)
    await verifyRetention(stage + '回滚冷启动')
    resumeRecovery = undefined
    await observeComponentAsset?.(component === 'business-agents' ? 'business-rollback' : 'data-rollback', recovered)
    report.component_updates ??= {}
    report.component_updates[component] = { bundle_sha256: bundleSha256 ?? await sha256(bundle), before: initial[componentIndex], after: after[componentIndex], preview, applied, rolledBack }
    persist()
  }
  async function journeyRecoveryCheck(key: RecoveryCheck, test: () => Promise<object>) {
    console.error(`阶段：${key}`)
    try {
      const detail = await test()
      report.journey01Details ??= {}
      report.journey01Details[key] = detail
      journey01.push({ id: key, state: 'pass', evidence: ['result.json'] })
    } catch (error) {
      const failure = error as Error & { blocked?: boolean }
      journey01.push({ id: key, state: failure.blocked ? 'blocked' : 'fail', evidence: ['result.json'], reason: failure.message })
      throw error
    } finally { persist() }
  }

  async function findPrivatePostgres(): Promise<PrivatePostgres> {
    const database = report.install.database
    const workspaceId: string = read(join(data, 'workspace.json')).id
    const image: string = packageManifest.postgres?.id
    if (database?.location !== 'local' || database.workspace_id !== workspaceId
      || !/^workspace-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(workspaceId)
      || !/^sha256:[a-f0-9]{64}$/.test(image) || realpathSync(data) !== data) {
      throw blocked('阶段 01 需要由此安装创建的独立 PostgreSQL 和已校验的离线数据库镜像')
    }
    const { corePostgresPaths } = await import(pathToFileURL(postgresCoreEntry(program, packageManifest)).href) as typeof import('../harness-engineering-platform/packages/tooling/hep-deploy/postgres-core.mts')
    const { databaseUrlFile, readDatabaseUrl } = await import(pathToFileURL(postgresStoreEntry(program)).href) as typeof import('../harness-engineering-platform/packages/host/hep-persistence-postgres/contracts/postgres-store.ts')
    const local = corePostgresPaths(data, workspaceId)
    if (database.project !== local.project || databaseUrlFile(program) !== local.appUrlFile
      || realpathSync(local.appUrlFile) !== local.appUrlFile || realpathSync(local.adminSecret) !== local.adminSecret) {
      throw blocked('数据库连接配置或凭据路径与本次私有 PostgreSQL 不符')
    }
    let connection: URL
    try { connection = new URL(readDatabaseUrl(local.appUrlFile)) }
    catch { throw blocked('无法核对本次私有 PostgreSQL 的连接身份') }
    if (connection.hostname !== '127.0.0.1' || !connection.port || connection.pathname !== '/hep'
      || connection.username !== 'hep_runtime' || connection.search) throw blocked('数据库连接未指向本次私有环回 PostgreSQL')

    const filters = ['label=io.hep.workspace=' + workspaceId, 'label=io.hep.component=postgres', 'label=com.docker.compose.project=' + local.project]
    const found = await command('private-postgres-find', 'docker', ['ps', '--all', '--quiet', '--no-trunc', ...filters.flatMap(value => ['--filter', value])])
    const container = found.stdout.trim()
    if (!/^[a-f0-9]{64}$/.test(container)) throw blocked('未发现唯一属于本次安装的 PostgreSQL 容器')
    const inspected = await command('private-postgres-inspect', 'docker', ['container', 'inspect', '--format',
      '[{{json .Id}},{{json .Image}},{{json .Mounts}},{{json .NetworkSettings.Ports}}]', container])
    const [actual, actualImage, mounts, ports] = parse(inspected.stdout) as [
      string, string, { Type: string; Name?: string; Source: string; Destination: string }[],
      Record<string, { HostIp: string; HostPort: string }[] | null>,
    ]
    const volume = local.project + '_data'
    if (actual !== container || actualImage !== image || !mounts.some(mount => mount.Type === 'bind'
      && mount.Source === local.adminSecret && mount.Destination === '/run/secrets/hep_pg_admin_password')
      || !mounts.some(mount => mount.Type === 'volume' && mount.Name === volume && mount.Destination === '/var/lib/postgresql/data')
      || !ports['5432/tcp']?.some(binding => binding.HostIp === connection.hostname && binding.HostPort === connection.port)) {
      throw blocked('PostgreSQL 容器的凭据挂载、镜像、存储或环回连接不属于本次测试')
    }
    const volumeLabels = await command('private-postgres-volume', 'docker', ['volume', 'inspect', '--format',
      '[{{json (index .Labels "io.hep.workspace")}},{{json (index .Labels "io.hep.component")}},{{json (index .Labels "com.docker.compose.project")}}]', volume])
    if (JSON.stringify(parse(volumeLabels.stdout)) !== JSON.stringify([workspaceId, 'postgres', local.project])) {
      throw blocked('PostgreSQL 数据卷未标记为本次安装所有')
    }
    return { container, workspaceId, project: local.project, appUrlFile: local.appUrlFile, image, volume }
  }

  async function resumeComponents(target: NonNullable<typeof resumed>) {
    if (process.platform !== 'linux' || environment.DOCKER_HOST && !environment.DOCKER_HOST.startsWith('unix:///')) {
      throw blocked('复用组件更新仅支持原本机 Linux 私有进程和 Unix Docker 套接字')
    }
    if (values['match-environment'] && values['match-environment'] !== target.source.environment) throw blocked('组件验收环境与原 01 安装环境不符')
    assert.equal(dockerBridgeAddress(), target.original.ports.host, '原 01 私有地址不属于本机 Docker bridge')
    assert.ok(resumedPlatform(), '先核对原 01 私有平台仍在其原端口运行')
    checkpointEvidence(data, '.hep/state/credentials/admin.json')
    const { workspaceId } = target.source
    check('复用原 01 已安装的启动绑定', read(checkpointEvidence(data, 'workspace.json')).id === workspaceId
      && read(checkpointEvidence(program, '.hep/state/applied-platform.json')).dataRoot === data)
    report.release = target.original.release
    report.install = target.original.install
    report.ports = target.original.ports
    report.session_id = target.original.session_id
    report.session_title = target.original.session_title
    packageManifest = target.originalManifest
    businessOrigin = new URL(target.target.businessOrigin)
    resumedPostgres = await findPrivatePostgres()
    const { project, container, volume, image } = resumedPostgres
    const database = target.original.journey01Details['database-recovery']
    check('复用原 01 私有 PostgreSQL 容器及卷', resumedPostgres.workspaceId === workspaceId
      && project === database.project && container === database.container && volume === database.volume && image === database.image)
    report.resume_components.postgres = { project, container, volume, image }
    const status = await loginAndInventory('组件演练前')
    report.resume_components.platform.before = { pid: status.pid, birth: status.birth, base: base!.href }
    const oldEvents = read(checkpointEvidence(dirname(target.source.installationEvidence), 'session-events-before.json'))
    const recorded = await native('session/events', { address: { kind: 'session', sessionId: report.session_id }, maxMessages: 100 })
    assert.equal(recorded.hasMore, false, '复用的原生持久会话须完整读取')
    eventsBefore = recorded.records.map((item: any) => item.event)
    check('组件演练接续原 01 的原生会话事件', Array.isArray(oldEvents) && oldEvents.length > 0 && oldEvents.every(event =>
      eventsBefore.some(actual => actual.seq === event.seq && isDeepStrictEqual(actual, event))))
    save('session-events-before.json', eventsBefore)
    for (const path of ['config/sites.json', 'config/business-access.json', 'config/repositories.json', 'config/assistant-workspace.json']) {
      if (existsSync(join(data, path))) configurations[path] = await sha256(checkpointEvidence(data, path))
    }
    report.retained_configurations = configurations
    const workspaceHead = await command('component-control-baseline', 'git', ['-C', installation, 'rev-parse', 'HEAD'])
    check('原 01 控制仓提交一致', workspaceHead.stdout.trim() === target.release.manifest.repositories.workspace.commit)
    await verifyRetention('组件演练前')
    if (values['component-asset-plan']) {
      const { createComponentAssetObserver } = await import('./operations-journey-component-observer.mts')
      const planPath = resolve(values['component-asset-plan'])
      assert.equal(checkpointEvidence(dirname(planPath), basename(planPath)), planPath, '组件资产计划路径不能经由链接')
      const planSha256 = await sha256(planPath, cancellation.signal)
      observeComponentAsset = await createComponentAssetObserver({ root, handoff: target.source, planPath, output: evidence,
        archives: { business: values['business-component'], data: values['data-component'] } })
      report.component_asset_plan = { path: planPath, sha256: planSha256 }
      await observeComponentAsset('before', status)
    }
    await verifyComponent('business-agents', values['business-component']!)
    await verifyComponent('harness-engineering-platform-data', values['data-component']!)
  }

  async function verifyJourneyRecovery(ownedPostgres: PrivatePostgres, workspaceId: string) {
    await journeyRecoveryCheck('process-recovery', async () => {
      const { managedState, ownsPort, processBirth } = await import(pathToFileURL(platformLifecycleEntry(program)).href) as typeof import('../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts')
      const before = managedState(data, program)
      assert.ok(before && base && before.phase === 'running' && before.detached && before.pid === report.pids.at(-1)
        && ownsPort(before.pid, before.host, before.port), '仅可停止本次验收启动并监听私有端口的进程')
      const actual = processEnvironment(before.pid)
      const group = readFileSync(`/proc/${before.pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[2]
      assert.ok(actual.HOME === home && actual.DSH_HOME === manager && actual.HARNESS_PROGRAM_ROOT === program
        && actual.HARNESS_ASSET_ROOT === data && group === String(before.pid) && processBirth(before.pid) === before.birth,
      '故障注入前须核对私有 HOME、工作区根、进程组和进程出生标识')
      const endpoint = base.href, startedAt = performance.now()
      process.kill(-before.pid, 'SIGKILL')
      while (processBirth(before.pid) === before.birth && performance.now() - startedAt < 10_000) {
        await delay(100, undefined, { signal: cancellation.signal })
      }
      check('私有平台发生非正常进程退出', processBirth(before.pid) !== before.birth, { pid: before.pid })
      const unavailable = await fetch(new URL('healthz', endpoint), {
        signal: AbortSignal.any([AbortSignal.timeout(1500), cancellation.signal]),
      }).then(response => { void response.body?.cancel().catch(() => {}); return false }, () => true)
      cancellation.signal.throwIfAborted()
      check('确认私有入口发生中断', unavailable)
      await cli('start')
      const after = await loginAndInventory('进程故障恢复后')
      check('恢复后新进程接管原入口', (before.pid !== after.pid || before.birth !== after.birth) && base.href === endpoint,
        { before: before.pid, after: after.pid, url: endpoint })
      await verifyRetention('进程故障恢复后')
      return { workspaceId, beforePid: before.pid, afterPid: after.pid, recoveredMs: Math.round(performance.now() - startedAt),
        sessionId: report.session_id, recovery: 'manual-platform-start' }
    })
    await journeyRecoveryCheck('database-recovery', async () => {
      // 仅在前后实际运行配置仍指向同一个私有容器和数据卷时停止数据库。
      const before = await findPrivatePostgres()
      assert.deepEqual(before, ownedPostgres, '数据库故障注入前安装身份变化')
      const { recordWorkspaceAudit, listWorkspaceAudit } = await import(pathToFileURL(postgresAuditEntry(program)).href) as typeof import('../harness-engineering-platform/packages/host/hep-persistence-postgres/contracts/audit.ts')
      const marker = async () => {
        const requestId = randomUUID()
        await recordWorkspaceAudit(data, before.appUrlFile, { actor: 'isolated-acceptance', action: 'journey-db-probe',
          objectKind: 'acceptance-run', objectId: id, requestId, outcome: 'succeeded' })
        return requestId
      }
      const verifyMarkers = async (...requestIds: string[]) => {
        const events = await listWorkspaceAudit(data, before.appUrlFile)
        check('本次私有数据库审计回执可回读', requestIds.every(requestId => events.some(event =>
          event.actor === 'isolated-acceptance' && event.action === 'journey-db-probe' && event.object_id === id
          && event.request_id === requestId && event.outcome === 'succeeded')), { requestIds })
      }
      const beforeMarker = await marker()
      await verifyMarkers(beforeMarker)
      const endpoint = base!.href
      const initial = parse((await cli('status', ['--json'])).stdout)
      check('注入故障前平台确认本次数据库就绪', initial.status === 'running' && initial.database?.state === 'ready'
        && initial.programRoot === program && initial.dataRoot === data && initial.pid === report.pids.at(-1))
      await command('private-postgres-stop', 'docker', ['container', 'stop', before.container])
      const unavailable = parse((await cli('status', ['--json'])).stdout)
      check('停止私有数据库后，原平台进程报告数据库不可达', unavailable.database?.state === 'unreachable'
        && unavailable.status === 'running' && unavailable.pid === initial.pid && unavailable.birth === initial.birth)
      const recovered = parse((await command('private-postgres-recover', join(program, 'packages/tooling/hep-deploy/platform-support/hep'),
        ['db', 'init', '--root', program, '--data-root', data, '--postgres-image', before.image, '--json'])).stdout)
      check('正式数据库入口恢复本次私有项目', recovered.location === 'local' && recovered.workspace_id === workspaceId
        && recovered.project === before.project && recovered.status?.state === 'ready')
      const after = await findPrivatePostgres()
      assert.deepEqual(after, before, '恢复应复用本次安装的数据库容器和数据卷')
      const afterMarker = await marker()
      await verifyMarkers(beforeMarker, afterMarker)
      const current = await loginAndInventory('数据库故障恢复后')
      check('数据库恢复后原平台与监听入口保持', current.database?.state === 'ready' && current.pid === initial.pid
        && current.birth === initial.birth && base!.href === endpoint)
      await verifyRetention('数据库故障恢复后')
      return { workspaceId, project: before.project, container: before.container, volume: before.volume, image: before.image,
        beforeMarker, afterMarker, sessionId: report.session_id, platformPid: current.pid }
    })
    await verifyInstallation(ownedPostgres, workspaceId)
  }
  async function verifyInstallation(ownedPostgres: PrivatePostgres, workspaceId: string) {
    await journeyRecoveryCheck('installation-handoff', async () => {
      const result = await rpc('harness-platform', 'inventory', {})
      const active = parse((await cli('status', ['--json'])).stdout)
      check('交接核对安装身份与当前工作区', (basic || journey01.length === 2 && journey01.every(item => item.state === 'pass'))
        && result.root === data && result.workspace?.id === workspaceId && active.database?.state === 'ready'
        && active.programRoot === program && active.dataRoot === data && (active.publicUrl || active.url) === base!.href)
      const pluginRelease = readJourneyPluginRelease(program, data)
      verifyJourneyPluginRelease(pluginRelease, packageManifest.pluginMedia)
      return { workspaceId, program, data, base: base!.href, businessOrigin: businessOrigin?.origin, postgresProject: ownedPostgres.project, pid: active.pid,
        ...(pluginRelease && { pluginRelease }), sessionId: report.session_id, releaseId: report.release.id, archiveSha256: report.checks
          .find((check: {name: string}) => check.name === 'ZIP摘要同时匹配发布清单和随包sha256')?.detail?.sha256 }
    })
  }

  try {
    if (resumed) {
      prepareTemporary()
      await resumeComponents(resumed)
      report.state = 'pass'
      return
    }
    if (values['journey-install']) {
      if (!values.release || !values['match-environment']) throw blocked('阶段 01 故障恢复必须显式指定当批 --release 与 --match-environment')
      if (process.platform !== 'linux' || environment.DOCKER_HOST && !environment.DOCKER_HOST.startsWith('unix:///')) {
        throw blocked('阶段 01 故障恢复仅支持本地 Linux 进程和通过 Unix 套接字连接的 Docker')
      }
    }
    const release = selectRelease(root, values.release)
    data = join(installation, repositoryPathsForLayout(release.snapshot.directoryLayoutVersion).data)
    report.paths.data = data
    environment.HARNESS_ASSET_ROOT = data
    if (values['match-environment'] && (!values.release || release.snapshot.environment !== values['match-environment'])) {
      throw blocked('验收环境须与显式选择的发布批次一致')
    }
    report.release = { path: release.directory, archive: release.archive, id: release.manifest.id, finishedAt: release.manifest.finishedAt,
      repositories: release.manifest.repositories, snapshotSchemaVersion: release.snapshot.schemaVersion,
      directoryLayoutVersion: release.snapshot.directoryLayoutVersion, explicit: Boolean(values.release) }
    report.current_repositories = listRepositories(root).map(item => ({ key: item.key, path: item.path, commit: item.commit, dirty: item.dirty, error: item.error }))
    for (const current of report.current_repositories) {
      const bundled = release.manifest.repositories?.[current.key]
      if (current.dirty) warn(`${current.key} 当前工作树 dirty；本次仅验收所选冻结ZIP`)
      if (current.commit !== bundled?.commit) warn(`${current.key} 当前HEAD ${current.commit ?? '未知'} 与发布记录 ${bundled?.commit ?? '未知'} 不同`)
      if (values['match-environment'] && (!current.commit || current.error || current.commit !== bundled?.commit)) {
        throw blocked(`${current.key} 当前提交与选定发布记录不一致`)
      }
    }
    check('已完成发布与本机架构匹配', release.manifest.status === 'completed' && release.snapshot.arch === arch)
    check('平台ZIP及随包外部安装器存在', existsSync(release.archive) && existsSync(release.installer) && existsSync(release.archive + '.sha256'))
    console.error(`阶段：release-checksum；安装包 ${release.archive}`)
    const checksum = await sha256(release.archive, cancellation.signal), sidecar = readFileSync(release.archive + '.sha256', 'utf8').trim().split(/\s+/)[0]
    check('ZIP摘要同时匹配发布清单和随包sha256', /^[a-f0-9]{64}$/.test(checksum) && checksum === release.artifact.sha256 && checksum === sidecar, { sha256: checksum })
    const manifestPath = join(evidence, 'bundle.manifest.json')
    const { log, fd, started: inspectionStarted, entry } = beginCommand('zip-content', process.execPath, [release.archive, manifestPath], 'tests/deploy.mts#inspectZip')
    const zipTimeout = AbortSignal.timeout(timeoutMs)
    try {
      report.zip = await inspectZip(release.archive, manifestPath, AbortSignal.any([cancellation.signal, zipTimeout]))
      writeSync(fd, JSON.stringify(report.zip) + '\n')
      entry.code = 0
    } catch (error) {
      writeSync(fd, String(error) + '\n')
      entry.code = 1
      throw new Error(`zip-content${zipTimeout.aborted ? '超时' : '失败'}；详见 ${log}`, { cause: error })
    } finally {
      closeSync(fd)
      entry.elapsed_ms = Date.now() - inspectionStarted
      persist()
    }
    const { temporary, accountEnvironment: privateEnvironment } = prepareTemporary(release.archive, checksum)
    packageManifest = read(manifestPath)
    check('ZIP 内目录布局与候选配置快照一致', (packageManifest.workspace?.directoryLayoutVersion ?? 2) === (release.snapshot.directoryLayoutVersion ?? 2))
    if (values['journey-install'] && (report.zip.preconfigured_database !== false || !packageManifest.postgres?.id)) {
      throw blocked('阶段 01 需要随包 PostgreSQL 镜像和全新的私有数据库配置，安装包不得引用现有数据库')
    }
    const browserTools = packageManifest.browserTools
    if (values['journey-install'] && !basic && (!/^sha256:[a-f0-9]{64}$/.test(browserTools?.id) || browserTools.arch !== arch
      || !packageManifest.files.some((entry: { path: string }) => entry.path === browserTools.archive))) {
      throw blocked('阶段 01 的平台 ZIP 缺少本架构浏览器工具镜像，后续旅程无法离线验收，请重新打包')
    }
    if (values['match-environment']) {
      const included = (name: string) => packageManifest.workspace?.repositories?.find((item: any) => item.name === name)?.commit
      const frozen = { workspace: included('control'), platform: packageManifest.package?.actual_commit, data: packageManifest.data?.commit,
        platform_manager_dsh_home: included('manager-home'), business_agents: included('business') }
      for (const [name, actual] of Object.entries(frozen)) check(`ZIP内 ${name} 与选定发布批次匹配`, Boolean(actual && actual === release.manifest.repositories?.[name]?.commit))
    }
    check(platformArchiveCheck, packageManifest.schemaVersion === 1 && packageManifest.package.arch === arch && packageManifest.workspace && packageManifest.image?.id && packageManifest.image?.archive)
    report.package_source = { package: packageManifest.package, source: packageManifest.source, workspace: packageManifest.workspace, data: packageManifest.data }
    if (packageManifest.package.dirty) warn('包内程序快照记录dirty，保留其实际冻结来源；不将工作树差异变成安装拒绝')
    try {
      await command('docker-ready', 'docker', ['version', '--format', '{{.Server.Version}} {{.Server.Arch}}'])
      await command('compose-ready', 'docker', ['compose', 'version'])
      dockerReady = true
    } catch (error) { throw blocked(`私有安装验收需要既有 Docker 与 Compose；不改宿主环境。${(error as Error).message}`) }
    const images = [packageManifest.image, packageManifest.browserTools, packageManifest.postgres].filter(Boolean)
    const docker = await dockerInstallStorage(release.archive, images, command, values['docker-image-store'])
    report.dockerStorage = docker ?? null
    try {
      report.capacity = assertOfflineInstallCapacity(report.zip, { scratch: temporary, installation: home, docker })
    } catch (error) {
      if (!(error instanceof OfflineInstallCapacityError)) throw error
      report.capacity = { measurement: offlineInstallMeasurement, volumes: error.budgets }
      throw blocked(error.message)
    }
    const collector = await collectImageEvents()
    imageEvents = collector
    check('安装前已启动连续Docker镜像事件采集', collector.ready)
    let gatewayHost: string | undefined
    if (values['journey-install']) {
      try { gatewayHost = dockerBridgeAddress() }
      catch { throw blocked('本机 Docker bridge 缺少可绑定的 IPv4 网关，无法验证后续托管实例') }
    }
    const host = gatewayHost ?? (values.mcp ? dockerBridgeAddress() : '127.0.0.1')
    const port = await freePort(gatewayHost), gatewayPort = await freePort(gatewayHost)
    report.ports = { platform: port, gateway: gatewayPort, host }
    const sitesEntry = packageManifest.files.find((item: any) => item.path === `${bundlePaths.data}/config/sites.json`)
    check('包内包含实际平台站点配置', sitesEntry)
    const hostPython = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON
    const installEnvironment = hostPython && isAbsolute(hostPython) ? { ...privateEnvironment, HEP_PYTHON: hostPython } : privateEnvironment
    const installed = await command('offline-install', '/bin/bash', [release.installer, '--archive', release.archive,
      '--host', host, '--port', String(port), '--gateway-port', String(gatewayPort), '--start=false', '--json'],
    installEnvironment)
    report.install = parse(installed.stdout)
    check('正式外部安装器完整离线准备且未配置自启动', report.install.status === 'installed' && report.install.prefix === program && report.install.dataRoot === data
      && report.install.prepare === 'ok' && report.install.autostart === 'skipped' && report.install.image?.id === packageManifest.image.id, { status: report.install.status, prepare: report.install.prepare, autostart: report.install.autostart, image: report.install.image })
    if (values['journey-install'] || values['data-component'] || values['business-component']) {
      const boot = join(program, '.hep/state/applied-platform.json')
      check('规范安装目录包含已准备的核心启动绑定', report.install.installationRoot === installation
        && existsSync(boot) && read(boot).dataRoot === data && read(boot).managerWorkspaceRoot === managerWorkspace)
    }
    check('安装器路径迁移无旧引用', report.install.oldReferences?.length === 0, report.install.oldReferences)
    if (gatewayHost) {
      businessOrigin = new URL(`http://${gatewayHost}:${gatewayPort}`)
      const file = join(data, 'config/business-access.json'), configuration = read(file)
      Object.assign(configuration.gateway, { host: gatewayHost, publicOrigin: businessOrigin.origin, publicOriginMode: 'explicit' })
      writeWorkspaceFile(data, file, JSON.stringify(configuration, null, 2) + '\n', 0o600)
    }
    if (values['journey-install']) preparePrivateJourneyProfile(program, manager)
    if (values['journey-install'] || report.install.database?.location === 'local' && packageManifest.postgres?.id) {
      privatePostgres = await findPrivatePostgres()
      if (!basic) check('随包浏览器工具镜像安装后身份一致', report.install.browserTools?.id === browserTools.id
        && report.install.browserTools?.tag === browserTools.tag, report.install.browserTools)
    }
    const units = join(home, '.config/systemd/user')
    check('私有HOME未产生自启动单元', !existsSync(units) || !readdirSync(units).some(unit =>
      unit === 'harness-engineering-platform.service' || /^hep-platform-.*\.service$/.test(unit)))
    if (values['journey-install']) {
      const credential = join(data, '.hep/state/credentials/journey-qwen.llm-api-key')
      writeFileSync(credential, journeyModelEnvironment.LOCAL_LLM_API_KEY + '\n', { mode: 0o600, flag: 'wx' })
      await command('configure-isolated-model-credential', join(program, 'packages/tooling/hep-deploy/platform-support/hep'),
        ['config', 'set', 'HEP_LLM_API_KEY_PROVIDER=' + journeyModel.provider, 'HEP_LLM_API_KEY_FILE=' + credential, '--json'])
    }
    const initializesAccounts = existsSync(join(program, deployToolDirectory, 'account-recovery.mts'))
    if (basic && !initializesAccounts) throw blocked('阶段 01 需要含独立管理员初始化入口的平台 ZIP')
    const initialSuperadmin = initializesAccounts ? await initializeJourneyAccounts(program, data, privateEnvironment, cancellation.signal) : undefined
    await releasePorts()
    const startArguments = ['--host', host, '--port', String(port)]
    started = true
    await cli('start', startArguments)
    await loginAndInventory('首次启动')
    if (initialSuperadmin) await verifyInitialAccounts(initialSuperadmin)
    if (basic) {
      assert.ok(privatePostgres)
      const { project, volume, image, workspaceId } = privatePostgres
      report.journey01Details = { database: { project, volume, image, workspaceId } }
      await verifyInstallation(privatePostgres, workspaceId)
    } else {
      const session = await native('session/create')
      report.session_id = session.sessionId
      report.session_title = `${id} 离线安装持久验收`
      await native('session/rename', { sessionId: report.session_id, title: report.session_title })
      const recorded = await native('session/events', { address: { kind: 'session', sessionId: report.session_id }, maxMessages: 100 })
      eventsBefore = recorded.records.map((item: any) => item.event)
      save('session-events-before.json', eventsBefore)
      for (const path of ['config/sites.json', 'config/business-access.json', 'config/repositories.json', 'config/assistant-workspace.json']) if (existsSync(join(data, path))) configurations[path] = await sha256(join(data, path))
      report.retained_configurations = configurations
      await verifyRetention('首次启动')
      await cli('stop')
      check('产品stop停止自己的服务', parse((await cli('status', ['--json'])).stdout).status === 'stopped')
      await cli('start')
      await loginAndInventory('停止后再次启动')
      await verifyRetention('停止后再次启动')
      await cli('restart')
      await loginAndInventory('原生restart后')
      await verifyRetention('原生restart后')
      if (values['business-component']) await verifyComponent('business-agents', values['business-component'])
      if (values['data-component']) await verifyComponent('harness-engineering-platform-data', values['data-component'])
      if (privatePostgres) await verifyJourneyRecovery(privatePostgres, privatePostgres.workspaceId)
    }
    if (values.mcp) {
      assert.ok(base)
      report.mcp = await runMcpAcceptance({ evidence, installation, program, data, manager, base, cookie,
        imageId: report.install.image?.id || packageManifest.image.id, environment, signal: cancellation.signal, release, command,
        cleanupCommand: async (...args) => { const before = cleaning; cleaning = true; try { return await command(...args) } finally { cleaning = before } } })
      check('同发布私有托管/独立 MCP 验收完成', report.mcp.state === 'pass')
    }
    report.state = 'pass'
  } catch (error) {
    report.state = (error as any).blocked ? 'blocked' : 'fail'
    report.failure = { message: (error as Error).message }
  } finally {
    cleaning = true
    try {
      await releasePorts()
      if (started) {
        await cli('stop')
        check('结束只停止本次私有安装', parse((await cli('status', ['--json'])).stdout).status === 'stopped')
      }
    } catch (error) {
      report.state = 'fail'; report.cleanup_failure = (error as Error).message
    }
    try {
      if (privatePostgres) await command('stop-private-postgres', 'docker', ['container', 'stop', privatePostgres.container])
    } catch (error) {
      report.state = 'fail'; report.cleanup_failure = [report.cleanup_failure, (error as Error).message].filter(Boolean).join('；')
    }
    if (resumedPostgres && report.resume_components.platform.before) {
      try {
        await resumeRecovery?.()
        assert.deepEqual(await findPrivatePostgres(), resumedPostgres, '组件演练后 PostgreSQL 保持原容器、卷与连接')
        const final = resumedPlatform()
        assert.ok(final, '组件演练后原私有平台正在运行')
        report.resume_components.platform.after = { pid: final.pid, birth: final.birth, base: final.publicUrl ?? final.url }
      } catch (error) {
        report.state = 'fail'; report.cleanup_failure = [report.cleanup_failure, (error as Error).message].filter(Boolean).join('；')
      }
    }
    try {
      if (packageManifest?.image && dockerReady && imageEvents) {
        report.image_event_collection = await imageEvents.stop()
        check('Docker镜像事件连续采集完整结束', report.image_event_collection.complete, report.image_event_collection)
        const bundledImages = [packageManifest.image, packageManifest.postgres, packageManifest.browserTools].filter(Boolean)
          .flatMap(entry => [entry.id, entry.tag]).filter(Boolean)
        report.image_pull_events = report.image_event_collection.pulls.filter((item: any) =>
          [item.Actor?.ID, item.id, item.Actor?.Attributes?.name].some(value => bundledImages.includes(value)))
        check('完整连续采集期间未观察到包内镜像pull', report.image_pull_events.length === 0, report.image_pull_events)
      }
    } catch (error) {
      report.state = 'fail'; report.cleanup_failure = [report.cleanup_failure, (error as Error).message].filter(Boolean).join('；')
    }
    if (operation) {
      try {
        const disposition = report.interrupted ? 'cancelled' : report.state === 'pass' ? 'succeeded' : 'failed'
        const cleanup = operation.close(disposition)
        report.scratchCleanup = cleanup
        if (cleanup.failed.length) throw new Error('本批解包暂存清理失败，详见运行报告和批次清单')
        if (existsSync(report.paths.temporary ?? '')) warn('本批解包暂存仍有引用，已登记待回收')
      } catch (error) {
        report.state = 'fail'
        report.cleanup_failure = [report.cleanup_failure, (error as Error).message].filter(Boolean).join('；')
      }
    }
    report.finishedAt = new Date().toISOString(); persist()
    process.off('SIGINT', onInterrupt); process.off('SIGTERM', onTerminate)
    console.log(JSON.stringify({ state: report.state, evidence, release: report.release?.path, checks: report.checks.length, session_id: report.session_id, failure: report.failure, cleanup_failure: report.cleanup_failure }))
    process.exitCode = report.state === 'pass' ? 0 : report.state === 'blocked' ? 2 : 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
