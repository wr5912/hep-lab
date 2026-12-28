import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { writePluginSource } from './plugin-publication-fixture.mjs'

const root = resolve(import.meta.dirname, '..')
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const hash = value => createHash('sha256').update(value).digest('hex')
const executable = (path, body) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}
const systemCommand = (name, required = true) => {
  const result = spawnSync('/bin/bash', ['-c', 'command -v -- "$1"', 'fixture', name], { encoding: 'utf8' })
  if (required) assert.equal(result.status, 0, `测试宿主缺少 ${name}: ${result.stderr}`)
  return result.stdout.trim()
}
const realPython = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON
assert.ok(realPython && existsSync(realPython), '请通过 tools/with-env.sh node --test 或 workspace test smoke 加载统一 Python 环境后运行')

function snapshot(path) {
  if (!existsSync(path)) return null
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return { link: readlinkSync(path), mode: stat.mode }
  if (stat.isDirectory()) return Object.fromEntries(readdirSync(path).sort().map(name => [name, snapshot(join(path, name))]))
  return { sha256: hash(readFileSync(path)), mode: stat.mode }
}

function fixture(t) {
  const directory = temporaryDirectory(t, 'hep bootstrap ')
  const lab = join(directory, 'fresh lab'), home = join(directory, 'home'), systemBin = join(directory, 'system/bin')
  for (const path of [lab, home, systemBin]) mkdirSync(path, { recursive: true })
  // 使用实际控制入口及其模块，子仓刻意保持不存在。
  cpSync(join(root, 'tools'), join(lab, 'tools'), { recursive: true })
  writeFileSync(join(lab, 'AGENTS.md'), 'bootstrap fixture\n')
  writeFileSync(join(home, 'user-file'), '应保留的用户文件\n')
  for (const name of ['bash', 'sh', 'dirname', 'basename', 'uname', 'mkdir', 'mktemp', 'rm', 'mv', 'cp', 'chmod', 'ln', 'cat', 'tar', 'gzip', 'sha256sum', 'curl', 'wget', 'git', 'sed', 'awk', 'grep', 'head', 'tail', 'cut', 'tr', 'find', 'sort', 'readlink', 'sleep', 'date', 'wc', 'touch', 'rmdir', 'flock']) {
    const command = systemCommand(name, !['curl', 'wget'].includes(name))
    if (command) symlinkSync(command, join(systemBin, name))
  }
  assert.ok(existsSync(join(systemBin, 'curl')) || existsSync(join(systemBin, 'wget')), '分发夹具需要已有 curl 或 wget')
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(?:HEP_|HARNESS_|DSH_|PYTHON|NODE_|PNPM|npm_)/.test(key) || /^(?:https?|all|no)_proxy$/i.test(key)) delete env[key]
  }
  Object.assign(env, { HOME: home, XDG_CACHE_HOME: join(home, '.cache'), PATH: systemBin, HEP_LAB_ROOT: lab,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' })
  return { directory, lab, home, systemBin, env }
}

async function run(t, f, script, env = {}) {
  const child = spawn('/bin/bash', ['-c', script], { cwd: f.lab, env: { ...f.env, ...env }, detached: true,
    stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = '', timedOut = false, closed = false
  child.stdout.on('data', value => { stdout += value })
  child.stderr.on('data', value => { stderr += value })
  const stop = () => { try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error } }
  const timer = setTimeout(() => { timedOut = true; stop() }, 20_000)
  t.after(() => { clearTimeout(timer); if (!closed) stop() })
  const [status, signal] = await new Promise((done, reject) => {
    child.once('error', reject)
    child.once('close', (code, cause) => { closed = true; done([code, cause]) })
  }).finally(() => clearTimeout(timer))
  assert.equal(timedOut, false, `bootstrap 超时\n${stderr}`)
  return { status, signal, stdout, stderr }
}

function archive(f, kind, { stampDirectory = false } = {}) {
  const staging = join(f.directory, `${kind}-archive`)
  const top = kind === 'node' ? 'node-v24.22.3-linux-x64' : 'python'
  const binary = join(staging, top, 'bin', kind === 'node' ? 'node' : 'python3')
  const actual = kind === 'node' ? process.execPath : realPython
  executable(binary, `exec ${quote(actual)} "$@"`)
  if (stampDirectory) mkdirSync(join(staging, top, '.bootstrap-sha256'))
  const path = join(f.directory, `${kind}.tar.gz`)
  const result = spawnSync(systemCommand('tar'), ['-czf', path, '-C', staging, top], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const content = readFileSync(path)
  return { content, sha256: hash(content) }
}

async function distribution(t, f) {
  const node = archive(f, 'node'), python = archive(f, 'python')
  const requests = [], responses = new Map([['/node.tar.gz', node.content], ['/python.tar.gz', python.content]])
  const server = createServer((request, response) => {
    requests.push(request.url)
    const body = responses.get(request.url)
    if (body === undefined) { response.writeHead(503); response.end('fixture distribution unavailable'); return }
    if (body === null) { response.destroy(); return }
    response.end(body)
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const value = { node, python, requests, responses, base }
  metadata(f, value)
  return value
}

async function downloadProxy(t, distribution) {
  const requests = []
  const server = createServer((request, response) => {
    requests.push(request.url)
    let target
    try { target = new URL(request.url) } catch { response.writeHead(400); response.end('absolute proxy URL required'); return }
    const body = target.hostname === 'hep-bootstrap.invalid' ? distribution.responses.get(target.pathname) : undefined
    if (!body) { response.writeHead(502); response.end('fixture proxy denied destination'); return }
    response.end(body)
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { requests, url: `http://127.0.0.1:${server.address().port}` }
}

function metadata(f, server, overrides = {}) {
  const lines = []
  for (const [kind, version] of [['node', '24.22.3'], ['python', '3.12.11']]) {
    const prefix = `HEP_BOOTSTRAP_${kind.toUpperCase()}`
    lines.push(`${prefix}_VERSION=${quote(version)}`)
    for (const arch of ['X64', 'ARM64']) {
      lines.push(`${prefix}_${arch}_URL=${quote(overrides[kind]?.url ?? `${server.base}/${kind}.tar.gz`)}`)
      if (overrides[kind]?.fallbackUrl) lines.push(`${prefix}_${arch}_FALLBACK_URL=${quote(overrides[kind].fallbackUrl)}`)
      lines.push(`${prefix}_${arch}_SHA256=${quote(overrides[kind]?.sha256 ?? server[kind].sha256)}`)
    }
  }
  // 仅替换分发元数据；环境选择、校验、安装、缓存逻辑来自真实源码。
  writeFileSync(join(f.lab, 'tools/bootstrap-versions.sh'), lines.join('\n') + '\n')
}

const cachePath = (f, kind) => join(f.lab, '.hep/toolchain', kind, kind === 'node' ? '24.22.3' : '3.12.11', `linux-${process.arch}`, 'bin', kind === 'node' ? 'node' : 'python3')
function selection(result, node, python) {
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.deepEqual([value.node, value.harnessNode, value.python, value.harnessPython, value.active], [node, node, python, python, '1'])
  return value
}

function sourceProbe() {
  return `set -e\nsource tools/hep-env.sh\n"$HEP_NODE" -e 'console.log(JSON.stringify({node:process.env.HEP_NODE,python:process.env.HEP_PYTHON,harnessNode:process.env.HARNESS_NODE,harnessPython:process.env.HARNESS_PYTHON,active:process.env.HEP_ENV_ACTIVE,path:process.env.PATH}))'`
}

const proxyVariables = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY', 'HEP_DOWNLOAD_PROXY']
const proxyProbe = `console.log(JSON.stringify({node:process.env.HEP_NODE,python:process.env.HEP_PYTHON,proxy:${JSON.stringify(proxyVariables)}.map(key=>process.env[key]??null)}))`

function repositories(f) {
  const repositories = {}
  const paths = { platform: 'harness-engineering-platform', data: 'harness-engineering-platform-data',
    platform_manager_dsh_home: 'platform-manager-dsh-home', business_agents: 'manager-workspace/business-agents',
    platform_plugins: 'dsh-platform-plugins', business_plugins: 'manager-workspace/dsh-business-plugins' }
  const git = (path, ...args) => {
    const result = spawnSync(systemCommand('git'), ['-c', 'core.hooksPath=/dev/null', '-C', path, ...args], {
      env: { ...f.env, GIT_AUTHOR_NAME: 'Bootstrap Test', GIT_AUTHOR_EMAIL: 'bootstrap@example.invalid',
        GIT_COMMITTER_NAME: 'Bootstrap Test', GIT_COMMITTER_EMAIL: 'bootstrap@example.invalid' }, encoding: 'utf8' })
    assert.equal(result.status, 0, `${args[0]}: ${result.stderr}`)
    return result.stdout.trim()
  }
  for (const key of Object.keys(paths)) {
    const path = join(f.directory, 'sources', key)
    mkdirSync(path, { recursive: true })
    git(path, 'init', '-b', 'main')
    writeFileSync(join(path, 'AGENTS.md'), 'fixture development\n')
    writeFileSync(join(path, 'README.md'), 'fixture source\n')
    const ignore = join(root, paths[key], '.gitignore')
    if (existsSync(ignore)) cpSync(ignore, join(path, '.gitignore'))
    if (key === 'platform') {
      mkdirSync(join(path, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
      for (const file of ['packages/tooling/hep-deploy/platform-support/runtime-env.sh', 'apps/cli/package.json',
        'apps/cli/paths.mts', 'packages/host/hep-context/package.json', 'packages/host/hep-context/contracts',
        'packages/host/hep-context/resources/directory-layout.json', 'packages/host/hep-context/resources/plugin-catalog.json',
        'packages/tooling/hep-deploy/layout/allocate-command-temporary.mts', 'packages/tooling/hep-deploy/layout/temporary-gc.mts']) {
        const target = join(path, file)
        mkdirSync(dirname(target), { recursive: true })
        cpSync(join(root, 'harness-engineering-platform', file), target, { recursive: true })
      }
      cpSync(join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/bin'), join(path, 'packages/tooling/hep-deploy/platform-support/bin'), { recursive: true })
      const checker = new URL('../harness-engineering-platform/scripts/check/plugin-sources.mts', import.meta.url)
      mkdirSync(join(path, 'scripts/check'), { recursive: true })
      writeFileSync(join(path, 'scripts/check/plugin-sources.mts'), `export { verifyPluginSources } from ${JSON.stringify(checker.href)}\n`)
    }
    if (key.endsWith('_plugins')) writePluginSource(path, key.split('_')[0])
    git(path, 'add', '.')
    git(path, 'commit', '-qm', '创建测试来源')
    repositories[key] = { url: path, ref: 'main', commit: git(path, 'rev-parse', 'HEAD') }
  }
  mkdirSync(join(f.lab, '.hep'), { recursive: true })
  cpSync(join(root, '.gitignore'), join(f.lab, '.gitignore'))
  git(f.lab, 'init', '-b', 'main')
  git(f.lab, 'remote', 'add', 'origin', f.lab)
  writeFileSync(join(f.lab, '.hep/sources.json'), JSON.stringify({ schema_version: 1, directory_layout_version: 3, repositories, skills: [] }))
  git(f.lab, 'add', '.gitignore', 'AGENTS.md', '.hep/sources.json')
  git(f.lab, 'commit', '-qm', '固定七仓来源')
  const locked = Object.fromEntries(Object.entries(repositories).map(([key, repo]) => [key, { ...repo, path: paths[key] }]))
  locked.workspace = { path: '.', url: f.lab, commit: git(f.lab, 'rev-parse', 'HEAD') }
  const pin = domain => {
    const { path, commit, url: origin } = locked[`${domain}_plugins`]
    return { path, origin, commit, scope: `@hep-${domain}` }
  }
  writeFileSync(join(f.lab, '.hep/workspace.lock.yaml'), JSON.stringify({ schemaVersion: 1, directoryLayoutVersion: 3,
    repositories: locked, pluginSources: { platform: pin('platform'), business: pin('business'), publicPlatformPackages: ['@hep-platform/fixture'] } }))
  return { repositories, paths, git }
}

test('bootstrap helper 仅 source 不下载，兼容探针无输出且隔离 Python 环境污染', async t => {
  const f = fixture(t), server = await distribution(t, f)
  const imported = await run(t, f, 'source tools/bootstrap-runtime.sh')
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(imported.stdout, '')
  const node = executable(join(f.directory, 'probe-node'), `exec ${quote(process.execPath)} "$@"`)
  const python = executable(join(f.directory, 'probe-python'), `exec ${quote(realPython)} "$@"`)
  const rejectedNodeVersions = ['18.20.0', '24.22.2', '25.9.0', '26.13.0']
  const rejectedNodes = rejectedNodeVersions.map(version => executable(join(f.directory, `probe-node-${version}`), `printf "v${version}\\n"`))
  const acceptedNodeVersions = ['24.22.3', '26.13.1', '27.0.0']
  const acceptedNodes = acceptedNodeVersions.map(version => executable(join(f.directory, `probe-node-${version}`), `printf "v${version}\\n"`))
  const oldPython = executable(join(f.directory, 'probe-old-python'), 'printf "3.8\\n"')
  const script = `set -e
source tools/bootstrap-runtime.sh
hep_runtime_node_compatible ${quote(node)}
hep_runtime_python_compatible ${quote(python)}
${rejectedNodes.map(path => `if hep_runtime_node_compatible ${quote(path)}; then echo ${quote(path)} >&2; exit 51; fi`).join('\n')}
${acceptedNodes.map(path => `hep_runtime_node_compatible ${quote(path)}`).join('\n')}
if hep_runtime_python_compatible ${quote(oldPython)}; then exit 52; fi
if hep_runtime_node_compatible /__missing_node__; then exit 53; fi
if hep_runtime_python_compatible /__missing_python__; then exit 54; fi
printf '%s' "$PYTHONHOME"`
  const polluted = join(f.directory, 'not-a-python-home')
  const checked = await run(t, f, script, { PYTHONHOME: polluted, PYTHONPATH: join(f.directory, 'not-a-python-library') })
  assert.equal(checked.status, 0, checked.stderr)
  assert.equal(checked.stdout, polluted, '探针不输出内容，也不改写调用者的环境')
  assert.deepEqual(server.requests, [])
  assert.equal(existsSync(join(f.lab, '.hep/toolchain')), false)
})

test('显式异名解释器优先，含空格路径生效且保留系统工具和用户文件', async t => {
  const f = fixture(t), server = await distribution(t, f)
  const node = executable(join(f.directory, 'explicit tools/chosen-node'), `exec ${quote(process.execPath)} "$@"`)
  const python = executable(join(f.directory, 'explicit tools/chosen-python'), `exec ${quote(realPython)} "$@"`)
  const beforeBin = snapshot(f.systemBin), beforeHome = snapshot(f.home)
  const result = await run(t, f, sourceProbe(), { HEP_NODE: node, HEP_PYTHON: python })
  assert.equal(result.status, 0, result.stderr)
  const selected = JSON.parse(result.stdout)
  assert.deepEqual([selected.node, selected.python, selected.harnessNode, selected.harnessPython, selected.active], [node, python, node, python, '1'])
  assert.ok(selected.path.split(':').includes(dirname(node)))
  assert.ok(selected.path.split(':').includes(dirname(python)))
  assert.deepEqual(server.requests, [])
  assert.deepEqual(snapshot(f.systemBin), beforeBin)
  assert.deepEqual(snapshot(f.home), beforeHome)
  assert.equal(existsSync(join(f.lab, 'harness-engineering-platform')), false)
})

test('显式无效路径报告原选择，不悄悄下载替换', async t => {
  const f = fixture(t), server = await distribution(t, f)
  for (const [variable, fallback] of [['HEP_NODE', { HEP_PYTHON: realPython }], ['HEP_PYTHON', { HEP_NODE: process.execPath }]]) {
    const missing = join(f.directory, `${variable}-missing`)
    const result = await run(t, f, 'set -e\nsource tools/hep-env.sh', { ...fallback, [variable]: missing })
    assert.equal(result.status, 2, `${variable}: ${result.stderr}`)
    assert.ok(result.stderr.includes(missing), result.stderr)
  }
  assert.deepEqual(server.requests, [])
})

test('全新环境无 Node 和 Python 时自动下载安装，重复生效和离线重入复用缓存', async t => {
  const f = fixture(t), server = await distribution(t, f)
  const beforeBin = snapshot(f.systemBin), beforeHome = snapshot(f.home)
  const absent = await run(t, f, 'command -v node || true\ncommand -v python3 || true\ncommand -v xz || true')
  assert.equal(absent.stdout, '', '不得漏用宿主已有解释器或 xz')
  selection(await run(t, f, sourceProbe()), cachePath(f, 'node'), cachePath(f, 'python'))
  assert.ok(server.requests.includes('/node.tar.gz'))
  assert.ok(server.requests.includes('/python.tar.gz'))
  const downloaded = [...server.requests], cache = snapshot(join(f.lab, '.hep/toolchain'))
  const twice = sourceProbe().replace('source tools/hep-env.sh', 'source tools/hep-env.sh\nsource tools/hep-env.sh')
  selection(await run(t, f, twice, { HEP_OFFLINE: '1' }), cachePath(f, 'node'), cachePath(f, 'python'))
  assert.deepEqual(server.requests, downloaded, '新进程和重复 source 不应重新下载已验证运行时')
  assert.deepEqual(snapshot(join(f.lab, '.hep/toolchain')), cache)
  assert.deepEqual(snapshot(f.systemBin), beforeBin, '不覆盖 PATH 中的系统文件')
  assert.deepEqual(snapshot(f.home), beforeHome, '运行时安装只写工作区缓存')
})

test('无 Node 和子仓时显式代理实际下载两运行时，with-env 安静继承且无参数 source 关闭代理', async t => {
  const f = fixture(t), origin = await distribution(t, f), proxy = await downloadProxy(t, origin)
  metadata(f, { ...origin, base: 'http://hep-bootstrap.invalid' })
  const authenticated = proxy.url.replace('://', '://bootstrap-user:bootstrap-password@')
  const script = `set -e
source tools/hep-env.sh --proxy ${quote(authenticated)}
./tools/with-env.sh node -e ${quote(proxyProbe)}
source tools/hep-env.sh
./tools/with-env.sh node -e ${quote(proxyProbe)}`
  const result = await run(t, f, script)
  assert.equal(result.status, 0, result.stderr)
  const [enabled, disabled] = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(enabled, { node: cachePath(f, 'node'), python: cachePath(f, 'python'), proxy: [...Array(6).fill(authenticated), '1', authenticated] })
  assert.deepEqual(disabled, { node: cachePath(f, 'node'), python: cachePath(f, 'python'), proxy: [...Array(7).fill(null), ''] })
  assert.deepEqual(proxy.requests.sort(), ['http://hep-bootstrap.invalid/node.tar.gz', 'http://hep-bootstrap.invalid/python.tar.gz'])
  assert.deepEqual(origin.requests, [], '分发体只能由代理返回，不应绕过代理连接源站')
  assert.match(result.stderr, /下载代理：已开启/)
  assert.match(result.stderr, /下载代理：已关闭/)
  assert.equal((result.stderr.match(/下载代理：/g) ?? []).length, 2, '--inherit 不应重复输出代理状态')
  assert.ok(!result.stderr.includes('bootstrap-user') && !result.stderr.includes('bootstrap-password'), '状态不得输出代理凭据')
  assert.equal(existsSync(join(f.lab, 'harness-engineering-platform')), false)
})

test('无 Node 时默认清除宿主遗留 HTTP、HTTPS、ALL 代理，真实直连下载不接触旧代理', async t => {
  const f = fixture(t), origin = await distribution(t, f), staleProxy = await downloadProxy(t, origin)
  const inherited = Object.fromEntries(proxyVariables.slice(0, 6).map(name => [name, staleProxy.url]))
  Object.assign(inherited, { NO_PROXY: '', no_proxy: '', NODE_USE_ENV_PROXY: '1' })
  const result = await run(t, f, `set -e\nsource tools/hep-env.sh\n"$HEP_NODE" -e ${quote(proxyProbe)}`, inherited)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { node: cachePath(f, 'node'), python: cachePath(f, 'python'), proxy: [...Array(7).fill(null), ''] })
  assert.ok(origin.requests.includes('/node.tar.gz'))
  assert.ok(origin.requests.includes('/python.tar.gz'))
  assert.deepEqual(staleProxy.requests, [])
  assert.match(result.stderr, /下载代理：已关闭/)
})

test('无 Node 和 curl 时已有 wget 经显式代理下载假域名归档', { skip: !systemCommand('wget', false) }, async t => {
  const f = fixture(t), origin = await distribution(t, f), proxy = await downloadProxy(t, origin)
  rmSync(join(f.systemBin, 'curl'), { force: true })
  metadata(f, { ...origin, base: 'http://hep-bootstrap.invalid' })
  const script = sourceProbe().replace('source tools/hep-env.sh', `source tools/hep-env.sh --proxy ${quote(proxy.url)}`)
  selection(await run(t, f, script), cachePath(f, 'node'), cachePath(f, 'python'))
  assert.deepEqual(proxy.requests.sort(), ['http://hep-bootstrap.invalid/node.tar.gz', 'http://hep-bootstrap.invalid/python.tar.gz'])
  assert.deepEqual(origin.requests, [])
})

test('PATH 中只有旧 Node 和旧 Python 时使用工作区运行时，原文件保持完整', async t => {
  const f = fixture(t), server = await distribution(t, f)
  executable(join(f.systemBin, 'node'), 'case "$1" in -v|--version) printf "v18.20.0\\n" ;; *) exit 1 ;; esac')
  executable(join(f.systemBin, 'python3'), 'case "$1" in -V|--version) printf "Python 3.8.10\\n" ;; *) exit 1 ;; esac')
  const before = snapshot(f.systemBin)
  selection(await run(t, f, sourceProbe()), cachePath(f, 'node'), cachePath(f, 'python'))
  assert.ok(server.requests.includes('/node.tar.gz'))
  assert.ok(server.requests.includes('/python.tar.gz'))
  assert.deepEqual(snapshot(f.systemBin), before)
})

test('缓存复用同时核对分发摘要和解释器兼容性，失效缓存只在线重建', async t => {
  const f = fixture(t), server = await distribution(t, f)
  selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
  const downloaded = [...server.requests]
  metadata(f, server, { node: { sha256: '0'.repeat(64) } })
  const changedPin = await run(t, f, 'set -e\nsource tools/hep-env.sh', { HEP_OFFLINE: '1', HEP_PYTHON: realPython })
  assert.notEqual(changedPin.status, 0, '离线时不能使用来源摘要已变化的缓存')
  assert.deepEqual(server.requests, downloaded)
  metadata(f, server)
  selection(await run(t, f, sourceProbe(), { HEP_OFFLINE: '1', HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
  executable(cachePath(f, 'node'), 'exit 1')
  const incompatible = await run(t, f, 'set -e\nsource tools/hep-env.sh', { HEP_OFFLINE: '1', HEP_PYTHON: realPython })
  assert.notEqual(incompatible.status, 0, '不能复用摘要登记匹配但已不能运行的解释器')
  assert.deepEqual(server.requests, downloaded)
  selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
  assert.ok(server.requests.length > downloaded.length)
})

test('显式选择旧版本时清楚失败，保留选择且不自动下载', async t => {
  const f = fixture(t), server = await distribution(t, f)
  for (const [kind, variable, fallback] of [['node', 'HEP_NODE', { HEP_PYTHON: realPython }], ['python', 'HEP_PYTHON', { HEP_NODE: process.execPath }]]) {
    const old = executable(join(f.directory, `explicit-old-${kind}`), 'exit 1')
    const result = await run(t, f, 'set -e\nsource tools/hep-env.sh', { ...fallback, [variable]: old })
    assert.equal(result.status, 2, `${variable}: ${result.stderr}`)
    assert.ok(result.stderr.includes(old), result.stderr)
    assert.match(result.stderr, kind === 'node' ? /24\.22\.3/ : /3\.10/)
  }
  assert.deepEqual(server.requests, [])
})

test('离线且无缓存时给出缺失运行时提示，不发起下载', async t => {
  const f = fixture(t), server = await distribution(t, f)
  const result = await run(t, f, 'set -e\nsource tools/hep-env.sh', { HEP_OFFLINE: '1', HEP_PYTHON: realPython })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /HEP_OFFLINE|离线|offline/i)
  assert.equal(existsSync(cachePath(f, 'node')), false)
  assert.deepEqual(server.requests, [])
})

test('没有 curl 时复用已有 wget 下载，不依赖 Node 或 xz 才能准备运行时', { skip: !systemCommand('wget', false) }, async t => {
  const f = fixture(t), server = await distribution(t, f)
  rmSync(join(f.systemBin, 'curl'), { force: true })
  selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
  assert.ok(server.requests.includes('/node.tar.gz'))
  assert.equal(existsSync(join(f.systemBin, 'node')), false)
  assert.equal(existsSync(join(f.systemBin, 'xz')), false)
})

test('下载失败不会发布半安装缓存，恢复分发后同一入口可重试', async t => {
  const f = fixture(t), server = await distribution(t, f)
  server.responses.delete('/node.tar.gz')
  const failed = await run(t, f, 'set -e\nsource tools/hep-env.sh', { HEP_PYTHON: realPython })
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /下载|download|curl|wget|503/i)
  assert.equal(existsSync(cachePath(f, 'node')), false)
  assert.ok(server.requests.includes('/node.tar.gz'))
  server.responses.set('/node.tar.gz', server.node.content)
  selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
})

test('首选来源通过摘要后不访问后备来源，后续离线复用已验证缓存', async t => {
  const f = fixture(t), server = await distribution(t, f)
  metadata(f, server, { node: { fallbackUrl: `${server.base}/official-node.tar.gz` } })
  selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
  assert.deepEqual(server.requests, ['/node.tar.gz'])
  selection(await run(t, f, sourceProbe(), { HEP_OFFLINE: '1', HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
  assert.deepEqual(server.requests, ['/node.tar.gz'])
})

test('首选来源连接中断或返回错误时，仅回退声明的同版本后备来源', async t => {
  for (const failure of ['断连', 'HTTP错误']) {
    await t.test(failure, async t => {
      const f = fixture(t), server = await distribution(t, f)
      if (failure === '断连') server.responses.set('/node.tar.gz', null)
      else server.responses.delete('/node.tar.gz')
      server.responses.set('/official-node.tar.gz', server.node.content)
      metadata(f, server, { node: { fallbackUrl: `${server.base}/official-node.tar.gz` } })
      const result = await run(t, f, sourceProbe(), { HEP_PYTHON: realPython })
      selection(result, cachePath(f, 'node'), realPython)
      assert.match(result.stderr, /后备来源/)
      assert.ok(server.requests.length >= 2)
      assert.ok(server.requests.slice(0, -1).every(path => path === '/node.tar.gz'))
      assert.equal(server.requests.at(-1), '/official-node.tar.gz')
      assert.equal(readFileSync(join(dirname(dirname(cachePath(f, 'node'))), '.bootstrap-sha256'), 'utf8').trim(), server.node.sha256)
    })
  }
})

test('首选来源摘要错误时不执行其内容，并由后备来源重下正确归档', async t => {
  const f = fixture(t), server = await distribution(t, f)
  const marker = join(f.directory, 'mirror-content-executed')
  const staging = join(f.directory, 'untrusted-mirror/node/bin')
  executable(join(staging, 'node'), `touch ${quote(marker)}\nexec ${quote(process.execPath)} "$@"`)
  const corruptArchive = join(f.directory, 'untrusted-mirror.tar.gz')
  const packed = spawnSync(systemCommand('tar'), ['-czf', corruptArchive, '-C', join(f.directory, 'untrusted-mirror'), 'node'], { encoding: 'utf8' })
  assert.equal(packed.status, 0, packed.stderr)
  server.responses.set('/node.tar.gz', readFileSync(corruptArchive))
  server.responses.set('/official-node.tar.gz', server.node.content)
  metadata(f, server, { node: { fallbackUrl: `${server.base}/official-node.tar.gz` } })
  const result = await run(t, f, sourceProbe(), { HEP_PYTHON: realPython })
  selection(result, cachePath(f, 'node'), realPython)
  assert.match(result.stderr, /SHA256 不匹配/)
  assert.deepEqual(server.requests, ['/node.tar.gz', '/official-node.tar.gz'])
  assert.equal(existsSync(marker), false)
})

test('旧环境的 wget 和 Python 标准库下载方式同样支持摘要失败后切换来源', async t => {
  for (const downloader of ['wget', 'python']) {
    await t.test(downloader, { skip: downloader === 'wget' && !systemCommand('wget', false) }, async t => {
      const f = fixture(t), server = await distribution(t, f)
      rmSync(join(f.systemBin, 'curl'), { force: true })
      if (downloader === 'python') {
        rmSync(join(f.systemBin, 'wget'), { force: true })
        symlinkSync(realPython, join(f.systemBin, 'python3'))
      }
      server.responses.set('/node.tar.gz', Buffer.from('invalid primary archive'))
      server.responses.set('/official-node.tar.gz', server.node.content)
      metadata(f, server, { node: { fallbackUrl: `${server.base}/official-node.tar.gz` } })
      selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
      assert.deepEqual(server.requests, ['/node.tar.gz', '/official-node.tar.gz'])
    })
  }
})

test('两个来源均失败时有限退出，当前声明未给后备时也不继承旧来源', async t => {
  const f = fixture(t), server = await distribution(t, f)
  server.responses.set('/node.tar.gz', Buffer.from('invalid primary archive'))
  server.responses.set('/official-node.tar.gz', Buffer.from('invalid fallback archive'))
  metadata(f, server, { node: { fallbackUrl: `${server.base}/official-node.tar.gz` } })
  const failed = await run(t, f, 'set -e\nsource tools/hep-env.sh', { HEP_PYTHON: realPython })
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /所有声明来源.*缓存未发布/)
  assert.deepEqual(server.requests, ['/node.tar.gz', '/official-node.tar.gz'])
  assert.equal(existsSync(cachePath(f, 'node')), false)
  metadata(f, server)
  const inherited = await run(t, f, 'set -e\nsource tools/hep-env.sh', {
    HEP_PYTHON: realPython, [`HEP_BOOTSTRAP_NODE_${process.arch.toUpperCase()}_FALLBACK_URL`]: `${server.base}/unexpected-inherited.tar.gz`,
  })
  assert.notEqual(inherited.status, 0)
  assert.deepEqual(server.requests, ['/node.tar.gz', '/official-node.tar.gz', '/node.tar.gz'])
  assert.equal(existsSync(cachePath(f, 'node')), false)
})

test('摘要不匹配时不执行归档内容，修复分发后可以恢复', async t => {
  const f = fixture(t), server = await distribution(t, f)
  const marker = join(f.directory, 'untrusted-executed')
  const staging = join(f.directory, 'untrusted/node/bin')
  executable(join(staging, 'node'), `touch ${quote(marker)}\nexec ${quote(process.execPath)} "$@"`)
  const corruptArchive = join(f.directory, 'untrusted.tar.gz')
  const packed = spawnSync(systemCommand('tar'), ['-czf', corruptArchive, '-C', join(f.directory, 'untrusted'), 'node'], { encoding: 'utf8' })
  assert.equal(packed.status, 0, packed.stderr)
  server.responses.set('/node.tar.gz', readFileSync(corruptArchive))
  const failed = await run(t, f, 'set -e\nsource tools/hep-env.sh', { HEP_PYTHON: realPython })
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /SHA|sha|摘要|校验|checksum/i)
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(cachePath(f, 'node')), false)
  server.responses.set('/node.tar.gz', server.node.content)
  selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
})

test('摘要有效但压缩包损坏时不发布缓存，替换正确归档后可重试', async t => {
  const f = fixture(t), server = await distribution(t, f)
  const broken = Buffer.from('fixture: not a gzip archive\n')
  server.responses.set('/node.tar.gz', broken)
  metadata(f, server, { node: { sha256: hash(broken) } })
  const failed = await run(t, f, 'set -e\nsource tools/hep-env.sh', { HEP_PYTHON: realPython })
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /解压|extract|tar|gzip/i)
  assert.equal(existsSync(cachePath(f, 'node')), false)
  server.responses.set('/node.tar.gz', server.node.content)
  metadata(f, server)
  selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
})

test('运行时可执行但摘要登记写入失败时不发布缓存，修正归档后可重试', async t => {
  const f = fixture(t), server = await distribution(t, f)
  const badReceipt = archive(f, 'node', { stampDirectory: true })
  server.responses.set('/node.tar.gz', badReceipt.content)
  metadata(f, server, { node: { sha256: badReceipt.sha256 } })
  const failed = await run(t, f, 'set -e\nsource tools/hep-env.sh', { HEP_PYTHON: realPython })
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /bootstrap-sha256|缓存.*(?:登记|写入)|directory|目录/i)
  assert.equal(existsSync(cachePath(f, 'node')), false)
  server.responses.set('/node.tar.gz', server.node.content)
  metadata(f, server)
  selection(await run(t, f, sourceProbe(), { HEP_PYTHON: realPython }), cachePath(f, 'node'), realPython)
})

test('系统 Python 缺 ensurepip 时测试入口下载完整 Python 并创建真实隔离 venv，无需准备 LFX', async t => {
  const f = fixture(t), origin = await distribution(t, f)
  mkdirSync(join(f.lab, 'tests'))
  cpSync(join(root, 'tests/python.sh'), join(f.lab, 'tests/python.sh'))
  writeFileSync(join(f.lab, 'tests/requirements.txt'), '# 私有验收无需联网安装依赖\n')
  const incomplete = executable(join(f.directory, 'system-python-without-ensurepip'), `if [ "$1" = '-c' ] && [ "$2" = 'import ensurepip, venv' ]; then exit 1; fi\nexec ${quote(realPython)} "$@"`)
  const pythonProbe = 'import json, sys, site, pip; print(json.dumps({"executable":sys.executable,"prefix":sys.prefix,"base_prefix":sys.base_prefix,"user_site":site.ENABLE_USER_SITE}))'
  const probe = `const {spawnSync}=require('node:child_process');const r=spawnSync(process.env.HEP_PYTHON,['-c',${JSON.stringify(pythonProbe)}],{encoding:'utf8'});if(r.status!==0)throw Error(r.stderr);console.log('HEP_TEST_VENV='+JSON.stringify({selected:process.env.HEP_PYTHON,python:JSON.parse(r.stdout)}));`
  const result = await run(t, f, `exec ./tests/python.sh --run ./tools/with-env.sh node -e ${quote(probe)}`, {
    HEP_NODE: process.execPath, HEP_PYTHON: incomplete, PIP_NO_INDEX: '1', PIP_CONFIG_FILE: '/dev/null', PIP_DISABLE_PIP_VERSION_CHECK: '1',
  })
  assert.equal(result.status, 0, result.stderr)
  const marker = result.stdout.split('\n').find(line => line.startsWith('HEP_TEST_VENV='))
  assert.ok(marker, result.stdout)
  const actual = JSON.parse(marker.slice('HEP_TEST_VENV='.length)), venv = join(f.lab, '.hep/toolchain/venvs/pytest')
  assert.equal(actual.selected, join(venv, 'bin/python'))
  assert.equal(actual.python.executable, actual.selected)
  assert.equal(actual.python.prefix, venv)
  assert.notEqual(actual.python.base_prefix, venv)
  assert.equal(actual.python.user_site, false)
  assert.ok(origin.requests.includes('/python.tar.gz'))
  assert.ok(!origin.requests.includes('/node.tar.gz'))
  assert.equal(existsSync(join(f.lab, '.hep/toolchain/venvs/pytest-lfx')), false)
  assert.equal(existsSync(join(f.lab, 'harness-engineering-platform')), false)
})

test('无子仓时自动准备解释器并真实克隆配置的子仓，加载真实程序环境和命令适配器后可离线重入和 verify', async t => {
  const f = fixture(t), server = await distribution(t, f), sources = repositories(f)
  for (const path of Object.values(sources.paths)) assert.equal(existsSync(join(f.lab, path)), false)
  const initialized = await run(t, f, 'exec ./tools/hep-lab workspace init')
  assert.equal(initialized.status, 0, initialized.stderr)
  const result = JSON.parse(initialized.stdout)
  assert.equal(result.command, 'init')
  assert.equal(result.changed, true)
  for (const [key, path] of Object.entries(sources.paths)) {
    assert.equal(sources.git(join(f.lab, path), 'rev-parse', 'HEAD'), sources.repositories[key].commit)
    assert.equal(lstatSync(join(f.lab, path)).isSymbolicLink(), false)
  }
  assert.ok(existsSync(join(f.lab, 'manager-workspace/.manager-workspace')))
  const downloaded = [...server.requests]
  const repeated = await run(t, f, 'exec ./tools/hep-lab workspace init', { HEP_OFFLINE: '1' })
  assert.equal(repeated.status, 0, repeated.stderr)
  assert.equal(JSON.parse(repeated.stdout).changed, false)
  const verified = await run(t, f, 'exec ./tools/hep-lab workspace verify --fast', { HEP_OFFLINE: '1' })
  assert.equal(verified.status, 0, verified.stderr + verified.stdout)
  assert.equal(JSON.parse(verified.stdout).valid, true)
  const allocated = await run(t, f, `set -e
source tools/hep-env.sh --node-only --inherit
hep_command_storage "$HARNESS_PROGRAM_ROOT"
printf '%s\\n' "$TMPDIR"`, { HEP_OFFLINE: '1' })
  assert.equal(allocated.status, 0, allocated.stderr)
  assert.match(allocated.stdout.trim(), /\/harness-engineering-platform\/\.tmp\/work\/operation-command-[0-9a-f-]{36}$/)
  assert.deepEqual(server.requests, downloaded)
})
