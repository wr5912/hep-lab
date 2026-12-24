import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

export const originIdentity = (url: string) => url.replace(/^git@([^:]+):/, 'https://$1/')
  .replace(/^ssh:\/\/git@/, 'https://').replace(/^http:\/\//, 'https://').replace(/\.git\/?$/, '').replace(/\/$/, '')

// 生成文件采用 JSON 兼容 YAML，工作区引导不需要先安装 YAML 依赖。
export function readWorkspaceLock(root: string) {
  const path = join(root, '.hep/workspace.lock.yaml')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined
}

export function applyWorkspaceLock<T extends { repositories: Record<string, { commit?: string }> }>(root: string, config: T): T {
  const lock = readWorkspaceLock(root)
  if (lock) for (const [key, repository] of Object.entries(config.repositories)) {
    if (lock.repositories?.[key]?.commit) repository.commit = lock.repositories[key].commit
  }
  return config
}

type RepositoryIdentity = { path: string; commit: string | null; urls: string[] }
type SourceIdentities = Record<string, RepositoryIdentity>
type RepositoryPin = { path?: string; url?: string; commit?: string }

function matchesControlBase(root: string, pin: string, head: string | null): boolean {
  if (!head) return false
  try {
    execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', pin, head], { stdio: 'ignore', timeout: 5000 })
    return true
  } catch { return false }
}

function lockedRepositoryIssues(root: string, key: string, source: RepositoryIdentity, record: RepositoryPin | undefined, exact: boolean) {
  if (!record?.commit || !/^[a-f0-9]{40}$/.test(record.commit)) return [`来源锁缺少 ${key} 的完整提交`]
  const issues = []
  if (record.path !== source.path) issues.push(`来源锁的 ${key} 路径不符，应为 ${source.path}`)
  const origin = typeof record.url === 'string' ? originIdentity(record.url) : undefined
  if (!source.urls.map(originIdentity).includes(origin ?? '')) issues.push(`来源锁的 ${key} Git 来源与声明不符`)
  const matches = source.commit === record.commit || (key === 'workspace' && !exact && matchesControlBase(root, record.commit, source.commit))
  if (!matches) issues.push(`${key} 当前提交 ${source.commit} 与来源锁 ${record.commit} 不一致`)
  return issues
}

/** 正式候选与研发核验使用相同的来源判据。日常锁允许控制仓基线是当前 HEAD 的祖先。 */
export function workspaceLockIssues(root: string, version: number, actual: SourceIdentities, lock = readWorkspaceLock(root)): string[] {
  if (lock?.schemaVersion !== 1) return ['完整研发工作区需要 .hep/workspace.lock.yaml 来源锁']
  const issues: string[] = []
  if (lock.directoryLayoutVersion !== version) issues.push('来源锁的目录合同版本与工作区不符')
  const pinned = lock.repositories ?? {}
  for (const key of Object.keys(pinned)) if (!Object.hasOwn(actual, key)) issues.push(`来源锁包含未登记的仓库：${key}`)
  return issues.concat(Object.entries(actual).flatMap(([key, source]) =>
    lockedRepositoryIssues(root, key, source, pinned[key], lock.controlCommit === 'exact')))
}
