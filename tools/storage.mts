import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const under = (path: string, parent: string) => path === parent || path.startsWith(parent + sep)

export function directory(root: string, name: string, create = false) {
  let path = root
  for (const part of name.split('/')) {
    if (!part || part === '.' || part === '..') throw Error(`非法目录：${name}`)
    path = join(path, part)
    if (create && !stat(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
    if (stat(path) && !stat(path)?.isDirectory()) throw Error(`目录不能是链接或文件：${path}`)
  }
  return path
}

export function testScratch(root = resolve(import.meta.dirname, '..')) {
  return mkdtempSync(join(directory(root, '.tmp/work', true), 'test-'))
}

export function persistentOutput(root: string, output: string) {
  const tmp = join(root, '.tmp')
  for (let path = resolve(output); ; path = dirname(path)) {
    if (under(path, tmp) || (stat(path) && under(realpathSync(path), tmp))) throw Error(`持久产物不能放入 .tmp：${output}`)
    if (path === dirname(path)) break
  }
}

export function writePersistentOutput(root: string, output: string, content: string, createOnly = false) {
  const file = resolve(root, output)
  persistentOutput(root, file)
  const scratch = testScratch(root)
  const staged = join(scratch, 'output')
  try {
    if (statSync(scratch).dev !== statSync(dirname(file)).dev) throw Error('验收输出与工作区 .tmp 须位于同一文件系统')
    writeFileSync(staged, content, { mode: 0o600, flag: 'wx' })
    if (createOnly) linkSync(staged, file)
    else renameSync(staged, file)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

function processPaths(pid: string, paths: string[]) {
  const proc = join('/proc', pid)
  try {
    if (stat(proc)?.uid !== process.getuid?.()) return
    const names = ['cwd', ...readdirSync(join(proc, 'fd')).map(fd => `fd/${fd}`)]
    if (pid !== String(process.pid)) names.push('exe') // 迁移命令可由旧工具链自身启动。
    for (const name of names) {
      try { paths.push(readlinkSync(join(proc, name))) } catch { /* 进程或文件已关闭 */ }
    }
  } catch { /* 进程已退出或不可读 */ }
}

// Docker 已停止的容器仍需要原来的绑定源才能再次启动。
export function occupiedPaths(): string[] {
  const paths: string[] = []
  if (existsSync('/proc/self/mountinfo')) {
    for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')) {
      paths.push(line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8))))
    }
    for (const pid of readdirSync('/proc')) if (/^\d+$/.test(pid)) processPaths(pid, paths)
  }
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    const ids = docker('ps', '-aq')
    if (ids) paths.push(...docker('inspect', '--format', '{{range .Mounts}}{{println .Source}}{{end}}', ...ids.split('\n')).split('\n').filter(Boolean))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('无法核实 Docker 挂载，跳过清理或迁移')
  }
  return paths
}

export async function autoClean(root: string) {
  try {
    const { autoClean } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/layout/temporary-gc.mts')
    const result = autoClean(root)
    if ('failed' in result) {
      for (const item of result.failed) console.error(`hep-lab 临时清理 ${item.path} ${item.message}`)
    }
  } catch (error) {
    console.error(`hep-lab 临时清理跳过，${(error as Error).message}`)
  }
}

export function storageInventory(root: string) {
  const expected = new Set(['.git', '.gitignore', '.pytest.ini', '.tmp', '.hep', '.agents', 'AGENTS.md', 'README.md', 'tools',
    'manager-workspace', 'harness-engineering-platform', 'platform-manager-dsh-home'])
  const unexpected = readdirSync(root).filter(name => !expected.has(name))
  const sizesKiB: Record<string, number> = {}
  for (const name of ['.tmp', '.hep/state', '.hep/operations', '.hep/toolchain', '.hep/evidence', '.hep/releases']) {
    const path = directory(root, name)
    if (existsSync(path)) sizesKiB[name] = Number(execFileSync('du', ['-skx', path], { encoding: 'utf8' }).split(/\s/)[0])
  }
  return { unexpected, sizesKiB }
}
