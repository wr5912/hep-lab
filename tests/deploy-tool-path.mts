import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { deployToolDirectory, deployToolDirectoryForManifest } from '../harness-engineering-platform/packages/tooling/hep-deploy/bundle-layout.mts'

const isProgramFile = (file: string) => lstatSync(file, { throwIfNoEntry: false })?.isFile() === true && realpathSync(file) === file

export function deployToolRoot(program: string) {
  const receipt = join(program, '.hep/state/installation.json')
  const entry = lstatSync(receipt, { throwIfNoEntry: false })
  if (!entry) return join(program, deployToolDirectory)
  if (!entry.isFile()) throw new Error('已安装程序的介质清单须为普通文件')
  const layout = deployToolDirectoryForManifest(JSON.parse(readFileSync(receipt, 'utf8')))
  return join(program, layout)
}

export function postgresCoreEntry(program: string, manifest: Parameters<typeof deployToolDirectoryForManifest>[0]) {
  const layout = deployToolDirectoryForManifest(manifest)
  if (layout === deployToolDirectory) {
    const tool = join(program, layout)
    const descriptor = join(tool, 'package.json')
    if (!isProgramFile(descriptor)) throw new Error('所选程序缺少独立部署工具声明')
    const declared = JSON.parse(readFileSync(descriptor, 'utf8')).exports?.['./postgres-core']
    const entry = join(tool, 'postgres-core.mts')
    if (declared !== undefined || lstatSync(entry, { throwIfNoEntry: false })) {
      if (declared !== './postgres-core.mts' || !isProgramFile(entry)) throw new Error('所选程序的 PostgreSQL 核心公开入口无效')
      return entry
    }
  }
  const historical = join(program, 'packages/tooling/hep-deploy/platform-support/store/core.mts')
  if (!isProgramFile(historical)) throw new Error('所选程序缺少历史 PostgreSQL 核心入口')
  return historical
}

function postgresContractEntry(program: string, contract: 'audit' | 'postgres-store', legacyFile: string, label: string) {
  const owner = join(program, 'packages/host/hep-persistence-postgres')
  const descriptor = join(owner, 'package.json')
  const info = lstatSync(descriptor, { throwIfNoEntry: false })
  if (info && !isProgramFile(descriptor)) throw new Error('所选程序的 PostgreSQL 包清单须为实体文件')
  const manifest = info ? JSON.parse(readFileSync(descriptor, 'utf8')) : {}
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
    || (manifest.exports !== undefined && (!manifest.exports || typeof manifest.exports !== 'object' || Array.isArray(manifest.exports)))) {
    throw new Error('所选程序的 PostgreSQL 包清单无效')
  }
  const declared = manifest.exports?.['./' + contract]
  const target = `./contracts/${contract}.ts`
  const entry = join(owner, target)
  if (declared !== undefined || lstatSync(entry, { throwIfNoEntry: false })) {
    if (declared !== target || !isProgramFile(entry)) throw new Error(`所选程序的 PostgreSQL ${label}公开入口无效`)
    return entry
  }
  const historical = join(program, 'packages/tooling/hep-deploy/platform-support/store', legacyFile)
  if (!isProgramFile(historical)) throw new Error(`所选程序缺少历史 PostgreSQL ${label}入口`)
  return historical
}

export function postgresAuditEntry(program: string) {
  return postgresContractEntry(program, 'audit', 'audit.mts', '审计')
}

export function postgresStoreEntry(program: string) {
  return postgresContractEntry(program, 'postgres-store', 'store.mts', '存储')
}
