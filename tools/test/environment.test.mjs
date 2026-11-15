import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const run = (args, env = {}) => spawnSync(args[0], args.slice(1), { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8' })

test('控制仓环境入口导出统一的解释器路径', () => {
  const result = run(['bash', '-lc', 'set -e; source tools/hep-env.sh; printf "%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n" "$HEP_NODE" "$HEP_PYTHON" "$HEP_ENV_ACTIVE" "$HARNESS_PROGRAM_ROOT" "$HARNESS_ASSET_ROOT" "$HARNESS_MANAGER_DSH_HOME"'])
  assert.equal(result.status, 0, result.stderr)
  const [node, python, active, programRoot, assetRoot, managerHome] = result.stdout.trim().split('\n')
  assert.match(node, /node$/)
  assert.match(python, /python(?:3(?:\.\d+)?)?$/)
  assert.equal(active, '1')
  assert.equal(programRoot, resolve('harness-engineering-platform'))
  assert.equal(assetRoot, resolve('manager-workspace/harness-engineering-platform-data'))
  assert.equal(managerHome, resolve('platform-manager-dsh-home'))
})

test('显式错误的 Node/Python 路径在入口处失败', () => {
  for (const variable of ['HEP_NODE', 'HEP_PYTHON']) {
    const result = run(['bash', '-lc', `set -e; source tools/hep-env.sh`], { [variable]: '/__hep_missing_runtime__' })
    assert.equal(result.status, 2, `${variable}: ${result.stderr}`)
  }
})

test('with-env 将裸解释器命令映射到已生效路径', () => {
  const result = run(['./tools/with-env.sh', 'node', '-e', 'process.stdout.write(`${process.execPath}|${process.env.HEP_NODE}|${process.env.HEP_ENV_ACTIVE}`)'])
  assert.equal(result.status, 0, result.stderr)
  const [actual, configured, active] = result.stdout.split('|')
  assert.equal(actual, configured)
  assert.equal(active, '1')
})

test('platform tool-env 同时提供源码工作区的程序根和数据根', () => {
  const result = run(['bash', '-lc', 'cd harness-engineering-platform; source platform/tool-env.sh; printf "%s\\n%s\\n%s\\n%s\\n" "$HARNESS_PROGRAM_ROOT" "$HARNESS_ASSET_ROOT" "$HEP_PROGRAM_ROOT" "$HEP_ASSET_ROOT"'])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.trim().split('\n'), [
    resolve('harness-engineering-platform'),
    resolve('manager-workspace/harness-engineering-platform-data'),
    resolve('harness-engineering-platform'),
    resolve('manager-workspace/harness-engineering-platform-data'),
  ])
})
