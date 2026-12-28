import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { assertOfflineInstallCapacity, dockerInstallStorage, OfflineInstallCapacityError } from './operation-capacity.mts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { zipCommand } from '../harness-engineering-platform/packages/tooling/hep-deploy/zip.mts'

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

test('冷镜像导入计入同盘竞争，并检查独立镜像盘容量', () => {
  const docker = { path: '/docker', bytes: 200, archives: ['runtime.tar'] }
  assert.throws(() => assertOfflineInstallCapacity(zip, { ...paths, docker }, () => filesystem(1, 899)), /需要 900 字节/)
  const separate = (path, available) => path === docker.path ? filesystem(2, available) : filesystem(1, 700)
  assert.throws(() => assertOfflineInstallCapacity(zip, { ...paths, docker }, path => separate(path, 199)), /\/docker 至少需要 200 字节/)
  const result = assertOfflineInstallCapacity(zip, { ...paths, docker }, path => separate(path, 200))
  assert.deepEqual(result.volumes.map(volume => volume.requiredBytes), [700, 200])
})

test('镜像容量按实际 Image ID 跳过热缓存，并流式计算冷镜像归档及展开大小', async t => {
  const root = temporaryDirectory(t, 'hep-docker-capacity-')
  const source = join(root, 'source'), image = join(root, 'image'), zip = join(root, 'bundle.zip')
  mkdirSync(join(image, 'blobs/sha256'), { recursive: true })
  mkdirSync(source)
  const gzip = Buffer.alloc(1024 * 1024, 1), zstd = Buffer.alloc(600 * 1024, 2), raw = Buffer.alloc(100 * 1024, 3)
  writeFileSync(join(image, 'blobs/sha256/gzip'), gzipSync(gzip))
  writeFileSync(join(image, 'blobs/sha256/zstd'), zstdCompressSync(zstd))
  writeFileSync(join(image, 'blobs/sha256/raw'), raw)
  writeFileSync(join(image, 'manifest.json'), '[]')
  const cold = 'runtime.tar', tar = join(source, cold)
  execFileSync('tar', ['-cf', tar, '-C', image, '.'])
  await zipCommand(['create', source, zip])
  const warmId = 'sha256:' + 'a'.repeat(64), coldId = 'sha256:' + 'b'.repeat(64)
  const commands = []
  const command = async (label, executable, args) => {
    commands.push(label)
    if (label === 'docker-image-inventory') return { stdout: warmId + '\n' }
    return { stdout: execFileSync(executable, args, { encoding: 'utf8' }) }
  }
  const warm = { id: warmId, archive: 'cached.tar' }
  assert.equal(await dockerInstallStorage(zip, [warm], command, '/docker'), undefined)
  assert.deepEqual(commands.splice(0), ['docker-image-inventory'])
  const storage = await dockerInstallStorage(zip, [warm, { id: coldId, archive: cold }], command, '/docker')
  assert.deepEqual(storage, {
    path: '/docker', archives: [cold], bytes: statSync(tar).size + gzip.length + zstd.length + raw.length,
  })
  assert.deepEqual(commands, ['docker-image-inventory', 'docker-archive-capacity'])
})
