import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { names, repositoryPaths, repositoryPathsForLayout, gitCommandArgs } from '../tools/hep-lab-space.mts'
import { listRepositories, pullRepositories } from '../tools/hep-lab-repos.mts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'

const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = path => git(path, 'rev-parse', 'HEAD')
const setupGit = path => {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-b', 'main')
  git(path, 'config', 'user.name', 'Repository Test')
  git(path, 'config', 'user.email', 'test@example.invalid')
}

test('下载代理经统一环境入口覆盖 GitHub SSH 下载，保持远端及内网地址', t => {
  const path = temporaryDirectory(t, 'hep-git-proxy-')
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

function fixture(t, plugins = false) {
  const temp = temporaryDirectory(t, 'hep-repos-test-')
  const sourceRoot = join(temp, 'sources'), rootSource = join(sourceRoot, 'hep-lab')
  mkdirSync(sourceRoot)

  const paths = plugins ? repositoryPathsForLayout(3, true) : repositoryPaths
  const repositorySources = {}
  for (const [key, path] of Object.entries(paths)) {
    const name = basename(path)
    const source = join(sourceRoot, name)
    setupGit(source)
    writeFileSync(join(source, 'README.md'), `${name}\n`)
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'initial')
    repositorySources[key] = { url: source, ref: 'main', commit: commit(source) }
  }

  setupGit(rootSource)
  mkdirSync(join(rootSource, '.hep'), { recursive: true })
  writeFileSync(join(rootSource, '.gitignore'), `${Object.values(paths).map(name => `/${name}/`).join('\n')}\n`)
  writeFileSync(join(rootSource, 'AGENTS.md'), 'test context\n')
  writeFileSync(join(rootSource, '.hep/sources.json'), JSON.stringify({ schema_version: 1, mode: 'symlink',
    ...(plugins && { directory_layout_version: 3 }), repositories: repositorySources, skills: [] }, null, 2) + '\n')
  git(rootSource, 'add', '.')
  git(rootSource, 'commit', '-qm', 'initial')

  const root = join(temp, 'lab')
  execFileSync('git', ['clone', '-q', rootSource, root])
  mkdirSync(join(root, 'manager-workspace'))
  for (const [key, path] of Object.entries(paths)) execFileSync('git', ['clone', '-q', repositorySources[key].url, join(root, path)])
  git(join(root, paths.business_agents), 'remote', 'rename', 'origin', 'gitlab')
  return { temp, root, paths, sources: repositorySources }
}

test('show 暴露控制仓和已登记子仓的远程地址与当前提交', t => {
  const f = fixture(t)
  const result = listRepositories(f.root)
  assert.equal(result.length, 5)
  assert.deepEqual(result.map(item => item.name), ['hep-lab', ...Object.values(names)])
  assert.deepEqual(result.map(item => item.path), [f.root, ...Object.values(repositoryPaths).map(path => join(f.root, path))])
  assert.ok(result.every(item => item.url && item.commit && item.branch === 'main' && !item.dirty && !item.error))
  const preview = pullRepositories(f.root, true)
  const alreadyCurrent = preview.results.find(item => item.name === names.business_agents)
  assert.equal(alreadyCurrent.action, 'already-current')
  assert.equal(alreadyCurrent.remote, 'gitlab')
  assert.equal(alreadyCurrent.commit, alreadyCurrent.target_commit)
  const cli = spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'show', '--root', f.root, '--json'], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(JSON.parse(cli.stdout).length, 5)
})

test('pull 只快进跟踪分支，保持锁定快照和未提交工作树', t => {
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
  assert.equal(preview.results.find(item => item.name === names.platform).action, 'skip')
  assert.equal(commit(detached), f.sources.platform.commit)
  writeFileSync(join(source, 'latest.txt'), 'latest\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'latest')
  const second = pullRepositories(f.root)
  assert.equal(second.ok, true)
  assert.equal(second.results.find(item => item.name === names.data).action, 'fetched-not-applied')
  assert.equal(second.results.find(item => item.name === names.platform).action, 'skip')
  assert.equal(commit(detached), f.sources.platform.commit)
  assert.equal(pullRepositories(f.root, false, undefined, 'main').ok, false)
  assert.equal(commit(detached), f.sources.platform.commit)
  assert.equal(git(detached, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD')
  assert.equal(second.results.find(item => item.name === names.business_agents).action, 'pulled')
  git(detached, 'switch', 'main')
  assert.equal(pullRepositories(f.root).ok, true)
  assert.equal(commit(detached), commit(platformSource))
  assert.equal(existsSync(dirtyPath), true)
  assert.equal(commit(join(f.root, repositoryPaths.data)), f.sources.data.commit)
  assert.equal(commit(join(f.root, repositoryPaths.business_agents)), commit(source))
})

test('pull --ref 核对并拉取旧布局同名功能分支，保留已包含远端的本地提交', t => {
  const f = fixture(t), branch = 'feat/PLATFORM-pull-branch'
  const targets = listRepositories(f.root)
  const pull = (...args) => spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'pull', '--root', f.root,
    '--json', '--ref', branch, ...args], { encoding: 'utf8' })
  for (const { path, url } of targets) {
    git(path, 'switch', '-c', branch)
    git(url, 'switch', '-c', branch)
    const remote = git(path, 'remote')
    git(path, 'fetch', '--quiet', remote)
    git(path, 'branch', '--set-upstream-to', remote + '/' + branch)
    writeFileSync(join(url, 'branch-update.txt'), 'feature update\n')
    git(url, 'add', 'branch-update.txt')
    git(url, 'commit', '-qm', 'advance feature branch')
  }

  const preview = pull('--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).results.filter(item => item.action === 'would-pull').length, 5)
  assert.ok(targets.every(item => commit(item.path) === item.commit))
  const result = pull()
  assert.equal(result.status, 0, result.stderr)
  for (const { path, url } of targets) {
    assert.equal(git(path, 'branch', '--show-current'), branch)
    assert.equal(commit(path), commit(url))
  }
  assert.ok(listRepositories(f.root).every(item => item.upstreamCommit === item.commit))

  const { path, url } = targets.at(-1)
  writeFileSync(join(path, 'local.txt'), 'local commit\n')
  git(path, 'add', 'local.txt')
  git(path, 'commit', '-qm', 'keep local feature work')
  const localCommit = commit(path)
  for (const mode of [['--dry-run'], []]) {
    const ahead = pull(...mode)
    assert.equal(ahead.status, 0, ahead.stderr)
    const observed = JSON.parse(ahead.stdout).results.at(-1)
    assert.equal(observed.action, 'already-current')
    assert.equal(observed.target_commit, commit(url))
    assert.equal(commit(path), localCommit)
  }

  git(path, 'switch', 'main')
  const before = commit(path)
  const wrongBranch = pull()
  assert.equal(wrongBranch.status, 1, wrongBranch.stderr)
  assert.match(JSON.parse(wrongBranch.stdout).results.at(-1).message, /当前分支为 main/)
  assert.equal(git(path, 'branch', '--show-current'), 'main')
  assert.equal(commit(path), before)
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
  assert.equal(result.action, 'skip')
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
test('交付检查按显式功能分支核对旧布局的实时远端提交', t => {
  const f = fixture(t)
  const branch = 'feat/PLATFORM-v44'
  const paths = listRepositories(f.root)
  for (const { path, url: origin } of paths) {
    git(origin, 'branch', branch)
    git(path, 'checkout', '-qb', branch)
  }
  const check = () => spawnSync(process.execPath, [
    resolve('tools/hep-lab-repos.mts'), 'status', '--root', f.root, '--check', '--ref', branch, '--json',
  ], { encoding: 'utf8' })
  const result = check()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).map(item => [item.checkedRef, item.remoteCommit]),
    paths.map(item => [branch, commit(item.path)]))
  git(f.sources.business_agents.url, 'branch', '-D', branch)
  const missing = check()
  assert.equal(missing.status, 1, missing.stderr)
  const business = JSON.parse(missing.stdout).find(item => item.name === names.business_agents)
  assert.equal(business.remoteCommit, null)
  assert.match(business.checkIssues.join(' '), /无法核验远端/)
})

test('交付检查沿用配置的 SSH 远端，即使工作区启用了 HTTPS 下载代理', t => {
  const f = fixture(t)
  const source = git(f.root, 'remote', 'get-url', 'origin')
  const transport = join(f.temp, 'ssh-repository-fixture')
  writeFileSync(transport, '#!/bin/sh\nexec git-upload-pack "$TEST_REMOTE_SOURCE"\n', { mode: 0o700 })
  git(f.root, 'remote', 'set-url', 'origin', 'git@github.com:wr5912/hep-lab.git')
  const env = { ...process.env, GIT_SSH: transport, GIT_SSH_VARIANT: 'simple',
    HEP_DOWNLOAD_PROXY: 'http://127.0.0.1:1', TEST_REMOTE_SOURCE: source }
  delete env.GIT_SSH_COMMAND
  const result = spawnSync(process.execPath, [
    resolve('tools/hep-lab-repos.mts'), 'status', '--root', f.root, '--check', '--json',
  ], { encoding: 'utf8', env })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(JSON.parse(result.stdout).find(item => item.key === 'workspace').remoteCommit, commit(source))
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
  const configPath = join(f.root, '.hep/sources.json')
  writeFileSync(configPath, JSON.stringify({ repositories: f.sources }))
  git(f.root, 'add', '.hep/sources.json')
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
  assert.equal(git(business, 'config', '--local', 'user.email'), 'outside@example.invalid')
  for (const path of [f.root, ...Object.values(repositoryPaths).map(name => join(f.root, name))].filter(path => path !== business)) {
    assert.equal(git(path, 'config', '--local', '--get-regexp', '^user[.]|^remote[.]origin[.]url').includes('user.email'), false)
  }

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

function advance(source, path) {
  const file = join(source, path)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, 'remote\n')
  git(source, 'add', '-f', '--', path)
  git(source, 'commit', '-qm', 'advance')
}

for (const [local, incoming, late] of [
  ['my-local.txt', 'my-local.txt', false],
  ['private/note', 'private', false],
  ['private/note', 'private/note', false],
  ['private', 'private/note', false],
  ['my-local.txt', 'my-local.txt', true],
]) {
  test(`忽略冲突 ${local} → ${incoming}${late ? '（预览后创建）' : ''} 保留 HEAD、索引和文件`, t => {
    const f = fixture(t), path = join(f.root, repositoryPaths.platform)
    advance(f.sources.platform.url, incoming)
    writeFileSync(join(path, '.git/info/exclude'), 'my-local.txt\nprivate\n')
    if (late) assert.equal(pullRepositories(f.root, true).ok, true)
    mkdirSync(join(path, local, '..'), { recursive: true })
    writeFileSync(join(path, local), 'local-private\n')
    const before = [commit(path), git(path, 'ls-files', '-s'), git(path, 'hash-object', '--', local)]
    const preview = late ? null : pullRepositories(f.root, true).results[1]
    const actual = pullRepositories(f.root).results[1]
    const after = [commit(path), git(path, 'ls-files', '-s'), existsSync(join(path, local)) ? git(path, 'hash-object', '--', local) : 'lost']
    t.diagnostic(JSON.stringify({ local, incoming, late, before, after, ok: actual.ok }))
    assert.deepEqual(after, before)
    for (const item of [preview, actual].filter(Boolean)) {
      assert.equal(item.ok, false)
      assert.ok(item.message.includes(incoming))
      assert.doesNotMatch(item.message, /local-private/)
    }
    assert.equal(readFileSync(join(path, local), 'utf8'), 'local-private\n')
  })
}

test('分支无上游、上游指向陌生来源或个人分支时均保留本地提交', t => {
  const f = fixture(t), path = join(f.root, repositoryPaths.platform)
  const before = commit(path)
  advance(f.sources.platform.url, 'new.txt')
  git(path, 'branch', '--unset-upstream')
  assert.equal(pullRepositories(f.root).results[1].ok, false)
  assert.equal(commit(path), before)
  git(path, 'remote', 'add', 'other', f.sources.data.url)
  git(path, 'fetch', 'other')
  git(path, 'branch', '--set-upstream-to=other/main')
  assert.equal(pullRepositories(f.root).results[1].ok, false)
  assert.equal(commit(path), before)
  git(path, 'switch', '-c', 'personal')
  assert.equal(pullRepositories(f.root).results[1].action, 'skip')
  assert.equal(commit(path), before)
})

test('按需接入的业务插件仓只按显式预览同步，拒绝平台命名空间和远端漂移', t => {
  const f = fixture(t)
  const source = join(f.temp, 'business-plugin-origin'), relative = 'manager-workspace/dsh-business-plugins'
  const plugins = join(f.root, relative), pkg = 'packages/ops/fixture'
  setupGit(source)
  mkdirSync(join(source, pkg), { recursive: true })
  writeFileSync(join(source, 'pnpm-workspace.yaml'), 'packages: [packages/*/*]\n')
  writeFileSync(join(source, 'pnpm-lock.yaml'), JSON.stringify({ importers: { [pkg]: {} } }))
  writeFileSync(join(source, pkg, 'index.mjs'), 'export const fixture = true\n')
  const writeManifest = (scope, version) => {
    writeFileSync(join(source, pkg, 'package.json'), JSON.stringify({ name: scope + '/fixture', version, exports: './index.mjs' }))
    git(source, 'add', '.')
    git(source, 'commit', '-qm', version)
  }
  writeManifest('@hep-business', '1.0.0')
  const initial = commit(source)
  git(f.root, 'clone', '-q', source, plugins)
  const data = join(f.root, repositoryPaths.data), business = join(f.root, repositoryPaths.business_agents)
  mkdirSync(join(data, 'config'))
  writeFileSync(join(data, 'config/repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [
    { id: 'dsh-business-plugins', url: source, path: '../dsh-business-plugins', ref: 'main', base_ref: 'main', base_commit: initial },
  ] }))
  const command = (...args) => spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'pull', '--root', f.root,
    '--json', '--business-plugins', ...args], { encoding: 'utf8' })
  assert.match(command().stderr, /先预览/)
  assert.equal(listRepositories(f.root).length, 5)
  const other = [commit(f.root), commit(data), commit(business)]
  writeManifest('@hep-platform', '1.0.1')
  assert.match(JSON.parse(command('--dry-run').stdout).results[0].message, /业务插件包名称或依赖锁无效/)
  assert.equal(commit(plugins), initial)
  writeManifest('@hep-business', '1.0.2')
  const plan = join(f.temp, 'plugin-preview.json')
  const preview = () => {
    const result = command('--dry-run')
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.deepEqual(JSON.parse(result.stdout).results.map(row => [row.key, row.action]), [['business_plugins', 'would-pull']])
    writeFileSync(plan, result.stdout)
  }
  preview()
  writeManifest('@hep-business', '1.0.3')
  assert.match(JSON.parse(command('--from-preview', plan).stdout).results[0].message, /预览后远端来源或目标提交已变化/)
  assert.equal(commit(plugins), initial)
  preview()
  assert.equal(command('--from-preview', plan).status, 0)
  assert.equal(commit(plugins), commit(source))
  assert.deepEqual([commit(f.root), commit(data), commit(business)], other)
})

test('按预览同步时保留已变化的远端，重新确认后仅快进已确认的仓库', t => {
  const f = fixture(t)
  const path = join(f.root, repositoryPaths.business_agents), source = f.sources.business_agents.url
  const before = [commit(path), git(path, 'ls-files', '-s')]
  const cli = (...args) => spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'pull', '--root', f.root, '--json', ...args],
    { encoding: 'utf8' })
  const plan = join(f.temp, 'preview.json')
  const preview = () => {
    const result = cli('--dry-run')
    assert.equal(result.status, 0, result.stderr)
    writeFileSync(plan, result.stdout)
  }
  advance(source, 'first.txt')
  preview()
  advance(source, 'second.txt')
  const stale = cli('--from-preview', plan)
  assert.equal(stale.status, 1)
  assert.match(JSON.parse(stale.stdout).results.at(-1).message, /预览后远端来源或目标提交已变化/)
  assert.deepEqual([commit(path), git(path, 'ls-files', '-s')], before)
  preview()
  const confirmed = cli('--from-preview', plan)
  assert.equal(confirmed.status, 0, confirmed.stderr)
  const moved = JSON.parse(confirmed.stdout).results.filter(item => item.action === 'pulled')
  assert.deepEqual(moved.map(item => item.name), [names.business_agents])
  assert.equal(commit(path), commit(source))
})

test('七仓确认只接收当前来源清单的完整预览，并快进两个插件仓各自的提交', t => {
  const f = fixture(t, true)
  const pluginKeys = ['platform_plugins', 'business_plugins']
  const before = listRepositories(f.root).map(item => item.commit)
  for (const key of pluginKeys) advance(f.sources[key].url, 'update.txt')
  const cli = (...args) => spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'pull', '--root', f.root, '--json', ...args],
    { encoding: 'utf8' })
  const preview = cli('--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  const plan = JSON.parse(preview.stdout)
  assert.equal(plan.results.length, 7)
  assert.deepEqual(plan.results.filter(item => item.action === 'would-pull').map(item => item.key), pluginKeys)

  const path = join(f.temp, 'preview.json')
  const rows = plan.results
  for (const invalid of [rows.slice(0, -1), [...rows.slice(0, -1), rows.at(-2)],
    rows.map(row => row.key === 'business_plugins' ? { ...row, path: join(f.root, f.paths.platform_plugins) } : row)]) {
    writeFileSync(path, JSON.stringify({ ...plan, results: invalid }))
    const rejected = cli('--from-preview', path)
    assert.equal(rejected.status, 1, rejected.stderr)
    assert.deepEqual(listRepositories(f.root).map(item => item.commit), before)
  }
  writeFileSync(path, preview.stdout)
  const confirmed = cli('--from-preview', path)
  assert.equal(confirmed.status, 0, confirmed.stderr)
  const result = JSON.parse(confirmed.stdout).results
  assert.deepEqual(result.filter(item => item.action === 'pulled').map(item => item.key), pluginKeys)
  assert.deepEqual(result.slice(0, 5).map(item => item.commit), before.slice(0, 5))
  for (const key of pluginKeys) assert.equal(commit(join(f.root, f.paths[key])), commit(f.sources[key].url))
})

test('七仓来源锁在正常冻结及仅刷新来源时更新两套仓库引用', t => {
  const f = fixture(t, true), path = join(f.root, '.hep/workspace.lock.yaml')
  const pluginSources = {
    platform: { scope: '@hep-platform' }, business: { scope: '@hep-business' },
    consumers: { platform: ['@hep-platform/shared'], management: [] }, publicPlatformPackages: ['@hep-platform/shared'],
    tags: Object.fromEntries(['platform', 'business'].map(domain => [domain, { tag: 'plugins-v1.0.0',
      objectId: 'a'.repeat(40), manifestSha256: 'b'.repeat(64), commit: commit(join(f.root, f.paths[`${domain}_plugins`])) }])),
    published: [{ name: '@hep-platform/shared', version: '1.0.0', sha256: 'f'.repeat(64), domain: 'platform' }],
  }
  const planPath = join(f.root, f.paths.platform, 'packages/tooling/hep-deploy/release-config.mts')
  mkdirSync(join(planPath, '..'), { recursive: true })
  writeFileSync(planPath, "export function releasePlan(_program, _data, environment) { return { environment, arch: 'amd64' } }\n")
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, environment: 'lab', pluginSources }))
  const cli = (...args) => spawnSync(process.execPath, [resolve('tools/package.mts'), 'lock', '--root', f.root, ...args], { encoding: 'utf8' })
  const check = lock => {
    assert.equal(lock.directoryLayoutVersion, 3)
    assert.equal(Object.keys(lock.repositories).length, 7)
    for (const domain of ['platform', 'business']) {
      const key = `${domain}_plugins`, info = lock.repositories[key]
      assert.equal(info.commit, commit(join(f.root, f.paths[key])))
      assert.deepEqual(lock.pluginSources[domain], { scope: pluginSources[domain].scope, commit: info.commit, origin: info.url, path: info.path })
    }
    assert.deepEqual(lock.pluginSources.consumers, pluginSources.consumers)
    assert.deepEqual(lock.pluginSources.publicPlatformPackages, pluginSources.publicPlatformPackages)
    assert.deepEqual(lock.pluginSources.tags, pluginSources.tags)
    assert.deepEqual(lock.pluginSources.published, pluginSources.published)
  }
  const frozen = cli('--environment', 'lab')
  assert.equal(frozen.status, 0, frozen.stderr)
  const original = readFileSync(path, 'utf8')
  check(JSON.parse(original))
  advance(join(f.root, f.paths.business_plugins), 'updated.txt')
  const preview = cli('--sources-only', '--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  check(JSON.parse(preview.stdout))
  assert.equal(readFileSync(path, 'utf8'), original)
  const updated = cli('--sources-only')
  assert.equal(updated.status, 0, updated.stderr)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), JSON.parse(preview.stdout))
})

test('fetch 失败保留两名开发者的本地身份', t => {
  const f = fixture(t)
  t.mock.method(os, 'networkInterfaces', () => ({ eth0: [{ address: '172.16.3.42', family: 'IPv4', internal: false }] }))
  const paths = [repositoryPaths.data, repositoryPaths.platform].map(p => join(f.root, p))
  for (const [i, path] of paths.entries()) {
    git(path, 'config', 'user.name', 'Developer ' + i)
    git(path, 'config', 'user.email', `developer-${i}@example.invalid`)
    git(path, 'config', 'remote.origin.uploadpack', 'false')
  }
  assert.equal(pullRepositories(f.root).ok, false)
  for (const [i, path] of paths.entries()) {
    assert.equal(git(path, 'config', '--local', 'user.name'), 'Developer ' + i)
    assert.equal(git(path, 'config', '--local', 'user.email'), `developer-${i}@example.invalid`)
  }
})

test('reference 只读取指定控制提交的锁，按来源补取缺失对象并保留工作树和引用', t => {
  const { root, paths, sources } = fixture(t, true)
  const local = join(root, paths.platform), remote = sources.platform.url
  const refs = () => git(local, 'show-ref')
  const before = refs(), initial = commit(local)
  const file = join(local, 'README.md')
  writeFileSync(file, '本地改动')
  git(remote, 'switch', '-c', 'other')
  writeFileSync(join(remote, 'README.md'), '锁定的内容')
  git(remote, 'commit', '-am', 'pinned')
  const pin = commit(remote)
  const repositories = { workspace: { path: '.', commit: commit(root) } }
  for (const [key, path] of Object.entries(paths)) repositories[key] = { path, ...sources[key] }
  repositories.platform.commit = pin
  const save = () => {
    writeFileSync(join(root, '.hep/workspace.lock.yaml'), JSON.stringify({ schemaVersion: 2, directoryLayoutVersion: 3, repositories }))
    git(root, 'add', '.hep/workspace.lock.yaml')
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'lock')
    return commit(root)
  }
  const reference = save()
  repositories.platform.url = sources.data.url
  const invalid = save()
  const run = (ref, ...args) => spawnSync(process.execPath, [resolve('tools/hep-lab-repos.mts'), 'reference', '--root', root,
    '--json', '--ref', ref, ...args], { encoding: 'utf8' })
  const rejected = run(invalid, '--fetch')
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /platform.*来源/)
  const missing = run(reference)
  assert.equal(missing.status, 1, missing.stderr)
  assert.equal(JSON.parse(missing.stdout).results.find(row => row.key === 'platform').available, false)
  const fetched = run(reference.slice(0, 10), '--fetch')
  assert.equal(fetched.status, 0, fetched.stderr || fetched.stdout)
  const report = JSON.parse(fetched.stdout)
  assert.equal(report.control, reference)
  assert.equal(report.results.length, 6)
  assert.deepEqual(report.results.filter(row => row.fetched), [
    { key: 'platform', path: local, commit: pin, head: initial, dirty: true, available: true, fetched: true },
  ])
  assert.equal(git(local, 'show', pin + ':README.md'), '锁定的内容')
  assert.equal(readFileSync(file, 'utf8'), '本地改动')
  assert.equal(refs(), before)
  assert.equal(commit(local), initial)
  assert.equal(commit(root), invalid)
  assert.equal(run(reference).status, 0)
})
