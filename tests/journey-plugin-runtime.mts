import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { assertCandidatePath } from '../harness-engineering-platform/packages/host/hep-assets/contracts/candidate-path.ts'
import { verifyPluginReleaseMedia, type PluginReleaseMedia } from '../harness-engineering-platform/packages/host/hep-context/contracts/plugin-release-media.ts'
import { managedPublishedProfileRoot } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/profile-bundles.mts'
import { publishedPackageSnapshot, verifyPublishedProfileModules } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/published-profile-packages.mts'
import { installedPluginProfilePath } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/standalone/plugin-profile.mts'
import { standaloneRuntime } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/standalone-compose.mts'
import { sha256Text } from '../harness-engineering-platform/packages/tooling/hep-deploy/manifest.mts'
import { selectPluginReleaseMedia } from '../harness-engineering-platform/packages/tooling/hep-deploy/plugin-release-media.mts'
import { journeyAgentId } from './journey-contract.mts'

const generationPattern = /^[0-9a-f]{64}$/u
const treePattern = /^sha256:[0-9a-f]{64}$/u
const guestProfile = '/var/lib/dsh/profiles/web'
const sortedPackages = <T extends { name: string }>(packages: readonly T[]) => [...packages].sort((a, b) => a.name.localeCompare(b.name, 'en'))

type Runtime = { containerId: string; imageId: string }
type Mount = { Type: string; Source: string; Destination: string; RW: boolean }
type MountedRuntime = Runtime & { agentId: string; mounts: Mount[] }
type PackageSnapshot = ReturnType<typeof publishedPackageSnapshot>
type PluginRuntime = Runtime & { generation: string | null; packages: PackageSnapshot }
type ManagedAssets = { plugin_profile?: { status: string; generation: string; release: string };
  loaded?: { verification: string; container_id: string; plugin_generation?: string } }

export function journeyBusinessPluginMedia(binding?: PluginReleaseMedia, agentId = journeyAgentId) {
  return binding && selectPluginReleaseMedia(binding, agentId)
}

function profileRecord(directory: string, runtime: MountedRuntime, expected: PluginReleaseMedia) {
  assert.equal(realpathSync(directory), directory, '插件代次须使用实体目录')
  const receipt = JSON.parse(readFileSync(assertCandidatePath(directory, 'release.json'), 'utf8'))
  for (const name of ['package.json', 'node_modules']) {
    const expectedPath = assertCandidatePath(directory, name, name === 'node_modules')
    const destination = `${guestProfile}/${name}`
    const matches = runtime.mounts.filter(mount => mount.Destination === destination || mount.Destination.startsWith(destination + '/'))
    assert.ok(matches.length === 1 && matches[0].Destination === destination && matches[0].Type === 'bind'
      && matches[0].Source === expectedPath && matches[0].RW === false,
      `运行容器的插件 Profile 挂载与已装载代次不符：${name}`)
  }
  assert.equal(receipt.identity.imageId, runtime.imageId, '插件 Profile 绑定了不同的 Runtime 镜像')
  assert.equal(readFileSync(join(directory, 'package.json'), 'utf8'), JSON.stringify(receipt.identity.manifest) + '\n', '实际插件 Profile 清单与装载登记不同')
  verifyPluginReleaseMedia(assertCandidatePath(directory, 'archives', true), expected, runtime.agentId)
  const modules = join(directory, 'node_modules')
  verifyPublishedProfileModules(modules, expected.packages, receipt.identity.links)
  const packages = sortedPackages(publishedPackageSnapshot(modules, {
    packages: expected.packages, roots: expected.consumers[`business:${runtime.agentId}`].roots,
  }))
  assert.deepEqual(packages, sortedPackages(receipt.installed), '运行容器挂载的插件文件与装载登记不同')
  return { identity: receipt.identity, packages }
}

export function observeHostedJourneyPlugins(data: string, runtime: MountedRuntime, assets: ManagedAssets, media?: PluginReleaseMedia): PluginRuntime | undefined {
  if (!media) return undefined
  const { containerId, imageId } = runtime
  const { plugin_profile: active, loaded } = assets
  assert.ok(loaded?.verification === 'runtime-observer' && loaded.container_id === containerId, '托管运行插件缺少本容器原生装载回执')
  if (!media.packages.length) {
    assert.ok(!active && !loaded.plugin_generation, '托管实例装载了当前候选未选装的发布插件')
    return { containerId, imageId, generation: null, packages: [] }
  }
  assert.ok(active?.status === 'active' && generationPattern.test(active.generation)
    && loaded.plugin_generation === active.generation, '托管运行插件缺少本容器活动代次')
  const { generation } = active
  const { identity, packages } = profileRecord(join(data, managedPublishedProfileRoot, generation), runtime, media)
  assert.equal(sha256Text(JSON.stringify(identity)), generation, '托管插件登记与活动代次不同')
  assert.equal(identity.release, active.release, '托管插件登记与活动发布回执不同')
  assert.deepEqual(identity.media, media, '托管插件的消费范围或发布制品与候选不同')
  return { containerId, imageId, generation, packages }
}

export async function observeStandaloneJourneyPlugins(target: string, runtime: MountedRuntime, generation: string | undefined,
  manifest: { pluginMedia?: PluginReleaseMedia; source: { harnessSha256: string } }, media: PluginReleaseMedia | undefined,
  docker: (args: string[], timeout?: number) => Promise<string>): Promise<PluginRuntime | undefined> {
  if (!media) return undefined
  const { agentId, containerId, imageId } = runtime
  const consumer = `business:${agentId}`
  assert.deepEqual(manifest.pluginMedia, media, '已安装独立包的插件制品与候选不同')
  verifyPluginReleaseMedia(join(target, 'runtime'), media, agentId)
  if (!media.packages.length) {
    assert.equal(generation, undefined, '独立实例装载了当前候选未选装的发布插件')
    return { containerId, imageId, generation: null, packages: [] }
  }
  assert.ok(generation && generationPattern.test(generation), '独立运行插件缺少本容器装载代次')
  const { identity, packages } = profileRecord(installedPluginProfilePath(target, generation), runtime, media)
  assert.equal(sha256Text(JSON.stringify(identity) + '\n'), generation, '独立插件登记与活动代次不同')
  assert.ok(identity.consumer === consumer && identity.profile === 'web' && identity.harnessSha256 === manifest.source.harnessSha256
    && identity.indexSha256 === media.indexSha256, '独立插件代次与已安装 Harness 或发布批次不同')
  assert.deepEqual(identity.selection, media.consumers[consumer], '独立插件消费范围与候选不同')
  assert.deepEqual(identity.publicPlatformPackages, media.publicPlatformPackages, '独立插件代次使用了不同的平台包公开范围')
  assert.deepEqual(sortedPackages(identity.pins), sortedPackages(media.packages), '独立插件代次的发布制品与候选不同')
  const script = `const runtime = process.env.STANDALONE_RUNTIME;
    if (![${JSON.stringify(standaloneRuntime)}, ${JSON.stringify(standaloneRuntime + '/adapter')}].includes(runtime)) throw Error('运行适配器路径无效');
    await (await import(runtime + '/standalone-plugin.js')).waitForStandalonePluginRelease(process.argv[1]);`
  await docker(['exec', containerId, 'node', '--input-type=module', '-e', script, generation], 40_000)
  return { containerId, imageId, generation, packages }
}

export function verifyJourneyPluginRuntime(record: PluginRuntime | undefined, media: PluginReleaseMedia, runtime: Runtime, label: string) {
  assert.ok(record && record.containerId === runtime.containerId && record.imageId === runtime.imageId,
    `${label}缺少当前容器和镜像的装载证据`)
  assert.ok(media.packages.length ? typeof record.generation === 'string' && generationPattern.test(record.generation) : record.generation === null,
    `${label}装载代次与候选选装范围不符`)
  assert.ok(Array.isArray(record.packages) && record.packages.every(item => item && treePattern.test(item.tree)), `${label}缺少实际安装文件摘要`)
  const pin = ({ name, version, sha256 }: { name: string; version: string; sha256: string }) => ({ name, version, sha256 })
  assert.deepEqual(record.packages.map(pin), sortedPackages(media.packages).map(pin), `${label}实际装载的发布制品与候选不同`)
  return record
}
