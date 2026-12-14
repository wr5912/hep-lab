import assert from 'node:assert/strict'
import test from 'node:test'
import { assertOfflineInstallCapacity, OfflineInstallCapacityError } from './operation-capacity.mts'

const zip = { zip_entries: 10, uncompressed_bytes: 400, installed_entries: 6, installed_bytes: 300 }
const paths = { scratch: '/scratch', installation: '/home' }
const filesystem = (device, availableBytes, freeInodes = 50) => ({ device, availableBytes, freeInodes })

test('离线安装在同盘时需要容纳解包和安装两份材料', () => {
  assert.throws(() => assertOfflineInstallCapacity(zip, paths, () => filesystem(1, 699)), error => {
    assert.ok(error instanceof OfflineInstallCapacityError)
    assert.match(error.message, /需要 700 字节.*可用 699 字节/)
    return true
  })
  const capacity = assertOfflineInstallCapacity(zip, paths, () => filesystem(1, 700))
  assert.deepEqual(capacity.volumes[0].paths, ['/scratch', '/home'])
  assert.equal(capacity.volumes[0].requiredBytes, 700)
  assert.equal(capacity.volumes[0].requiredEntries, 16)
})

test('离线安装分盘分别核对空间和 inode，支持不报告 inode 的文件系统', () => {
  const capacity = assertOfflineInstallCapacity(zip, paths, path =>
    path === '/scratch' ? filesystem(4, 400, null) : filesystem(5, 300, 6))
  assert.equal(capacity.volumes.length, 2)
  assert.throws(() => assertOfflineInstallCapacity(zip, paths, path =>
    path === '/scratch' ? filesystem(4, 400, null) : filesystem(5, 300, 5)), /需要 6 个文件节点.*可用 5 个/)
  assert.throws(() => assertOfflineInstallCapacity({ ...zip, uncompressed_bytes: Number.NaN }, paths, () => filesystem(1, 1000)),
    /ZIP 容量记录/)
})
