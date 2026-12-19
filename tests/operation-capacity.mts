import assert from 'node:assert/strict'
import { statfsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

type ZipSize = {
  uncompressed_bytes: number
  zip_entries: number
  installed_bytes?: number
  installed_entries?: number
}
type DockerStorage = { path: string; bytes: number; archives: string[] }
type Paths = { scratch: string; installation: string; docker?: DockerStorage }
type Filesystem = { device: number; availableBytes: number; freeInodes: number | null }
type Budget = Filesystem & { paths: string[]; requiredBytes: number; requiredEntries: number }
type ImageArchive = { id: string; archive: string }
type Command = (label: string, executable: string, args: string[]) => Promise<{ stdout: string }>

export const offlineInstallMeasurement = 'zip-and-docker-estimate'

function filesystem(path: string): Filesystem {
  const { bsize, bavail, files, ffree } = statfsSync(path)
  return { device: statSync(path).dev, availableBytes: bsize * bavail, freeInodes: files > 0 ? ffree : null }
}

export class OfflineInstallCapacityError extends Error {
  readonly budgets: Budget[]

  constructor(message: string, budgets: Budget[]) {
    super(message)
    this.name = 'OfflineInstallCapacityError'
    this.budgets = budgets
  }
}

export async function dockerInstallStorage(zip: string, images: ImageArchive[], command: Command, storageRoot?: string): Promise<DockerStorage | undefined> {
  const { stdout } = await command('docker-image-inventory', 'docker', ['image', 'ls', '--all', '--quiet', '--no-trunc'])
  const existing = new Set(stdout.trim().split(/\s+/))
  const archives = [...new Set(images.filter(image => !existing.has(image.id)).map(image => image.archive))]
  if (!archives.length) return undefined

  const reported = storageRoot ?? (await command('docker-storage-root', 'docker', ['info', '--format', '{{.DockerRootDir}}'])).stdout.trim()
  assert.ok(isAbsolute(reported), 'Docker 镜像存储须是本机绝对路径')
  const script = fileURLToPath(new URL('./docker-archive-capacity.py', import.meta.url))
  const python = process.env.HEP_PYTHON || 'python3'
  const estimate = await command('docker-archive-capacity', python, [script, process.execPath, zip, ...archives])
  const { bytes } = JSON.parse(estimate.stdout)
  assert.ok(Number.isSafeInteger(bytes) && bytes > 0, 'Docker 冷镜像容量记录无效')
  return { path: reported, bytes, archives }
}

/** 解包、安装副本和冷镜像导入按各自所在文件系统累计。 */
export function assertOfflineInstallCapacity(zip: ZipSize, paths: Paths, inspect = filesystem) {
  const demands = [
    { path: paths.scratch, bytes: zip.uncompressed_bytes, entries: zip.zip_entries },
    { path: paths.installation, bytes: zip.installed_bytes ?? zip.uncompressed_bytes, entries: zip.installed_entries ?? zip.zip_entries },
  ]
  if (!demands.every(({ bytes, entries }) => Number.isSafeInteger(bytes) && bytes > 0 && Number.isSafeInteger(entries) && entries > 0)) {
    throw Error('ZIP 容量记录缺失或无效')
  }
  if (paths.docker) {
    const { path, bytes } = paths.docker
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw Error('Docker 冷镜像容量记录无效')
    demands.push({ path, bytes, entries: 0 })
  }
  const byDevice = new Map<number, Budget>()
  for (const { path, bytes, entries } of demands) {
    const measured = inspect(path)
    const budget = byDevice.get(measured.device) ?? { ...measured, paths: [], requiredBytes: 0, requiredEntries: 0 }
    if (!budget.paths.includes(path)) budget.paths.push(path)
    budget.requiredBytes += bytes
    budget.requiredEntries += entries
    budget.availableBytes = Math.min(budget.availableBytes, measured.availableBytes)
    if (measured.freeInodes !== null) budget.freeInodes = Math.min(budget.freeInodes ?? measured.freeInodes, measured.freeInodes)
    byDevice.set(measured.device, budget)
  }
  const volumes = [...byDevice.values()]
  for (const budget of volumes) {
    const target = budget.paths.join('、')
    if (budget.requiredBytes > budget.availableBytes) {
      throw new OfflineInstallCapacityError(`离线安装空间不足：${target} 至少需要 ${budget.requiredBytes} 字节，当前可用 ${budget.availableBytes} 字节`, volumes)
    }
    if (budget.freeInodes !== null && budget.requiredEntries > budget.freeInodes) {
      throw new OfflineInstallCapacityError(`离线安装文件节点不足：${target} 至少需要 ${budget.requiredEntries} 个文件节点，当前可用 ${budget.freeInodes} 个`, volumes)
    }
  }
  // 按归档和展开内容估算，未抵扣镜像共享层或估算 Docker 元数据的 inode。
  return { measurement: offlineInstallMeasurement, volumes }
}
