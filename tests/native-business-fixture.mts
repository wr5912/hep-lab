import assert from 'node:assert/strict'
import { readFileSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { withWorkspaceBusinessAssets } from '../tools/check-business-assets.mts'
import { repositoryLayoutFor, repositoryPathsFor } from '../tools/hep-lab-space.mts'
import { runtimeBundlePath } from '../tools/runtime.mts'
import { readWorkspaceLock } from '../tools/workspace-lock.mts'
import { runtimePackageManifest } from '../harness-engineering-platform/packages/host/hep-context/contracts/dsh-runtime.ts'
import { standardNodeModulesRoot } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { prepareBuildEnvironment } from '../harness-engineering-platform/packages/tooling/hep-deploy/build/build-env.mts'
import { businessRuntimeArtifacts } from '../harness-engineering-platform/packages/tooling/hep-deploy/business-runtime-projection.mts'
import { expectedImage } from '../harness-engineering-platform/packages/tooling/hep-deploy/image.mts'
import { preparedStandardNodeResources, prepareStandardNodeResources } from '../harness-engineering-platform/packages/tooling/hep-deploy/prepare.mts'
import { runtimeDsh } from '../harness-engineering-platform/packages/tooling/hep-deploy/profile/runtime-dsh.mts'
import { runtimeArchiveName, validRuntimeBundleIdentity } from '../harness-engineering-platform/packages/tooling/hep-deploy/runtime-bundle.mts'
import { readStandardRuntimeNodeLock } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/standard-dependencies.mts'

type NativeBusinessTestResources = { anchor: string; nodeModules?: string }

export async function prepareNativeBusinessTestResources(root: string): Promise<NativeBusinessTestResources> {
  const { paths, installed } = repositoryLayoutFor(root)
  const program = join(root, paths.platform)
  const entry = process.env.HARNESS_DSH_ENTRY
  assert.ok(entry, '原生业务测试需要锁定的宿主 DSH 入口')
  runtimeDsh(program, entry, 'probe')
  const anchor = runtimePackageManifest('@deepseek-ai/dsh-mcp-client', entry)
  if (installed || !paths.platform_plugins) return { anchor }

  const image = readWorkspaceLock(root)?.image
  assert.ok(validRuntimeBundleIdentity(image), '原生业务测试需要锁定的标准 Runtime 原件')
  assert.equal(expectedImage(program, image.arch).fingerprint, image.fingerprint, '标准 Runtime 须与程序来源一致')
  try { businessRuntimeArtifacts(program) }
  catch {
    await prepareBuildEnvironment('pack', program, { ...process.env, CI: 'true', HEP_OFFLINE: '1' })
    businessRuntimeArtifacts(program)
  }
  const target = dirname(standardNodeModulesRoot(program, image.arch))
  const prepared = preparedStandardNodeResources(target, image) ?? await prepareStandardNodeResources({
    programRoot: program, dataRoot: join(root, paths.data), arch: image.arch,
    imageArchive: join(runtimeBundlePath(root, image), runtimeArchiveName),
    imageId: image.id, archiveSha256: image.archiveSha256,
  })
  for (const [name, version] of Object.entries(readStandardRuntimeNodeLock(program))) {
    const manifest = JSON.parse(readFileSync(join(prepared.nodeModules, name, 'package.json'), 'utf8'))
    assert.equal(manifest.version, version, `原生业务测试的共享依赖 ${name} 与 Runtime 锁版本不一致`)
  }
  return { anchor, nodeModules: prepared.nodeModules }
}

export function withNativeBusinessTestAssets<T>(root: string, resources: NativeBusinessTestResources, run: (business: string) => Promise<T>): Promise<T> {
  return withWorkspaceBusinessAssets(root, { activeOnly: true }, async business => {
    if (resources.nodeModules) {
      assert.notEqual(business, join(root, repositoryPathsFor(root).business_agents), '共享依赖只可链接到临时业务快照')
      symlinkSync(resources.nodeModules, join(business, 'node_modules'))
    }
    const previous = process.env.DSH_MCP_CLIENT_ANCHOR
    process.env.DSH_MCP_CLIENT_ANCHOR = resources.anchor
    try { return await run(business) }
    finally {
      if (previous === undefined) delete process.env.DSH_MCP_CLIENT_ANCHOR
      else process.env.DSH_MCP_CLIENT_ANCHOR = previous
    }
  })
}
