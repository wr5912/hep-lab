import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { preparedBuildNpm } from '../harness-engineering-platform/packages/tooling/hep-deploy/build/build-env.mts'

const business = realpathSync(process.cwd())
const packages = new Map<string, string[]>()
for (const file of process.argv.slice(2)) {
  const resolved = realpathSync(file)
  const testPath = relative(business, resolved)
  assert.ok(!isAbsolute(testPath) && testPath.startsWith('agents/')
    && basename(dirname(resolved)) === 'test' && resolved.endsWith('.test.mjs'), '语音测试须位于业务插件的 test 目录')
  const owner = dirname(dirname(resolved))
  const tests = packages.get(owner) ?? []
  tests.push(relative(owner, resolved))
  packages.set(owner, tests)
}
assert.ok(packages.size, '缺少已登记的语音测试')

const npm = preparedBuildNpm()
const install = ['ci', process.env.HEP_OFFLINE === '1' ? '--offline' : '--prefer-offline',
  '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund']
for (const [owner, tests] of packages) {
  console.log(`准备语音插件测试 ${relative(business, owner)}（${tests.length} 个文件）`)
  const stage = mkdtempSync(join(tmpdir(), 'hep-voice-'))
  try {
    const cwd = join(stage, 'plugin')
    cpSync(owner, cwd, { recursive: true, filter: file => !['lib', 'node_modules', '.git'].includes(relative(owner, file)) })
    const options = { cwd, stdio: 'inherit' as const }
    execFileSync(npm, install, options)
    execFileSync(npm, ['run', 'build'], options)
    execFileSync(process.execPath, ['--test', '--test-concurrency=1', ...tests], options)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
