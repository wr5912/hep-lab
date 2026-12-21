import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { sha256File } from '../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'
import { platformRuntimeArchive } from '../harness-engineering-platform/packages/tooling/hep-deploy/runtime-image-archive.mts'
import { managedState, ownsPort } from '../harness-engineering-platform/packages/tooling/hep-deploy/platform-lifecycle.mts'
import { standaloneInstallRoot } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/install-location.mts'
import { businessIdentityPath } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-identity.ts'
import { publicOutput } from '../tools/package.mts'
import { openPrivatePlatform } from './configuration.mts'
import { buildStandaloneMedia, inspectStandaloneMedia, verifyStandaloneExportSource, verifyStandaloneProgram } from './delivery-journey-artifact.mts'
import { readDeliveryHandoff } from './delivery-journey-handoff.mts'
import { fixedDeliverySource } from './delivery-journey-hosted.mts'
import { resumeDelivery, runParentDeliveryRecovery } from './delivery-journey-recovery.mts'
import { runStandaloneDelivery, writeStandaloneAcceptanceSeed } from './delivery-journey-standalone.mts'
import { testScratch } from '../tools/storage.mts'
import { dockerBridgeAddress } from './local-docker-bridge.mts'
import { observeArchivedVariantParent, observeVariantParent } from './variant-journey.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function main() {
  const { values } = parseArgs({ options: {
    handoff: { type: 'string' }, output: { type: 'string' }, 'standalone-archive': { type: 'string' }, 'delivery-recovery-evidence': { type: 'string' },
    'rollback-archive': { type: 'string' },
  } })
  assert.ok(values.handoff && values.output, '10 需要 --handoff 与 --output')
  assert.ok(!values['delivery-recovery-evidence'] || values['standalone-archive'], '回退证据需要同时核对交付版本的原始 --standalone-archive')
  const handoff = readDeliveryHandoff(root, values.handoff)
  const { runId, releaseId, archiveSha256, workspaceId, sha256, journey, selection } = handoff
  const source = fixedDeliverySource(selection.version.sourceId)
  if (values['rollback-archive'] !== undefined) {
    assert.ok(values['rollback-archive'] && selection.computeRoute === 'code-only' && !values['delivery-recovery-evidence'],
      '--rollback-archive 须用于执行低算力变体的父版回退')
  }
  assert.equal(selection.version.sourceRef, `git:${source.tag}`, '交付来源不是同次评测固定的 Git 提交')
  const regression = handoff.source.source
  const harness = regression.source.source.source
  const { data, program } = harness.source.instance
  const base = new URL(harness.development.environment.base)
  const output = resolve(root, values.output)
  mkdirSync(output, { mode: 0o700 })
  const save = (file: string, payload: unknown) => writeFileSync(join(output, file),
    JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  const observed: Array<{ id: string; state: 'pass'; evidence: string[] }> = []
  const stop = (reason: string, evidence?: string[], id = 'release-identity', state: 'blocked' | 'fail' = 'blocked') => {
    save('result.json', { mode: 'journey', journey: '10', state, handoff: { runId, releaseId, archiveSha256, workspaceId },
      checkpoints: [...observed, { id, state, reason, ...(evidence ? { evidence } : {}) }], failure: { message: reason } })
    process.exitCode = state === 'fail' ? 1 : 2
  }
  console.error('阶段：release-identity')
  const live = managedState(data, program)
  if (base.protocol !== 'http:' || base.hostname !== dockerBridgeAddress() || Number(base.port) < 1024 || base.port === '18120'
    || base.pathname !== '/hep/' || base.username || base.password || base.search || base.hash
    || live?.phase !== 'running' || live.host !== base.hostname || live.port !== Number(base.port)
    || new URL(live.publicUrl ?? live.url).href !== base.href || !ownsPort(live.pid, live.host, live.port)) {
    stop('须在同批本地隔离平台核对拟交付的固定来源')
    return
  }
  const { platform } = await openPrivatePlatform(base, data, workspaceId)
  const [detail, evaluated] = await Promise.all([
    platform('agents/business/detail', { source: selection.version.sourceId }),
    journey === '08' && selection.privateExecution
      ? observeArchivedVariantParent(handoff.source.parentArchive, selection)
      : observeVariantParent(platform, selection),
  ])
  assert.equal(detail.source_id, selection.version.sourceId, '平台读取了不同的交付来源')
  assert.equal(detail.commit, source.tag, '平台读取的实际提交与评测不同')
  if (source.variantId) {
    assert.equal(detail.variant_id, source.variantId, '平台读取了不同的变体')
    assert.equal(detail.source_path, businessIdentityPath(source), '交付变体来源未绑定独立目录')
  }
  assert.equal(detail.digest, `sha256:${selection.version.candidateSha256}`, '交付来源与评测 Harness 摘要不同')
  const installedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: program, encoding: 'utf8', timeout: 8_000 }).trim()
  const implementation = selection.version.executionProgram?.implementation ?? {}
  const observedProgram = Object.fromEntries(Object.keys(implementation).map(path => {
    assert.ok(path.split('/').every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..'), '冻结程序路径不安全')
    return [path, sha256File(join(program, path.includes('/') ? path : join('packages/runtime/hep-business-runtime/adapter', path)))]
  }))
  save('release-preflight.json', { sourceJourney: journey, sourceReportSha256: sha256, workspaceId, selection,
    installedCommit, observedProgram, evaluation: evaluated, sealed: true })
  if (installedCommit !== selection.version.programCommit || Object.entries(implementation).some(([path, sha]) => observedProgram[path] !== sha)) {
    stop('隔离安装程序的提交或运行文件与已评测版本不同，需要交付对应的冻结程序', ['release-preflight.json'])
    return
  }
  console.error('阶段：standalone-offline')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const preview = JSON.parse(execFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), [
    'agent-preview', '--program-root', program, '--data-root', data, '--agent-id', detail.id,
    '--source', selection.version.sourceId, '--arch', arch, '--mode', 'offline',
  ], { cwd: program, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(preview.experimentId, selection.version.sourceId, '导出预览读取了不同的固定来源')
  const sourceCommit = source.tag
  const exportSource = await verifyStandaloneExportSource({ programRoot: program, assetRoot: data, agentId: detail.id,
    experimentId: selection.version.sourceId, arch, mode: 'offline' }, { sourceCommit, candidateSha256: selection.version.candidateSha256 }, preview)
  const issues = preview.issues.map(({ code, message }: { code: string; message: string }) =>
    ({ code, message: publicOutput(message).slice(0, 1000) }))
  const ready = preview.resourceReady === true && issues.length === 0
  save('standalone-preflight.json', { arch, ready, issues, exportSource, image: preview.image })
  const evidence = ['release-preflight.json', 'standalone-preflight.json']
  const standaloneTarget = '~' + standaloneInstallRoot(detail.id, '/')
  const next = ['核对托管实际装载及业务', `离线安装到 ${standaloneTarget}，核对独立实际装载及业务`,
    source.variantId ? '两种方式核对零模型用量和只读 MCP' : '两种方式执行模型和只读 MCP',
    source.variantId ? '回退到 08 的固定父版，再次部署已验收的低算力变体' : '以已核对的历史版本回退、重复部署并交接运维']
  const binding = { state: 'candidate', sourceJourney: journey, sourceReportSha256: sha256, releaseId, archiveSha256, workspaceId,
    selection, installedProgramCommit: installedCommit, hosted: { image: selection.image, imageFingerprint: selection.imageFingerprint },
    evaluationRun: { id: selection.runId, sealed: true, traceSha256: selection.trace.sourceSha256 }, pending: next }
  let archive = values['standalone-archive']
  if (!archive && !ready) {
    save('delivery-candidate.json', { ...binding, standalone: { state: 'media-missing', destination: standaloneTarget, arch, previewImage: preview.image,
      ready, issues, acceptOption: '--standalone-archive' } })
    evidence.push('delivery-candidate.json')
    stop(`独立离线导出缺少同版本资源 · ${issues.map(({ message }) => message).join('；')}`, evidence, 'standalone-offline')
    return
  }
  let generated
  if (!archive) {
    const scratch = testScratch(root)
    try {
      console.error('阶段：生成同一候选的独立离线介质')
      const out = join(output, 'standalone-media')
      mkdirSync(out, { mode: 0o700 })
      const seed = await writeStandaloneAcceptanceSeed({ program, data, arch,
        sourceId: selection.version.sourceId, computeRoute: selection.computeRoute }, join(scratch, 'seed.json'))
      generated = await buildStandaloneMedia({ programRoot: program, assetRoot: data, agentId: detail.id, arch, mode: 'offline', out,
        experimentId: selection.version.sourceId, expectedCandidateSha256: exportSource.exportSha256, image: preview.image, seedFile: seed.path })
      archive = generated.archive
      save('standalone-export.json', { ...generated, seedSha256: seed.sha256 })
      evidence.push('standalone-export.json')
    } catch (error) {
      const reason = publicOutput((error as Error).message).replace(/\s*\r?\n\s*/g, ' ').slice(0, 1600)
      stop(`独立离线介质未能生成 · ${reason}`, evidence, 'standalone-offline', /空间不足/.test(reason) ? 'blocked' : 'fail')
      return
    } finally { rmSync(scratch, { recursive: true, force: true }) }
  }
  let medium, programMatch
  try {
    console.error('阶段：核对现有独立 ZIP 与正式来源')
    const sharedImage = platformRuntimeArchive(data, { id: selection.image, fingerprint: selection.imageFingerprint, arch })
    medium = await inspectStandaloneMedia(resolve(root, archive), { agentId: detail.id, sourceId: selection.version.sourceId,
      sourceCommit, candidateSha256: exportSource.exportSha256, arch,
      image: { id: sharedImage.id, fingerprint: sharedImage.fingerprint, archiveSha256: sharedImage.sha256 } }, preview)
    if (generated) assert.equal(medium.archiveSha256, generated.sha256, '独立离线介质与打包回执的 ZIP 摘要不同')
    console.error('阶段：复核同批独立运行入口与安装器')
    programMatch = await verifyStandaloneProgram(program, medium)
  } catch (error) {
    const reason = publicOutput((error as Error).message).replace(/\s*\r?\n\s*/g, ' ').slice(0, 1600)
    save('delivery-candidate.json', { ...binding, standalone: { state: 'media-rejected', reason } })
    evidence.push('delivery-candidate.json')
    stop(`独立离线介质校验失败 · ${reason}`, evidence, 'standalone-offline', 'fail')
    return
  }
  save('delivery-candidate.json', { ...binding, standalone: { state: 'media-verified', destination: standaloneTarget, ...medium, programMatch } })
  evidence.push('delivery-candidate.json')
  observed.push({ id: 'release-identity', state: 'pass', evidence: [...evidence] })
  const delivery = { handoff, medium, program, data, exportSha256: exportSource.exportSha256, platform, save }
  if (values['delivery-recovery-evidence']) {
    console.error('阶段：rollback-and-handoff')
    try {
      await resumeDelivery({ ...delivery, evidence: resolve(root, values['delivery-recovery-evidence']) })
    } catch (error) {
      stop(publicOutput((error as Error).message).split('\n', 1)[0], evidence, 'rollback-and-handoff', 'fail')
    }
    return
  }
  if (source.variantId) {
    try {
      await runParentDeliveryRecovery(delivery, output, message => console.error(message),
        values['rollback-archive'] && resolve(root, values['rollback-archive']))
    } catch (error) {
      const message = publicOutput((error as Error).message).split('\n', 1)[0]
      stop(message, evidence, 'rollback-and-handoff', /空间不足/.test(message) ? 'blocked' : 'fail')
    }
    return
  }
  try {
    const local = await runStandaloneDelivery({ program, data, sourceId: selection.version.sourceId, arch, computeRoute: selection.computeRoute },
      medium, exportSource.exportSha256, save, message => console.error(message))
    save('standalone-observed.json', local)
    observed.push({ id: 'standalone-offline', state: 'pass', evidence: [...evidence, 'standalone-observed.json'] })
  } catch (error) {
    stop(publicOutput((error as Error).message).split('\n', 1)[0], evidence, 'standalone-offline', 'fail')
    return
  }
  stop('独立离线安装与业务会话已核对，待关联同版本托管回执并完成两种部署的回退和再次交付。', undefined, 'rollback-and-handoff')
}

main().catch(error => {
  console.error(publicOutput(String(error.message).split('\n', 1)[0]))
  process.exitCode = 1
})
