import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

export function storageInventory(root: string, unexpected: string[]) {
  const sizesKiB: Record<string, number> = {}
  for (const name of ['.tmp', '.hep/state', '.hep/operations', '.hep/toolchain', '.hep/evidence', '.hep/releases']) {
    const path = directory(root, name)
    if (existsSync(path)) sizesKiB[name] = Number(execFileSync('du', ['-skx', path], { encoding: 'utf8' }).split(/\s/)[0])
  }
  return { unexpected, sizesKiB }
}
