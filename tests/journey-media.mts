import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { journeyAgentId } from './journey-contract.mts'
import { sha256, type selectRelease } from './deploy.mts'
import { offlineManifestByteLimit } from '../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'

type Release = ReturnType<typeof selectRelease>
const require = createRequire(new URL('../harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const digest = /^[a-f0-9]{64}$/

function archiveFiles(path: string) {
  for (const file of [path, path + '.sha256', join(dirname(path), 'install.sh')]) {
    assert.ok(lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === file, `缺少普通文件 ${file}`)
  }
  const match = /^([a-f0-9]{64}) [ *](.+)$/.exec(readFileSync(path + '.sha256', 'utf8').trimEnd())
  assert.ok(match && match[2] === basename(path), '离线 ZIP 随包摘要或文件名无效')
  return match[1]
}

async function metadata(path: string, name: string) {
  const zip = await require('yauzl').openPromise(path, { strictFileNames: true })
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName !== name) continue
      assert.ok(entry.uncompressedSize < offlineManifestByteLimit, '离线包清单过大')
      const blocks: Buffer[] = []
      for await (const block of await zip.openReadStreamPromise(entry)) blocks.push(block)
      return JSON.parse(Buffer.concat(blocks).toString('utf8'))
    }
    throw Error(`离线包缺少 ${name}`)
  } finally { zip.close() }
}

export async function journeyMedia(root: string, release: Release, explicit?: string) {
  const { manifest, snapshot, directory } = release
  const agents = manifest.artifacts.filter((item: any) => /^agent-bundles\/[^/]+\.zip$/.test(item.path))
  if (!explicit && agents.length !== 1) throw Error('候选须备好唯一的独立离线包，或用 --standalone-archive 指定同版 ZIP')
  const archive = explicit ? resolve(root, explicit) : join(directory, agents[0].path)
  const agentSha256 = archiveFiles(archive)
  const listed = agents.find((item: any) => join(directory, item.path) === archive)
  if (listed) assert.equal(agentSha256, listed.sha256, '独立包与候选清单不符')
  assert.equal(archiveFiles(release.archive), release.artifact.sha256, '平台 ZIP 随包摘要与候选不符')
  const agent = await metadata(archive, 'manifest.json')
  const commit = manifest.repositories.business_agents.commit
  const sourceId = `business:${journeyAgentId}@${commit}`
  assert.ok(agent.kind === 'standalone-agent' && agent.package?.mode === 'offline' && agent.package.arch === snapshot.arch
    && agent.source.agentId === journeyAgentId && agent.source.commit === commit && agent.source.experimentId === sourceId,
  '独立包必须来自同一业务提交、智能体和架构，且为离线模式')
  const seed = await metadata(archive, 'config/seed/standalone.json')
  const keySeeds = await metadata(archive, 'config/seed/environment.llm-api-key')
  const { deepSeekFlash1017 } = await import('./configuration-settings.mts')
  const { dockerBridgeAddress } = await import('./local-docker-bridge.mts')
  const enabled = seed.mcp?.servers?.filter((item: any) => item.enabled !== false)
  const mock = enabled?.[0]
  assert.ok(seed.agentId === journeyAgentId && seed.experimentId === sourceId && seed.environmentKeys?.length === 0
    && Object.keys(keySeeds).length === 0 && seed.defaultModel?.provider === deepSeekFlash1017.provider
    && seed.defaultModel.model === deepSeekFlash1017.model && seed.defaultModel.reasoningEffort === deepSeekFlash1017.reasoningEffort
    && enabled?.length === 1 && mock.id === 'ai-soc-master' && mock.url === `http://${dockerBridgeAddress()}:18087/mcp/`,
    '独立包缺少当前本机旅程配置，请使用 package --journey-standalone 准备介质')
  const bundle = await metadata(release.archive, 'install/manifest.json')
  const runtime = bundle.files.find((file: any) => file.path === bundle.image.archive)
  assert.ok(runtime && digest.test(runtime.sha256) && runtime.sha256 === agent.image.archiveSha256
    && [agent.image, bundle.image].every(image => image.id === manifest.image.id && image.arch === snapshot.arch
      && image.fingerprint === manifest.image.fingerprint), '独立包须复用平台标准镜像 ID、架构、指纹及原始归档')
  assert.equal(await sha256(archive), agentSha256, '独立包 ZIP 实际摘要不符')
  assert.equal(await sha256(release.archive), release.artifact.sha256, '候选平台 ZIP 的实际摘要与发布清单不符')
  return { archive, sha256: agentSha256, installerSha256: await sha256(join(dirname(archive), 'install.sh')),
    sourceId, runtimeSha256: runtime.sha256 }
}

export async function journeyPreflight(root: string) {
  for (const args of [['version', '--format', '{{.Server.Version}}'], ['compose', 'version']]) {
    execFileSync('docker', args, { stdio: 'ignore', timeout: 12_000 })
  }
  const { verifyBaselineMockService } = await import('./baseline-journey-mock.mts')
  try {
    const health = await fetch('http://127.0.0.1:18087/health', { signal: AbortSignal.timeout(5000), redirect: 'error' })
    const body = await health.json()
    assert.ok(health.ok && body.service === 'ai-soc-master' && body.simulated === true && body.status === 'ok')
    await verifyBaselineMockService()
  } catch { throw Error('本机 mock_service 未就绪，请核对 127.0.0.1 和 Docker 网桥的 18087/health') }
  const { resolveRegressionCredential } = await import('./regression-private-workspace.mts')
  try {
    const credentials = await resolveRegressionCredential(join(root, 'harness-engineering-platform'),
      join(root, 'platform-manager-dsh-home'), join(root, repositoryPathsFor(root).data))
    assert.ok(credentials.DEEPSEEK_API_KEY)
  } catch { throw Error('同批 DeepSeek 模型凭据不可用，尚未启动隔离安装') }
}
