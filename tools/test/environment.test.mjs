import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const run = (args, env = {}) => spawnSync(args[0], args.slice(1), { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8' })

test('控制仓环境入口导出统一的解释器路径', () => {
  const result = run(['bash', '-lc', 'set -e; source tools/hep-env.sh; printf "%s\\n%s\\n%s\\n" "$HEP_NODE" "$HEP_PYTHON" "$HEP_ENV_ACTIVE"'])
  assert.equal(result.status, 0, result.stderr)
  const [node, python, active] = result.stdout.trim().split('\n')
  assert.match(node, /node$/)
  assert.match(python, /python(?:3(?:\.\d+)?)?$/)
  assert.equal(active, '1')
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
