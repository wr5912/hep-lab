import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { preparedBuildNpm } from '../harness-engineering-platform/packages/tooling/hep-deploy/build/build-npm.mts'
import { withWorkspaceBusinessAssets } from '../tools/check-business-assets.mts'

const root = resolve(import.meta.dirname, '..')
const business = realpathSync(process.cwd())
const packages = new Set<string>()
for (const file of process.argv.slice(2)) {
  const resolved = realpathSync(file)
  const testPath = relative(business, resolved)
  assert.ok(!isAbsolute(testPath) && testPath.startsWith('agents/')
    && basename(dirname(resolved)) === 'test' && resolved.endsWith('.test.mjs'), '语音测试须位于业务插件的 test 目录')
  packages.add(dirname(dirname(resolved)))
}
assert.ok(packages.size, '缺少已登记的语音测试')

const npm = preparedBuildNpm()
const install = ['ci', process.env.HEP_OFFLINE === '1' ? '--offline' : '--prefer-offline',
  '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund']
await withWorkspaceBusinessAssets(root, { activeOnly: true }, prepared => {
  for (const owner of packages) {
    const path = relative(business, owner)
    console.log(`准备语音插件完整测试 ${path}`)
    const source = join(prepared, path)
    const stage = mkdtempSync(join(tmpdir(), 'hep-voice-'))
    try {
      const cwd = join(stage, 'plugin')
      cpSync(source, cwd, { recursive: true, filter: file => !['lib', 'node_modules', '.git'].includes(relative(source, file)) })
      const options = { cwd, stdio: 'inherit' as const }
      execFileSync(npm, install, options)
      execFileSync(npm, ['run', 'build'], options)
      execFileSync(npm, ['test'], options)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }
})
