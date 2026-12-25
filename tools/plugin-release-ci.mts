import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, globSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  archiveFile, branch, digest, downloadRelease, environment, ghJson, hex, integer, json, manifestFile, npmName, readJson,
  ref, releaseFiles, releaseTag, reportFile, repositories, reviewerId, sha, signerWorkflow, validateManifest, validateReport,
  verifyAttestation, verifyReleaseAssets, version, type Archive, type Domain, type Manifest, type ReleasePin,
} from './plugin-release-contract.mts'

const [command, target, source, output] = process.argv.slice(2)
assert.ok(target === 'platform' || target === 'business', '缺少有效插件域')
const domain: Domain = target
const repo = repositories[domain]
const checkout = resolve(source)
const directory = resolve(output)
const env = process.env
const gh = env.PLUGIN_GH || 'gh'
const pnpm = env.PLUGIN_PNPM || 'pnpm'
const runId = Number(env.GITHUB_RUN_ID), attempt = Number(env.GITHUB_RUN_ATTEMPT)
const commit = env.GITHUB_SHA || ''
const api = (path: string) => ghJson(gh, 'api', `repos/${repo.name}/${path}`)
const npmEnv = Object.fromEntries(Object.entries(env).filter(([name]) =>
  !/^(?:ACTIONS_(?:ID_TOKEN|RUNTIME|CACHE)|GH_TOKEN|GITHUB_TOKEN)/u.test(name)))
const capture = (bin: string, args: string[], cwd = checkout) =>
  execFileSync(bin, args, { cwd, env: npmEnv, encoding: 'utf8', timeout: 300_000, maxBuffer: 8 * 1024 * 1024 }).trim()
const run = (bin: string, args: string[], cwd = checkout, environment = npmEnv) =>
  execFileSync(bin, args, { cwd, env: environment, timeout: 300_000, stdio: 'inherit' })
const releaseArgs = (args: string[]) => run(gh, ['release', ...args, '--repo', repo.name], checkout, env)
const summary = (markdown: string) => appendFileSync(env.GITHUB_STEP_SUMMARY || '/dev/stdout', markdown + '\n')
const releaseHistory = () => ghJson(gh, 'api', '--paginate', '--slurp', `repos/${repo.name}/releases?per_page=100`).flat()
const released = () => releaseHistory().find((item: any) => item.tag_name === releaseTag(commit) && !item.draft)
const setOutput = (name: string, value: string | number) => appendFileSync(env.GITHUB_OUTPUT!, `${name}=${value}\n`)

function currentCommit() {
  assert.equal(api(`git/ref/heads/${branch}`).object.sha, commit, '目标分支已变化，须重新准备签发批次')
  assert.equal(api(`branches/${branch}`).protected, true, '签发目标分支须启用保护')
}

function changes(): Manifest['changes'] {
  const release = releaseHistory().find((item: any) => item.immutable && !item.prerelease && !item.draft && /^plugins-[0-9a-f]{40}$/u.test(item.tag_name))
  const base = release?.tag_name.slice('plugins-'.length) ?? repo.baseline
  capture('git', ['merge-base', '--is-ancestor', base, commit])
  return capture('git', ['rev-list', '--first-parent', '--reverse', `${base}..${commit}`]).split('\n').filter(Boolean).map(final => {
    const pulls = api(`commits/${final}/pulls`).filter((pr: any) => pr.base.ref === branch && pr.merged_at && pr.merge_commit_sha === final)
    assert.equal(pulls.length, 1, `合并提交缺少唯一的已合并 PR：${final}`)
    const pull = pulls[0]
    const checks = ghJson(gh, 'api', '--paginate', '--slurp',
      `repos/${repo.name}/commits/${pull.head.sha}/check-runs?per_page=100`).flatMap((page: any) => page.check_runs)
    assert.ok(checks.some((check: any) => check.conclusion === 'success' && check.app?.slug === 'github-actions'
      && check.name === 'verify / build'), `PR #${pull.number} 缺少通过的发行归档检查`)
    return { number: pull.number, commit: final, title: String(pull.title).replace(/\s+/gu, ' ').trim() }
  })
}

function checkVersions(manifest: Manifest) {
  for (const release of releaseHistory().filter((item: any) => item.immutable && !item.prerelease
    && !item.draft && item.tag_name !== manifest.tag && /^plugins-[0-9a-f]{40}$/u.test(item.tag_name))) {
    const asset = release.assets.find((item: any) => item.name === manifestFile)
    assert.ok(asset, `正式批次缺少版本清单：${release.tag_name}`)
    const bytes = execFileSync(gh, ['api', '-H', 'Accept: application/octet-stream',
      `repos/${repo.name}/releases/assets/${asset.id}`], { timeout: 120_000, maxBuffer: 1024 * 1024 })
    assert.equal(`sha256:${digest(bytes)}`, asset.digest, '历史发布清单摘要不同')
    const prior = JSON.parse(bytes.toString('utf8')) as Manifest
    validateManifest(prior, domain)
    assert.equal(prior.tag, release.tag_name)
    for (const item of manifest.packages) {
      const existing = prior.packages.find(previous => previous.name === item.name && previous.version === item.version)
      assert.ok(!existing || existing.sha256 === item.sha256, `插件 ${item.name}@${item.version} 已存在不同摘要，须提升版本`)
    }
  }
}

function archive(cwd: string, filename: string, expected: any): Archive {
  const tgz = join(directory, filename)
  const entries = capture('tar', ['-tzf', tgz], cwd).split('\n')
  const declared = new Set([...expected.files, 'package.json', 'LICENSE', 'README.md'])
  assert.equal(new Set(entries).size, entries.length, '插件归档含重复路径')
  assert.ok(capture('tar', ['-tvzf', tgz], cwd).split('\n').every(entry => entry.startsWith('-')), '插件归档只接受实体文件')
  for (const entry of entries) {
    const name = entry.slice('package/'.length)
    assert.ok(entry.startsWith('package/') && /^[a-zA-Z0-9_.@/-]+$/u.test(name)
      && name.split('/').every(part => part && !part.startsWith('.'))
      && !/(?:^|\/)(?:test|tests|fixtures|node_modules|credentials)(?:\/|$)/iu.test(name)
      && !/\.(?:pem|key|zip|tgz)$/iu.test(name)
      && [...declared].some(path => name === path || name.startsWith(path + '/')),
    `归档路径超出包声明的公开范围：${entry}`)
  }
  const bytes = readFileSync(tgz)
  const item = { name: expected.name, version: expected.version, bytes: bytes.length, sha256: digest(bytes) }
  renameSync(tgz, join(directory, archiveFile(item.sha256)))
  return item
}

function installAndTest(install: string, items: Archive[], deps: Record<string, string>, archiveTests: string[]) {
  const requirements = { ...deps }
  for (const item of items) requirements[item.name] = `file:${join(directory, archiveFile(item.sha256))}`
  writeFileSync(join(install, 'package.json'), json({ name: 'hep-plugin-archive-test', private: true, type: 'module', dependencies: requirements }))
  run(pnpm, ['install', '--offline', '--ignore-scripts', '--no-frozen-lockfile'], install)
  const test = join(install, 'archive.test.mjs')
  writeFileSync(test, `
import assert from 'node:assert/strict'
import { lstatSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
for (const { name, version } of ${json(items)}) test(name, async () => {
  const root = new URL('./node_modules/' + name + '/', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('package.json', root)))
  assert.equal(manifest.name, name)
  assert.equal(manifest.version, version)
  assert.ok(manifest.exports && Object.keys(manifest.exports).length)
  for (const [key, target] of Object.entries(manifest.exports)) {
    for (const value of typeof target === 'string' ? [target] : Object.values(target)) {
      const file = new URL(value, root)
      assert.ok(file.href.startsWith(root.href) && lstatSync(file).isFile())
    }
    const path = name + (key === '.' ? '' : key.slice(1))
    assert.ok(lstatSync(fileURLToPath(import.meta.resolve(path))).isFile())
  }
  if (manifest.dsh?.bundle) {
    const patch = new URL(manifest.dsh.bundle.patch, root)
    assert.ok(patch.href.startsWith(root.href) && lstatSync(patch).isFile())
    const { apply } = await import(name)
    assert.equal(typeof apply, 'function')
  }
})
`)
  const installedTests = []
  for (const file of archiveTests) {
    const name = readJson(join(dirname(dirname(file)), 'package.json')).name
    const installed = join(install, 'node_modules', name, 'test')
    mkdirSync(installed, { recursive: true })
    const target = join(installed, file.split('/').at(-1)!)
    copyFileSync(file, target)
    installedTests.push(target)
  }
  run(process.execPath, ['--test', test, ...installedTests], install)
}

function packPlugins(deps: Record<string, string>) {
  const archiveTests: string[] = []
  const declarations = globSync('packages/*/*/package.json', { cwd: checkout }).sort()
  assert.ok(declarations.length > 0)
  const names = new Set(declarations.map(file => readJson(join(checkout, file)).name))
  const items = declarations.map(file => {
    const cwd = dirname(join(checkout, file))
    const pkg = readJson(join(checkout, file))
    assert.ok(npmName.test(pkg.name) && pkg.name.startsWith(`@hep-${domain}/`) && version.test(pkg.version)
      && !pkg.private && Array.isArray(pkg.files), `插件发布声明无效：${file}`)
    if (pkg.dsh?.bundle || pkg.name.includes('/voice-')) archiveTests.push(...globSync(join(cwd, 'test/*.test.mjs')))
    if (pkg.name === '@hep-business/security-operations-common') {
      for (const name of ['workspace-boundary', 'policy-input', 'workbook-relationships', 'notification-actions', 'notification-feed']) {
        archiveTests.push(join(cwd, 'test', name + '.test.mjs'))
      }
    }
    for (const [name, required] of Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
      assert.ok(typeof required === 'string' && version.test(required), `插件运行依赖须固定版本：${name}`)
      if (deps[name]?.startsWith('file:')) {
        const platformManifest = readJson(join(dirname(directory), 'platform-installed', name, 'package.json'))
        assert.equal(platformManifest.version, required, `已签发平台依赖版本与业务声明不同：${name}`)
      } else if (!names.has(name)) {
        assert.ok(!name.startsWith('@hep-'), `缺少已签发的插件依赖：${name}`)
        deps[name] = required
      }
    }
    const filename = capture(pnpm, ['pack', '--pack-destination', directory], cwd).split('\n').at(-1)!
    const name = filename.split('/').at(-1)!
    assert.match(name, /^[a-z0-9][a-z0-9._+-]*\.tgz$/u)
    const packed = JSON.parse(capture('tar', ['-xOzf', join(directory, name), '--', 'package/package.json'], cwd))
    assert.equal(packed.name, pkg.name)
    assert.equal(packed.version, pkg.version)
    assert.deepEqual(Object.keys(packed.exports).sort(), Object.keys(pkg.exports).sort())
    for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'dsh']) assert.deepEqual(packed[key], pkg[key])
    return archive(cwd, name, packed)
  })
  return { items, archiveTests }
}

function installSources(deps: Record<string, string>): ReleasePin | undefined {
  let platform: ReleasePin | undefined
  if (domain === 'business') {
    const input = readJson(join(checkout, '.github/platform-plugin-release.json'))
    const path = join(dirname(directory), 'platform-release')
    mkdirSync(path)
    const downloaded = downloadRelease(gh, path, 'platform', input.tag, input.signer)
    platform = downloaded.pin
    for (const item of downloaded.manifest.packages) deps[item.name] = `file:${join(path, archiveFile(item.sha256))}`
  }
  run(pnpm, ['install', '--frozen-lockfile'])
  // 源码测试也解析正式发布的平台依赖。
  for (const [name, path] of Object.entries(deps)) {
    const target = join(checkout, 'node_modules', name)
    const payload = join(dirname(directory), 'platform-installed', name)
    mkdirSync(dirname(target), { recursive: true })
    mkdirSync(payload, { recursive: true })
    run('tar', ['-xzf', path.slice('file:'.length), '--strip-components=1', '-C', payload])
    symlinkSync(payload, target, 'dir')
  }
  return platform
}

function build() {
  assert.equal(capture('git', ['rev-parse', 'HEAD']), commit, 'Checkout 与 GitHub 源码身份不同')
  if (env.PLUGIN_PUBLISH === 'true') {
    currentCommit()
    if (released()) {
      setOutput('recover', 'true')
      return
    }
  }
  assert.equal(readJson(join(checkout, 'package.json')).packageManager, 'pnpm@11.28.5')
  assert.equal(capture(pnpm, ['--version']), '11.28.5')
  mkdirSync(directory, { recursive: true })
  const install = join(dirname(directory), 'installed')
  mkdirSync(install)
  const deps: Record<string, string> = {}
  const platform = installSources(deps)
  run(pnpm, ['test'])

  const { items, archiveTests } = packPlugins(deps)
  installAndTest(install, items, deps, archiveTests)
  const report = json({ schemaVersion: 2, repositoryId: repo.id, commit, runId, attempt, result: 'passed',
    sourceTests: 'passed', archiveTests: 'passed', archiveInstall: 'offline', packages: items })
  writeFileSync(join(directory, reportFile), report)
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch') return
  const manifest: Manifest = { schemaVersion: 2, repository: repo.name, repositoryId: repo.id, ref, commit, tag: releaseTag(commit), runId,
    attempt, changes: env.PLUGIN_PUBLISH === 'true' ? changes() : [], testReportSha256: digest(Buffer.from(report)), packages: items,
    ...(platform && { platform }) }
  validateManifest(manifest, domain)
  if (env.PLUGIN_PUBLISH === 'true') checkVersions(manifest)
  writeFileSync(join(directory, manifestFile), json(manifest))
  summary(`## ${manifest.tag}
- 源码提交 ${commit}
- 运行 ${runId}，第 ${attempt} 次
- 关联 PR ${manifest.changes.length || '无'}
${manifest.changes.map(change => `  - [#${change.number}](https://github.com/${repo.name}/pull/${change.number}) ${change.commit} ${change.title}`).join('\n')}
- 发布工作流 ${releaseSigner()}
- 平台依赖 ${platform?.tag ?? '无'}
- 源码测试、离线安装、已安装包检查全部通过
- 测试报告 SHA-256 \`${manifest.testReportSha256}\`
- 签发只发布本批归档。平台部署另行验收。

| 包 | 版本 | 字节 | SHA-256 |
| --- | --- | ---: | --- |
${items.map(item => `| ${item.name} | ${item.version} | ${item.bytes} | ${item.sha256} |`).join('\n')}`)
}

function releaseSigner() {
  const current = api(`actions/runs/${runId}`)
  const workflow = current.referenced_workflows.find((item: any) => item.path.startsWith(signerWorkflow + '@'))
  assert.ok(sha.test(workflow?.sha), '缺少固定的签发工作流来源')
  return workflow.sha as string
}

function approval(originalRun: number) {
  const current = api(`actions/runs/${originalRun}`)
  assert.ok(current.event === 'workflow_dispatch' && current.run_attempt === 1 && current.path === '.github/workflows/plugins.yml'
    && current.head_branch === branch && current.head_sha === commit && current.repository.id === repo.id, '签发运行不属于受保护分支')
  const policy = api(`environments/${environment}`)
  const reviewers = policy.protection_rules.filter((rule: any) => rule.type === 'required_reviewers')
  assert.ok(policy.can_admins_bypass === false && reviewers.length === 1 && reviewers[0].prevent_self_review === false
    && reviewers[0].reviewers.length === 1 && reviewers[0].reviewers[0].type === 'User'
    && reviewers[0].reviewers[0].reviewer.id === reviewerId, '签发环境审批规则变化')
  const branches = api(`environments/${environment}/deployment-branch-policies`).branch_policies
  assert.ok(policy.deployment_branch_policy?.custom_branch_policies && branches.length === 1
    && branches[0].name === branch && branches[0].type === 'branch', '签发环境的允许来源变化')
  const reviews = api(`actions/runs/${originalRun}/approvals`).filter((review: any) => review.environments
    .some((item: any) => item.id === policy.id && item.name === environment))
  assert.ok(reviews.length === 1 && reviews[0].state === 'approved' && reviews[0].user.id === reviewerId,
    '缺少该次运行的仓库拥有者审批')
  return { reviewerId, environment, environmentId: policy.id }
}

function frozenBatch(originalRun: number, id: number, expected: string) {
  assert.ok(integer(id) && hex.test(expected), '缺少待签发 Artifact 的冻结 ID 或摘要')
  const artifact = api(`actions/artifacts/${id}`)
  assert.ok(artifact.name === `hep-plugin-batch-${originalRun}-1` && artifact.workflow_run.id === originalRun
    && artifact.workflow_run.head_sha === commit && !artifact.expired && artifact.digest === `sha256:${expected}`, '冻结 Artifact 与运行批次不同')
  const zip = join(dirname(directory), 'frozen.zip')
  const bytes = execFileSync(gh, ['api', `repos/${repo.name}/actions/artifacts/${id}/zip`],
    { timeout: 180_000, maxBuffer: 64 * 1024 * 1024 })
  assert.equal(digest(bytes), expected, '冻结 Artifact ZIP 比对失败')
  writeFileSync(zip, bytes)
  const list = capture('unzip', ['-Z1', zip]).split('\n')
  assert.ok(list.every(name => [manifestFile, reportFile].includes(name) || /^[a-f0-9]{64}\.tgz$/u.test(name)),
    '冻结 Artifact 路径无效')
  assert.equal(new Set(list).size, list.length, '冻结 Artifact 含重复路径')
  mkdirSync(directory)
  run('unzip', ['-q', zip, '-d', directory])
  for (const name of list) assert.ok(lstatSync(join(directory, name)).isFile(), '冻结 Artifact 须由实体文件组成')
  const manifest: Manifest = readJson(join(directory, manifestFile))
  validateManifest(manifest, domain)
  assert.ok(manifest.commit === commit && manifest.runId === originalRun && manifest.attempt === 1, '冻结批次不属于审批运行')
  assert.deepEqual(list.sort(), releaseFiles(manifest).sort(), '冻结资产集合不同')
  const report = readFileSync(join(directory, reportFile))
  assert.equal(digest(report), manifest.testReportSha256)
  validateReport(JSON.parse(report.toString('utf8')), manifest)
  for (const item of manifest.packages) {
    const archive = readFileSync(join(directory, archiveFile(item.sha256)))
    assert.equal(archive.length, item.bytes)
    assert.equal(digest(archive), item.sha256)
  }
  return manifest
}

function writeReceipt(manifest: Manifest, release: any, approved: ReturnType<typeof approval>, id: number, expected: string) {
  verifyReleaseAssets(gh, directory, manifest, release)
  const receipt = { repositoryId: repo.id, commit, tag: manifest.tag, runId: manifest.runId, attempt: manifest.attempt,
    releaseId: release.id, approval: approved, artifact: { id, sha256: expected }, releaseAttestation: 'verified' }
  writeFileSync(join(dirname(directory), 'plugin-receipt.json'), json(receipt))
  setOutput('attest', 'true')
}

function preparePublish() {
  currentCommit()
  const approved = approval(runId)
  const id = Number(env.PLUGIN_ARTIFACT_ID), expected = env.PLUGIN_ARTIFACT_DIGEST || ''
  const manifest = frozenBatch(runId, id, expected)
  checkVersions(manifest)
  const existing = releaseHistory().find((release: any) => release.tag_name === manifest.tag)
  const files = releaseFiles(manifest).map(name => join(directory, name))
  const notes = `Verified plugin batch from Actions run ${runId}.`
  if (!existing) {
    releaseArgs(['create', manifest.tag, '--draft', '--target', commit, '--title', manifest.tag, '--notes', notes, ...files])
  } else {
    const managed = /^Verified plugin batch from Actions run [1-9][0-9]*\.$/u.test(existing.body)
    assert.ok(existing.draft && managed && existing.author?.login === 'github-actions[bot]'
      && existing.target_commitish === commit, '已有发布与本次冻结批次不同')
    for (const asset of existing.assets) {
      const path = join(directory, asset.name)
      if (!files.includes(path) || asset.digest !== `sha256:${digest(readFileSync(path))}`) {
        releaseArgs(['delete-asset', manifest.tag, asset.name, '--yes'])
      }
    }
    const draft = api(`releases/${existing.id}`)
    const present = new Set(draft.assets.map((asset: any) => join(directory, asset.name)))
    const missing = files.filter(path => !present.has(path))
    if (missing.length) releaseArgs(['upload', manifest.tag, ...missing])
    releaseArgs(['edit', manifest.tag, '--notes', notes])
  }
  const draft = releaseHistory().find((release: any) => release.tag_name === manifest.tag)
  assert.ok(draft?.draft && draft.target_commitish === commit && draft.body === notes)
  assert.deepEqual(draft.assets.map((asset: any) => asset.name).sort(), releaseFiles(manifest).sort())
  for (const asset of draft.assets) assert.equal(asset.digest, `sha256:${digest(readFileSync(join(directory, asset.name)))}`)
  currentCommit()
  releaseArgs(['edit', manifest.tag, '--draft=false'])
  writeReceipt(manifest, api(`releases/${draft.id}`), approved, id, expected)
}

function recoverPublication() {
  currentCommit()
  const release = released()
  assert.ok(release?.immutable && !release.prerelease && release.author?.login === 'github-actions[bot]',
    '只能复验已正式发布的自动化批次')
  const previous = /^Verified plugin batch from Actions run ([1-9][0-9]*)\.$/u.exec(release.body)
  assert.ok(previous, '正式发布缺少原签发运行')
  const originalRun = Number(previous[1])
  const signer = releaseSigner()
  const check = join(dirname(directory), 'published')
  mkdirSync(check)
  releaseArgs(['download', release.tag_name, '--dir', check, '--pattern', manifestFile, '--pattern', reportFile, '--pattern', '*.tgz'])
  const path = join(check, manifestFile)
  const original: Manifest = readJson(path)
  validateManifest(original, domain)
  assert.equal(original.runId, originalRun)
  assert.equal(original.commit, commit)
  verifyReleaseAssets(gh, check, original, release)
  let verified: number | undefined
  try { verified = verifyAttestation(gh, path, original, signer) }
  catch { /* 只有原审批和冻结资产均可核对时才允许补全证明。 */ }
  if (verified === release.id) {
    summary(`已复验正式发布 ${release.tag_name}`)
    return
  }
  const approved = approval(originalRun)
  const artifacts = api(`actions/runs/${originalRun}/artifacts?name=hep-plugin-batch-${originalRun}-1`).artifacts
  assert.equal(artifacts.length, 1, '缺少唯一的原批次冻结制品')
  const artifact = artifacts[0]
  const expected = artifact.digest?.split(':')[1]
  const manifest = frozenBatch(originalRun, artifact.id, expected)
  writeReceipt(manifest, release, approved, artifact.id, expected)
}

assert.ok(env.GITHUB_REPOSITORY === repo.name && Number(env.GITHUB_REPOSITORY_ID) === repo.id && sha.test(commit)
  && integer(runId) && integer(attempt), '插件工作流只能处理已登记仓库的首次运行')
if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
  assert.equal(env.GITHUB_REF, ref, '只能从受保护目标分支发起签发')
  assert.equal(attempt, 1, '请发起新运行重新冻结审批对象')
}
if (command === 'build') {
  assert.ok(['pull_request', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME || ''))
  build()
} else {
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch')
  if (command === 'publish') preparePublish()
  else {
    assert.equal(command, 'recover')
    recoverPublication()
  }
}
