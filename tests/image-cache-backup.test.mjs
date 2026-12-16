import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { temporaryDirectory } from '../harness-engineering-platform/platform/testkit/index.mts'
import { readAptBackup } from '../tools/image-cache-backup.mts'

function backupFixture(t, name = 'chromium_1.0_amd64.deb') {
  const directory = temporaryDirectory(t, 'hep-image-cache-')
  const packages = join(directory, 'packages')
  const payload = Buffer.from('APT 缓存测试样本')
  const archive = join(packages, name)
  const manifest = {
    schemaVersion: 1,
    distribution: 'bookworm',
    arch: 'amd64',
    createdAt: new Date().toISOString(),
    packages: [{ name, size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') }],
  }
  const writeManifest = () => writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  mkdirSync(packages)
  writeFileSync(archive, payload)
  writeManifest()
  return { directory, packages, archive, payload, manifest, writeManifest }
}

test('校验当前架构与 Debian 通用包，接受 APT 转义后的版本名', async t => {
  const backup = backupFixture(t, 'fonts-noto-cjk_1%3a20220127_all.deb')
  const validated = await readAptBackup(backup.directory, 'amd64')
  assert.equal(validated.directory, backup.directory)
  assert.deepEqual(validated.manifest, backup.manifest)
})

test('拒绝将 AMD64 备份导入 ARM64 缓存', async t => {
  const { directory } = backupFixture(t)
  await assert.rejects(async () => readAptBackup(directory, 'arm64'))
})

test('拒绝清单架构与包名架构不一致的备份', async t => {
  const { directory } = backupFixture(t, 'chromium_1.0_arm64.deb')
  await assert.rejects(async () => readAptBackup(directory, 'amd64'))
})

test('拒绝长度相同但摘要已变化的软件包', async t => {
  const { directory, archive, payload } = backupFixture(t)
  const changed = Buffer.from(payload)
  changed[0] ^= 1
  writeFileSync(archive, changed)
  await assert.rejects(async () => readAptBackup(directory, 'amd64'))
})

test('拒绝清单中越过软件包目录的文件名', async t => {
  const { directory, packages, archive, manifest, writeManifest } = backupFixture(t)
  const outside = join(temporaryDirectory(t, 'hep-cache-outside-'), manifest.packages[0].name)
  renameSync(archive, outside)
  manifest.packages[0].name = relative(packages, outside)
  writeManifest()
  await assert.rejects(async () => readAptBackup(directory, 'amd64'))
})

test('拒绝未列入清单的软件包', async t => {
  const { directory, packages, payload } = backupFixture(t)
  writeFileSync(join(packages, 'unlisted_1.0_amd64.deb'), payload)
  await assert.rejects(async () => readAptBackup(directory, 'amd64'))
})

test('即使链接目标摘要正确也拒绝符号链接软件包', async t => {
  const { directory, archive } = backupFixture(t)
  const target = join(temporaryDirectory(t, 'hep-cache-link-'), 'linked.deb')
  renameSync(archive, target)
  symlinkSync(target, archive)
  await assert.rejects(async () => readAptBackup(directory, 'amd64'))
})

test('拒绝没有软件包的备份', async t => {
  const { directory, archive, manifest, writeManifest } = backupFixture(t)
  rmSync(archive)
  manifest.packages = []
  writeManifest()
  await assert.rejects(async () => readAptBackup(directory, 'amd64'))
})
