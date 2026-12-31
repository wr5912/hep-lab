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

const historicalTagChecks = {
  platform: 160406898879,
  business: 160409281127,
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

export class UnsignedPluginInputs extends Error {
  constructor(paths: string[]) {
    super(`插件制包输入已改变，请登记对应的签名标签：${paths.join('、')}`)
  }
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
  if (inputs.length) throw new UnsignedPluginInputs(inputs)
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

function archiveCheck(check: any, head: string) {
  return integer(check?.id) && check.app?.id === 15368 && check.name === 'verify / build'
    && check.conclusion === 'success' && check.head_sha === head
}

async function checkRunProvenance(root: string, api: string, check: any, pull: any, historical: boolean) {
  const job = await queryGitHub(`${api}/actions/jobs/${check.id}`)
  if (job.id !== check.id || job.head_sha !== pull.head.sha || job.name !== 'verify / build' || job.conclusion !== 'success'
    || job.check_run_url !== `https://api.github.com/${api}/check-runs/${check.id}` || !integer(job.run_id)) return false
  const run = await queryGitHub(`${api}/actions/runs/${job.run_id}`)
  if (run.event !== 'pull_request' || run.path !== '.github/workflows/plugins.yml' || run.head_sha !== pull.head.sha
    || run.head_branch !== pull.head.ref || run.head_repository?.id !== pull.head.repo?.id || run.check_suite_id !== check.check_suite?.id
    || (!historical && run.display_title !== `Plugin PR #${pull.number}`)) return false
  const references = run.referenced_workflows?.filter((item: any) => sha.test(item.sha)
    && item.path === `wr5912/hep-lab/.github/workflows/plugin-build.yml@${item.sha}`) ?? []
  if (references.length !== 1) return false
  try {
    pluginGit(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', references[0].sha, 'HEAD'])
    return true
  } catch { return false }
}

async function checkedArchiveRun(root: string, api: string, pull: any, checkId?: number, historical = false) {
  assert.ok(checkId === undefined || integer(checkId), '插件归档检查 ID 无效')
  const checks = checkId ? [await queryGitHub(`${api}/check-runs/${checkId}`)]
    : (await queryGitHub(`${api}/commits/${pull.head.sha}/check-runs?filter=all&per_page=100`)).check_runs
  for (const check of checks.filter((item: any) => archiveCheck(item, pull.head.sha)).sort((a: any, b: any) => a.id - b.id)) {
    if (await checkRunProvenance(root, api, check, pull, historical)) return check.id
  }
  throw new Error('缺少与合入 PR 及受信归档工作流对应的通过检查')
}

export async function fetchPluginTag(root: string, domain: Domain, tag: string, checkout: string, pinnedObject?: string, pinnedCheck?: number) {
  assert.match(tag, versionTag, '正式插件标签须为 plugins-vX.Y.Z')
  const repo = repositories[domain]
  const remote = `https://github.com/${repo.name}.git`
  const tagRef = `refs/tags/${tag}`
  pluginGit(checkout, ['init', '--quiet', '--object-format=sha1'])
  pluginGit(checkout, ['remote', 'add', 'origin', remote])
  pluginGit(checkout, ['fetch', '--quiet', '--no-tags', 'origin', `${tagRef}:${tagRef}`])
  const objectId = pluginGit(checkout, ['rev-parse', tagRef + '^{tag}']).toString().trim()
  const commit = pluginGit(checkout, ['rev-parse', tagRef + '^{commit}']).toString().trim()
  if (pinnedObject) assert.equal(objectId, pinnedObject, '远端插件标签与锁定对象不同')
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
  const historical = publishedOn !== branch
  const historicalCheck = historical ? historicalTagChecks[domain] : undefined
  if (historical && pinnedCheck !== undefined) assert.equal(pinnedCheck, historicalCheck, '存量签名标签的归档检查不同')
  const check = await checkedArchiveRun(root, api, pull, pinnedCheck ?? historicalCheck, historical)
  const merge: MergeEvidence = { pull: pull.number, head: pull.head.sha, check }
  pluginGit(checkout, ['checkout', '--quiet', '--detach', commit])
  return { source, raw, merge }
}
