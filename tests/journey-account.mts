import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPlatformAccountFile } from '../harness-engineering-platform/packages/host/hep-context/contracts/platform-account-store.ts'
import { workspaceLocalPath } from '../harness-engineering-platform/packages/host/hep-context/contracts/paths.ts'
import { workspaceIdentity } from '../harness-engineering-platform/packages/host/hep-context/contracts/workspace.ts'

export const initialAdministratorCheck = '首次启动独立管理员初始化与登录'
export const initialAdministrators = [
  { username: 'admin', role: 'admin' },
  { username: 'superadmin', role: 'superadmin' },
] as const

type Login = { username: string; password: string }
const fixtureFile = (data: string) => workspaceLocalPath(data, 'credentials', 'journey-platform-account.json')
const passwordPrompts = ['输入新密码（输入内容不显示）', '再次输入新密码'].map(text => Buffer.from(text))
const recoveryCommand = 'exec "$JOURNEY_RECOVERY_ENTRY" account-recover --data-root "$JOURNEY_RECOVERY_DATA" --username "$JOURNEY_RECOVERY_USERNAME"'

/** 同批旅程使用私有安装的真实平台账号。历史安装读取它原有的主管理员。 */
export function readJourneyAccount(data: string): Login {
  const accounts = readPlatformAccountFile(data)
  if (accounts.legacy) {
    const [{ username, password }] = accounts.legacy
    return { username, password }
  }
  const file = fixtureFile(data)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  assert.ok(stat?.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600 && realpathSync(file) === file,
    '私有安装缺少受保护的阶段 01 管理员凭据')
  let record
  try { record = JSON.parse(readFileSync(file, 'utf8')) }
  catch { throw new Error('阶段 01 管理员凭据格式无效') }
  assert.ok(record?.workspaceId === workspaceIdentity(data).id && record.username === 'admin'
    && typeof record.password === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(record.password), '阶段 01 管理员凭据不属于当前工作区')
  return { username: record.username, password: record.password }
}

function initializeThroughTerminal(program: string, data: string, account: Login, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const args = ['--quiet', '--return', '--echo', 'never', '--command', recoveryCommand, '/dev/null']
  const environment = { ...env, SHELL: '/bin/sh', JOURNEY_RECOVERY_ENTRY: join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'),
    JOURNEY_RECOVERY_DATA: data, JOURNEY_RECOVERY_USERNAME: account.username }
  return new Promise<void>((done, fail) => {
    let answered = 0, output = Buffer.alloc(0)
    const child = execFile('script', args, { cwd: program, env: environment, signal, timeout: 32_000,
      maxBuffer: 65536, encoding: 'buffer' }, (error, stdout, stderr) => {
      if (error || answered !== passwordPrompts.length || stdout.includes(account.password) || stderr.includes(account.password)) {
        return fail(new Error(`私有安装未能初始化 ${account.username}`))
      }
      try {
        const receipt = stdout.toString('utf8').trimEnd().split(/\r?\n/u).at(-1)!
        assert.deepEqual(JSON.parse(receipt), { username: account.username, status: 'ready' })
        done()
      } catch { fail(new Error(`私有安装的 ${account.username} 未返回有效的初始化回执`)) }
    })
    child.stdout!.on('data', (part: Buffer) => {
      output = Buffer.concat([output, part])
      const prompt = passwordPrompts[answered]
      if (prompt && output.includes(prompt)) {
        answered += 1
        child.stdin!.write(account.password + '\n')
      }
    })
    child.stdin!.on('error', () => fail(new Error(`私有安装未能提交 ${account.username} 的隐藏输入`)))
  })
}

export async function initializeJourneyAccounts(program: string, data: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const { managed } = readPlatformAccountFile(data)
  assert.ok(managed?.accounts.length === initialAdministrators.length && initialAdministrators.every(expected =>
    managed.accounts.some(account => account.username === expected.username && account.role === expected.role
      && !account.verifier && !account.legacyPassword)), '首次安装须预置两个等待本机初始化的独立管理员')
  assert.ok(!lstatSync(fixtureFile(data), { throwIfNoEntry: false }), '阶段 01 已存在私有管理员凭据')
  const credentials = initialAdministrators.map(account => ({ ...account, password: randomBytes(32).toString('base64url') }))
  for (const account of credentials) await initializeThroughTerminal(program, data, account, env, signal)
  const [{ username, password }, superadmin] = credentials
  writeFileSync(fixtureFile(data), JSON.stringify({ workspaceId: workspaceIdentity(data).id, username, password }) + '\n', { mode: 0o600, flag: 'wx' })
  return superadmin
}

export async function loginJourneyAccount(base: URL, account: Login, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(30_000)
  const response = await fetch(new URL('login', base), { method: 'POST', redirect: 'manual',
    headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: account.username, password: account.password }),
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline })
  const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  assert.ok(response.status === 303 && cookie, '私有平台的管理员认证失败')
  return cookie
}
