import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import os from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { names, repositoryPaths, gitCommandArgs } from '../hep-lab-space.mts'
import { listRepositories, pullRepositories } from '../hep-lab-repos.mts'

const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = path => git(path, 'rev-parse', 'HEAD')
const setupGit = path => {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-b', 'main')
  git(path, 'config', 'user.name', 'Repository Test')
  git(path, 'config', 'user.email', 'test@example.invalid')
}

test('下载代理经统一环境入口覆盖 GitHub SSH 下载，保持远端及内网地址', t => {
  const path = mkdtempSync(join(tmpdir(), 'hep-git-proxy-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  setupGit(path)
  git(path, 'remote', 'add', 'origin', 'git@github.com:wr5912/hep-lab.git')
  const proxyEnv = { HEP_DOWNLOAD_PROXY: 'http://127.0.0.1:17897' }
  const run = args => execFileSync('git', gitCommandArgs(path, args, proxyEnv), { encoding: 'utf8' }).trim()
  assert.equal(run(['remote', 'get-url', 'origin']), 'https://github.com/wr5912/hep-lab.git')
  git(path, 'remote', 'add', 'alternate', 'ssh://git@github.com/wr5912/hep-lab.git')
  assert.equal(run(['remote', 'get-url', 'alternate']), 'https://github.com/wr5912/hep-lab.git')
  git(path, 'remote', 'add', 'gitlab', 'http://172.16.138.233/ai-soc/business-agents.git')
  assert.equal(run(['remote', 'get-url', 'gitlab']), 'http://172.16.138.233/ai-soc/business-agents.git')
  assert.equal(run(['config', '--get-urlmatch', 'http.proxy', 'https://github.com/wr5912/hep-lab.git']), proxyEnv.HEP_DOWNLOAD_PROXY)
  assert.equal(git(path, 'remote', 'get-url', 'origin'), 'git@github.com:wr5912/hep-lab.git')
  assert.deepEqual(gitCommandArgs(undefined, ['fetch'], {}), ['-c', 'core.hooksPath=/dev/null', 'fetch'])
})

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'hep-repos-test-'))
  const sourceRoot = join(temp, 'sources'), rootSource = join(sourceRoot, 'hep-lab')
  mkdirSync(sourceRoot)
  t.after(() => rmSync(temp, { recursive: true, force: true }))

  const repositorySources = {}
  for (const [key, name] of Object.entries(names)) {
    const source = join(sourceRoot, name)
    setupGit(source)
    writeFileSync(join(source, 'README.md'), `${name}\n`)
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'initial')
    repositorySources[key] = { url: source, ref: 'main', commit: commit(source) }
  }

  setupGit(rootSource)
  mkdirSync(join(rootSource, '.hep-lab'), { recursive: true })
  writeFileSync(join(rootSource, '.gitignore'), `${Object.values(repositoryPaths).map(name => `/${name}/`).join('\n')}\n`)
  writeFileSync(join(rootSource, 'AGENTS.md'), 'test context\n')
  writeFileSync(join(rootSource, '.hep-lab/sources.json'), JSON.stringify({ schema_version: 1, mode: 'symlink', repositories: repositorySources, skills: [] }, null, 2) + '\n')
  git(rootSource, 'add', '.')
  git(rootSource, 'commit', '-qm', 'initial')

  const root = join(temp, 'lab')
  execFileSync('git', ['clone', '-q', rootSource, root])
  mkdirSync(join(root, 'manager-workspace'))
  for (const [key, path] of Object.entries(repositoryPaths)) execFileSync('git', ['clone', '-q', repositorySources[key].url, join(root, path)])
  git(join(root, repositoryPaths.business_agents), 'remote', 'rename', 'origin', 'gitlab')
  return { temp, root, sources: repositorySources }
}

test('show 暴露控制仓和四个子仓的远程地址与当前提交', t => {
  const f = fixture(t)
  const result = listRepositories(f.root)
  assert.equal(result.length, 5)
  assert.deepEqual(result.map(item => item.name), ['hep-lab', ...Object.values(names)])
  assert.deepEqual(result.map(item => item.path), [f.root, ...Object.values(repositoryPaths).map(path => join(f.root, path))])
  assert.ok(result.every(item => item.url && item.commit && item.branch === 'main' && !item.dirty && !item.error))
  const preview = pullRepositories(f.root, true)
  assert.equal(preview.results.find(item => item.name === names.business_agents).message, '将快进到 gitlab/main')
  const cli = spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'show', '--root', f.root, '--json'], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(JSON.parse(cli.stdout).length, 5)
})

test('pull 快进分支及初始化的 detached HEAD，保留 dirty 工作树', t => {
  const f = fixture(t)
  const source = join(f.temp, 'sources', names.business_agents)
  writeFileSync(join(source, 'new.txt'), 'new\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'advance')
  const first = pullRepositories(f.root)
  assert.equal(first.ok, true)
  assert.equal(commit(join(f.root, repositoryPaths.business_agents)), commit(source))

  const dirtyPath = join(f.root, repositoryPaths.data, 'local.txt')
  writeFileSync(dirtyPath, 'keep\n')
  writeFileSync(join(f.root, 'local-root.txt'), 'keep\n')
  const detached = join(f.root, repositoryPaths.platform)
  git(detached, 'checkout', '--detach', 'HEAD')
  const platformSource = f.sources.platform.url
  writeFileSync(join(platformSource, 'updated.txt'), 'current\n')
  git(platformSource, 'add', '.')
  git(platformSource, 'commit', '-qm', 'advance detached source')
  const preview = pullRepositories(f.root, true)
  assert.equal(preview.results.find(item => item.name === names.platform).action, 'would-pull')
  assert.equal(commit(detached), f.sources.platform.commit)
  writeFileSync(join(source, 'latest.txt'), 'latest\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'latest')
  const second = pullRepositories(f.root)
  assert.equal(second.ok, true)
  assert.equal(second.results.find(item => item.name === names.data).action, 'fetched-not-applied')
  assert.equal(second.results.find(item => item.name === names.platform).action, 'pulled')
  assert.equal(commit(detached), commit(platformSource))
  assert.equal(git(detached, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD')
  assert.equal(second.results.find(item => item.name === names.business_agents).action, 'pulled')
  assert.equal(existsSync(dirtyPath), true)
  assert.equal(commit(join(f.root, repositoryPaths.data)), f.sources.data.commit)
  assert.equal(commit(join(f.root, repositoryPaths.business_agents)), commit(source))
})

test('detached HEAD 本地提交与远端分歧时保留双方历史和工作文件', t => {
  const f = fixture(t), detached = join(f.root, repositoryPaths.platform), source = f.sources.platform.url
  git(detached, 'checkout', '--detach', 'HEAD')
  writeFileSync(join(detached, 'local.txt'), 'local\n')
  git(detached, 'add', '.')
  git(detached, 'commit', '-qm', 'local detached work')
  const before = commit(detached)
  writeFileSync(join(source, 'remote.txt'), 'remote\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'remote work')
  const result = pullRepositories(f.root).results.find(item => item.name === names.platform)
  assert.equal(result.ok, false)
  assert.equal(result.action, 'error')
  assert.equal(commit(detached), before)
  assert.equal(existsSync(join(detached, 'local.txt')), true)
  assert.equal(existsSync(join(detached, 'remote.txt')), false)
})

test('status 展示每个仓库未提交文件的状态和路径', t => {
  const f = fixture(t)
  const data = join(f.root, repositoryPaths.data)
  writeFileSync(join(data, 'changed.txt'), 'changed\n')
  const result = listRepositories(f.root).find(item => item.name === names.data)
  assert.equal(result.dirty, true)
  assert.deepEqual(result.changes, [{ status: '??', path: 'changed.txt' }])
  const cli = spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'status', '--root', f.root], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /changed_files: 1\n\s+\?\? changed\.txt/)
  const json = spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'status', '--root', f.root, '--json'], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(json.stdout).find(item => item.name === names.data).changes, [{ status: '??', path: 'changed.txt' }])
})

test('交付检查发现临时工作树推送后原工作树未同步，即使本地跟踪引用仍是旧值', t => {
  const f = fixture(t)
  const data = join(f.root, repositoryPaths.data), source = f.sources.data.url
  const cli = (...args) => spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'status', '--root', f.root, '--json', ...args], { encoding: 'utf8' })
  const initial = commit(data)
  const before = cli('--check')
  assert.equal(before.status, 0, before.stderr)

  const publisher = join(f.temp, 'publisher')
  git(data, 'worktree', 'add', '--detach', publisher, initial)
  git(data, 'config', 'user.name', 'Repository Test')
  git(data, 'config', 'user.email', 'test@example.invalid')
  git(source, 'config', 'receive.denyCurrentBranch', 'updateInstead')
  writeFileSync(join(publisher, 'published.txt'), 'published elsewhere\n')
  git(publisher, 'add', 'published.txt')
  git(publisher, 'commit', '-qm', 'publish')
  git(publisher, 'push', source, 'HEAD:refs/heads/main')
  // 不同 Git 版本可能在推送时更新跟踪引用，显式准备原工作树未同步的场景。
  git(data, 'update-ref', 'refs/remotes/origin/main', initial)
  git(data, 'worktree', 'remove', publisher)

  const drift = cli('--check')
  assert.equal(drift.status, 1, drift.stderr)
  const pending = JSON.parse(drift.stdout).find(item => item.name === names.data)
  assert.equal(pending.dirty, false)
  assert.equal(pending.upstreamCommit, initial)
  assert.equal(pending.remoteCommit, commit(source))
  assert.match(pending.checkIssues.join('\n'), /原工作树.*远端/)
  assert.equal(commit(data), initial)
  assert.equal(git(data, 'rev-parse', 'origin/main'), initial)

  git(data, 'fetch', 'origin')
  assert.equal(listRepositories(f.root).find(item => item.name === names.data).behind, 1)
  git(data, 'merge', '--ff-only', 'origin/main')
  assert.equal(cli('--check').status, 0)

  writeFileSync(join(data, 'local.txt'), 'local only\n')
  const dirty = cli('--check')
  assert.equal(dirty.status, 1, dirty.stderr)
  const dirtyState = JSON.parse(dirty.stdout).find(item => item.name === names.data)
  assert.equal(dirtyState.remoteCommit, commit(data))
  assert.match(dirtyState.checkIssues.join('\n'), /未提交/)
  assert.equal(existsSync(join(data, 'local.txt')), true)

  git(source, 'branch', '-m', 'archived-main')
  const unavailable = cli('--check')
  assert.equal(unavailable.status, 1, unavailable.stderr)
  const unavailableState = JSON.parse(unavailable.stdout).find(item => item.name === names.data)
  assert.equal(unavailableState.remoteCommit, null)
  assert.match(unavailableState.checkIssues.join('\n'), /无法核验远端.*main/)
})
test('拉取按环境选择双端，优先端失败时回退，不覆盖非快进分歧', t => {
  const f = fixture(t)
  const source = f.sources.business_agents.url
  const mirror = join(f.temp, 'github-business')
  execFileSync('git', ['clone', '-q', source, mirror])
  git(mirror, 'config', 'user.name', 'Repository Test')
  git(mirror, 'config', 'user.email', 'test@example.invalid')
  const business = join(f.root, repositoryPaths.business_agents)
  git(business, 'remote', 'add', 'github', mirror)
  const repo = f.sources.business_agents
  repo.url = mirror
  repo.internal_url = source
  const configPath = join(f.root, '.hep-lab/sources.json')
  writeFileSync(configPath, JSON.stringify({ repositories: f.sources }))
  git(f.root, 'add', '.hep-lab/sources.json')
  git(f.root, 'commit', '-qm', 'configure mirrors')
  const interfaces = t.mock.method(os, 'networkInterfaces', () => ({}))
  git(business, 'config', 'user.email', 'outside@example.invalid')
  assert.equal(pullRepositories(f.root, true).results.at(-1).remote, 'github')
  interfaces.mock.mockImplementation(() => ({ eth0: [{ address: '172.16.1.10', family: 'IPv4', internal: false }] }))
  assert.equal(pullRepositories(f.root, true).results.at(-1).remote, 'gitlab')
  assert.equal(git(business, 'config', 'user.email'), 'outside@example.invalid')

  writeFileSync(join(source, 'internal.txt'), 'internal\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'internal advance')
  const internal = pullRepositories(f.root).results.at(-1)
  assert.equal(internal.ok, true)
  assert.equal(internal.remote, 'gitlab')
  assert.equal(commit(business), commit(source))
  for (const path of [f.root, ...Object.values(repositoryPaths).map(name => join(f.root, name))]) assert.equal(git(path, 'config', '--local', 'user.email'), 'luopeng@123.com')

  // GitHub 可连通但历史分歧，不能静默改用 GitLab 把这次拉取报告为成功。
  writeFileSync(join(mirror, 'outside.txt'), 'outside\n')
  git(mirror, 'add', '.')
  git(mirror, 'commit', '-qm', 'outside advance')
  interfaces.mock.mockImplementation(() => ({}))
  const divergent = pullRepositories(f.root).results.at(-1)
  assert.equal(divergent.ok, false)
  assert.equal(commit(business), commit(source))

  git(business, 'remote', 'set-url', 'github', join(f.temp, 'unavailable'))
  repo.url = join(f.temp, 'unavailable')
  writeFileSync(configPath, JSON.stringify({ repositories: f.sources }))
  const fallback = pullRepositories(f.root).results.at(-1)
  assert.equal(fallback.ok, true)
  assert.equal(fallback.remote, 'gitlab')
  assert.equal(commit(business), commit(source))
})
