import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, join, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { repositoryPaths } from '../tools/hep-lab-space.mts'
import { contract, workspaceDirectoryLayout } from '../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts'
import { pluginArchiveName, verifyPluginObject, type PluginReleaseMedia } from '../harness-engineering-platform/packages/host/hep-context/contracts/plugin-release-media.ts'
import { readRetainedPluginRelease, selectPluginReleaseMedia } from '../harness-engineering-platform/packages/tooling/hep-deploy/plugin-release-media.mts'

const contractPath = 'packages/host/hep-context/resources/directory-layout.json'
const sourceProgram = fileURLToPath(new URL('../harness-engineering-platform/', import.meta.url))
const taskIdPattern = new RegExp(`^${contract.segments.UUID}$`, 'u')
type Layout = 'workspace' | 'standalone'
type Inspection = ReturnType<typeof import('../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts').inspectLayout>
type Mount = { Type: string; Source: string; Destination: string; RW: boolean }

export function installedRepositoryLayout(root: string) {
  const { repositories } = workspaceDirectoryLayout(root)
  return { data: join(root, repositories.data), business: join(root, repositories.business) }
}

export function readJourneyPluginRelease(program: string, data: string) {
  const installed = readRetainedPluginRelease(program, data)
  if (!installed) return undefined
  for (const item of installed.media.packages) {
    verifyPluginObject(join(installed.archives, pluginArchiveName(item.sha256)), item)
  }
  return installed.media
}

export function verifyJourneyPluginRelease(actual: unknown, binding?: PluginReleaseMedia, location = '实际安装') {
  assert.deepEqual(actual, binding && selectPluginReleaseMedia(binding), `${location}的插件发布制品与候选不符`)
}

export function verifyJourneyInstallationSources(actual: { revisions: unknown; pluginRelease?: unknown },
  commits: Readonly<Record<string, string>>, binding?: PluginReleaseMedia) {
  const installed = ['workspace', ...Object.keys(repositoryPaths)].map(key => [key, commits[key]])
  assert.deepEqual(actual.revisions, Object.fromEntries(installed), '实际验收环境仓库提交与候选不符')
  verifyJourneyPluginRelease(actual.pluginRelease, binding)
}

export function directoryContractSha256(program = sourceProgram) {
  const path = resolve(program, contractPath)
  assert.equal(realpathSync(path), path, '目录合同必须位于安装的实体文件路径')
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export async function inspectJourneyLayout(program: string, root: string, layout: Layout) {
  const contractSha256 = directoryContractSha256(program)
  assert.equal(contractSha256, directoryContractSha256(), '实际安装的目录合同与验收版本不一致')
  const { inspectLayout } = await import(pathToFileURL(join(program, 'packages/host/hep-context/contracts/directory-layout.ts')).href)
  const result: Inspection = inspectLayout(root, layout)
  assert.equal(directoryContractSha256(program), contractSha256, '目录检查期间安装合同发生变化')
  return { ...result, contractSha256 }
}

export function assertJourneyLayout(result: unknown, root: string, layout: Layout, expectedSha256 = directoryContractSha256()) {
  const report = result as (Inspection & { contractSha256: string }) | undefined
  assert.ok(report?.ok === true && report.layout === layout && report.root === resolve(root)
    && report.contractSha256 === expectedSha256 && Array.isArray(report.issues) && report.issues.length === 0
    && Array.isArray(report.delegated),
  `${layout} 目录校验缺失、安装根或合同摘要不符，或存在违规路径`)
}

export function verifyJourneyMounts(mounts: Mount[], home: string, projectWorkspace: string,
  { workspaceWritable = true }: { workspaceWritable?: boolean } = {}) {
  assert.ok(Array.isArray(mounts) && mounts.every(item => typeof item?.Destination === 'string'), '缺少实际运行容器的目录挂载清单')
  const temporary = mounts.find(mount => mount.Destination === '/tmp')
  assert.ok(typeof temporary?.Source === 'string', '缺少实际运行暂存挂载 /tmp')
  const taskId = basename(temporary.Source)
  assert.equal(taskIdPattern.exec(taskId)?.[0], taskId, '实际运行暂存路径缺少合法任务标识')
  const taskTemporary = join(projectWorkspace, '.tmp', taskId)
  const required = [
    ['/var/lib/dsh', home, true],
    ['/work/project', projectWorkspace, workspaceWritable],
    ['/tmp', taskTemporary, true],
    ['/work/project/.tmp/' + taskId, taskTemporary, true],
  ] as const
  const verified = required.map(([destination, source, writable]) => {
    const matches = mounts.filter(mount => mount.Destination === destination)
    assert.ok(matches.length === 1 && matches[0].Type === 'bind' && matches[0].Source === source && matches[0].RW === writable,
      `实际运行目录挂载不符 ${destination}`)
    const { Type, Source, Destination, RW } = matches[0]
    return { Type, Source, Destination, RW }
  })
  for (const item of mounts) {
    const destination = posix.normalize(item.Destination).replace(/\/$/, '')
    const belowTask = destination === '/tmp' || destination.startsWith('/tmp/')
      || destination === '/work/project' || destination.startsWith('/work/project/')
    if (belowTask) assert.ok(required.some(([wanted]) => wanted === item.Destination), `任务工作区或暂存下有未登记挂载 ${item.Destination}`)
  }
  return verified
}
