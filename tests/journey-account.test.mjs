import assert from 'node:assert/strict'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { initializeLocalAccount } from '../harness-engineering-platform/packages/tooling/hep-deploy/bootstrap/workspace.ts'
import { readPlatformAccountFile, verifyPlatformPassword } from '../harness-engineering-platform/packages/host/hep-context/contracts/platform-account-store.ts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { initialAdministratorCheck, initialAdministrators, initializeJourneyAccounts, readJourneyAccount } from './journey-account.mts'
import { installationCheckpoints } from './journey-checks.mts'

test('阶段 01 通过恢复入口用隐藏输入初始化两位管理员，后续读取同一工作区账号', async t => {
  const root = temporaryDirectory(t, 'hep-journey-account-')
  const program = join(root, 'program'), data = join(root, 'data'), entry = join(root, 'recover.mts')
  const deploy = join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
  mkdirSync(dirname(deploy), { recursive: true })
  mkdirSync(data)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-journey-account' }))
  const recovery = new URL('../harness-engineering-platform/packages/tooling/hep-deploy/account-recovery.mts', import.meta.url).href
  writeFileSync(entry, `import { accountRecoveryCommand } from ${JSON.stringify(recovery)}
const [command, dataOption, data, nameOption, username] = process.argv.slice(2)
if (command !== 'account-recover' || dataOption !== '--data-root' || nameOption !== '--username') throw Error('意外验收命令')
await accountRecoveryCommand(data, username, process.cwd())
`)
  writeFileSync(deploy, '#!/bin/sh\nexec "$JOURNEY_TEST_NODE" --experimental-transform-types "$JOURNEY_TEST_ENTRY" "$@"\n', { mode: 0o700 })
  const env = { PATH: process.env.PATH, JOURNEY_TEST_NODE: process.execPath, JOURNEY_TEST_ENTRY: entry }
  const signal = AbortSignal.timeout(45_000)
  initializeLocalAccount(data)
  assert.throws(() => readJourneyAccount(data), /缺少受保护/)
  const superadmin = await initializeJourneyAccounts(program, data, env, signal)
  const admin = readJourneyAccount(data)
  assert.equal(admin.username, 'admin')
  assert.equal(superadmin.username, 'superadmin')
  assert.ok(admin.password !== superadmin.password)
  const { managed } = readPlatformAccountFile(data)
  for (const account of [admin, superadmin]) {
    const stored = managed.accounts.find(item => item.username === account.username)
    assert.ok(await verifyPlatformPassword(account.password, stored))
  }
  assert.equal(statSync(join(data, '.hep/state/credentials/journey-platform-account.json')).mode & 0o777, 0o600)
  await assert.rejects(initializeJourneyAccounts(program, data, env, signal), /等待本机初始化/)
})

test('阶段 01 不接受默认密码回执或其他工作区的管理员证明', t => {
  const root = temporaryDirectory(t, 'hep-journey-account-proof-')
  const batch = { id: 'private-account', arch: 'amd64', archiveSha256: 'a'.repeat(64) }, workspaceId = 'workspace-first'
  const evidence = join(root, 'offline-install', 'result.json')
  mkdirSync(dirname(evidence))
  const receipt = {
    state: 'pass', arch: batch.arch, release: { id: batch.id },
    checks: [{ name: 'ZIP摘要同时匹配发布清单和随包sha256', ok: true, detail: { sha256: batch.archiveSha256 } }],
    journey01Details: { database: { workspaceId } },
  }
  const store = check => writeFileSync(evidence, JSON.stringify({ ...receipt, checks: [...receipt.checks, check] }))
  store({ name: '首次启动默认管理员凭据', ok: true })
  assert.throws(() => installationCheckpoints(root, batch), /当前私有工作区的两位管理员/)
  store({ name: initialAdministratorCheck, ok: true, detail: { workspaceId: 'workspace-other', accounts: initialAdministrators } })
  assert.throws(() => installationCheckpoints(root, batch), /当前私有工作区的两位管理员/)
  store({ name: initialAdministratorCheck, ok: true, detail: { workspaceId, accounts: initialAdministrators } })
  assert.doesNotThrow(() => installationCheckpoints(root, batch))
})
