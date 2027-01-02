import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { repositoryPathsFor } from './hep-lab-space.mts'
import { mountGuard, processUses, storageMounts } from './operation-registry.mts'

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
function entries(path: string) {
  return stat(path)?.isDirectory() ? readdirSync(path).sort().map(name => join(path, name)) : []
}

export function localDirectoryInventory(root: string) {
  let observed
  try { observed = storageMounts() } catch { /* 目录仍可盘点；引用状态在报告中标为未知。 */ }
  const { platform_manager_dsh_home: manager, business_agents: business, ...others } = repositoryPathsFor(root)
  const repositories = { control: '.', ...others, manager, business }
  return Object.entries(repositories).flatMap(([repository, prefix]) => {
    const repo = join(root, prefix)
    if (!stat(join(repo, '.git')) || realpathSync(repo) !== repo) return []
    return [{ repository, path: repo, directories: entries(repo).filter(path => {
      const name = relative(repo, path)
      return name.startsWith('.') && name !== '.git' && Boolean(stat(path)?.isDirectory() || stat(path)?.isSymbolicLink())
    }).map(path => {
      const name = relative(repo, path)
      const kind = name === '.tmp' ? 'temporary' : name === '.hep' ? 'state-and-configuration'
        : ['.local', '.hep-lab', '.pytest_cache', '.ruff_cache', '.code-review-graph', '.venv'].includes(name) ? 'legacy' : 'repository-tooling'
      let reference: string | null = null
      if (kind !== 'repository-tooling') {
        if (processUses(path)) reference = '有进程使用'
        else if (!observed) reference = '未能读取挂载引用'
        else {
          try { mountGuard(path, path, observed) }
          catch (error) { reference = (error as Error).message }
        }
      }
      return { name, kind, reference, symlink: stat(path)?.isSymbolicLink() === true }
    }) }]
  })
}
