import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import test from 'node:test'
import { dirname, resolve, join, relative, isAbsolute } from 'node:path'
import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'

const root = resolve(import.meta.dirname, '..')
const run = (args, env = {}) => spawnSync(args[0], args.slice(1), { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8' })

function copyPathsCli(program) {
  for (const file of ['apps/cli/package.json', 'apps/cli/paths.mts', 'packages/host/hep-context/contracts/paths.ts']) {
    const target = join(program, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(root, 'harness-engineering-platform', file), target)
  }
}

test('控制仓环境入口导出统一的解释器路径', () => {
  const result = run(['bash', '-c', 'set -e; source tools/hep-env.sh; printf "%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n" "$HEP_NODE" "$HEP_PYTHON" "$HEP_ENV_ACTIVE" "$HARNESS_PROGRAM_ROOT" "$HARNESS_ASSET_ROOT" "$HARNESS_MANAGER_DSH_HOME"'])
  assert.equal(result.status, 0, result.stderr)
  const [node, python, active, programRoot, assetRoot, managerHome] = result.stdout.trim().split('\n')
  assert.match(node, /node$/)
  assert.match(python, /python(?:3(?:\.\d+)?)?$/)
  assert.equal(active, '1')
  assert.equal(programRoot, resolve('harness-engineering-platform'))
  assert.equal(assetRoot, resolve('manager-workspace/harness-engineering-platform-data'))
  assert.equal(managerHome, resolve('platform-manager-dsh-home'))
})

test('统一环境的国内源默认值与显式选择实际传递给 pnpm，两个入口保持一致', () => {
  const variables = ['HEP_NPM_REGISTRY', 'pnpm_config_registry', 'PNPM_CONFIG_REGISTRY', 'npm_config_registry', 'NPM_CONFIG_REGISTRY', 'COREPACK_NPM_REGISTRY']
  const empty = Object.fromEntries(variables.map(name => [name, '']))
  const probe = `
    const { spawnSync } = require('node:child_process');
    const result = spawnSync(process.env.HEP_PNPM, ['config', 'get', 'registry'], { encoding: 'utf8' });
    if (result.status !== 0) { process.stderr.write(result.stderr || String(result.error)); process.exit(1); }
    console.log(JSON.stringify({ registry: result.stdout.trim(), inherited: ${JSON.stringify(variables)}.map(name => process.env[name]) }));
  `
  const cases = [
    [{}, 'https://registry.npmmirror.com'],
    ...variables.map(name => [{ [name]: 'https://explicit-registry.example.test/' }, 'https://explicit-registry.example.test/']),
    [{ HEP_NPM_REGISTRY: 'https://preferred.example.test/', pnpm_config_registry: 'https://pnpm.example.test/', npm_config_registry: 'https://npm.example.test/' }, 'https://preferred.example.test/'],
  ]
  for (const source of ['tools/hep-env.sh', 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/tool-env.sh']) {
    for (const [selected, expected] of cases) {
      const result = run(['bash', '-c', 'set -e; source "$1" --inherit; "$HEP_NODE" -e "$2"', 'fixture', source, probe], { ...empty, ...selected })
      assert.equal(result.status, 0, `${source}: ${result.stderr}`)
      const value = JSON.parse(result.stdout)
      assert.equal(new URL(value.registry).href, new URL(expected).href, `${source}: pnpm 必须实际采用配置，不能只核对环境变量`)
      assert.deepEqual(value.inherited, variables.map(() => expected))
    }
  }
})

test('pnpm 委托的 npm 来自已选工具目录，保留显式 Python', t => {
  const directory = temporaryDirectory(t, 'hep-npm-delegation-')
  const python = process.env.HEP_PYTHON
  const write = (tool, name, body) => {
    const toolDirectory = join(directory, tool)
    mkdirSync(toolDirectory, { recursive: true })
    const file = join(toolDirectory, name)
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return file
  }
  const selectedNode = write('node', 'node', 'exec "$HEP_TEST_NPM_DELEGATION_NODE" "$@"')
  const selectedPython = write('python', 'python3.10', 'exec "$HEP_TEST_NPM_DELEGATION_PYTHON" "$@"')
  write('python', 'npm', 'exit 90')
  const pnpm = write('pnpm', 'pnpm', 'exec npm "$@"')
  write('pnpm', 'npm', 'printf "%s\\n" "$npm_config_registry"')
  write('pnpm', 'python3', 'exit 91')
  const registry = 'https://explicit-registry.example.test/'
  for (const entry of ['tools/hep-env.sh', 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/tool-env.sh']) {
    const result = run(['bash', '-ec', 'source "$1" --inherit; "$HEP_PNPM" config get registry; python3 -c "import sys; print(sys.executable)"', 'fixture', entry],
      { HEP_NODE: selectedNode, HEP_PYTHON: selectedPython, HEP_PNPM: pnpm, HEP_NPM_REGISTRY: registry,
        HEP_TEST_NPM_DELEGATION_NODE: process.execPath, HEP_TEST_NPM_DELEGATION_PYTHON: python })
    assert.equal(result.status, 0, `${entry}: ${result.stderr}`)
    assert.deepEqual(result.stdout.trim().split('\n'), [registry, python])
  }
})

test('显式错误的 Node/Python 路径在入口处失败', () => {
  for (const variable of ['HEP_NODE', 'HEP_PYTHON']) {
    const result = run(['bash', '-c', `set -e; source tools/hep-env.sh`], { [variable]: '/__hep_missing_runtime__' })
    assert.equal(result.status, 2, `${variable}: ${result.stderr}`)
  }
})

test('切换测试 Python 保留统一 Node 入口，失败时保留已选解释器', t => {
  const directory = temporaryDirectory(t, 'hep-python-selection-')
  const selected = join(directory, 'python3')
  symlinkSync(process.env.HEP_PYTHON, selected)
  writeFileSync(join(directory, 'node'), '#!/bin/sh\nexit 93\n', { mode: 0o755 })
  const result = run(['bash', '-c', `set -e
    source tools/hep-env.sh --inherit
    hep_env_use_python "$1"
    if hep_env_use_python /__hep_missing_test_python__; then exit 9; fi
    node -e 'console.log(JSON.stringify([process.execPath, process.env.HEP_NODE, process.env.HEP_PYTHON, process.env.HARNESS_PYTHON]))'
  `, 'fixture', selected])
  assert.equal(result.status, 0, result.stderr)
  const [actualNode, expectedNode, python, harnessPython] = JSON.parse(result.stdout)
  assert.equal(realpathSync(actualNode), realpathSync(expectedNode))
  assert.equal(python, selected)
  assert.equal(harnessPython, selected)
  assert.match(result.stderr, /Python 文件不可执行.*__hep_missing_test_python__/)
})

test('with-env 将裸解释器命令映射到已生效路径', () => {
  const result = run(['./tools/with-env.sh', 'node', '-e', 'process.stdout.write(`${process.execPath}|${process.env.HEP_NODE}|${process.env.HEP_ENV_ACTIVE}`)'])
  assert.equal(result.status, 0, result.stderr)
  const [actual, configured, active] = result.stdout.split('|')
  assert.equal(realpathSync(actual), realpathSync(configured))
  assert.equal(active, '1')
})

test('platform tool-env 同时提供源码工作区的程序根和数据根', () => {
  const result = run(['bash', '-c', 'cd harness-engineering-platform; source platform/tool-env.sh; printf "%s\\n%s\\n%s\\n%s\\n" "$HARNESS_PROGRAM_ROOT" "$HARNESS_ASSET_ROOT" "$HEP_PROGRAM_ROOT" "$HEP_ASSET_ROOT"'])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.trim().split('\n'), [
    resolve('harness-engineering-platform'),
    resolve('manager-workspace/harness-engineering-platform-data'),
    resolve('harness-engineering-platform'),
    resolve('manager-workspace/harness-engineering-platform-data'),
  ])
})
test('默认优先项目已准备的 Python，两入口与子进程使用其依赖，显式选择仍优先', t => {
  const temporary = temporaryDirectory(t, 'hep-prepared-python-')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64', program = join(temporary, 'program')
  const prepared = join(program, '.hep/state/deploy-platform-assets', arch, 'python')
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  for (const file of ['tool-env.sh', 'interpreters.sh', 'runtime-env.sh']) copyFileSync(join(root, 'harness-engineering-platform/platform', file), join(program, 'platform', file))
  copyPathsCli(program)
  const base = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON
  assert.ok(base, '请通过统一入口运行环境测试')
  const created = run([base, '-m', 'venv', '--without-pip', prepared])
  assert.equal(created.status, 0, created.stderr)
  const executable = join(prepared, 'bin/python3')
  const installed = run([executable, '-c', 'import pathlib,sysconfig; pathlib.Path(sysconfig.get_path("purelib"),"hep_prepared_dependency.py").write_text("value = \'prepared-project\'\\n")'])
  assert.equal(installed.status, 0, installed.stderr)
  const env = { HARNESS_PROGRAM_ROOT: program, HEP_PYTHON: '', HARNESS_PYTHON: '', HEP_LFX_PYTHON: '', HEP_DSH: '', HARNESS_DSH_ENTRY: '', PYTHONHOME: '', PYTHONPATH: '' }
  for (const source of ['tools/hep-env.sh', join(program, 'packages/tooling/hep-deploy/platform-support/tool-env.sh')]) {
    const result = run(['bash', '-c', 'set -e; source "$1" --inherit; "$HEP_PYTHON" -c \'import hep_prepared_dependency; print(hep_prepared_dependency.value)\'; python3 -c \'import hep_prepared_dependency; print(hep_prepared_dependency.value)\'; printf "%s\\n" "$HEP_PYTHON"', 'fixture', source], env)
    assert.equal(result.status, 0, `${source}: ${result.stderr}`)
    assert.deepEqual(result.stdout.trim().split('\n'), ['prepared-project', 'prepared-project', executable])
    const explicit = run(['bash', '-c', 'set -e; source "$1" --inherit; printf "%s" "$HEP_PYTHON"', 'fixture', source], { ...env, HEP_PYTHON: base })
    assert.equal(explicit.status, 0, explicit.stderr)
    assert.equal(explicit.stdout, base)
  }
})
test('固定 pnpm 私有缓存由两入口和 with-env 自动发现，优先于 PATH 转发器及同名工具', t => {
  const temporary = temporaryDirectory(t, 'hep prepared pnpm '), program = join(temporary, 'program')
  const write = (file, value, mode = 0o755) => { mkdirSync(resolve(file, '..'), { recursive: true }); writeFileSync(file, value, { mode }) }
  for (const name of ['tool-env.sh', 'interpreters.sh', 'runtime-env.sh']) {
    mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
    copyFileSync(join(root, 'harness-engineering-platform/platform', name), join(program, 'platform', name))
  }
  copyPathsCli(program)
  const toolDirectory = 'packages/tooling/hep-deploy/build'
  mkdirSync(join(program, toolDirectory), { recursive: true })
  for (const name of ['build-env.mts', 'build-npm.mts', 'pnpm-lock.mts', 'platform-build-entry.mts']) {
    copyFileSync(join(root, 'harness-engineering-platform', toolDirectory, name), join(program, toolDirectory, name))
  }
  const shim = join(program, 'packages/tooling/hep-deploy/platform-support/bin/pnpm'), pathBin = join(temporary, 'path-bin')
  mkdirSync(resolve(shim, '..'), { recursive: true })
  copyFileSync(join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/bin/pnpm'), shim); chmodSync(shim, 0o755)
  const fake = join(pathBin, 'pnpm'), explicit = join(temporary, 'explicit-pnpm')
  const script = (label, version = '11.28.5') => `#!/usr/bin/env node\nconsole.log(process.argv.includes('--version') ? '${version}' : '${label}');\n`
  write(fake, script('path', '12.0.0')); write(explicit, script('explicit'))
  write(join(pathBin, 'node'), '#!/bin/sh\necho "不能使用 PATH 中的旧 Node" >&2\nexit 97\n')
  const lock = join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')
  write(lock, JSON.stringify({ package_manager: 'pnpm@11.28.5' }), 0o644)
  const lockReader = 'packages/runtime/hep-business-runtime/adapter/source-lock.mts'
  copyFileSync(join(root, 'harness-engineering-platform', lockReader), join(program, lockReader))
  const cache = join(program, '.hep/state/toolchain/pnpm/11.28.5/node_modules/pnpm/bin/pnpm.cjs')
  const wrongCache = join(program, '.hep/state/toolchain/pnpm/12.0.0/node_modules/pnpm/bin/pnpm.cjs')
  const packageManifest = version => JSON.stringify({ name: 'pnpm', version, bin: { pnpm: 'bin/pnpm.cjs' } })
  write(wrongCache, script('unlocked', '12.0.0'))
  write(join(wrongCache, '../../package.json'), packageManifest('12.0.0'), 0o644)
  const env = { HARNESS_PROGRAM_ROOT: program, HEP_NODE: process.execPath, HEP_PNPM: '', HEP_DSH: '', HARNESS_DSH_ENTRY: '', HEP_LFX_PYTHON: '',
    COREPACK_HOME: join(temporary, 'corepack'),
    PATH: `${resolve(shim, '..')}:${pathBin}:/usr/bin:/bin` }
  const entries = ['tools/hep-env.sh', join(program, 'packages/tooling/hep-deploy/platform-support/tool-env.sh')]
  for (const source of entries) {
    const before = run(['bash', '-c', 'set -e; source "$1" --inherit; printf "%s" "${HEP_PNPM:-}"', 'fixture', source], env)
    assert.equal(before.status, 0, before.stderr)
    assert.equal(before.stdout, '', '缺少固定版本缓存时不能选自家转发器，也不能使用其他版本缓存')
  }
  assert.equal(existsSync(cache), false, '只读环境发现不下载 pnpm')
  write(cache, script('prepared'))
  write(join(cache, '../../package.json'), packageManifest('11.28.5'), 0o644)
  const alias = join(temporary, 'pnpm-shim-alias'); symlinkSync(shim, alias)
  for (const source of entries) {
    for (const inherited of ['', shim, alias]) {
      const selected = run(['bash', '-c', 'set -e; source "$1" --inherit; printf "%s\\n" "$HEP_PNPM"; pnpm selected', 'fixture', source], { ...env, HEP_PNPM: inherited })
      assert.equal(selected.status, 0, `${source}: ${selected.stderr}`)
      assert.deepEqual(selected.stdout.trim().split('\n'), [cache, 'prepared'])
    }
    const selected = run(['bash', '-c', 'set -e; source "$1" --inherit; printf "%s\\n" "$HEP_PNPM"; pnpm selected', 'fixture', source], { ...env, HEP_PNPM: explicit })
    assert.equal(selected.status, 0, selected.stderr)
    assert.deepEqual(selected.stdout.trim().split('\n'), [explicit, 'explicit'])
  }
  const wrapped = run(['./tools/with-env.sh', 'pnpm', 'selected'], env)
  assert.equal(wrapped.status, 0, wrapped.stderr); assert.equal(wrapped.stdout.trim(), 'prepared')
  for (const source of entries) {
    write(cache, '#!/usr/bin/env node\nconsole.log("8.0.0");\n')
    const incompatible = run(['bash', '-c', 'set -e; source "$1" --inherit; printf "%s" "${HEP_PNPM:-}"', 'fixture', source], env)
    assert.equal(incompatible.status, 0, incompatible.stderr); assert.equal(incompatible.stdout, '', '不把不可用缓存导出为 pnpm')
    write(cache, script('prepared'))
    rmSync(lock)
    const missingLock = run(['bash', '-c', 'set -e; source "$1" --inherit; printf "%s" "${HEP_PNPM:-}"', 'fixture', source], env)
    assert.equal(missingLock.status, 0, missingLock.stderr); assert.equal(missingLock.stdout, '', '来源锁未就绪不阻塞非构建入口')
    write(lock, JSON.stringify({ package_manager: 'pnpm@11.28.5' }), 0o644)
  }
  const bundled = join(program, '.hep/toolchain/installed/pnpm/bin/pnpm'); write(bundled, script('bundled'))
  for (const source of entries) {
    const selected = run(['bash', '-c', 'set -e; source "$1" --inherit; printf "%s\\n" "$HEP_PNPM"; pnpm selected', 'fixture', source], env)
    assert.equal(selected.status, 0, selected.stderr)
    assert.deepEqual(selected.stdout.trim().split('\n'), [bundled, 'bundled'])
  }
})
test('程序仓尚未初始化时环境不依赖构建模块或创建 pnpm 缓存', t => {
  const temporary = temporaryDirectory(t, 'hep no program '), program = join(temporary, 'missing-program')
  const result = run(['bash', '-c', 'set -e; source tools/hep-env.sh --inherit; printf "%s" "$HEP_NODE"'], { HARNESS_PROGRAM_ROOT: program, HEP_NODE: process.execPath, HEP_PNPM: '', HEP_DSH: '', HARNESS_DSH_ENTRY: '', HEP_LFX_PYTHON: '' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, process.execPath)
  assert.equal(existsSync(program), false)
})
test('已有程序仓缺少可选 pnpm 发现 getter 时仍可加载环境并进入 workspace init', t => {
  const temporary = temporaryDirectory(t, 'hep old build env '), program = join(temporary, 'program')
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support/bin'), { recursive: true })
  for (const name of ['tool-env.sh', 'interpreters.sh', 'runtime-env.sh']) copyFileSync(join(root, 'harness-engineering-platform/platform', name), join(program, 'platform', name))
  copyPathsCli(program)
  const buildEnv = join(program, 'packages/tooling/hep-deploy/build/build-env.mts')
  mkdirSync(resolve(buildEnv, '..'), { recursive: true })
  writeFileSync(buildEnv, 'export async function prepareBuildEnvironment() { throw new Error("环境发现不应准备依赖") }\n')
  const shim = join(program, 'packages/tooling/hep-deploy/platform-support/bin/pnpm')
  copyFileSync(join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/bin/pnpm'), shim); chmodSync(shim, 0o755)
  const env = { HARNESS_PROGRAM_ROOT: program, HEP_NODE: process.execPath, HEP_PNPM: '', HEP_DSH: '', HARNESS_DSH_ENTRY: '', HEP_LFX_PYTHON: '', PATH: `${resolve(shim, '..')}:${process.env.PATH}` }
  for (const source of ['tools/hep-env.sh', join(program, 'packages/tooling/hep-deploy/platform-support/tool-env.sh')]) {
    const selected = run(['bash', '-c', 'set -e; source "$1" --inherit; printf "%s" "${HEP_PNPM:-}"', 'fixture', source], env)
    assert.equal(selected.status, 0, selected.stderr)
    assert.equal(selected.stdout, '', '旧模块缺可选 getter 时仍不选自身转发器')
  }
  const init = run(['./tools/hep-lab', 'workspace', 'init', '--help'], env)
  assert.equal(init.status, 0, init.stderr)
  assert.match(init.stdout, /init/)
  assert.equal(existsSync(join(program, '.hep/state')), false, '非构建入口不下载或创建私有缓存')
})
test('统一 DSH 来源优先显式入口和准备资源，两个入口使用相同安装', t => {
  const temporary = temporaryDirectory(t, 'hep-env-dsh-')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  mkdirSync(join(temporary, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  copyFileSync(join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/runtime-env.sh'), join(temporary, 'packages/tooling/hep-deploy/platform-support/runtime-env.sh'))
  copyPathsCli(temporary)
  mkdirSync(join(temporary, 'packages/tooling/hep-deploy/platform-support/bin'), { recursive: true })
  const wrapper = join(temporary, 'packages/tooling/hep-deploy/platform-support/bin/dsh')
  copyFileSync(join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/bin/dsh'), wrapper); chmodSync(wrapper, 0o755)
  const entry = join(temporary, '.hep/state/deploy-platform-assets', arch, 'dsh/apps/cli/lib/bin.js')
  mkdirSync(resolve(entry, '..'), { recursive: true })
  writeFileSync(entry, '#!/usr/bin/env node\nconsole.log("prepared");\n'); chmodSync(entry, 0o755)
  const lock = join(temporary, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')
  mkdirSync(resolve(lock, '..'), { recursive: true })
  writeFileSync(lock, JSON.stringify({ cli_package: '@deepseek-ai/dsh', cli_version: '0.3.0-rc.1' }))
  writeFileSync(resolve(entry, '../../package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.1' }))
  const stale = join(temporary, 'runtime/dsh/apps/cli/lib/bin.js')
  mkdirSync(resolve(stale, '..'), { recursive: true })
  writeFileSync(stale, '#!/usr/bin/env node\nconsole.log("stale");\n'); chmodSync(stale, 0o755)
  writeFileSync(resolve(stale, '../../package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2' }))
  const explicit = join(temporary, 'explicit-dsh')
  writeFileSync(explicit, '#!/usr/bin/env node\nconsole.log("explicit");\n'); chmodSync(explicit, 0o755)
  const env = { HARNESS_PROGRAM_ROOT: temporary, HEP_DSH: '', HARNESS_DSH_ENTRY: '', HEP_LFX_PYTHON: '' }
  const read = source => run(['bash', '-c', `source ${source}\nprintf '%s\\n%s' "$HARNESS_DSH_ENTRY" "$HEP_DSH"`], env)
  const control = read('tools/hep-env.sh'), platform = read('harness-engineering-platform/packages/tooling/hep-deploy/platform-support/tool-env.sh')
  assert.equal(control.status, 0, control.stderr); assert.equal(platform.status, 0, platform.stderr)
  assert.deepEqual(control.stdout.split('\n'), [realpathSync(entry), realpathSync(entry)])
  assert.equal(control.stdout, platform.stdout)
  const configured = run(['./tools/with-env.sh', 'dsh', '--version'], { ...env, HEP_DSH: explicit, HARNESS_DSH_ENTRY: entry })
  assert.equal(configured.status, 0, configured.stderr); assert.equal(configured.stdout.trim(), 'explicit')
  const bare = run(['bash', '-c', 'source tools/hep-env.sh\ndsh --version'], env)
  assert.equal(bare.status, 0, bare.stderr); assert.equal(bare.stdout.trim(), 'prepared')
  const missing = run(['bash', '-c', 'source tools/hep-env.sh'], { ...env, HARNESS_DSH_ENTRY: join(temporary, 'missing') })
  assert.equal(missing.status, 2)
  for (const source of ['tools/hep-env.sh', 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/tool-env.sh']) {
    const invalid = run(['bash', '-c', `source ${source}`], { ...env, HARNESS_DSH_ENTRY: join(temporary, 'missing') })
    assert.equal(invalid.status, 2, source)
  }
})
test('单一代理参数用于原生 fetch 的外部请求，项目子命令继承选择，本机请求直接连接', { timeout: 15000 }, async t => {
  const direct = createServer((_request, response) => response.end('direct'))
  const proxy = createServer((request, response) => { assert.equal(request.url, 'http://hep-acceptance.invalid/'); response.end('proxy') })
  const tunnels = new Set()
  proxy.on('connect', (request, socket) => {
    assert.equal(request.url, 'hep-acceptance.invalid:80')
    tunnels.add(socket); socket.on('close', () => tunnels.delete(socket))
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nproxy'))
  })
  await Promise.all([new Promise(done => direct.listen(0, '127.0.0.1', done)), new Promise(done => proxy.listen(0, '127.0.0.1', done))])
  t.after(() => { for (const socket of tunnels) socket.destroy(); direct.closeAllConnections(); proxy.closeAllConnections(); direct.close(); proxy.close() })
  const script = `const direct=await fetch('http://127.0.0.1:${direct.address().port}/',{signal:AbortSignal.timeout(5000)});const proxy=await fetch('http://hep-acceptance.invalid/',{signal:AbortSignal.timeout(5000)});console.log(JSON.stringify({direct:await direct.text(),proxy:await proxy.text(),bypass:process.env.NO_PROXY,enabled:process.env.NODE_USE_ENV_PROXY}));`
  const child = spawn('bash', ['-c', 'set -e; source tools/hep-env.sh --proxy "$http_proxy"\nexec ./tools/with-env.sh node --input-type=module -'], { cwd: root,
    env: { ...process.env, NODE_USE_ENV_PROXY: undefined, http_proxy: `http://127.0.0.1:${proxy.address().port}`, HTTP_PROXY: '', https_proxy: '', HTTPS_PROXY: '', NO_PROXY: 'existing.invalid,[::1]', no_proxy: 'another.invalid' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''; child.stdout.on('data', value => { stdout += value }); child.stderr.on('data', value => { stderr += value }); child.stdin.end(script)
  t.after(() => child.kill())
  const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done) })
  assert.equal(code, 0, stderr)
  const value = JSON.parse(stdout)
  assert.equal(value.direct, 'direct'); assert.equal(value.proxy, 'proxy'); assert.equal(value.enabled, '1')
  assert.ok(value.bypass.includes('existing.invalid')); assert.ok(value.bypass.includes('another.invalid'))
  assert.ok(value.bypass.split(',').includes('::1')); assert.ok(!value.bypass.includes('[::1]'))
  assert.match(stderr, /下载代理：已开启/)
})

test('一个参数统一设置 HTTP、HTTPS、ALL_PROXY，无参数关闭并清除所有遗留代理', () => {
  const variables = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY', 'HEP_DOWNLOAD_PROXY']
  const probe = `console.log(JSON.stringify(${JSON.stringify(variables)}.map(key=>process.env[key]??null)))`
  const result = run(['bash', '-c', `set -e
    source tools/hep-env.sh http://127.0.0.1:17897
    ./tools/with-env.sh node -e '${probe}'
    source tools/hep-env.sh
    ./tools/with-env.sh node -e '${probe}'
  `], { HTTP_PROXY: 'http://old.invalid:1', all_proxy: 'socks5://old.invalid:1' })
  assert.equal(result.status, 0, result.stderr)
  const [enabled, disabled] = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(enabled, [...Array(6).fill('http://127.0.0.1:17897'), '1', 'http://127.0.0.1:17897'])
  assert.deepEqual(disabled, [...Array(7).fill(null), ''])
  assert.match(result.stderr, /下载代理：已开启/)
  assert.match(result.stderr, /下载代理：已关闭/)
})

test('代理缺参和不支持的协议明确失败，状态不输出代理凭据', () => {
  for (const args of ['--proxy', '--proxy socks5://127.0.0.1:7897', '--proxy invalid', '--proxy ""', '--unknown']) {
    const result = run(['bash', '-c', `source tools/hep-env.sh ${args}`])
    assert.equal(result.status, 2, `${args}: ${result.stderr}`)
    assert.match(result.stderr, /代理地址|用法/)
  }
  const result = run(['bash', '-c', 'source tools/hep-env.sh --proxy http://example-user:example-password@127.0.0.1:7897'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!result.stderr.includes('example-user') && !result.stderr.includes('example-password'))
  assert.match(result.stderr, /http:\/\/127\.0\.0\.1:7897/)
})

test('选定工具使用异名文件时，裸命令和env shebang仍使用同一解释器', t => {
  const directory = temporaryDirectory(t, 'hep-command-selection-')
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const script = (name, content) => {
    const file = join(directory, name)
    writeFileSync(file, `#!/bin/sh\n${content}\n`); chmodSync(file, 0o755)
    return file
  }
  const expectedPython = run(['./tools/with-env.sh', 'python3', '-c', 'import sys; print(sys.executable)'])
  assert.equal(expectedPython.status, 0, expectedPython.stderr)
  const python = script('python3.10-selected', `exec ${quote(expectedPython.stdout.trim())} "$@"`)
  const node = script('node-selected', `exec ${quote(process.execPath)} "$@"`)
  const pnpm = script('pnpm-selected', 'printf "selected-pnpm\\n"')
  for (const name of ['python', 'python3', 'node', 'pnpm']) script(name, `printf "foreign-${name}\\n"`)
  const nodeShebang = join(directory, 'node-shebang')
  writeFileSync(nodeShebang, '#!/usr/bin/env node\nconsole.log(process.version)\n'); chmodSync(nodeShebang, 0o755)
  const pythonShebang = join(directory, 'python-shebang')
  writeFileSync(pythonShebang, '#!/usr/bin/env python3\nimport sys; print(sys.executable)\n'); chmodSync(pythonShebang, 0o755)
  const probe = `const {spawnSync}=require('node:child_process');const call=(command,args=[])=>{const r=spawnSync(command,args,{encoding:'utf8'});if(r.status!==0)throw Error(r.stderr);return r.stdout.trim()};console.log(JSON.stringify({node:process.version,python:call('python',['-c','import sys; print(sys.executable)']),python3:call('python3',['-c','import sys; print(sys.executable)']),pnpm:call('pnpm',['--version']),nodeShebang:call(${JSON.stringify(nodeShebang)}),pythonShebang:call(${JSON.stringify(pythonShebang)})}));`
  for (const entry of ['tools/hep-env.sh', 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/tool-env.sh']) {
    const result = run(['bash', '-c', `source ${entry}\nnode -e ${quote(probe)}`], { HEP_NODE: node, HEP_PYTHON: python, HEP_PNPM: pnpm })
    assert.equal(result.status, 0, `${entry}: ${result.stderr}`)
    assert.deepEqual(JSON.parse(result.stdout), { node: process.version, python: expectedPython.stdout.trim(), python3: expectedPython.stdout.trim(), pnpm: 'selected-pnpm', nodeShebang: process.version, pythonShebang: expectedPython.stdout.trim() })
  }
})

test('相对工具路径生效后换cwd仍支持真实venv与env shebang，业务独立fallback保持同一选择', t => {
  const directory = temporaryDirectory(t, 'hep relative tools ')
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const scripts = join(directory, 'runtimes'), nested = join(directory, 'nested'), fallback = join(directory, 'standalone-business/tools')
  for (const path of [scripts, nested, fallback]) mkdirSync(path, { recursive: true })
  const script = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); return path }
  const node = script(join(scripts, 'chosen-node'), `#!/bin/sh\nexec ${quote(process.execPath)} "$@"\n`)
  const pnpm = script(join(scripts, 'chosen-pnpm'), '#!/usr/bin/env node\nconsole.log("selected-pnpm:"+process.version)\n')
  const dsh = script(join(scripts, 'chosen-dsh'), '#!/usr/bin/env node\nconsole.log("selected-dsh:"+process.version)\n')
  for (const name of ['node', 'python3', 'pnpm']) script(join(scripts, name), `#!/bin/sh\nprintf 'foreign-${name}\\n'\n`)
  const selectedPython = run(['./tools/with-env.sh', 'python3', '-c', 'import sys; print(sys.executable)'])
  assert.equal(selectedPython.status, 0, selectedPython.stderr)
  const venv = join(directory, 'venv'), python = join(venv, 'bin/python')
  const prepared = spawnSync(selectedPython.stdout.trim(), ['-m', 'venv', '--without-pip', venv], { encoding: 'utf8' })
  assert.equal(prepared.status, 0, prepared.stderr)
  for (const name of ['hep-env.sh', 'node', 'python3']) {
    const target = join(fallback, name)
    copyFileSync(join(root, 'manager-workspace/business-agents/tools', name), target); chmodSync(target, 0o755)
  }
  const nodeShebang = script(join(directory, 'node-shebang'), '#!/usr/bin/env node\nconsole.log(process.version)\n')
  const pythonCode = 'import json,sys; print(json.dumps({"prefix":sys.prefix,"executable":sys.executable}))'
  const pythonShebang = script(join(directory, 'python-shebang'), `#!/usr/bin/env python3\n${pythonCode}\n`)
  const probe = `const {spawnSync}=require('node:child_process');const call=(command,args=[])=>{const r=spawnSync(command,args,{encoding:'utf8'});if(r.status!==0)throw Error(r.stderr);return r.stdout.trim()};console.log(JSON.stringify({selected:[process.env.HEP_NODE,process.env.HEP_PYTHON,process.env.HEP_PNPM,process.env.HEP_LFX_PYTHON,process.env.HEP_DSH,process.env.HARNESS_DSH_ENTRY],roots:[process.env.HARNESS_PROGRAM_ROOT,process.env.HARNESS_ASSET_ROOT,process.env.HARNESS_MANAGER_DSH_HOME],node:process.version,python:JSON.parse(call('python3',['-c',${JSON.stringify(pythonCode)}])),lfx:JSON.parse(call(process.env.HEP_LFX_PYTHON,['-c',${JSON.stringify(pythonCode)}])),pnpm:call(process.env.HEP_PNPM,['--version']),dsh:call(process.env.HEP_DSH,['--version']),nodeShebang:call(${JSON.stringify(nodeShebang)}),pythonShebang:JSON.parse(call(${JSON.stringify(pythonShebang)}))}));`
  const program = join(root, 'harness-engineering-platform')
  const data = join(directory, 'data'), manager = join(directory, 'manager')
  mkdirSync(data); mkdirSync(manager)
  for (const [entry, programRoot] of [
    [join(root, 'tools/hep-env.sh'), program],
    [join(program, 'packages/tooling/hep-deploy/platform-support/tool-env.sh'), program],
    [join(root, 'manager-workspace/business-agents/tools/hep-env.sh'), program],
    [join(fallback, 'hep-env.sh'), ''],
  ]) {
    const result = spawnSync('bash', ['-c', 'set -e; source "$1" --inherit; cd "$2"; node -e "$3"', 'fixture', entry, nested, probe], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, HARNESS_PROGRAM_ROOT: programRoot ? relative(directory, programRoot) : '',
        HARNESS_ASSET_ROOT: './data', HARNESS_MANAGER_DSH_HOME: './manager', HEP_DSH: './runtimes/chosen-dsh',
        HEP_NODE: './runtimes/chosen-node', HEP_PYTHON: './venv/bin/python', HEP_PNPM: './runtimes/chosen-pnpm', HEP_LFX_PYTHON: './venv/bin/python' },
    })
    assert.equal(result.status, 0, `${entry}: ${result.stderr}`)
    const actual = JSON.parse(result.stdout)
    assert.ok(actual.selected.every(isAbsolute), entry)
    assert.deepEqual(actual.selected.map(path => resolve(path)), [node, python, pnpm, python, dsh, dsh], '固定目录；Python不解开可执行文件符号链接')
    assert.deepEqual(actual.roots.map(path => path ? resolve(path) : ''), [programRoot, data, manager], '根目录按调用者cwd固定')
    assert.equal(actual.node, process.version); assert.equal(actual.nodeShebang, process.version)
    assert.equal(actual.pnpm, `selected-pnpm:${process.version}`)
    assert.equal(actual.dsh, `selected-dsh:${process.version}`)
    for (const value of [actual.python, actual.pythonShebang, actual.lfx]) {
      assert.equal(resolve(value.executable), python, '保留venv解释器路径')
      assert.equal(realpathSync(value.prefix), realpathSync(venv), '真实Python仍使用venv前缀')
    }
  }
})

test('当前用户的~根目录生效后不被子进程cwd重新解释', t => {
  const directory = temporaryDirectory(t, 'hep roots '), data = join(directory, 'data'), manager = join(directory, 'manager'), nested = join(directory, 'nested')
  for (const path of [data, manager, nested]) mkdirSync(path)
  const program = join(root, 'harness-engineering-platform'), homePath = path => '~/' + relative(process.env.HOME, path)
  for (const entry of ['tools/hep-env.sh', 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/tool-env.sh', 'manager-workspace/business-agents/tools/hep-env.sh']) {
    const result = spawnSync('bash', ['-c', 'set -e; source "$1" --inherit; cd "$2"; "$HEP_NODE" -e \'console.log(JSON.stringify([process.env.HARNESS_PROGRAM_ROOT,process.env.HARNESS_ASSET_ROOT,process.env.HARNESS_MANAGER_DSH_HOME]))\'',
      'fixture', join(root, entry), nested], { cwd: directory, encoding: 'utf8', env: { ...process.env,
      HARNESS_PROGRAM_ROOT: homePath(program), HARNESS_ASSET_ROOT: homePath(data), HARNESS_MANAGER_DSH_HOME: homePath(manager) } })
    assert.equal(result.status, 0, `${entry}: ${result.stderr}`)
    const actual = JSON.parse(result.stdout)
    assert.ok(actual.every(isAbsolute))
    assert.deepEqual(actual.map(path => resolve(path)), [program, data, manager])
  }
})

test('标准镜像构建与装载验证入口按需选择解释器，帮助命令不启动 Docker', t => {
  const directory = temporaryDirectory(t, 'hep adapter entry '), log = join(directory, 'python-calls')
  const selected = run(['./tools/with-env.sh', 'python3', '-c', 'import sys; print(sys.executable)'])
  assert.equal(selected.status, 0, selected.stderr)
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const python = join(directory, 'python-selected')
  writeFileSync(python, `#!/bin/sh\nprintf 'probe\\n' >> ${quote(log)}\n[ "$HEP_TEST_DENY_PYTHON" != 1 ] || exit 14\nexec ${quote(selected.stdout.trim())} "$@"\n`); chmodSync(python, 0o755)
  for (const name of ['build-image.sh', 'verify-load.sh']) {
    const entry = join(root, 'harness-engineering-platform/packages/runtime/hep-business-runtime/adapter', name)
    const env = { ...process.env, HEP_NODE: process.execPath, HEP_PYTHON: './python-selected' }
    const valid = spawnSync('bash', [entry, '--help'], { cwd: directory, env, encoding: 'utf8' })
    assert.equal(valid.status, 0, `${name}: ${valid.stderr}`)
    assert.match(valid.stdout, /Usage:/)
    const invalid = spawnSync('bash', [entry, '--help'], { cwd: directory, env: { ...env, HEP_TEST_DENY_PYTHON: '1' }, encoding: 'utf8' })
    assert.equal(invalid.status, 0, name)
    assert.match(invalid.stdout, /Usage:/)
  }
  assert.equal(existsSync(log), false)
})

test('命令适配器拒绝缺失目标、自身及交叉适配器，避免PATH再次选择导致递归', () => {
  const variables = { node: 'HEP_NODE', python: 'HEP_PYTHON', python3: 'HEP_PYTHON', pnpm: 'HEP_PNPM' }
  for (const [name, variable] of Object.entries(variables)) {
    const file = join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/bin', name)
    for (const target of ['', file, join(root, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/bin', name === 'python' ? 'python3' : 'node')]) {
      const result = spawnSync(file, ['--version'], { encoding: 'utf8', env: { ...process.env, [variable]: target }, timeout: 1500 })
      assert.equal(result.status, 2, `${name}: ${result.stderr}`)
      assert.equal(result.error, undefined)
    }
  }
})
