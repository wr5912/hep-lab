import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { branch, hex, historicalReleaseBranch, integer, repositories, sha, type Domain } from './plugin-release-contract.mts'

export const versionTag = /^plugins-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u
export const tagObjectFile = 'plugin-tag.git'
const publicKey = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/u
export type TagSource = { tag: string; objectId: string; commit: string }
export type TagPin = TagSource & { manifestSha256: string }
export type MergeEvidence = { pull: number; head: string; check: number }
// 两个签名对象已用迁移前的合入记录签发。新标签只能使用 main。
const historicalTagObjects = {
  platform: 'ebcd008f0ed5627fea6e656a7abfd2dc629d8928',
  business: 'ca098617328f6cf4b7bc73aef5c91c0e10401c61',
}

export function pluginTagBranch(domain: Domain, source: TagSource) {
  return historicalTagObjects[domain] === source.objectId ? historicalReleaseBranch : branch
}

const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
export function pluginGit(root: string, args: string[], input?: Buffer) {
  return execFileSync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', ...args], {
    input, env: gitEnvironment, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
  })
}

export function pluginSigningKeys(root: string, domain: Domain): string[] {
  const { pluginPublicationTrust } = JSON.parse(readFileSync(join(root, '.hep/sources.json'), 'utf8'))
  const keys = pluginPublicationTrust?.sshSigningKeys?.[domain]
  assert.ok(Array.isArray(keys) && keys.length > 0 && keys.every(key => typeof key === 'string' && publicKey.test(key)),
    `缺少 ${domain} 仓受信的 SSH 签名公钥`)
  return keys
}

export function validateTagSource(source: TagSource) {
  assert.ok(source && versionTag.test(source.tag) && sha.test(source.objectId) && sha.test(source.commit), '插件签名标签身份无效')
}

export function validateTagPin(pin: TagPin) {
  validateTagSource(pin)
  assert.ok(hex.test(pin.manifestSha256), '插件归档清单摘要无效')
}

export function verifyTagWorkspaceSource(root: string, commit: string, pin: TagPin) {
  validateTagPin(pin)
  assert.match(commit, sha)
  if (commit === pin.commit) return pin.commit
  try {
    pluginGit(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', pin.commit, commit])
  } catch (cause) {
    throw new Error(`插件标签 ${pin.tag} 的提交须包含于当前插件来源`, { cause })
  }
  const allowed = new Set(['AGENTS.md', 'README.md', '.github/workflows/plugins.yml'])
  const changed = pluginGit(root, ['--no-replace-objects', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--ignore-submodules=none', '--name-only', '-z', pin.commit, commit, '--']).toString().split('\0').filter(Boolean)
  const inputs = changed.filter(path => !allowed.has(path))
  assert.ok(!inputs.length, `插件制包输入已改变，请登记对应的签名标签：${inputs.join('、')}`)
  return pin.commit
}

export function verifyPluginTag(domain: Domain, source: TagSource, raw: Buffer, keys: string[]) {
  validateTagSource(source)
  const body = raw.toString('utf8')
  assert.ok(raw.length <= 64 * 1024 && body.startsWith(`object ${source.commit}\ntype commit\ntag ${source.tag}\ntagger `)
    && body.split('\n\n', 2)[1]?.split('\n')[0] === `repository=${repositories[domain].name}`
    && body.includes('\n-----BEGIN SSH SIGNATURE-----\n'), '标签必须是绑定登记仓库和提交的 Git SSH 签名附注标签')
  assert.ok(keys.length && keys.every(key => publicKey.test(key)), '插件 SSH 签名信任配置无效')
  const scratch = mkdtempSync(join(tmpdir(), 'hep-plugin-tag-'))
  try {
    pluginGit(scratch, ['init', '--quiet', '--bare', '--object-format=sha1'])
    const allowed = join(scratch, 'allowed-signers')
    writeFileSync(allowed, keys.map(key => `${domain} namespaces="git" ${key}\n`).join(''), { mode: 0o600 })
    const actual = pluginGit(scratch, ['hash-object', '-t', 'tag', '-w', '--stdin'], raw).toString().trim()
    assert.equal(actual, source.objectId, 'Git 标签对象与锁定身份不同')
    try {
      pluginGit(scratch, ['-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${allowed}`, 'verify-tag', actual])
    } catch (cause) {
      throw new Error(`插件标签 ${source.tag} 的签名不受信`, { cause })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function queryGitHub(path: string) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { accept: 'application/vnd.github+json', ...(token && { authorization: 'Bearer ' + token }) },
    signal: AbortSignal.timeout(45_000),
  })
  if (!response.ok) throw Error(`无法核对 GitHub 源码合入记录（HTTP ${response.status}）`)
  return response.json()
}

export async function fetchPluginTag(root: string, domain: Domain, tag: string, checkout: string, pinnedObject?: string) {
  assert.match(tag, versionTag, '正式插件标签须为 plugins-vX.Y.Z')
  const repo = repositories[domain]
  const remote = `https://github.com/${repo.name}.git`
  const tagRef = `refs/tags/${tag}`
  pluginGit(checkout, ['init', '--quiet', '--object-format=sha1'])
  pluginGit(checkout, ['remote', 'add', 'origin', remote])
  pluginGit(checkout, ['fetch', '--quiet', '--no-tags', 'origin', `${tagRef}:${tagRef}`])
  const objectId = pluginGit(checkout, ['rev-parse', tagRef + '^{tag}']).toString().trim()
  const commit = pluginGit(checkout, ['rev-parse', tagRef + '^{commit}']).toString().trim()
  if (pinnedObject) assert.equal(objectId, pinnedObject, '远端平台标签与业务仓锁定对象不同')
  const source = { tag, objectId, commit }
  const raw = pluginGit(checkout, ['cat-file', 'tag', objectId])
  verifyPluginTag(domain, source, raw, pluginSigningKeys(root, domain))
  const publishedOn = pluginTagBranch(domain, source)
  if (publishedOn === branch) {
    pluginGit(checkout, ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${branch}:refs/remotes/origin/hep-protected`])
    pluginGit(checkout, ['merge-base', '--is-ancestor', commit, 'refs/remotes/origin/hep-protected'])
  }

  const api = `repos/${repo.name}`
  const [repository, target, pulls] = await Promise.all([
    queryGitHub(api), publishedOn === branch ? queryGitHub(`${api}/branches/${branch}`) : undefined,
    queryGitHub(`${api}/commits/${commit}/pulls?per_page=100`),
  ])
  assert.ok(repository.id === repo.id && (publishedOn !== branch || target?.name === branch && target.protected === true),
    '插件仓身份或分支保护不符合合同')
  const merged = pulls.filter((pull: any) => pull.base?.repo?.id === repo.id && pull.base.ref === publishedOn
    && pull.merged_at && pull.merge_commit_sha === commit)
  assert.equal(merged.length, 1, '插件标签须指向经目标分支 PR 合入的提交')
  const pull = merged[0]
  assert.ok(integer(pull.number) && sha.test(pull.head?.sha), '插件 PR 记录不完整')
  const { check_runs } = await queryGitHub(`${api}/commits/${pull.head.sha}/check-runs?filter=latest&per_page=100`)
  const checks = check_runs.filter((check: any) => check.app?.id === 15368 && check.name === 'verify / build'
    && check.conclusion === 'success' && check.head_sha === pull.head.sha)
  assert.equal(checks.length, 1, '缺少针对合入 PR 源码的归档检查')
  assert.ok(integer(checks[0].id), '缺少 GitHub 检查 ID')
  const merge: MergeEvidence = { pull: pull.number, head: pull.head.sha, check: checks[0].id }
  pluginGit(checkout, ['checkout', '--quiet', '--detach', commit])
  return { source, raw, merge }
}
