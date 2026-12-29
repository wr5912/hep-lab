import assert from 'node:assert/strict'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

const verificationHomeInputs = ['locked-user.patch.yml', 'locked-global.AGENTS.md', 'locked-bootstrap.env', 'web-profile.package.json'] as const

export function verifyEvaluationHomeControls(program: string, origin?: string) {
  const directory = (root: string) => join(root, 'packages/runtime/hep-business-runtime/adapter/verification-home-controls')
  for (const name of verificationHomeInputs) {
    const file = join(directory(program), name)
    const state = lstatSync(file)
    assert.ok(state.isFile() && state.nlink === 1 && realpathSync(file) === file,
      'DSH 锁定 HOME 的控制文件须为独立普通文件：' + name)
    if (origin) {
      const reference = join(directory(origin), name)
      const original = lstatSync(reference)
      assert.ok(original.isFile() && original.nlink === 1 && realpathSync(reference) === reference
        && (original.mode & 0o777) === (state.mode & 0o777)
        && readFileSync(reference).equals(readFileSync(file)), '私有评测改变了冻结的 HOME 控制文件：' + name)
    }
  }
}
