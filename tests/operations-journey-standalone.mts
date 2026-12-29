import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { harnessDigest } from '../harness-engineering-platform/packages/tooling/hep-deploy/agent/layout.mts'
import { publicOutput } from '../tools/package.mts'
import { beginOperation, requireOperationScratch } from '../tools/operation-registry.mts'
import { standaloneJourneyOperation } from './delivery-journey-standalone.mts'
import { privateAccountEnvironment } from './account-home.mts'
import { checkpointEvidence } from './journey-checks.mts'
import { readNativeEvents } from './operations-journey-native.mts'
import { observeOperationsTrace, readOperationsHandoff } from './operations-journey-handoff.mts'

const exec = promisify(execFile)
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
type Handoff = ReturnType<typeof readOperationsHandoff>

export function readStandaloneLifecycleSource(file: string, handoff: Handoff) {
  assert.equal(checkpointEvidence(dirname(file), basename(file)), file)
  const bytes = readFileSync(file)
  const { standalone: finalized } = handoff.delivery
  const { standaloneRecoverySha256: expectedSha, standaloneBusiness } = handoff
  const codeOnly = handoff.selection.computeRoute === 'code-only'
  const sameReceipt = /^[a-f0-9]{64}$/.test(expectedSha ?? '') && sha256(bytes) === expectedSha
  if (codeOnly || expectedSha !== undefined) assert.ok(sameReceipt, '独立回退原件与正式 10 的摘要不同')
  const observation = JSON.parse(bytes.toString('utf8'))
  const { installation, runtime, business } = observation.redeployed ?? {}
  const completed = observation.state === 'pass'
    || (observation.state === undefined && codeOnly && sameReceipt && observation.deployment === 'same-address-reinstall')
  assert.ok(completed && runtime?.id === finalized.runtimeId && runtime.image === finalized.image
    && runtime.sourceId === handoff.selection.version.sourceId && runtime.harnessSha256 === finalized.harnessSha256
    && installation?.archiveSha256 === finalized.archiveSha256 && business?.replyVerified === true
    && business.sessionId === standaloneBusiness.sessionId && business.requestId === standaloneBusiness.requestId,
  '独立运维只允许 10 交接的私有安装、运行代次及原始业务轮次')
  return { installation, runtime }
}

export function readStandaloneLifecycleEvidence(file: string, handoff: Handoff) {
  const directory = dirname(file)
  assert.equal(checkpointEvidence(directory, 'result.json'), file)
  const bytes = readFileSync(file)
  const result = JSON.parse(bytes.toString('utf8'))
  const { standalone } = handoff.delivery
  const business = handoff.standaloneBusiness
  assert.ok(result.state === 'pass' && result.sourceReportSha256 === handoff.sha256 && result.releaseId === handoff.releaseId
    && result.workspaceId === handoff.workspaceId && result.containers?.initial === standalone.runtimeId
    && result.sessionId === business.sessionId && result.requestId === business.requestId,
  '独立运维回执不能接续本次交付')
  const read = (name: string) => {
    const raw = readFileSync(checkpointEvidence(directory, name))
    assert.equal(sha256(raw), result.evidenceSha256?.[name], '独立运维原始回执摘要改变')
    return JSON.parse(raw.toString('utf8'))
  }
  const trace = observeOperationsTrace(read('native-trace.json'), business)
  assert.ok(trace.delivered.requestId === result.requestId && sha256(JSON.stringify(trace.events)) === result.traceSha256)
  for (const [stage, runtime] of [['initial', 'initial'], ['start', 'started'], ['restart', 'restarted'], ['recreate', 'recreated']]) {
    const value = read(`${stage}.json`)
    assert.ok(value.stage === stage && value.containerId === result.containers[runtime] && value.image === standalone.image
      && value.traceSha256 === result.traceSha256 && value.homeIdentity === result.homeIdentity,
    '独立生命周期回执丢失实际版本、HOME 或原会话')
  }
  const stopped = read('stop.json'), removed = read('cleanup.json')
  assert.ok(stopped.running === false && stopped.homeIdentity === result.homeIdentity && removed.containerRemoved === true
    && removed.networkRemoved === true && removed.homeIdentity === result.homeIdentity
    && /^[a-f0-9]{64}$/.test(result.containers.recreated) && result.containers.recreated !== standalone.runtimeId
    && result.containers.recreated !== result.containers.restarted && result.containers.restarted !== result.containers.started)
  return { path: file, sha256: sha256(bytes), runtimeId: result.containers.recreated, image: standalone.image,
    target: result.target, entry: result.entry, traceSha256: result.traceSha256, evidenceSha256: result.evidenceSha256 }
}

/** 只操作 10 留下的独立验收安装，验证停止、再启动、重启和清理后的会话保持。 */
async function main() {
  const { values } = parseArgs({ options: { handoff: { type: 'string' }, observation: { type: 'string' }, output: { type: 'string' } } })
  assert.ok(values.handoff && values.observation && values.output, '需要 --handoff <10> --observation <独立回退原件> --output')
  const handoff = readOperationsHandoff(process.cwd(), values.handoff)
  const { installation, runtime } = readStandaloneLifecycleSource(resolve(values.observation), handoff)
  const business = handoff.standaloneBusiness
  const target = installation.target
  const recorded = standaloneJourneyOperation(target)
  const finalized = handoff.delivery.standalone
  assert.ok(recorded && requireOperationScratch(process.cwd(), recorded.operationId, 'installation') === recorded.scratch
    && realpathSync(target) === target, '独立运维只允许 10 交接的私有安装与运行代次')
  const entry = new URL(runtime.entry)
  assert.ok(entry.protocol === 'http:' && entry.hostname === '127.0.0.1' && Number(entry.port) >= 1024 && entry.port !== '18120'
    && entry.pathname === '/assistant/' && !entry.search && !entry.hash && !entry.username && !entry.password)
  const owner = sha256(target)
  const project = `hep-agent-security-operations-expert-${owner.slice(0, 12)}`
  assert.equal(installation.project, project)
  const home = dirname(dirname(target)), { scratch } = recorded
  const installed = JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8'))
  const nativeHome = join(target, installed.source?.paths?.home === 'harness/dsh-home' ? 'harness/dsh-home' : 'state/home')
  assert.equal(realpathSync(nativeHome), nativeHome)
  const identity = () => { const { dev, ino } = statSync(nativeHome, { bigint: true }); return `${dev}:${ino}` }
  const homeIdentity = identity()
  const account = userInfo()
  const output = resolve(values.output)
  mkdirSync(output, { mode: 0o700 })
  const evidenceSha256: Record<string, string> = {}
  const save = (name: string, value: unknown) => {
    const bytes = JSON.stringify(value, null, 2) + '\n'
    writeFileSync(join(output, name), bytes, { mode: 0o600, flag: 'wx' })
    evidenceSha256[name] = sha256(bytes)
  }
  const operation = beginOperation(process.cwd(), { kind: 'standalone-lifecycle', archiveSha256: finalized.archiveSha256 })
  let completed = false
  try {
    const temp = operation.createScratch('cli')
    const env = privateAccountEnvironment(temp, home, { HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp, USER: account.username, LOGNAME: account.username,
      LANG: 'C.UTF-8', PATH: '/usr/local/bin:/usr/bin:/bin' })
    const docker = async (...args: string[]) => (await exec('/usr/bin/docker', args, { timeout: 15_000, env })).stdout.trim()
    const cli = async (...args: string[]) => {
      console.error(`阶段：独立实例 ${args.join(' ')}`)
      try { await exec(join(target, 'dsh-dev'), args, { env, cwd: scratch, timeout: 240_000 }) }
      catch (error) { throw new Error(`独立实例 ${args[0]} 执行失败。${publicOutput(String((error as {stderr?: string}).stderr ?? '')).slice(-500)}`) }
    }
    async function instances() {
      const ids = (await docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`)).split('\n').filter(Boolean)
      if (!ids.length) return []
      const rows = (await docker('inspect', '--format', '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},' +
        '"owner":{{json (index .Config.Labels "io.hep.standalone")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"mounts":{{json .Mounts}}}', ...ids))
        .split('\n').map(line => JSON.parse(line))
      assert.ok(rows.every(row => row.owner === owner && row.image === finalized.image))
      return rows
    }
    async function observe(stage: string, original?: ReturnType<typeof observeOperationsTrace>) {
      const [container] = (await instances()).filter(row => row.service === 'dsh')
      assert.ok(container?.running && identity() === homeIdentity, '独立容器或原生 HOME 丢失')
      const harness = container.mounts.find((mount: any) => mount.Destination === '/opt/standalone/harness')
      assert.ok(harness?.Type === 'bind' && harness.RW === false && harness.Source === join(target, 'harness')
        && harnessDigest(harness.Source) === finalized.harnessSha256, '实际独立 Harness 与交付摘要不同')
      const events = await readNativeEvents(entry, business.sessionId)
      assert.ok(events, '独立实例原会话无法回读')
      const trace = observeOperationsTrace(events, business)
      if (original) assert.deepEqual(trace.events, original.events, '独立运行生命周期改变了已交付的原生会话')
      const result = { stage, containerId: container.id, image: container.image, traceSha256: sha256(JSON.stringify(trace.events)), homeIdentity }
      save(`${stage}.json`, result)
      return { trace, ...result }
    }
    const initial = await observe('initial')
    assert.equal(initial.containerId, finalized.runtimeId)
    save('native-trace.json', initial.trace.events)
    await cli('stop')
    const stopped = await instances()
    assert.ok(stopped.some(row => row.id === initial.containerId) && stopped.every(row => row.running === false) && identity() === homeIdentity)
    save('stop.json', { running: false, homeIdentity })
    await cli('up')
    const started = await observe('start', initial.trace)
    await cli('up', '--replace')
    const restarted = await observe('restart', initial.trace)
    assert.notEqual(restarted.containerId, started.containerId, '独立重启缺少新运行代次')
    await cli('cleanup')
    assert.deepEqual(await instances(), [])
    assert.equal(await docker('network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`), '')
    assert.equal(identity(), homeIdentity)
    save('cleanup.json', { project, containerRemoved: true, networkRemoved: true, homeIdentity })
    await cli('up')
    const recreated = await observe('recreate', initial.trace)
    assert.notEqual(recreated.containerId, restarted.containerId)
    save('result.json', { state: 'pass', sourceReportSha256: handoff.sha256, releaseId: handoff.releaseId, workspaceId: handoff.workspaceId,
      target, entry: entry.href, homeIdentity, sessionId: business.sessionId, requestId: business.requestId, traceSha256: initial.traceSha256, evidenceSha256,
      containers: { initial: initial.containerId, started: started.containerId, restarted: restarted.containerId, recreated: recreated.containerId } })
    completed = true
  } finally {
    const cleanup = operation.close(completed ? 'succeeded' : 'failed')
    if (completed && cleanup.failed.length) throw Error('独立运维暂存回收失败')
  }
}

if (import.meta.main) main().catch(error => {
  console.error(publicOutput((error as Error).message))
  process.exitCode = 1
})
