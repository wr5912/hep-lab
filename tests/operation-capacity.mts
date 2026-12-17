import { statfsSync, statSync } from 'node:fs'

type ZipSize = {
  uncompressed_bytes: number
  zip_entries: number
  installed_bytes?: number
  installed_entries?: number
}
type Paths = { scratch: string; installation: string }
type Filesystem = { device: number; availableBytes: number; freeInodes: number | null }
type Budget = Filesystem & { paths: string[]; requiredBytes: number; requiredEntries: number }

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

/** 安装器先在 TMPDIR 解包，再复制工作区和运行时，两份材料在安装时同时占用。 */
export function assertOfflineInstallCapacity(zip: ZipSize, paths: Paths, inspect = filesystem) {
  const demands = [
    { path: paths.scratch, bytes: zip.uncompressed_bytes, entries: zip.zip_entries },
    { path: paths.installation, bytes: zip.installed_bytes ?? zip.uncompressed_bytes, entries: zip.installed_entries ?? zip.zip_entries },
  ]
  if (!demands.every(({ bytes, entries }) => Number.isSafeInteger(bytes) && bytes > 0 && Number.isSafeInteger(entries) && entries > 0)) {
    throw Error('ZIP 容量记录缺失或无效')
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
  // 按介质和已知复制内容估算；共享块、Docker 存储及介质内二次解包不在此统计口径。
  return { measurement: 'zip-payload-estimate' as const, volumes }
}
