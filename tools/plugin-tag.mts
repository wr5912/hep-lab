import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pluginCheckoutFromLog, verifiedCheckoutTree, type CheckoutProof } from './plugin-checkout-proof.mts'
import { readFixedFile, type Identities } from './plugin-publication-files.mts'
import { readWorkspaceLock } from './workspace-lock.mts'
import { testScratch } from './storage.mts'
import { branch, hex, historicalReleaseBranch, integer, repositories, sha, type Domain } from './plugin-release-contract.mts'

export const versionTag = /^plugins-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u
export const tagObjectFile = 'plugin-tag.git'
const signingTrustFile = '.hep/sources.json'
const publicKey = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/u
export type TagSource = { tag: string; objectId: string; commit: string }
export type MergeEvidence = { pull: number; head: string; check: number; checkout?: CheckoutProof }
export type TagPin = TagSource & { manifestSha256: string; merge?: MergeEvidence }
type TagExpectation = Pick<TagPin, 'objectId' | 'merge'>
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
export function pluginGit(root: string, args: string[], input?: Buffer, { preserveHooks = false } = {}) {
  const configuration = preserveHooks ? [] : ['-c', 'core.hooksPath=/dev/null']
  return execFileSync('git', ['-C', root, ...configuration, ...args], {
    input, env: gitEnvironment, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
  })
}

export function preparePluginSigningTrust(root: string): boolean {
  const path = join(root, signingTrustFile)
  assert.equal(realpathSync(path), path, '插件信任清单必须是实体文件')
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(descriptor)
    assert.ok(file.isFile(), '插件信任清单必须是实体文件')
    if (!(file.mode & 0o022)) return false
    assert.equal(file.nlink, 1, '需要收紧权限的插件信任清单必须是独立文件')
    const contents = readFileSync(descriptor)
    const committed = pluginGit(root, ['--no-replace-objects', 'show', 'HEAD:' + signingTrustFile])
    assert.ok(contents.equals(committed), '插件信任清单与当前提交不同，请先核对工作树中的修改')
    fchmodSync(descriptor, 0o600)
    const observed = lstatSync(path)
    assert.ok(observed.dev === file.dev && observed.ino === file.ino && observed.size === contents.length && !(observed.mode & 0o022)
      && readSync(descriptor, contents, 0, contents.length, 0) === contents.length && contents.equals(committed),
      '插件信任清单在准备期间发生变化')
    return true
  } finally { closeSync(descriptor) }
}

export function readPluginSigningTrust(root: string, identities?: Identities): Buffer {
  preparePluginSigningTrust(root)
  return readFixedFile(join(root, signingTrustFile), identities)
}

export function pluginSigningKeys(trust: Buffer, domain: Domain): string[] {
  const { pluginPublicationTrust } = JSON.parse(trust.toString('utf8'))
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
  if (!pin.merge) return
  assert.ok(integer(pin.merge.pull) && sha.test(pin.merge.head) && integer(pin.merge.check) && pin.merge.checkout,
    '锁定的插件 PR 归档检出证据无效')
  verifiedCheckoutTree(pin.merge.checkout, pin.merge.head, pin.commit)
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
    && body.includes('\n-----BEGIN SSH SIGNATURE-----\n'), '标签必须是绑定登记仓库和提交的 Git SSH 签名附注标签')
  const binding = `repository=${repositories[domain].name}`
  assert.ok(body.split('\n\n', 2)[1]?.split('\n')[0] === binding, `标签必须绑定登记仓库，附注首行应为 ${binding}`)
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

async function githubItem(path: string, missingLog = false) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { accept: 'application/vnd.github+json', ...(token && { authorization: 'Bearer ' + token }) },
    signal: AbortSignal.timeout(45_000),
  })
  if (missingLog && (response.status === 404 || response.status === 410)) return
  if (!response.ok) throw Error(`无法核对 GitHub 源码合入记录（HTTP ${response.status}）`)
  return response
}

async function queryGitHub(path: string) {
  return (await githubItem(path))!.json()
}

function archiveCheck(check: any, head: string) {
  return integer(check?.id) && check.app?.id === 15368 && check.name === 'verify / build'
    && check.conclusion === 'success' && check.head_sha === head
}

async function trustedArchiveJob(root: string, api: string, check: any, pull: any) {
  const job = await queryGitHub(`${api}/actions/jobs/${check.id}`)
  if (job.id !== check.id || job.head_sha !== pull.head.sha || job.name !== 'verify / build' || job.conclusion !== 'success'
    || job.check_run_url !== `https://api.github.com/${api}/check-runs/${check.id}` || !integer(job.run_id) || !integer(job.run_attempt)) return
  const run = await queryGitHub(`${api}/actions/runs/${job.run_id}/attempts/${job.run_attempt}`)
  if (run.event !== 'pull_request' || run.path !== '.github/workflows/plugins.yml' || run.head_sha !== pull.head.sha
    || run.id !== job.run_id || run.run_attempt !== job.run_attempt || run.conclusion !== 'success'
    || run.head_branch !== pull.head.ref || run.head_repository?.id !== pull.head.repo?.id || run.check_suite_id !== check.check_suite?.id) return
  const step = job.steps?.find((item: any) => /^Run actions\/checkout@[a-f0-9]{40}$/u.test(item.name))
  if (!integer(step?.number) || step.conclusion !== 'success' || !job.steps.some((item: any) =>
    item.name === 'Build, install and test plugin archives' && item.conclusion === 'success')) return
  const references = run.referenced_workflows?.filter((item: any) => sha.test(item.sha)
    && item.path === `wr5912/hep-lab/.github/workflows/plugin-build.yml@${item.sha}`) ?? []
  if (references.length !== 1) return
  try {
    pluginGit(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', references[0].sha, 'HEAD'])
    return { run: job.run_id as number, attempt: job.run_attempt as number, step: step.number as number, workflow: references[0].sha as string }
  } catch { return }
}

async function readSourceCheckout(api: string, repository: string, check: number, pull: number) {
  const log = await githubItem(`${api}/actions/jobs/${check}/logs`, true)
  if (!log) return
  const decoder = new TextDecoder()
  let received = 0, text = ''
  assert.ok(log.body, '缺少插件归档检查的日志')
  for await (const chunk of log.body) {
    text += decoder.decode(chunk.subarray(0, 512 * 1024 - received), { stream: true })
    received += chunk.length
    if (received >= 512 * 1024 || text.split('Syncing repository: ').length > 2) break
  }
  return pluginCheckoutFromLog(text, repository, pull)
}

async function checkedArchiveRun(root: string, checkoutRepo: string, api: string, repository: string, pull: any, tree: string,
  { historicalCheck, pinned }: { historicalCheck?: number; pinned?: MergeEvidence }) {
  if (pinned) assert.ok(pinned.pull === pull.number && pinned.head === pull.head.sha && integer(pinned.check),
    '签名锁定的检查不属于同一合入 PR')
  const checkId = historicalCheck ?? pinned?.check
  const checks = checkId ? [await queryGitHub(`${api}/check-runs/${checkId}`)]
    : (await queryGitHub(`${api}/commits/${pull.head.sha}/check-runs?filter=all&per_page=100`)).check_runs
  for (const check of checks.filter((item: any) => archiveCheck(item, pull.head.sha)).sort((a: any, b: any) => b.id - a.id)) {
    const job = await trustedArchiveJob(root, api, check, pull)
    if (!job) continue
    const evidence = { pull: pull.number as number, head: pull.head.sha as string, check: check.id as number }
    if (historicalCheck) return evidence
    const checkout = pinned?.checkout ?? await captureCheckout(checkoutRepo, api, repository, evidence, pull.merge_commit_sha, job)
    if (!checkout) continue
    if (Object.entries(job).some(([key, value]) => checkout[key as keyof typeof job] !== value)) continue
    if (verifiedCheckoutTree(checkout, evidence.head, pull.merge_commit_sha) === tree) return { ...evidence, checkout }
  }
  throw new Error('缺少与合入 PR 和签发代码树对应的通过归档检查')
}

async function captureCheckout(checkoutRepo: string, api: string, repository: string, merge: MergeEvidence, signed: string,
  job: Omit<CheckoutProof, 'commit' | 'object' | 'sourceObject'>) {
  const commit = await readSourceCheckout(api, repository, merge.check, merge.pull)
  if (!commit) return
  pluginGit(checkoutRepo, ['fetch', '--quiet', '--no-tags', '--filter=tree:0', 'origin', commit])
  const object = (revision: string) => pluginGit(checkoutRepo, ['--no-replace-objects', 'cat-file', 'commit', revision]).toString('base64')
  return { ...job, commit, object: object(commit), sourceObject: object(signed) }
}

function fetchProtectedMain(checkout: string, commit: string) {
  pluginGit(checkout, ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${branch}:refs/remotes/origin/hep-protected`])
  pluginGit(checkout, ['--no-replace-objects', 'merge-base', '--is-ancestor', commit, 'refs/remotes/origin/hep-protected'])
}

async function verifyPluginMerge(root: string, checkoutRepo: string, domain: Domain, commit: string, tree: string, publishedOn: string, pinned?: MergeEvidence) {
  const repo = repositories[domain], api = `repos/${repo.name}`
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
  const historicalCheck = publishedOn === branch ? undefined : historicalTagChecks[domain]
  return checkedArchiveRun(root, checkoutRepo, api, repo.name, pull, tree, { historicalCheck, pinned })
}

export function pluginPolicyCommit(root: string) {
  const pinned = pluginGit(root, ['rev-parse', 'HEAD']).toString().trim()
  pluginGit(root, ['fetch', '--quiet', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/hep-policy'])
  const main = pluginGit(root, ['rev-parse', 'refs/remotes/origin/hep-policy']).toString().trim()
  try {
    pluginGit(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', pinned, main])
    return main
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error
    return pinned
  }
}

export function platformDependencyPin(root: string, dependency: { tag: string; objectId: string }): TagExpectation {
  const matches = (pin: TagPin | undefined) => pin?.tag === dependency.tag && pin.objectId === dependency.objectId
  const local = readWorkspaceLock(root)?.pluginSources?.tags?.platform as TagPin | undefined
  if (local && matches(local)) return local
  if (dependency.objectId === historicalTagObjects.platform) return dependency
  const policy = pluginPolicyCommit(root)
  const lock = JSON.parse(pluginGit(root, ['show', policy + ':.hep/workspace.lock.yaml']).toString())
  const active = lock.pluginSources?.tags?.platform as TagPin | undefined
  return active && matches(active) ? active : dependency
}

export async function verifyMainPluginSigningSource(root: string, domain: Domain, commit: string, recorded?: MergeEvidence) {
  assert.match(commit, sha, '需要完整插件来源提交')
  const staging = testScratch(root)
  try {
    pluginGit(staging, ['init', '--quiet', '--bare'])
    pluginGit(staging, ['remote', 'add', 'origin', `https://github.com/${repositories[domain].name}.git`])
    fetchProtectedMain(staging, commit)
    const tree = pluginGit(staging, ['rev-parse', commit + '^{tree}']).toString().trim()
    return { commit, tree, merge: await verifyPluginMerge(root, staging, domain, commit, tree, branch, recorded) }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

export function readVerifiedPluginTag(domain: Domain, tag: string, repository: string, keys: string[], expected?: TagExpectation) {
  assert.match(tag, versionTag, '正式插件标签须为 plugins-vX.Y.Z')
  const ref = `refs/tags/${tag}`
  const objectId = pluginGit(repository, ['--no-replace-objects', 'rev-parse', '--verify', ref + '^{tag}']).toString().trim()
  if (expected) assert.equal(objectId, expected.objectId, '插件标签与锁定对象不同')
  const commit = pluginGit(repository, ['--no-replace-objects', 'rev-parse', '--verify', objectId + '^{commit}']).toString().trim()
  const source = { tag, objectId, commit }
  const raw = pluginGit(repository, ['--no-replace-objects', 'cat-file', 'tag', objectId])
  verifyPluginTag(domain, source, raw, keys)
  return { source, raw }
}

export async function fetchPluginTag(root: string, domain: Domain, tag: string, checkout: string, expected?: TagExpectation) {
  assert.match(tag, versionTag, '正式插件标签须为 plugins-vX.Y.Z')
  const repo = repositories[domain]
  const remote = `https://github.com/${repo.name}.git`
  const tagRef = `refs/tags/${tag}`
  pluginGit(checkout, ['init', '--quiet', '--object-format=sha1'])
  pluginGit(checkout, ['remote', 'add', 'origin', remote])
  pluginGit(checkout, ['fetch', '--quiet', '--no-tags', 'origin', `${tagRef}:${tagRef}`])
  const keys = pluginSigningKeys(readPluginSigningTrust(root), domain)
  const { source, raw } = readVerifiedPluginTag(domain, tag, checkout, keys, expected)
  const { commit, objectId } = source
  const publishedOn = pluginTagBranch(domain, source)
  if (publishedOn === branch) fetchProtectedMain(checkout, commit)
  const registered = readWorkspaceLock(root)?.pluginSources?.tags?.[domain] as TagPin | undefined
  const pinned = expected?.merge ?? (registered?.objectId === objectId ? registered.merge : undefined)
  const tree = pluginGit(checkout, ['rev-parse', commit + '^{tree}']).toString().trim()
  const merge = await verifyPluginMerge(root, checkout, domain, commit, tree, publishedOn, pinned)
  if (pinned) assert.deepEqual(merge, pinned, '插件的实际归档检查与工作区锁不同')
  pluginGit(checkout, ['checkout', '--quiet', '--detach', commit])
  return { source, raw, merge }
}
