import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, globSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { archiveFile, digest, json, npmName, readJson, version, type Archive, type Domain } from './plugin-release-contract.mts'

export const pluginNodeVersion = '24.22.3'
export const pluginPnpmVersion = '11.28.5'

const pnpm = 'pnpm'

function sourceCommands(checkout: string) {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:ACTIONS_|GH_TOKEN|GITHUB_TOKEN)/u.test(name)))
  const capture = (bin: string, args: string[], cwd = checkout) =>
    execFileSync(bin, args, { cwd, env: environment, encoding: 'utf8', timeout: 300_000, maxBuffer: 8 * 1024 * 1024 }).trim()
  const run = (bin: string, args: string[], cwd = checkout) =>
    execFileSync(bin, args, { cwd, env: environment, timeout: 300_000, stdio: ['ignore', 2, 2] })

  return { capture, run }
}

type BuildCommands = ReturnType<typeof sourceCommands>
type BuildContext = BuildCommands & { checkout: string; directory: string; domain: Domain }

function installSources({ checkout, directory, run }: BuildContext, platform?: { directory: string; packages: Archive[] }) {
  const installedPlatform = join(dirname(directory), 'platform-installed')
  const deps: Record<string, string> = Object.create(null)
  run(pnpm, ['install', '--frozen-lockfile'])
  if (platform) for (const item of platform.packages) {
    const archive = resolve(platform.directory, archiveFile(item.sha256))
    const raw = readFileSync(archive)
    assert.ok(raw.length === item.bytes && digest(raw) === item.sha256, `平台插件原件不同：${item.name}`)
    deps[item.name] = 'file:' + archive
    const target = join(checkout, 'node_modules', item.name)
    const payload = join(installedPlatform, item.name)
    mkdirSync(dirname(target), { recursive: true })
    mkdirSync(payload, { recursive: true })
    run('tar', ['-xzf', archive, '--strip-components=1', '-C', payload])
    symlinkSync(payload, target, 'dir')
  }

  return deps
}

export function buildPluginArchives(domain: Domain, checkout: string, directory: string,
  platform?: { directory: string; packages: Archive[] }) {
  const commands = sourceCommands(checkout)
  const { capture, run } = commands
  assert.equal(process.versions.node, pluginNodeVersion, '插件构建需要固定 Node 版本')
  assert.equal(capture(pnpm, ['--version']), pluginPnpmVersion, '插件构建需要固定 pnpm 版本')
  assert.equal(readJson(join(checkout, 'package.json')).packageManager, `pnpm@${pluginPnpmVersion}`)
  assert.equal(Boolean(platform), domain === 'business', '业务插件须使用已验证的平台插件原件')
  const context = { checkout, directory, domain, ...commands }
  const deps = installSources(context, platform)
  run(pnpm, ['test'])
  mkdirSync(directory)
  const install = join(dirname(directory), 'installed')
  mkdirSync(install)
  const { items, archiveTests } = packPlugins(context, deps)
  installAndTest(context, install, items, deps, archiveTests)
  return items
}

function archive({ directory, capture }: BuildContext, cwd: string, filename: string, expected: any): Archive {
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

function installAndTest({ directory, run }: BuildContext, install: string, items: Archive[], deps: Record<string, string>, archiveTests: string[]) {
  const requirements = { ...deps }
  for (const item of items) requirements[item.name] = `file:${join(directory, archiveFile(item.sha256))}`
  writeFileSync(join(install, 'package.json'), json({ name: 'hep-plugin-archive-test', private: true, type: 'module', dependencies: requirements }))
  run(pnpm, ['install', '--lockfile-only', '--ignore-scripts', '--prefer-offline'], install)
  run(pnpm, ['fetch', '--ignore-scripts', '--prefer-offline'], install)
  run(pnpm, ['install', '--offline', '--ignore-scripts', '--frozen-lockfile'], install)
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

function packPlugins(context: BuildContext, deps: Record<string, string>) {
  const { domain, checkout, directory, capture } = context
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
      for (const name of ['workspace-boundary', 'policy-input', 'workbook-relationships', 'notification-actions', 'notification-feed', 'threat-admission']) {
        archiveTests.push(join(cwd, 'test', name + '.test.mjs'))
      }
      archiveTests.push(...globSync(join(cwd, 'test/threat-admission.test.mjs')))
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
    return archive(context, cwd, name, packed)
  })
  return { items, archiveTests }
}
