import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 读取或创建控制仓管理的目录。逐级核对目录，避免通过链接改写外部状态。 */
export function storageDirectory(root: string, relativePath: string, create = false) {
  let path = root
  for (const part of relativePath.split('/')) {
    if (!part || part === '.' || part === '..') throw Error(`存储目录无效：${relativePath}`)
    path = join(path, part)
    let stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat && create) {
      mkdirSync(path, { recursive: true, mode: 0o700 })
      stat = lstatSync(path)
    }
    if (stat && (!stat.isDirectory() || realpathSync(path) !== path)) throw Error(`存储路径须为真实目录：${path}`)
  }
  return path
}

export function testScratch(root = resolve(import.meta.dirname, '..')) {
  return mkdtempSync(join(storageDirectory(root, '.tmp/work', true), 'test-'))
}
