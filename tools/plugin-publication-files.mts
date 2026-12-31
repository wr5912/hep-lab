import assert from 'node:assert/strict'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from 'node:fs'

export type Identities = Array<[string, number[]]>
export const fileIdentity = (stat: Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]

export function physicalFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  assert.ok(stat?.isFile() && realpathSync(path) === path, `插件发布材料须为现有实体文件：${path}`)
  return stat
}

export function readFixedFile(path: string, identities?: Identities) {
  const stat = physicalFile(path), identity = fileIdentity(stat)
  assert.equal(stat.mode & 0o022, 0, `插件发布材料不得由其他用户写入：${path}`)
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    assert.deepEqual(fileIdentity(fstatSync(descriptor)), identity, `插件发布材料打开期间发生变化：${path}`)
    const data = readFileSync(descriptor)
    assert.deepEqual(fileIdentity(physicalFile(path)), identity, `插件发布材料核验期间发生变化：${path}`)
    identities?.push([path, identity])
    return data
  } finally { closeSync(descriptor) }
}
