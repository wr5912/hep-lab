import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { repositoryLayoutFor } from './hep-lab-space.mts'
import { publicOutput } from './package-process.mts'
import { testScratch } from './storage.mts'
import { readWorkspaceLock } from './workspace-lock.mts'

function checkAssets(root: string, business: string, activeOnly: boolean) {
  const result = spawnSync('bash', [join(root, 'tests/python.sh'), '--run', 'python3', 'tools/check_agents.py',
    ...(activeOnly ? ['--active-only'] : [])], {
    cwd: business, encoding: 'utf8', timeout: 120_000, env: { ...process.env, PIP_QUIET: '1' },
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = publicOutput([result.stdout, result.stderr].filter(Boolean).join('\n')).trim()
    throw new Error(detail || `业务资产检查退出：${result.status ?? result.signal}`)
  }
  return publicOutput(result.stdout)
}

export async function withWorkspaceBusinessAssets<T>(root: string, { activeOnly = false, expectedCommit }: { activeOnly?: boolean; expectedCommit?: string },
  useAssets: (business: string) => T | Promise<T>): Promise<T> {
  const { paths, installed } = repositoryLayoutFor(root)
  const business = join(root, paths.business_agents)
  if (installed || !paths.platform_plugins) return useAssets(business)

  const lockedCommit = () => readWorkspaceLock(root)?.repositories?.business_agents?.commit
  const commit = expectedCommit ?? lockedCommit()
  if (!commit || lockedCommit() !== commit) throw new Error('业务目录校验须使用工作区锁定的业务提交')
  const entry = join(root, paths.platform, 'packages/tooling/hep-deploy/workspace.mts')
  const { stageWorkspaceBusinessAssets } = await import(pathToFileURL(entry).href) as
    typeof import('../harness-engineering-platform/packages/tooling/hep-deploy/workspace.mts')
  const scratch = testScratch(root)
  try {
    const { target, assertSource } = stageWorkspaceBusinessAssets(scratch, business, join(root, paths.data), commit, activeOnly)
    const report = await useAssets(target)
    assertSource()
    if (lockedCommit() !== commit) throw new Error('业务来源锁在目录校验期间发生变化')
    return report
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

export function checkWorkspaceBusinessAssets(root: string, activeOnly = false, expectedCommit?: string) {
  return withWorkspaceBusinessAssets(root, { activeOnly, expectedCommit }, business => checkAssets(root, business, activeOnly))
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { root: { type: 'string' }, commit: { type: 'string' }, 'active-only': { type: 'boolean' } } })
  try {
    process.stdout.write(await checkWorkspaceBusinessAssets(resolve(values.root ?? join(import.meta.dirname, '..')), values['active-only'], values.commit))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
