import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { persistentOutput } from './storage.mts'
import { readWorkspaceLock } from './workspace-lock.mts'
import { repositoryPathsFor } from './hep-lab-space.mts'

export function runtimeBundlePath(root: string, image?: { archiveSha256?: string }) {
  assert.match(image?.archiveSha256 ?? '', /^[a-f0-9]{64}$/u, '工作区锁缺少可恢复的 Runtime 归档摘要')
  return join(root, '.hep/state/runtime-bundles', image!.archiveSha256!)
}

export async function workspaceRuntime(root: string, environment: string) {
  const program = join(root, 'harness-engineering-platform'), data = join(root, repositoryPathsFor(root).data)
  const { releaseArchitecture, deploymentBuildEnvironment } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/release-config.mts')
  const runtime = await import('../harness-engineering-platform/packages/tooling/hep-deploy/runtime-bundle.mts')
  return { ...runtime, program, data, arch: releaseArchitecture(program, data, environment), buildEnv: deploymentBuildEnvironment(data) }
}

async function buildBundle(root: string, api: Awaited<ReturnType<typeof workspaceRuntime>>, destination: string,
  { declarations, buildNetwork }: { declarations?: string, buildNetwork?: 'host' }) {
  const { program, arch } = api
  const output = resolve(destination)
  persistentOutput(root, output)
  assert.ok(!existsSync(output), 'Runtime 构建输出必须是新目录')
  mkdirSync(dirname(output), { recursive: true })
  const pending = mkdtempSync(join(dirname(output), '.runtime-build-'))
  try {
    const report = join(pending, api.runtimeBuildEvidenceName)
    execFileSync('bash', [join(program, 'packages/runtime/hep-business-runtime/adapter/build-image.sh'),
      '--arch', arch, '--no-cache', '--evidence-output', report,
      ...(declarations ? ['--declarations', resolve(declarations)] : []),
      ...(buildNetwork ? ['--build-network', buildNetwork] : []),
    ], { cwd: program, env: { ...process.env, ...api.buildEnv }, stdio: ['inherit', 2, 2] })
    const id = JSON.parse(readFileSync(report, 'utf8')).local_image_id
    assert.match(id, /^sha256:[a-f0-9]{64}$/u)
    execFileSync('docker', ['image', 'save', '--output', join(pending, api.runtimeArchiveName), id], { stdio: ['ignore', 2, 2] })
    api.verifyRuntimeBundle(program, arch, pending)
    renameSync(pending, output)
    console.log(JSON.stringify(api.verifyRuntimeBundle(program, arch, output), null, 2))
  } finally {
    rmSync(pending, { recursive: true, force: true })
  }
}

function loadOrVerify(api: Awaited<ReturnType<typeof workspaceRuntime>>, directory: string, load: boolean | undefined, locked: any) {
  const { program, data, arch } = api
  if (load) return api.probeRuntimeBundle(program, data, arch, directory, locked)
  return api.verifyRuntimeBundle(program, arch, directory, locked)
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    environment: { type: 'string' }, directory: { type: 'string' }, declarations: { type: 'string' }, 'build-network': { type: 'string' },
    load: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help || !positionals.length) {
    console.log(`hep-lab runtime build --environment <环境> --directory <新原件目录> [--declarations <DSH 声明目录>] [--build-network host]
hep-lab runtime verify [--environment <环境>] [--directory <原件目录>] [--load]
hep-lab runtime export --directory <交接目录>
hep-lab runtime import --directory <原件目录> [--load]`)
    return
  }
  const [command] = positionals
  assert.ok(positionals.length === 1 && ['build', 'verify', 'export', 'import'].includes(command), '未知 Runtime 操作')
  assert.ok(!values.load || ['verify', 'import'].includes(command), '--load 仅用于 verify 或 import')
  assert.ok(values.declarations === undefined || command === 'build', '--declarations 仅用于 build')
  const buildNetwork = values['build-network']
  assert.ok(buildNetwork === undefined || (command === 'build' && buildNetwork === 'host'), '--build-network host 仅用于 build')
  const root = resolve(import.meta.dirname, '..')
  const lock = readWorkspaceLock(root)
  const environment = values.environment ?? lock?.environment
  assert.ok(environment && (command === 'verify' || values.directory), '需要指定部署环境和原件目录')
  const api = await workspaceRuntime(root, environment)
  const { program, data, arch } = api
  if (command === 'build') return buildBundle(root, api, values.directory!, { declarations: values.declarations, buildNetwork })
  const locked = lock?.environment === environment && api.validRuntimeBundleIdentity(lock?.image) ? lock.image : undefined
  const provided = values.directory && resolve(values.directory)
  if (command === 'verify') {
    console.log(JSON.stringify(loadOrVerify(api, provided || runtimeBundlePath(root, locked), values.load, locked), null, 2))
    return
  }
  assert.ok(locked, '操作需要已锁定的 Runtime Image ID、归档和构建证据摘要')
  const stored = runtimeBundlePath(root, locked)
  if (command === 'export') {
    persistentOutput(root, provided!)
    console.log(JSON.stringify(api.copyRuntimeBundle(program, arch, stored, provided!, locked), null, 2))
    return
  }
  const verified = api.copyRuntimeBundle(program, arch, provided!, stored, locked)
  console.log(JSON.stringify(values.load ? api.probeRuntimeBundle(program, data, arch, stored, locked) : verified, null, 2))
}

if (import.meta.main) main().catch(error => {
  console.error(`hep-lab: ${error.message}`)
  process.exitCode = 1
})
