import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { rules } from '../harness-engineering-platform/scripts/check/rules.mts'
import { requiredAt, requiredChecks } from '../harness-engineering-platform/scripts/check/repository-checks.mts'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { workspaceScratchDirectory } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'

function workspace(t, plugins = false) {
  const root = mkdtempSync(join(tmpdir(), 'hep-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  symlinkSync(fileURLToPath(new URL('../harness-engineering-platform/', import.meta.url)), join(root, 'harness-engineering-platform'), 'dir')
  const tools = join(root, 'tools')
  mkdirSync(tools)
  copyFileSync(new URL('../tools/check.mts', import.meta.url), join(tools, 'check.mts'))
  const paths = { control: '.', platform: 'program', data: plugins ? 'harness-engineering-platform-data' : 'manager-workspace/data',
    manager: 'home', business: 'manager-workspace/business',
    ...(plugins ? { platformPlugins: 'dsh-platform-plugins', businessPlugins: 'manager-workspace/dsh-business-plugins' } : {}) }
  writeFileSync(join(tools, 'hep-lab-space.mts'), `export function repositoryPathsFor() { return ${JSON.stringify({ platform: paths.platform,
    data: paths.data, platform_manager_dsh_home: paths.manager, business_agents: paths.business,
    platform_plugins: paths.platformPlugins, business_plugins: paths.businessPlugins })} }`)
  for (const [name, directory] of Object.entries(paths)) {
    const meta = join(root, directory, '.hep'), hooks = join(meta, 'hooks')
    mkdirSync(meta, { recursive: true })
    execFileSync('git', ['-C', join(root, directory), 'init', '-q'])
    writeFileSync(join(meta, 'checks.json'), JSON.stringify({ checks: requiredChecks[name] }))
    if (name === 'platformPlugins' || name === 'businessPlugins') {
      const local = ['state', 'cache', 'toolchain', 'operations', 'evidence', 'releases']
      writeFileSync(join(root, directory, '.gitignore'), ['node_modules/', '/.tmp/', ...local.map(name => '/.hep/' + name + '/'), ''].join('\n'))
      writeFileSync(join(meta, 'check-exemptions.yaml'), '[]\n')
      execFileSync('git', ['-C', join(root, directory), 'add', '--', '.gitignore', '.hep/checks.json', '.hep/check-exemptions.yaml'])
      continue
    }
    mkdirSync(hooks)
    writeFileSync(join(hooks, 'hep-check'), `#!${process.execPath}\n` + `
const args = process.argv.slice(2), name = ${JSON.stringify(name)};
if (args.includes('--repo')) process.exit(2);
const ok = name !== 'business';
const checks = ${JSON.stringify(requiredAt(name, rules, 'L'))}.filter(id => !args.includes('--id') || args[args.indexOf('--id') + 1] === id).map(id => ({ id, status: 'pass' }))
console.log(JSON.stringify({ schema_version: 1, ok, repositories: [{ root: process.cwd(), ok, name, point: 'L', checks }] }));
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

test('七仓插件仓使用共同检查入口，缺根或借用登记不能通过', t => {
  const { root, check } = workspace(t, true)
  const selected = check('--repo', 'platformPlugins', '--repo', 'businessPlugins', '--id', 'C-SSOT-06', '--strict')
  assert.equal(selected.status, 0, selected.stderr + selected.stdout)
  const [platform, business] = JSON.parse(selected.stdout).repositories
  assert.deepEqual([platform.root, business.root],
    [join(root, 'dsh-platform-plugins'), join(root, 'manager-workspace/dsh-business-plugins')])
  for (const report of [platform, business]) {
    assert.deepEqual(report.checks.map(({ id, status }) => [id, status]), [['C-SSOT-06', 'pass']])
  }
  writeFileSync(join(business.root, '.gitignore'), '')
  const failed = check('--repo', 'businessPlugins', '--id', 'C-SSOT-06', '--strict')
  assert.equal(failed.status, 1)
  assert.ok(JSON.parse(failed.stdout).repositories[0].checks[0].findings.some(item => item.path === '.gitignore'))
  writeFileSync(join(root, 'dsh-platform-plugins/.hep/checks.json'), JSON.stringify({ checks: requiredChecks.business }))
  rmSync(join(root, 'manager-workspace/dsh-business-plugins'), { recursive: true })
  const invalid = check('--repo', 'platformPlugins', '--repo', 'businessPlugins')
  assert.equal(invalid.status, 1)
  assert.deepEqual(JSON.parse(invalid.stdout).repositories.map(repo => repo.ok), [false, false])
  writeFileSync(join(root, 'dsh-platform-plugins/.hep/checks.json'), JSON.stringify({ checks: requiredChecks.platformPlugins }))
  rmSync(join(root, 'dsh-platform-plugins/.git'), { recursive: true })
  const copied = check('--repo', 'platformPlugins')
  assert.equal(copied.status, 1)
  assert.match(JSON.parse(copied.stdout).repositories[0].error, /独立 Git 工作树/)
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

test('平台与数据登记无法相互替代，未知、空或重复的登记失败', t => {
  const { root, check } = workspace(t)
  const remove = list => list.filter(id => id !== 'C-DEP-07')
  const data = join(root, 'manager-workspace/data/.hep/checks.json')
  for (const checks of [[], [...requiredChecks.data, 'unknown'], [...requiredChecks.data, 'C-DEP-07'], remove(requiredChecks.data)]) {
    writeFileSync(data, JSON.stringify({ checks }))
    const result = check('--id', 'C-DEP-07')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /C-DEP-07|unknown|重复|空/)
  }
  writeFileSync(join(root, 'program/.hep/checks.json'), JSON.stringify({ checks: remove(requiredChecks.platform) }))
  const failures = JSON.parse(check('--id', 'C-DEP-07').stdout).repositories
  assert.deepEqual(failures.map(item => item.ok), [false, false])
})

test('成功退出仍须提供本阶段的必检项回执', t => {
  const { root, check } = workspace(t)
  const hook = join(root, 'manager-workspace/data/.hep/hooks/hep-check')
  const original = readFileSync(hook, 'utf8')
  for (const replacement of ["point: 'B', checks", "point: 'L', checks: []", "point: 'L', checks: [{ id:'C-DEP-07', status:'skipped' }]", "point: 'L'"]) {
    writeFileSync(hook, original.replace("point: 'L', checks", replacement))
    const result = check('--id', 'C-DEP-07')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /C-DEP-07/)
  }
})
