import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { repositoryPaths, repositoryPathsForLayout } from '../tools/hep-lab-space.mts'

export const temporaryDirectory = (test, prefix) => {
  const path = mkdtempSync(join(tmpdir(), prefix))
  test.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

export const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
export const commit = path => git(path, 'rev-parse', 'HEAD')
export const setupGit = path => {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-b', 'main')
  git(path, 'config', 'user.name', 'Repository Test')
  git(path, 'config', 'user.email', 'test@example.invalid')
}

export function fixture(t, plugins = false) {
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
