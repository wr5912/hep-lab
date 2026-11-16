import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { selectRelease } from './deploy.mts'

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
