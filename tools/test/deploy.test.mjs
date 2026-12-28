import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectZip, selectRelease } from './deploy.mts'

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-deploy-selection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const release = (name, { arch = 'amd64', status = 'completed', at = name, paths = ['platform-bundle/platform.zip'] } = {}) => {
    const directory = join(root, '.hep-lab/releases', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'release.manifest.yaml'), JSON.stringify({ status, finishedAt: at, artifacts: paths.map(path => ({ path })) }))
    writeFileSync(join(directory, 'config.snapshot.json'), JSON.stringify({ arch }))
    return directory
  }
  return { root, release }
}

test('缺少或尚未完成发布明确blocked，不选择半成品', t => {
  const f = workspace(t)
  assert.throws(() => selectRelease(f.root, undefined, 'amd64'), error => error.blocked === true)
  const incomplete = f.release('building', { status: 'building' })
  assert.throws(() => selectRelease(f.root, incomplete, 'amd64'), error => error.blocked === true)
})

test('默认选择最近已完成本机架构的平台包，忽略独立包和异架构', t => {
  const f = workspace(t)
  f.release('older', { at: '2026-11-14' })
  const chosen = f.release('current', { at: '2026-11-15' })
  f.release('other-arch', { arch: 'arm64', at: '2026-11-16' })
  f.release('agent-only', { at: '2026-11-17', paths: ['agent-bundles/agent.zip'] })
  assert.equal(selectRelease(f.root, undefined, 'amd64').directory, chosen)
})

test('显式ZIP必须精确属于已完成发布；明确选择可区分同发布多个包', t => {
  const f = workspace(t), directory = f.release('multiple', { paths: ['platform-bundle/one.zip', 'platform-bundle/two.zip'] })
  assert.throws(() => selectRelease(f.root, directory, 'amd64'), error => error.blocked === true)
  const archive = join(directory, 'platform-bundle/two.zip')
  assert.equal(selectRelease(f.root, archive, 'amd64').archive, archive)
  assert.throws(() => selectRelease(f.root, join(directory, 'platform-bundle/unknown.zip'), 'amd64'), error => error.blocked === true)
})

test('发布内路径越界属于失败，不能降为资源缺失或接受包外文件', t => {
  const f = workspace(t), directory = f.release('escape', { paths: ['platform-bundle/../../outside.zip'] })
  assert.throws(() => selectRelease(f.root, directory, 'amd64'), /发布 ZIP 路径必须位于发布目录中/)
})

function inspectFixture(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = [
    'install/install.sh', 'tools/hep-lab',
    'harness-engineering-platform/platform/hep', 'harness-engineering-platform/platform/dsh-platform', 'harness-engineering-platform/platform/deploy/cli.mts',
    'platform-manager-dsh-home/AGENTS.md', 'manager-workspace/.manager-workspace',
    'manager-workspace/harness-engineering-platform-data/workspace.json', 'manager-workspace/business-agents/AGENTS.md',
    ...['node/bin/node', 'python/bin/python3', 'dsh/bin/dsh', 'standard-node/node_modules/dep/package.json'].map(path => `install/offline/${path}`),
    'install/repositories/program.bundle', 'install/images/runtime.tar', 'install/host-resources/manifest.json',
  ].filter(path => path !== changes.remove).concat(changes.add || [])
  const archive = join(root, 'platform.zip'), target = join(root, 'checked-manifest.json')
  assert.ok(process.env.HEP_PYTHON, 'ZIP 回归须通过统一环境入口提供 HEP_PYTHON')
  const create = spawnSync(process.env.HEP_PYTHON, ['-c', `import json,sys,zipfile
archive, paths, missing = sys.argv[1:]
paths=json.loads(paths)
with zipfile.ZipFile(archive,'w') as z:
 for path in paths: z.writestr(path,'fixture')
 manifest={'files':[{'path':path} for path in paths if path != missing], 'package':{'arch':'amd64'}}
 z.writestr('install/manifest.json',json.dumps(manifest))
`, archive, JSON.stringify(paths), changes.unlisted || ''], { encoding: 'utf8' })
  assert.equal(create.status, 0, create.stderr)
  return spawnSync(process.env.HEP_PYTHON, ['-c', inspectZip, archive, target], { encoding: 'utf8' })
}

test('ZIP 检查接受解压根五仓相对布局及集中安装材料', t => {
  const result = inspectFixture(t)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).package.arch, 'amd64')
})

for (const alias of ['program/platform/hep', 'data/config/sites.json', 'workspace/tools/hep-lab', 'offline/node/bin/node', 'manifest.json', 'install.sh']) {
  test(`ZIP 检查明确拒绝根目录别名 ${alias}`, t => {
    const result = inspectFixture(t, { add: [alias] })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /非当前布局的根目录别名/)
  })
}

test('ZIP 检查拒绝缺少 canonical 平台入口或未列入清单的文件', t => {
  const missing = inspectFixture(t, { remove: 'harness-engineering-platform/platform/hep' })
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /缺少正式安装\/平台入口/)
  const unlisted = inspectFixture(t, { unlisted: 'tools/hep-lab' })
  assert.notEqual(unlisted.status, 0)
  assert.match(unlisted.stderr, /ZIP 内容与文件清单不一致/)
})
