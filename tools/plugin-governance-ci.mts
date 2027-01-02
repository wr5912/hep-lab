import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { domains, manifestFile, type Domain } from './plugin-release-contract.mts'
import { fetchPluginTag, pluginGit, pluginPolicyCommit, preparePluginSigningTrust, UnsignedPluginInputs, verifyTagWorkspaceSource } from './plugin-tag.mts'
import { pluginOriginalsPath, restorePinnedPluginOriginals } from './plugin-intake.mts'
import { originIdentity, readWorkspaceLock } from './workspace-lock.mts'

type Repository = { path: string; url: string; commit: string }
const programRepositoryCheckPackages = ['js-yaml', 'semver']

function checkout(root: string, repo: Repository) {
  const url = originIdentity(repo.url)
  assert.match(url, /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u)
  const path = resolve(root, repo.path)
  assert.ok(path.startsWith(root + '/'), 'CI 源码目录必须位于受信工作区')
  assert.match(repo.commit, /^[a-f0-9]{40}$/u)
  mkdirSync(path, { recursive: true })
  pluginGit(path, ['init', '--quiet'])
  pluginGit(path, ['remote', 'add', 'origin', url + '.git'])
  pluginGit(path, ['fetch', '--quiet', '--no-tags', 'origin', repo.commit])
  pluginGit(path, ['checkout', '--quiet', '--detach', repo.commit])
}

function prepareContractDependencies(root: string, program: string, names: string[], extra: string[] = []) {
  const { dependencies } = JSON.parse(readFileSync(join(program, 'packages/host/hep-assets/package.json'), 'utf8'))
  const packages = names.map(name => `${name}@${dependencies[name]}`)
  const deps = join(root, '.tmp/ci-contract-deps')
  const store = join(deps, 'node_modules')
  const modules = join(program, 'node_modules')
  const current = lstatSync(modules, { throwIfNoEntry: false })
  assert.ok(!current || current.isSymbolicLink() && readlinkSync(modules) === store, '程序依赖目录已由其他环境准备')
  execFileSync('npm', ['install', '--prefix', deps, '--ignore-scripts', '--no-package-lock', '--no-audit', '--no-fund',
    ...packages, ...extra], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 120_000 })
  if (!current) symlinkSync(store, modules, 'dir')
}

function prepareBusinessSources(root: string, fixturesOnly = false) {
  const lock = readWorkspaceLock(root)
  const roles = fixturesOnly ? ['platform'] : ['platform', 'platform_plugins', 'business_plugins']
  for (const role of roles) checkout(root, lock.repositories[role])
  const program = join(root, lock.repositories.platform.path)
  prepareContractDependencies(root, program, [...programRepositoryCheckPackages, 'typescript'], ['yaml@2.9.1'])
}

async function verifyLiveTag(root: string, domain: Domain, pin: ReturnType<typeof readWorkspaceLock>['pluginSources']['tags'][Domain]) {
  const scratch = mkdtempSync(join(tmpdir(), 'hep-live-plugin-tag-'))
  try {
    const remote = await fetchPluginTag(root, domain, pin.tag, scratch, pin)
    assert.equal(remote.source.commit, pin.commit, `远端插件签名与锁定的来源提交不同：${domain}`)
    return remote.merge
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

async function checkBusiness(root: string, repository: string) {
  const lock = readWorkspaceLock(root)
  const tags = lock.pluginSources.tags
  const expected = pluginOriginalsPath(root, tags)
  const restored = !existsSync(expected)
  const originals = await restorePinnedPluginOriginals(root, lock)
  if (!restored) {
    await Promise.all(domains.map(async domain => {
      const manifest = JSON.parse(readFileSync(join(originals, domain, manifestFile), 'utf8'))
      const merge = await verifyLiveTag(root, domain, tags[domain])
      assert.deepEqual(merge, manifest.merge, `插件的实际合入检查与登记原件不同：${domain}`)
    }))
  }
  const { businessPluginGitSource, verifyWorkspacePluginConsumption } = await import('./plugin-consumption.mts')
  const commit = pluginGit(repository, ['rev-parse', 'HEAD']).toString().trim()
  const { files } = await verifyWorkspacePluginConsumption(root, { lock, input: originals, source: businessPluginGitSource(repository, commit) })
  const commits = Object.fromEntries(['platform', 'platform_plugins', 'business_plugins']
    .map(role => [role, lock.repositories[role].commit]))
  console.log(JSON.stringify({ policyCommit: pluginGit(root, ['rev-parse', 'HEAD']).toString().trim(),
    businessCommit: commit, checkedPluginFiles: files.length, commits, tags }))
}

async function checkPluginMain(root: string, domain: Domain, repository: string) {
  assert.ok(domains.includes(domain), '未知插件仓')
  const pin = readWorkspaceLock(root).pluginSources.tags[domain]
  await verifyLiveTag(root, domain, pin)
  const head = pluginGit(repository, ['rev-parse', 'HEAD']).toString().trim()
  try {
    verifyTagWorkspaceSource(repository, head, pin)
    console.log(`main ${head} 与已登记的签名制包输入一致`)
  } catch (error) {
    if (!(error instanceof UnsignedPluginInputs)) throw error
    console.log('::warning title=插件制包变更待签发::' + error.message.replace(/%/gu, '%25').replace(/\r/gu, '%0D').replace(/\n/gu, '%0A'))
  }
}

function selectPolicy(root: string) {
  const policy = pluginPolicyCommit(root)
  pluginGit(root, ['checkout', '--quiet', '--detach', policy])
  preparePluginSigningTrust(root)
  console.log(`使用插件治理策略 ${policy}`)
}

if (import.meta.main) {
  try {
    const [mode, cwd, source, domain] = process.argv.slice(2)
    const root = resolve(cwd)
    if (mode === 'policy') selectPolicy(root)
    else if (mode === 'prepare' || mode === 'prepare-fixtures') prepareBusinessSources(root, mode === 'prepare-fixtures')
    else if (mode === 'prepare-program') prepareContractDependencies(root, resolve(source), programRepositoryCheckPackages)
    else if (mode === 'cache-key') {
      const lock = readWorkspaceLock(root)
      const path = pluginOriginalsPath(root, lock.pluginSources.tags)
      console.log(path.slice(path.lastIndexOf('/') + 1))
    } else if (mode === 'business') await checkBusiness(root, resolve(source))
    else if (mode === 'main') await checkPluginMain(root, domain as Domain, resolve(source))
    else throw new Error('未知的插件治理 CI 节点')
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
