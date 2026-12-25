import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const domains = ['platform', 'business'] as const
export type Domain = typeof domains[number]
export const branch = 'feat/PLATFORM-quasi-production-20261122'
export const ref = `refs/heads/${branch}`
export const environment = 'plugin-release'
export const reviewerId = 183038978
export const signerWorkflow = 'wr5912/hep-lab/.github/workflows/plugin-release.yml'
export const predicateType = 'https://github.com/wr5912/hep-lab/attestations/plugin-release/v2'
export const manifestFile = 'plugin-manifest.json'
export const reportFile = 'plugin-test-report.json'
export const bundleFile = 'plugin-attestations.jsonl'
export const repositories = {
  platform: { name: 'wr5912/dsh-platform-plugins', id: 1502252982, baseline: '24a2686023a9a68191ecca501e493d7037b881d8' },
  business: { name: 'wr5912/dsh-business-plugins', id: 1502253773, baseline: 'e3d6eac8c539a4731fd9d797887e17084feb3316' },
} as const

export const sha = /^[0-9a-f]{40}$/u
export const hex = /^[0-9a-f]{64}$/u
export const version = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu
export const npmName = /^@[a-z0-9-]+\/[a-z0-9-]+$/u
export const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
export const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
export const archiveFile = (sha256: string) => `${sha256}.tgz`
export const releaseTag = (commit: string) => `plugins-${commit}`
export const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
export const json = (data: unknown) => JSON.stringify(data, null, 2) + '\n'

export type Archive = { name: string; version: string; bytes: number; sha256: string }
export type ReleasePin = { id: number; tag: string; commit: string; manifestSha256: string }
export type Manifest = {
  schemaVersion: 2; repository: string; repositoryId: number; ref: string; commit: string; tag: string;
  runId: number; attempt: number; changes: { number: number; commit: string; title: string }[];
  testReportSha256: string; packages: Archive[]; platform?: ReleasePin
}

export function validateReleasePin(pin: ReleasePin) {
  assert.ok(pin && integer(pin.id) && sha.test(pin.commit) && pin.tag === releaseTag(pin.commit)
    && hex.test(pin.manifestSha256), '插件发布锁的 ID、标签或摘要无效')
}

export function validateManifest(manifest: Manifest, domain: Domain) {
  const repo = repositories[domain]
  assert.ok(manifest?.schemaVersion === 2 && manifest.repository === repo.name && manifest.repositoryId === repo.id
    && manifest.ref === ref && sha.test(manifest.commit) && manifest.tag === releaseTag(manifest.commit)
    && integer(manifest.runId) && manifest.attempt === 1 && hex.test(manifest.testReportSha256), '插件批次身份无效')
  assert.ok(Array.isArray(manifest.changes) && manifest.changes.every(item => integer(item.number) && sha.test(item.commit) && typeof item.title === 'string' && item.title.length > 0)
    && new Set(manifest.changes.map(item => item.number)).size === manifest.changes.length, '插件批次 PR 记录无效')
  assert.ok(Array.isArray(manifest.packages) && manifest.packages.length
    && manifest.packages.every(item => npmName.test(item.name) && item.name.startsWith(`@hep-${domain}/`)
      && version.test(item.version) && integer(item.bytes) && hex.test(item.sha256))
    && new Set(manifest.packages.map(item => item.name)).size === manifest.packages.length
    && new Set(manifest.packages.map(item => item.sha256)).size === manifest.packages.length, '插件批次包清单无效')
  if (domain === 'business') validateReleasePin(manifest.platform!)
  else assert.ok(!manifest.platform, '平台批次不得依赖业务批次')
}

export function validateReport(report: any, manifest: Manifest) {
  assert.ok(report?.schemaVersion === 2 && report.result === 'passed' && report.archiveInstall === 'offline'
    && report.sourceTests === 'passed' && report.archiveTests === 'passed'
    && report.repositoryId === manifest.repositoryId && report.commit === manifest.commit
    && report.runId === manifest.runId && report.attempt === manifest.attempt, '缺少当前批次的通过测试报告')
  assert.deepEqual(report.packages, manifest.packages, '测试报告与归档清单不同')
}

export function ghJson(gh: string, ...args: string[]) {
  return JSON.parse(execFileSync(gh, args, { encoding: 'utf8', timeout: 180_000, maxBuffer: 24 * 1024 * 1024 }))
}

export function verifyAttestation(gh: string, file: string, manifest: Manifest, signer: string, offline?: { bundle: string; root: string }) {
  assert.match(signer, sha, '发布工作流须固定完整提交')
  const results = ghJson(gh, 'attestation', 'verify', file, '--repo', manifest.repository, '--source-ref', ref,
    '--source-digest', manifest.commit, '--signer-workflow', signerWorkflow, '--signer-digest', signer, '--deny-self-hosted-runners',
    '--predicate-type', predicateType, '--format', 'json',
    ...(offline ? ['--bundle', offline.bundle, '--custom-trusted-root', offline.root] : []))
  for (const result of results) {
    const verified = result.verificationResult
    const claims = verified?.signature?.certificate
    const receipt = verified?.statement?.predicate
    if (String(claims?.sourceRepositoryIdentifier) !== String(manifest.repositoryId)) continue
    if (receipt?.repositoryId !== manifest.repositoryId || receipt.commit !== manifest.commit
      || receipt.runId !== manifest.runId || receipt.attempt !== manifest.attempt || receipt.tag !== manifest.tag
      || !integer(receipt.releaseId) || receipt.approval?.reviewerId !== reviewerId
      || receipt.approval?.environment !== environment || !integer(receipt.approval?.environmentId)
      || !integer(receipt.artifact?.id) || !hex.test(receipt.artifact?.sha256)
      || receipt.releaseAttestation !== 'verified') continue
    return receipt.releaseId as number
  }
  throw Error('缺少对应仓库、批次和审批人的发布证明')
}

export function releaseFiles(manifest: Manifest) {
  return [manifestFile, reportFile, ...manifest.packages.map(item => archiveFile(item.sha256))]
}

export function verifyReleaseAssets(gh: string, directory: string, manifest: Manifest, release: any) {
  assert.ok(release?.immutable === true && !release.draft && !release.prerelease && integer(release.id)
    && release.tag_name === manifest.tag && release.target_commitish === manifest.commit,
  '插件发布须为在指定源码提交上生成的正式不可变 Release')
  const { object } = ghJson(gh, 'api', `repos/${manifest.repository}/git/ref/tags/${manifest.tag}`)
  assert.ok(object?.type === 'commit' && object.sha === manifest.commit, '正式发布标签源码不同')
  const expected = releaseFiles(manifest)
  const hashes = new Map([[reportFile, manifest.testReportSha256],
    ...manifest.packages.map(item => [archiveFile(item.sha256), item.sha256] as const)])
  const report = join(directory, reportFile)
  validateReport(readJson(report), manifest)
  assert.deepEqual(release.assets.map((asset: any) => asset.name).sort(), [...expected].sort(), 'Release 资产集合与批次不一致')
  execFileSync(gh, ['release', 'verify', manifest.tag, '--repo', manifest.repository], { timeout: 120_000 })
  for (const asset of release.assets) {
    const path = join(directory, asset.name)
    const contents = readFileSync(path)
    assert.equal(asset.size, contents.length, `发布资产大小不一致：${asset.name}`)
    const sha256 = digest(contents)
    assert.equal(asset.digest, `sha256:${sha256}`, `发布资产摘要不一致：${asset.name}`)
    if (hashes.has(asset.name)) assert.equal(sha256, hashes.get(asset.name), `发布资产与批次摘要不一致：${asset.name}`)
    execFileSync(gh, ['release', 'verify-asset', manifest.tag, path, '--repo', manifest.repository], { timeout: 120_000 })
  }
}

export function downloadRelease(gh: string, directory: string, domain: Domain, tag: string, signer: string) {
  assert.match(tag, /^plugins-[0-9a-f]{40}$/u, '须指定正式插件发布标签')
  const repository = repositories[domain]
  assert.equal(ghJson(gh, 'api', `repos/${repository.name}`).id, repository.id, '插件仓库数字 ID 不一致')
  const release = ghJson(gh, 'api', `repos/${repository.name}/releases/tags/${tag}`)
  assert.ok(release.immutable && !release.draft && !release.prerelease && release.tag_name === tag, '只能下载正式不可变插件发布')
  const local = join(directory, manifestFile)
  execFileSync(gh, ['release', 'download', tag, '-R', repository.name, '-D', directory, '--pattern', manifestFile], { timeout: 120_000 })
  const manifest: Manifest = readJson(local)
  validateManifest(manifest, domain)
  assert.equal(manifest.tag, tag, '发布标签与批次清单不同')
  const id = verifyAttestation(gh, local, manifest, signer)
  assert.equal(release.id, id, '发布数字 ID 与证明不同')
  execFileSync(gh, ['release', 'download', tag, '-R', repository.name, '-D', directory,
    '--pattern', reportFile, '--pattern', '*.tgz'], { timeout: 180_000 })
  verifyReleaseAssets(gh, directory, manifest, release)
  const pin: ReleasePin = { id, tag, commit: manifest.commit, manifestSha256: digest(readFileSync(local)) }
  return { pin, manifest }
}
