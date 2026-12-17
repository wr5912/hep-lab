import assert from 'node:assert/strict'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { managedModelCredential } from '../harness-engineering-platform/packages/host/hep-context/contracts/model-credential.ts'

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

/** 解析同批官方模型的凭据。调用方只把结果交给私有评测子进程。 */
export async function resolveRegressionCredential(originalProgramRoot: string, originalManagerHome: string, originalDataRoot?: string) {
  assert.equal(realpathSync(originalProgramRoot), originalProgramRoot)
  assert.equal(realpathSync(originalManagerHome), originalManagerHome)
  assert.equal(basename(originalProgramRoot), 'harness-engineering-platform')
  assert.equal(originalManagerHome, join(dirname(originalProgramRoot), 'platform-manager-dsh-home'))

  if (originalDataRoot) {
    const binding = managedModelCredential(originalProgramRoot, originalDataRoot)
    if (binding?.provider === 'deepseek-official') return { DEEPSEEK_API_KEY: binding.read() }
  }

  const path = join(originalManagerHome, '.credentials.yaml')
  const state = lstatSync(path)
  assert.ok(state.isFile() && state.uid === process.getuid?.() && (state.mode & 0o077) === 0,
    '08 要求同批管理身份拥有私有 DSH 凭据文件')

  const provider = join(originalProgramRoot, '.hep/toolchain/installed/dsh/packages/credentials/credentials-local')
  const fromRuntime = createRequire(join(provider, 'package.json'))
  const { Context } = await import(pathToFileURL(fromRuntime.resolve('@deepseek-ai/cordis')).href)
  const { credentialRef } = await import(pathToFileURL(fromRuntime.resolve('@deepseek-ai/dsh-credentials')).href)
  const { LocalCredentialProvider } = await import(pathToFileURL(join(provider, 'lib/index.js')).href)
  const ctx = new Context()
  const fiber = ctx.plugin(LocalCredentialProvider, { path, watch: false })
  try {
    await fiber
    const selected = await ctx.credentials.resolve(credentialRef('DEEPSEEK_API_KEY'))
    assert.ok(selected?.source === 'file' && typeof selected.value === 'string' && selected.value.trim(),
      '08 缺少同批管理身份中已登记的 DeepSeek API Key')
    return { DEEPSEEK_API_KEY: selected.value as string }
  } finally { await fiber.dispose() }
}
