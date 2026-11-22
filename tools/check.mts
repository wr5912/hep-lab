import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { repositoryPaths } from './hep-lab-space.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const paths = ['.', ...Object.values(repositoryPaths)].flatMap(path => ['--root', join(root, path)])
const runner = join(root, repositoryPaths.platform, 'platform', 'check', 'runner.mts')
const result = spawnSync(process.execPath, [runner, ...paths, ...process.argv.slice(2)], { stdio: 'inherit', timeout: 180_000 })
if (result.error) console.error(`hep check: ${result.error.message}`)
process.exitCode = result.status ?? 1
