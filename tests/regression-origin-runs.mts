import { installedRepositoryLayout } from './journey-layout.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { testScratch } from '../tools/storage.mts'
import { join } from 'node:path'
import { checkpointEvidence, type readBaselineHandoff } from './journey-checks.mts'
import { programIoEntry } from '../harness-engineering-platform/packages/host/hep-context/contracts/program-io.ts'

const runId = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** 从正式安装的评测存储只读取得指定 Run，临时投影随调用回收。 */
export function withOriginRunFiles<T>(origin: ReturnType<typeof readBaselineHandoff>['source'], workspaceId: string,
  ids: string[], readFiles: (directory: string) => T, listing = false): T {
  const { program, data } = origin.instance
  const { installation, home } = origin.source.source.installation.paths
  assert.equal(program, join(installation, 'harness-engineering-platform'))
  assert.equal(data, installedRepositoryLayout(installation).data)
  for (const directory of [installation, home, program, data]) assert.equal(realpathSync(directory), directory)
  assert.equal(JSON.parse(readFileSync(checkpointEvidence(data, 'workspace.json'), 'utf8')).id, workspaceId)
  assert.ok(ids.length && new Set(ids).size === ids.length && ids.every(id => runId.test(id)))
  checkpointEvidence(installation, 'tools/hep-env.sh')
  const entry = programIoEntry(program, 'evaluation-io')
  assert.ok(entry && checkpointEvidence(program, entry.name) === entry.file, '缺少可核验的评测存储入口')
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(HEP_|HARNESS_|DSH_|PYTHONHOME$|PYTHONPATH$|NODE_PATH$)/.test(key)))
  const store = (...args: string[]) => JSON.parse(execFileSync('/bin/bash', ['-c',
    'source ./tools/hep-env.sh --inherit && exec "$HEP_NODE" "$@"',
    'journey-08-evaluation-store', entry.file, ...args, '--data-root', data], {
    cwd: installation, timeout: 60_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
    env: { ...inherited, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
      XDG_CACHE_HOME: join(home, '.cache'), XDG_RUNTIME_DIR: join(home, '.runtime'), DBUS_SESSION_BUS_ADDRESS: undefined },
  }))
  const postgres = store('mode')
  assert.equal(typeof postgres, 'boolean', '评测仓未返回确定的存储方式')
  if (!postgres) return readFiles(data)
  const projection = testScratch()
  try {
    const saved = store('view', '--destination', projection, ...ids.flatMap(id => ['--run', id]), ...(listing ? ['--listing'] : []))
    assert.deepEqual(saved.missing, [], '评测 PostgreSQL 归档缺少同批指定的 Run')
    return readFiles(projection)
  } finally { rmSync(projection, { recursive: true, force: true }) }
}
