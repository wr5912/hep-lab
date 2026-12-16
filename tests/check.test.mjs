import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { workspaceScratchDirectory } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tools = join(root, 'tools')
  mkdirSync(tools)
  copyFileSync(new URL('../tools/check.mts', import.meta.url), join(tools, 'check.mts'))
  const paths = { control: '.', platform: 'program', data: 'manager-workspace/data', manager: 'home', business: 'manager-workspace/business' }
  writeFileSync(join(tools, 'hep-lab-space.mts'), `export const repositoryPaths = ${JSON.stringify({ platform: paths.platform,
    data: paths.data, platform_manager_dsh_home: paths.manager, business_agents: paths.business })}`)
  for (const [name, directory] of Object.entries(paths)) {
    const meta = join(root, directory, '.hep'), hooks = join(meta, 'hooks')
    mkdirSync(hooks, { recursive: true })
    writeFileSync(join(meta, 'checks.json'), JSON.stringify({ checks: ['C-SSOT-06', ...(['platform', 'data'].includes(name) ? ['C-DEP-07'] : [])] }))
    writeFileSync(join(hooks, 'hep-check'), `#!${process.execPath}\n` + `
const args = process.argv.slice(2), name = ${JSON.stringify(name)};
if (args.includes('--repo')) process.exit(2);
const ok = name !== 'business';
console.log(JSON.stringify({ schema_version: 1, ok, repositories: [{ root: process.cwd(), ok, name }] }));
process.exitCode = ok ? 0 : 1;
`, { mode: 0o755 })
  }
  const check = (...args) => spawnSync(process.execPath, [join(tools, 'check.mts'), '--json', ...args], { encoding: 'utf8' })
  return { root, check }
}

test('工作区逐仓调用各自入口，汇总业务仓失败，支持只执行登记了规则的仓库', t => {
  const { root, check } = workspace(t)
  const all = check()
  assert.equal(all.status, 1, all.stderr)
  assert.deepEqual(JSON.parse(all.stdout).repositories.map(repo => [repo.name, repo.ok]),
    [['control', true], ['platform', true], ['data', true], ['manager', true], ['business', false]])
  const selected = check('--id', 'C-DEP-07')
  assert.equal(selected.status, 0, selected.stderr)
  assert.deepEqual(JSON.parse(selected.stdout).repositories.map(repo => repo.name), ['platform', 'data'])
  assert.deepEqual(JSON.parse(selected.stdout).skipped, ['control', 'manager', 'business'])
  const local = check('--repo=data')
  assert.equal(local.status, 0, local.stderr)
  assert.equal(JSON.parse(local.stdout).repositories[0].root, join(root, 'manager-workspace/data'))
  assert.equal(check('--repo', 'unknown').status, 2)
})

test('缺少仓库入口时保留错误和其他仓的检查结果', t => {
  const { root, check } = workspace(t)
  rmSync(join(root, 'program/.hep/hooks/hep-check'))
  const result = check('--repo', 'platform', '--repo', 'data')
  const [program, data] = JSON.parse(result.stdout).repositories
  assert.equal(result.status, 1)
  assert.match(program.error, /无法执行/)
  assert.equal(data.ok, true)
})

test('独立检出的仓库入口使用已安装的检查包并拒绝旧规则版本', t => {
  const root = mkdtempSync(join(workspaceScratchDirectory(homedir(), 'work'), 'hep-independent-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'data'), home = join(root, 'checker')
  mkdirSync(join(repo, '.hep/hooks'), { recursive: true })
  mkdirSync(join(home, 'bin'), { recursive: true })
  execFileSync('git', ['-C', repo, 'init', '-q'])
  const hook = join(repo, '.hep/hooks/hep-check')
  copyFileSync(new URL('../.hep/hooks/hep-check', import.meta.url), hook)
  chmodSync(hook, 0o755)
  writeFileSync(join(home, 'release.json'), '{}')
  const env = { ...process.env, HEP_CHECK_HOME: home, HEP_CHECK_PROGRAM_ROOT: '' }
  const check = version => {
    writeFileSync(join(home, 'bin/hep-check'), `#!/bin/sh\nif [ "$1" = --version ]; then echo 'hep-check ${version}'; else printf '%s\\n' "$@"; fi\n`, { mode: 0o755 })
    return spawnSync(hook, ['--id', 'C-SSOT-06'], { cwd: root, env, encoding: 'utf8' })
  }
  assert.match(check('1.0.4').stderr, /需要 hep-check 1\.0\.5/)
  const current = check('1.0.5')
  assert.equal(current.status, 0, current.stderr)
  assert.deepEqual(current.stdout.trim().split('\n'), ['--root', repo, '--id', 'C-SSOT-06'])
})
